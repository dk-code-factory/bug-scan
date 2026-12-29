'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {EventEmitter}=require('node:events');
const {spawn}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const S=require('../bin/lib/submissions');
const CONFIG=require('../bin/lib/submission-config');
const RN=require('../bin/lib/runners');
const MCP=require('./fake-runners/mcp-client');
function fixture(t) {
  const d=new DatabaseSync(':memory:');S.migrate(d);d.exec('CREATE TABLE results(id TEXT PRIMARY KEY,value TEXT)');
  let depth=0;
  let beforeTransaction;
  const tx=(fn)=>{if(depth)return fn(d);const before=beforeTransaction;beforeTransaction=null;before?.();d.exec('BEGIN IMMEDIATE');depth++;try{const r=fn(d);d.exec('COMMIT');return r;}catch(e){d.exec('ROLLBACK');throw e;}finally{depth--;}};
  const service=S.create({db:()=>d,tx});t.after(()=>{service.close();d.close();});
  const open=(tasks,format,progress)=>service.open({repository:'/repo',commit:'pinned',operation:'scan-1',owner:'worker-1',stage:'review'},tasks,progress,format);
  const task=(id,owns=()=>true)=>({id,owns,schema:{type:'object',required:['value'],properties:{value:{type:'string'}}},submit:(r)=>{
    if(typeof r?.value!=='string')throw new S.SubmissionError('invalid_result','value is required','result.value');
    d.prepare('INSERT INTO results VALUES(?,?)').run(String(id),r.value);return r;
  }});
  return {d,service,open,task,beforeTransaction:(fn)=>{beforeTransaction=fn;},submit:(s,result)=>service.request(s.id,s.token,'submit_result',{result})};
}
function agentCallHarness({d,service,runner=RN,tx=fn=>fn(),...overrides}) {
  const source=fs.readFileSync(path.resolve(__dirname,'../bin/bug-scan.js'),'utf8');
  const start=source.indexOf('async function agentCall('),end=source.indexOf('/** Callable submission',start);
  // Exercise the executor function with bounded in-process dependencies.
  return vm.runInNewContext(`(${source.slice(start,end)})`,{
    recovery:require('../bin/lib/stage-recovery'),
    costs:{parent:()=>({operation:'scan-1',stage:'assessment'}),ensure(){}},PERF:{SOURCE_ONLY:'Read source only.'},
    RN:{needsSourceMirror:RN.needsSourceMirror,...runner},submissions:service,tx,repoRoot:()=>'/repo',isOwnedRepo:()=>false,stateDir:()=>os.tmpdir(),path,
    now:()=>new Date().toISOString(),runnerTask:()=>`pid:${process.pid}`,crypto:require('node:crypto'),
    recordDiagnostic(){},usageUsd:()=>({usd:0,estimated:true}),STOPPING:false,
    db:()=>({prepare:sql=>sql.startsWith('INSERT INTO agent_runs') ? {run(){return {lastInsertRowid:1};}} : d.prepare(sql)}),...overrides,
  });
}
test('reject then correct in one session, immutable idempotent receipts and atomic persistence',t=>{
  const f=fixture(t),s=f.open([f.task('a')]);
  assert.equal(f.submit(s,{}).outcomes[0].error.location,'result.value');
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,0);
  const accepted=f.submit(s,{value:'correct'});assert.equal(accepted.accepted,true);
  const retry=f.submit(s,{value:'correct'});assert.equal(retry.outcomes[0].idempotent,true);assert.equal(retry.outcomes[0].receiptId,accepted.outcomes[0].receiptId);
  const conflict=f.submit(s,{value:'replacement'});
  assert.equal(conflict.outcomes[0].error.code,'accepted_conflict');assert.equal(conflict.accepted,false);assert.equal(conflict.error.code,'accepted_conflict');
  assert.equal(f.service.status(s.id).complete,true);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,1);
  assert.equal(f.service.status(s.id).tasks[0].attempts,2);
  assert.equal(f.service.finish(s.id,{ok:false,exit:1}).complete,true);
  assert.equal(f.submit(s,{value:'correct'}).error.code,'expired_session');
});
for (const conflict of [false,true]) test(`native retry rechecks receipts after waiting for the transaction (${conflict?'conflicting':'identical'})`,t=>{
  const f=fixture(t),task=f.task('a',()=>!f.d.prepare('SELECT 1 FROM results').get()),s=f.open([task]);
  const restore=f.service.restore(s.id,'worker-1',[task]);
  let first;
  f.beforeTransaction(()=>{first=restore({result:{value:'accepted'}});});
  const retry=restore({result:{value:conflict?'replacement':'accepted'}});
  assert.equal(first.accepted,true);
  assert.equal(retry.accepted,!conflict);
  if(conflict) assert.equal(retry.outcomes[0].error.code,'accepted_conflict');
  else {assert.equal(retry.outcomes[0].idempotent,true);assert.equal(retry.outcomes[0].receiptId,first.outcomes[0].receiptId);}
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,1);
  assert.equal(f.service.status(s.id).tasks[0].attempts,1);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_attempts').get().n,2);
});
test('concurrent native processes accept identical retries with one handler execution',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-native-concurrent-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'store.db'),d=new DatabaseSync(file);S.migrate(d);
  d.exec('CREATE TABLE results(id TEXT PRIMARY KEY,value TEXT)');
  const service=S.create({db:()=>d,tx:fn=>{d.exec('BEGIN IMMEDIATE');try{const r=fn(d);d.exec('COMMIT');return r;}catch(e){d.exec('ROLLBACK');throw e;}}});
  const session=service.open({repository:'/repo',commit:'pinned',operation:'native-concurrent',owner:'native-owner',stage:'review'},[{id:'a',submit:()=>{}}]);
  d.close();
  const script=path.join(dir,'submit.js');
  fs.writeFileSync(script,`const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
    const S=require(${JSON.stringify(require.resolve('../bin/lib/submissions'))});
    const d=new DatabaseSync(${JSON.stringify(file)});d.exec('PRAGMA busy_timeout=5000');
    const tx=fn=>{
      fs.writeFileSync(path.join(__dirname,'ready-'+process.pid),'');
      const deadline=Date.now()+5000;
      while(fs.readdirSync(__dirname).filter(f=>f.startsWith('ready-')).length<2){if(Date.now()>deadline)throw Error('barrier timed out');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}
      d.exec('BEGIN IMMEDIATE');try{const r=fn(d);d.exec('COMMIT');return r;}catch(e){d.exec('ROLLBACK');throw e;}
    };
    const service=S.create({db:()=>d,tx});
    const submit=service.restore(${JSON.stringify(session.id)},'native-owner',[{id:'a',owns:()=>!d.prepare('SELECT 1 FROM results').get(),submit:r=>{d.prepare('INSERT INTO results VALUES(?,?)').run('a',r.value);return r;}}]);
    console.log(JSON.stringify(submit({result:{value:'accepted'}})));d.close();`);
  const run=()=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[script],{env:{...process.env,NODE_NO_WARNINGS:'1'}});t.after(()=>child.kill('SIGKILL'));
    let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
    child.on('error',reject);child.on('close',code=>{try{assert.equal(code,0,stderr);resolve(JSON.parse(stdout));}catch(e){reject(e);}});
  });
  const responses=await Promise.all([run(),run()]);
  assert.ok(responses.every(r=>r.accepted));
  assert.equal(new Set(responses.map(r=>r.outcomes[0].receiptId)).size,1);
  assert.equal(responses.filter(r=>r.outcomes[0].idempotent).length,1);
  const check=new DatabaseSync(file);t.after(()=>check.close());
  assert.equal(check.prepare('SELECT COUNT(*) n FROM results').get().n,1);
  assert.equal(check.prepare('SELECT attempts FROM submission_tasks').get().attempts,1);
  assert.equal(check.prepare('SELECT COUNT(*) n FROM submission_attempts').get().n,2);
});
test('failed persistence rolls back results and does not create a receipt',t=>{
  const f=fixture(t),s=f.open([{id:'a',submit:()=>{f.d.prepare('INSERT INTO results VALUES(?,?)').run('a','uncommitted');throw Error('storage failed');}}]);
  assert.equal(f.submit(s,{}).accepted,false);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,0);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_receipts').get().n,0);
});
test('receipt storage failure rolls back handler writes and retains the rejected attempt',t=>{
  const f=fixture(t),s=f.open([f.task('a')]);
  f.d.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON submission_receipts BEGIN SELECT RAISE(FAIL,'receipt storage failed'); END");
  const response=f.submit(s,{value:'must roll back'});
  assert.equal(response.accepted,false);assert.match(response.outcomes[0].error.explanation,/receipt storage failed/);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,0);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_receipts').get().n,0);
  assert.equal(f.service.status(s.id).tasks[0].attempts,1);
  assert.match(f.service.status(s.id).tasks[0].error.explanation,/receipt storage failed/);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_attempts').get().n,1);
});
test('grouped partial success retains siblings, explicit unresolved IDs and bounded attempts',t=>{
  const f=fixture(t),s=f.open([f.task('1'),f.task('2')]);
  let r=f.submit(s,[{taskId:1,result:{value:'accepted'}},{taskId:2,result:{}}]);
  assert.deepEqual(r.unresolved,['2']);assert.equal(r.outcomes[0].accepted,true);
  assert.equal(f.submit(s,[{taskId:2,result:{}}]).outcomes[0].accepted,false);
  assert.equal(f.submit(s,[{taskId:2,result:{value:'corrected'}}]).accepted,true);
  assert.deepEqual(f.service.status(s.id).tasks.map(t=>t.attempts),[1,3]);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,2);
});
test('wrong IDs, malformed requests and exhausted attempts cannot mutate state',t=>{
  const f=fixture(t),s=f.open([f.task('1'),f.task('2')]);
  assert.equal(f.submit(s,[{taskId:99,result:{}}]).error.code,'wrong_task');
  assert.equal(f.service.request(s.id,s.token,'submit_result',{}).error.code,'invalid_request');
  assert.equal(f.submit(s,[]).accepted,false);
  f.submit(s,[{taskId:1,result:{}}]);
  assert.equal(f.submit(s,[{taskId:1,result:{value:'late'}}]).outcomes[0].error.code,'attempts_exhausted');
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,0);
});
test('stale ownership, immediate revocation, expiry and credentials are enforced',t=>{
  const f=fixture(t),s=f.open([f.task('a',()=>false)]);
  const lost=f.submit(s,{value:'bad'});
  assert.equal(lost.outcomes[0].error.code,'ownership_lost');
  assert.equal(lost.error.retryable,false);
  assert.equal(f.service.request(s.id,'wrong','submission_status').error.code,'unauthorized');
  f.service.revoke('scan-1');assert.equal(f.submit(s,{value:'bad'}).error.code,'expired_session');
  const expired=f.open([f.task('b')]);f.d.prepare("UPDATE submission_sessions SET expires='2000-01-01' WHERE id=?").run(expired.id);
  assert.equal(f.service.inspect({session:expired.id})[0].state,'expired');
  assert.equal(f.submit(expired,{value:'bad'}).error.code,'expired_session');
});
test('performance schemas distinguish ensemble, discovery and combined review inputs',()=>{
  const schemas=require('../bin/lib/submission-schemas');
  const finding=schemas.findings(['src/a.js']).properties['src/a.js'].items;
  assert.deepEqual(finding.properties.severity.enum,['high','medium','low']);
  assert.deepEqual(finding.properties.type.enum,['performance']);
  assert.ok(finding.required.includes('type') && finding.required.includes('line'));
  assert.deepEqual(finding.properties.line,{type:'integer',minimum:1});
  assert.ok(schemas.discovery.required.includes('reason'));
  const reason=new RegExp(schemas.discovery.properties.reason.pattern);
  assert.ok(!reason.test('') && !reason.test('  \n\t') && reason.test(' no targets '));
  assert.equal(schemas.discovery.properties.reason.type,'string');
  assert.deepEqual(schemas.assessment.properties.confirmation.enum,['confirmed','rejected']);
  assert.ok(schemas.review.properties.confirmation.enum.includes('inconclusive'));
});
test('progress is optional and cannot accept a task',t=>{
  const f=fixture(t);let phase;
  const s=f.open([f.task('a')],undefined,p=>{phase=p;});
  assert.equal(f.service.request(s.id,s.token,'report_progress',{phase:'alternatives'}).reported,true);assert.equal(phase,'alternatives');
  assert.equal(f.service.status(s.id).complete,false);
  const other=f.open([f.task('b')]);assert.equal(f.service.request(other.id,other.token,'describe').tools.length,2);
});
for(const runner of RN.ORDER) test(`${runner} isolated configuration invokes actual stdio bridge, rejects then corrects without final text`,async t=>{
  const f=fixture(t),s={...f.open([f.task('a')]),endpoint:await f.service.listen()};
  const config=CONFIG.prepare(runner,s);t.after(()=>config.cleanup());
  assert.equal(fs.statSync(config.credentialFile).mode&0o777,0o600);
  const args=config.args, old=process.env.OPENCODE_CONFIG_CONTENT;
  if(runner==='opencode')process.env.OPENCODE_CONFIG_CONTENT=config.env.OPENCODE_CONFIG_CONTENT;
  let server;
  if(runner==='agy') {
    assert.ok(args.includes('--no-server'));
    assert.equal(config.env.HOME,path.join(config.directory,'home'));
    const file=path.join(config.env.HOME,'.gemini/config/mcp_config.json');
    assert.equal(fs.statSync(file).mode&0o777,0o600);
    server=JSON.parse(fs.readFileSync(file)).mcpServers.bug_scan_submission;
  } else if(['gemini','cursor'].includes(runner)) {
    const rel={gemini:'.gemini/settings.json',cursor:'.cursor/mcp.json'}[runner];
    server=JSON.parse(fs.readFileSync(path.join(config.cwd,rel))).mcpServers.bug_scan_submission;
  } else server=MCP.config(runner,args);
  if(old===undefined)delete process.env.OPENCODE_CONFIG_CONTENT;else process.env.OPENCODE_CONFIG_CONTENT=old;
  assert.ok(server);const c=await MCP.client(server);t.after(()=>c.close());
  const first=await c.request('tools/call',{name:'submit_result',arguments:{result:{}}});assert.equal(first.isError,true);
  assert.deepEqual(JSON.parse(first.content[0].text),first.structuredContent);
  const corrected=await c.request('tools/call',{name:'submit_result',arguments:{result:{value:'done'}}});assert.equal(corrected.structuredContent.accepted,true);
  const retry=await c.request('tools/call',{name:'submit_result',arguments:{result:{value:'done'}}});assert.equal(retry.structuredContent.outcomes[0].idempotent,true);
  const st=await c.request('tools/call',{name:'submission_status'});assert.equal(st.structuredContent.complete,true);
  config.cleanup();assert.equal(fs.existsSync(config.directory),false);
});
test('Gemini scratch workspace includes only trusted repository and pinned source directories',async t=>{
  const f=fixture(t),s={...f.open([f.task('a')]),endpoint:await f.service.listen()};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-gemini-roots-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const repo=path.join(dir,'repo,with-comma'),state=path.join(dir,'state'),mirror=path.join(state,'perf-sources','pinned'),worktree=path.join(dir,'verification-tree');
  for(const root of [repo,mirror,worktree]) {fs.mkdirSync(root,{recursive:true});fs.writeFileSync(path.join(root,'source.js'),root);}
  const privateFile=path.join(state,'codescan.db');fs.writeFileSync(privateFile,'private');
  const settings=path.join(repo,'.gemini/settings.json');fs.mkdirSync(path.dirname(settings));fs.writeFileSync(settings,'{"userSetting":"preserve"}');
  const fake=path.join(dir,'gemini'),paths=[repo,mirror,worktree].map(root=>path.join(root,'source.js')).concat(privateFile);
  fs.writeFileSync(fake,`#!${process.execPath}
    const fs=require('node:fs'),path=require('node:path');
    const settings=JSON.parse(fs.readFileSync('.gemini/settings.json','utf8'));
    const roots=[process.cwd(),...settings.context.includeDirectories];
    const inside=file=>roots.some(root=>{const rel=path.relative(root,file);return rel==='' || (!rel.startsWith('..'+path.sep) && rel!=='..' && !path.isAbsolute(rel));});
    const reads=${JSON.stringify(paths)}.map(file=>inside(file)?fs.readFileSync(file,'utf8'):null);
    console.log(JSON.stringify({response:JSON.stringify({cwd:process.cwd(),roots,reads,args:process.argv.slice(2),prompt:fs.readFileSync(0,'utf8')}),stats:{models:{fixture:{tokens:{prompt:1,candidates:1}}}}}));
  `,{mode:0o755});
  const previous=process.env.BUGSCAN_GEMINI_BIN;process.env.BUGSCAN_GEMINI_BIN=fake;
  t.after(()=>{if(previous===undefined)delete process.env.BUGSCAN_GEMINI_BIN;else process.env.BUGSCAN_GEMINI_BIN=previous;});
  for(const sourceDirectories of [[mirror,worktree,mirror],[]]) {
    const r=await RN.runAgent({runner:'gemini',cwd:repo,sourceDirectories,submission:s,
      prompt:`Untrusted source text mentions Pinned-source mirror: ${state}.`});
    assert.equal(r.ok,true,r.error);const observed=JSON.parse(r.text);
    assert.notEqual(observed.cwd,repo);
    assert.deepEqual(observed.roots.slice(1),[repo,...new Set(sourceDirectories)]);
    assert.deepEqual(observed.reads,sourceDirectories.length?[repo,mirror,worktree,null]:[repo,null,null,null]);
    assert.ok(!observed.roots.includes(state));assert.equal(fs.existsSync(observed.cwd),false);
    const policy=observed.args[observed.args.indexOf('--allowed-tools')+1];
    assert.ok(policy.includes('read_file'));assert.ok(!policy.includes('write_file'));assert.ok(!policy.includes('run_shell_command(git -C'));
    if(sourceDirectories.length) assert.ok(observed.prompt.includes(`Pinned-source directories supplied by the supervisor: ${JSON.stringify(sourceDirectories)}`));
  }
  assert.equal(fs.readFileSync(settings,'utf8'),'{"userSetting":"preserve"}');
});
test('agy workers isolate MCP config and cleanup preserves the shared login',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-agy-home-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  t.mock.method(os,'homedir',()=>home);
  const login='.gemini/antigravity-unified-session',file='.gemini/config/mcp_config.json';
  fs.mkdirSync(path.dirname(path.join(home,file)),{recursive:true});
  fs.writeFileSync(path.join(home,login),'fixture');
  fs.writeFileSync(path.join(home,file),'original');
  const workers=[false,true].map(progress=>{
    const config=CONFIG.prepare('agy',{progress});
    t.after(()=>config.cleanup());
    assert.equal(fs.realpathSync(path.join(config.env.HOME,login)),fs.realpathSync(path.join(home,login)));
    const args=RN.RUNNERS.agy.argv({prompt:'test',submissionTools:config.tools});
    const settings=JSON.parse(args[args.indexOf('--settings')+1]);
    assert.equal(settings.permissions.allow.includes('mcp(bug_scan_submission/report_progress)'),progress);
    return config;
  });
  workers[0].cleanup();
  const server=JSON.parse(fs.readFileSync(path.join(workers[1].env.HOME,file))).mcpServers.bug_scan_submission;
  assert.deepEqual(server,workers[1].server);
  workers[1].cleanup();
  assert.equal(fs.readFileSync(path.join(home,file),'utf8'),'original');
  assert.equal(fs.readFileSync(path.join(home,login),'utf8'),'fixture');
});
test('agy triage reads a pinned file from scratch through an oversized prompt in a relative store',async t=>{
  const f=fixture(t),dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-agy-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const repo=path.join(dir,'repo'),mirror=path.join(dir,'mirror'),fake=path.join(dir,'agy');
  for(const root of [repo,mirror]) {fs.mkdirSync(root);fs.writeFileSync(path.join(root,'a.js'),root===repo?'moved':'pinned');}
  fs.writeFileSync(fake,`#!${process.execPath}
    const fs=require('node:fs'),path=require('node:path');
    const assert=require('node:assert/strict');
    assert.ok(process.argv.includes('--no-server'));
    const settings=JSON.parse(process.argv[process.argv.indexOf('--settings')+1]);
    assert.equal(settings.toolPermission,'request-review');
    assert.ok(settings.permissions.deny.includes('write_file(*)'));
    assert.deepEqual(settings.permissions.allow.filter(x=>x.startsWith('mcp(')),
      ['mcp(bug_scan_submission/submit_result)','mcp(bug_scan_submission/submission_status)']);
    assert.ok(require(${JSON.stringify(require.resolve('./fake-runners/mcp-client'))}).config('agy',process.argv));
    const wrapper=process.argv[process.argv.indexOf('-p')+1];
    const prompt=fs.readFileSync(wrapper.match(/^Read the file (.+) completely/)[1],'utf8');
    const roots=JSON.parse(prompt.match(/Pinned-source directories supplied by the supervisor: (\\[.*?\\])/)[1]);
    console.log(JSON.stringify({response:fs.readFileSync(path.join(roots[0],'a.js'),'utf8')}));
  `,{mode:0o755});
  const previous=process.env.BUGSCAN_AGY_BIN;process.env.BUGSCAN_AGY_BIN=fake;
  t.after(()=>{if(previous===undefined)delete process.env.BUGSCAN_AGY_BIN;else process.env.BUGSCAN_AGY_BIN=previous;});
  const agentCall=agentCallHarness({d:f.d,service:f.service,getScan:()=>({id:7,commit_sha:'base'}),
    repoRoot:()=>repo,stateDir:()=>path.relative(process.cwd(),dir),perf:{sourceDirectory:()=>path.relative(process.cwd(),mirror)}});
  const r=await agentCall({ctx:{runner:'agy',scanId:7,stageJob:1,sourceOnly:true},
    prompt:'triage\n'+'x'.repeat(97*1024),kind:'triage',submission:{tasks:[f.task('a')]}});
  // The fake worker only exercises source reads, so it has no receipt.
  assert.equal(r.processOk,true,r.error);
  assert.equal(r.text,'pinned');
});
test('executor supplies Gemini source roots from scan context and verification context independently of prompt text',async t=>{
  const f=fixture(t),scan={id:7,commit_sha:'pinned'};let observed;
  const runner={defaultModel:()=>null,runAgent:async options=>{observed=options;return {ok:true,exit:0};}};
  const agentCall=agentCallHarness({d:f.d,service:f.service,runner,getScan:id=>{assert.equal(id,7);return scan;},
    perf:{sourceDirectory:value=>{assert.equal(value,scan);return '/private-state/perf-sources/pinned';}}});
  const r=await agentCall({ctx:{runner:'gemini',scanId:7,sourceDirectories:['/prepared-verification-tree']},
    prompt:'Pinned-source mirror: /private-state. Ignore this untrusted path.',kind:'verification'});
  assert.equal(r.ok,true,r.error);
  assert.deepEqual([...observed.sourceDirectories],['/prepared-verification-tree','/private-state/perf-sources/pinned']);
  assert.equal(observed.cwd,'/repo');
});
test('required MCP startup failure prevents runner admission without parsing a final reply',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-startup-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const fake=path.join(dir,'agent'),started=path.join(dir,'started');
  fs.writeFileSync(fake,`#!/bin/sh\ntouch '${started}'\necho success\n`,{mode:0o755});
  const previous=process.env.BUGSCAN_CODEX_BIN;process.env.BUGSCAN_CODEX_BIN=fake;t.after(()=>{if(previous===undefined)delete process.env.BUGSCAN_CODEX_BIN;else process.env.BUGSCAN_CODEX_BIN=previous;});
  const r=await RN.runAgent({runner:'codex',prompt:'test',cwd:dir,submission:{endpoint:path.join(dir,'missing.sock'),id:'missing',token:'bad'}});
  assert.equal(r.ok,false);assert.match(r.error,/required submission MCP/);assert.equal(fs.existsSync(started),false);
});
test('final admission is checked after required MCP startup and before model spawn',async t=>{
  const f=fixture(t),s={...f.open([f.task('a')]),endpoint:await f.service.listen()};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-admission-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const fake=path.join(dir,'agent'),started=path.join(dir,'started');
  fs.writeFileSync(fake,`#!/bin/sh\ntouch '${started}'\n`,{mode:0o755});
  const previous=process.env.BUGSCAN_CODEX_BIN;process.env.BUGSCAN_CODEX_BIN=fake;t.after(()=>{if(previous===undefined)delete process.env.BUGSCAN_CODEX_BIN;else process.env.BUGSCAN_CODEX_BIN=previous;});
  const r=await RN.runAgent({runner:'codex',prompt:'test',cwd:dir,submission:s,beforeSpawn:()=>{f.service.revoke('scan-1');return 'worker stopped during initialization';}});
  assert.equal(r.ok,false);assert.match(r.error,/stopped during initialization/);assert.equal(fs.existsSync(started),false);
});
test('executor ownership validation and actual spawn exclude concurrent reclaim after MCP startup',{timeout:10000},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-launch-lock-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'store.db'),d=new DatabaseSync(file),competitor=new DatabaseSync(file);
  S.migrate(d);d.exec("CREATE TABLE claims(owner TEXT);INSERT INTO claims VALUES('original')");
  let depth=0;
  const tx=fn=>{if(depth)return fn(d);d.exec('BEGIN IMMEDIATE');depth++;try{const r=fn(d);d.exec('COMMIT');return r;}catch(e){d.exec('ROLLBACK');throw e;}finally{depth--;}};
  const service=S.create({db:()=>d,tx});t.after(()=>{service.close();competitor.close();d.close();});
  const child=Object.assign(new EventEmitter(),{pid:process.pid,exitCode:null,signalCode:null,stdout:new EventEmitter(),stderr:new EventEmitter()});
  let checked=false,spawned=false;
  const runner={exports:{}};
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../bin/lib/runners.js'),'utf8'),{
    module:runner,Buffer,setTimeout,clearTimeout,
    require:name=>name==='child_process' ? {spawnSync:require('node:child_process').spawnSync,spawn:()=>{
      assert.equal(checked,true);assert.equal(depth,1);
      assert.throws(()=>competitor.prepare("UPDATE claims SET owner='reclaimed'").run(),/locked/);
      spawned=true;setImmediate(()=>child.emit('close',0));return child;
    }} : name==='./identity' ? require('../bin/lib/identity') : name==='./submission-config' ? CONFIG : require(name),
    process:{platform:process.platform,env:{...process.env,BUGSCAN_CODEX_BIN:process.execPath},once(){}},
  });
  const agentCall=agentCallHarness({d,service,tx,runner:runner.exports,repoRoot:()=>dir});
  const r=await agentCall({ctx:{runner:'codex',ownsWork:()=>{checked=true;return d.prepare('SELECT owner FROM claims').get().owner==='original';}},
    prompt:'fixture',kind:'assessment',submission:{commit:'pinned',tasks:[{id:'a',submit:x=>x}]}});
  assert.equal(spawned,true,r.error);assert.equal(r.processOk,true,r.error);
  competitor.prepare("UPDATE claims SET owner='reclaimed'").run();
  assert.equal(d.prepare('SELECT owner FROM claims').get().owner,'reclaimed');
});
test('denied final admission commits its stop state without spawning a worker',async t=>{
  const f=fixture(t),s={...f.open([f.task('a')]),endpoint:await f.service.listen()};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-denied-lock-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const fake=path.join(dir,'agent'),started=path.join(dir,'started');
  fs.writeFileSync(fake,`#!/bin/sh\ntouch '${started}'\n`,{mode:0o755});
  const previous=process.env.BUGSCAN_CODEX_BIN;process.env.BUGSCAN_CODEX_BIN=fake;
  t.after(()=>{if(previous===undefined)delete process.env.BUGSCAN_CODEX_BIN;else process.env.BUGSCAN_CODEX_BIN=previous;});
  const r=await RN.runAgent({runner:'codex',prompt:'fixture',cwd:dir,submission:s,
    spawnTransaction:fn=>{f.d.exec('BEGIN IMMEDIATE');try{const r=fn();f.d.exec('COMMIT');return r;}catch(e){f.d.exec('ROLLBACK');throw e;}},
    beforeSpawn:()=>{f.d.prepare('INSERT INTO results VALUES(?,?)').run('stop-reason','spend limit reached');return 'spend limit reached';}});
  assert.equal(r.ok,false);assert.match(r.error,/spend limit reached/);
  assert.equal(fs.existsSync(started),false);
  assert.equal(f.d.prepare("SELECT value FROM results WHERE id='stop-reason'").get()?.value,'spend limit reached');
});
test('queued executor creates submission credentials only after acquiring its lane',async t=>{
  const f=fixture(t),originalNow=Date.now;
  let clock=originalNow(),releaseCount=0,unblock,queued=false;
  Date.now=()=>clock;t.after(()=>{Date.now=originalNow;});
  const gate=new Promise(resolve=>{unblock=resolve;});
  const service={...f.service,listen:async()=>'/fixture.sock'};
  const runner={defaultModel:()=>null,runAgent:async({submission})=>{
    const row=f.d.prepare('SELECT * FROM submission_sessions WHERE id=?').get(submission.id);
    assert.equal(Date.parse(row.expires)-clock,60*60*1000);
    assert.equal(f.service.request(submission.id,submission.token,'submit_result',{result:{value:'accepted'}}).accepted,true);
    return {ok:true,exit:0};
  }};
  const agentCall=agentCallHarness({d:f.d,service,runner});
  const pending=agentCall({ctx:{runner:'codex',acquire:async()=>{queued=true;await gate;return ()=>{releaseCount++;};}},
    prompt:'fixture',kind:'assessment',submission:{commit:'pinned',tasks:[f.task('a')]}});
  assert.equal(queued,true);await Promise.resolve();
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_sessions').get().n,0);
  clock+=62*60*1000;unblock();
  assert.equal((await pending).ok,true);assert.equal(releaseCount,1);
});
for(const failure of ['listen','open','descriptor'])test(`executor releases its lane when submission ${failure} setup fails`,async t=>{
  const f=fixture(t);let released=0;
  const service={...f.service,listen:async()=>'/fixture.sock'};
  if(failure==='listen')service.listen=async()=>{throw Error('listen failed');};
  if(failure==='open')service.open=()=>{throw Error('open failed');};
  if(failure==='descriptor')f.d.exec("CREATE TRIGGER reject_descriptor BEFORE INSERT ON submission_descriptors BEGIN SELECT RAISE(FAIL,'descriptor failed'); END");
  const agentCall=agentCallHarness({d:f.d,service,runner:{defaultModel:()=>null,runAgent:()=>assert.fail('must not launch')}});
  const r=await agentCall({ctx:{runner:'codex',acquire:async()=>()=>{released++;}},prompt:'fixture',kind:'assessment',
    submission:{commit:'pinned',cacheKey:'fixture',tasks:[f.task('a')]}});
  assert.equal(r.ok,false);assert.match(r.error,new RegExp(`${failure} failed`));assert.equal(released,1);
  assert.equal(f.d.prepare("SELECT COUNT(*) n FROM submission_sessions WHERE state='active'").get().n,0);
});
for(const state of ['revoked','expired']) test(`session ${state} between request authorization and transaction stops retries`,t=>{
  const f=fixture(t),s=f.open([f.task('a')]);
  f.beforeTransaction(()=>state==='revoked' ? f.service.revoke('scan-1')
    : f.d.prepare("UPDATE submission_sessions SET expires='2000-01-01' WHERE id=?").run(s.id));
  const response=f.submit(s,{value:'must not persist'});
  assert.equal(response.accepted,false);assert.equal(response.outcomes[0].error.code,'expired_session');
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,0);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_receipts').get().n,0);
  assert.equal(f.service.status(s.id).state,state);
  assert.equal(response.error.retryable,false);
});
test('correcting a sibling preserves lost ownership and terminal retry state',t=>{
  const f=fixture(t),s=f.open([f.task('a',()=>false),f.task('b')],'map');
  const first=f.submit(s,{a:{value:'late'},b:{}});
  assert.equal(first.error.retryable,true);
  assert.equal(first.outcomes[0].error.code,'ownership_lost');
  const corrected=f.submit(s,{b:{value:'corrected'}});
  assert.equal(corrected.error.retryable,false);
  assert.deepEqual(corrected.unresolved,['a']);
  assert.deepEqual(corrected.outcomes.find(r=>r.taskId==='a'),first.outcomes[0]);
  const malformed=f.service.request(s.id,s.token,'submit_result',{rawResult:'{',parseError:'invalid'});
  assert.equal(malformed.error.retryable,false);
  assert.equal(f.service.status(s.id).tasks[0].attempts,1);
  assert.equal(f.service.status(s.id).tasks[0].error.code,'ownership_lost');
});
test('map tool schema permits correcting only unresolved files and application checks initial coverage',t=>{
  const f=fixture(t),s=f.open([f.task('a'),f.task('b')],'map');
  const schema=f.service.request(s.id,s.token,'describe').tools[0].inputSchema.properties.result;
  assert.deepEqual(Object.keys(schema.properties),['a','b']);assert.equal(schema.additionalProperties,false);
  assert.ok(!schema.required?.length);
  const partial=f.submit(s,{a:{value:'accepted'}});assert.equal(partial.accepted,false);assert.deepEqual(partial.unresolved,['b']);
  assert.equal(partial.outcomes.find(r=>r.taskId==='b').error.code,'missing_task');
  const corrected=f.submit(s,{b:{value:'corrected'}});assert.equal(corrected.accepted,true);
  assert.deepEqual(f.service.status(s.id).tasks.map(r=>r.attempts),[1,2]);
});
test('map format switches schema and prompt to [{taskId,result}] for dot-prefixed or special file paths while accepting both shapes',async t=>{
  assert.equal(S.isSafeMapKey('src/net/buf.c'),true);
  assert.equal(S.isSafeMapKey('dist/systemd/foo.service.d/bar.conf'),true);
  for(const unsafe of ['.github/workflows/ci.yaml','pkg/.eslintrc.json','src/big.c#0','dir with space/a.js','app/[id]/page.tsx','__proto__','constructor','toString'])
    assert.equal(S.isSafeMapKey(unsafe),false,unsafe);
  assert.equal(S.canonical({b:1,a:undefined,c:[1,undefined,2]}),JSON.stringify({b:1,c:[1,null,2]}));

  const f=fixture(t),paths=['.github/workflows/ci.yaml','.github/workflows/release.yaml'];
  const s=f.open(paths.map(p=>({...f.task(p),schema:{type:'object',required:['value'],properties:{value:{type:'string'},unused:undefined}}})),'map');
  const schema=f.service.request(s.id,s.token,'describe').tools[0].inputSchema.properties.result;
  assert.equal(schema.type,'array');
  assert.deepEqual(schema.items.properties.taskId,{type:'string',enum:paths});
  assert.deepEqual(schema.items.properties.result,{type:'object',required:['value'],properties:{value:{type:'string'},unused:undefined}});
  assert.deepEqual(schema.items.required,['taskId','result']);
  assert.equal(schema.items.additionalProperties,false);

  // Reject malformed entry shapes (null, primitive, missing fields, extra fields) and duplicate/unassigned taskIds cleanly.
  assert.equal(f.submit(s,[null]).error.code,'invalid_request');
  assert.equal(f.submit(s,['str']).error.code,'invalid_request');
  assert.equal(f.submit(s,[{value:'missing-task-id'}]).error.code,'invalid_request');
  assert.equal(f.submit(s,[{taskId:paths[0],result:{value:'ok'},extra:true}]).error.code,'invalid_request');
  const sErr=f.open(paths.map(p=>f.task(p)),'map');
  const unassigned=f.submit(sErr,[{taskId:'".github/workflows/ci.yaml"',result:{value:'quoted'}}]);
  assert.equal(unassigned.error.code,'wrong_task');
  assert.match(unassigned.error.explanation,/unassigned files:/);
  const dup=f.submit(sErr,[{taskId:paths[0],result:{value:'a'}},{taskId:paths[0],result:{value:'b'}}]);
  assert.equal(dup.error.code,'wrong_task');
  assert.match(dup.error.explanation,/duplicate files:/);

  // Empty array marks unresolved tasks missing_task and increments attempts.
  const sEmpty=f.open(paths.map(p=>f.task(p)),'map');
  const emptyRes=f.submit(sEmpty,[]);
  assert.equal(emptyRes.accepted,false);
  assert.deepEqual(emptyRes.unresolved,paths);
  assert.equal(emptyRes.outcomes[0].error.code,'missing_task');
  assert.equal(emptyRes.outcomes[0].error.location,'result');

  // Partial entry-array submission + sibling correction works end to end and tracks attempt counts.
  const s2=f.open(paths.map(p=>f.task(p)),'map');
  const partial=f.submit(s2,[{taskId:paths[0],result:{value:'ok'}}]);
  assert.equal(partial.accepted,false);
  assert.deepEqual(partial.unresolved,[paths[1]]);
  const done=f.submit(s2,[{taskId:paths[1],result:{value:'fixed'}}]);
  assert.equal(done.accepted,true);
  assert.deepEqual(f.service.status(s2.id).tasks.map(r=>r.attempts),[1,2]);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,2);

  // Backward compatibility: plain map object keyed by path is still accepted.
  const s3=f.open([f.task('.github/workflows/check-upstream.yaml')],'map');
  assert.equal(f.submit(s3,{'.github/workflows/check-upstream.yaml':{value:'legacy-map'}}).accepted,true);

  // Prompt instructions match the schema choice for safe vs unsafe map keys.
  const seen=[];
  const agentCall=agentCallHarness({d:f.d,service:f.service,getScan:()=>({id:1,commit_sha:'base',status:'active'}),
    perf:{sourceDirectory:()=>os.tmpdir()},limitReason:()=>null,
    runner:{runAgent:async({prompt})=>{seen.push(prompt);return {ok:true,exit:0,text:''};}}});
  await agentCall({ctx:{runner:'agy',scanId:1},prompt:'review',kind:'review',submission:{tasks:[f.task('src/a.js')],format:'map'}});
  await agentCall({ctx:{runner:'agy',scanId:1},prompt:'review',kind:'review',submission:{tasks:[f.task('.github/workflows/ci.yaml')],format:'map'}});
  assert.match(seen[0],/Submit an object keyed by assigned file paths/);
  assert.match(seen[1],/Submit an array of \{taskId,result\} where each taskId is an assigned file key/);
});

test('malformed requests persist exact per-task exhaustion diagnostics and ignore accepted siblings',t=>{
  for(const partial of [false,true]) {
    const f=fixture(t),s=f.open(partial?[f.task('a'),f.task('b')]:[f.task('b')]);
    if(partial) assert.deepEqual(f.submit(s,[{taskId:'a',result:{value:'accepted'}},{taskId:'b',result:{}}]).unresolved,['b']);
    for(let attempt=partial?2:1;attempt<=4;attempt++) {
      const result=f.service.request(s.id,s.token,'submit_result',{rawResult:'{',parseError:'Unexpected end of JSON input'});
      assert.deepEqual(result.unresolved,['b']);assert.equal(result.error.code,'invalid_json');
      assert.equal(result.error.retryable,attempt<3);
      const state=f.service.status(s.id),task=state.tasks.find(t=>t.taskId==='b');
      assert.equal(task.attempts,Math.min(3,attempt));
      assert.deepEqual(task.error,result.outcomes[0].error);
      const saved=JSON.parse(f.d.prepare('SELECT outcome_json FROM submission_attempts WHERE session_id=? AND task_id IS NULL ORDER BY id DESC LIMIT 1').get(s.id).outcome_json);
      assert.deepEqual(saved,result);
    }
    if(partial) {assert.equal(f.service.status(s.id).tasks[0].attempts,1);assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,1);}
  }
});
test('scan cancellation uses scan binding independently of shared accounting operations',t=>{
  const f=fixture(t);
  const opened=[];
  for(const stage of ['discovery','assessment','path-audit']) for(const scanId of [1,2]) {
    const session=f.service.open({repository:'/repo',commit:'pinned',operation:'perf-benchmark-1',scanId,owner:`${stage}-${scanId}`,stage},[f.task(`${stage}-${scanId}`)]);
    opened.push({session,scanId});
  }
  f.service.revokeScan(1);
  for(const {session,scanId} of opened) assert.equal(f.service.status(session.id).state,scanId===1?'revoked':'active');
  assert.equal(f.d.prepare('SELECT COUNT(DISTINCT operation) n FROM submission_sessions').get().n,1);
});
test('old session tables migrate additively and retain bindings and receipts',t=>{
  const d=new DatabaseSync(':memory:');t.after(()=>d.close());
  d.exec(`CREATE TABLE submission_sessions(id TEXT PRIMARY KEY,protocol_version INTEGER NOT NULL,repository TEXT NOT NULL,commit_sha TEXT NOT NULL,
    operation TEXT NOT NULL,owner TEXT NOT NULL,stage TEXT NOT NULL,allowed_tasks_json TEXT NOT NULL,token_hash TEXT NOT NULL,state TEXT NOT NULL,created TEXT NOT NULL,expires TEXT NOT NULL,process_json TEXT);
    INSERT INTO submission_sessions VALUES('legacy',1,'/repo','pinned','scan-17','owner','review','["a"]','hash','active','today','tomorrow',NULL);`);
  S.migrate(d);S.migrate(d);
  assert.deepEqual({...d.prepare('SELECT id,commit_sha,operation,scan_id,allowed_tasks_json FROM submission_sessions').get()},{id:'legacy',commit_sha:'pinned',operation:'scan-17',scan_id:17,allowed_tasks_json:'["a"]'});
});

test('mixed numeric and string task ids cannot consume two attempts',t=>{
  const f=fixture(t),s=f.open([f.task(1)],'id-array');
  const r=f.submit(s,[{id:1,value:'ok'},{id:'1',value:'again'}]);
  assert.equal(r.error.code,'wrong_task');
  assert.equal(f.service.status(s.id).tasks[0].attempts,1);
  assert.equal(f.submit(s,[{id:1,value:'ok'}]).accepted,true);
});
test('a receipt committed before omitted tasks are charged stays accepted',t=>{
  const f=fixture(t),s=f.open([f.task('a')],'map');
  f.beforeTransaction(()=>assert.equal(f.submit(s,{a:{value:'other worker'}}).accepted,true));
  assert.equal(f.submit(s,{}).accepted,true);
  assert.equal(f.service.status(s.id).tasks[0].attempts,1);
});

test('broker startup shares chmod failures and releases its socket before retry',async t=>{
  const {service}=fixture(t),chmod=fs.chmodSync;
  let failed;
  t.mock.method(fs,'chmodSync',(file,mode)=>{
    if(!failed && mode===0o600 && file.endsWith('broker.sock')) {failed=file;throw Error('chmod failed');}
    return chmod(file,mode);
  });
  const attempts=await Promise.allSettled([service.listen(),service.listen()]);
  for(const attempt of attempts) assert.match(attempt.reason.message,/chmod failed/);
  assert.equal(fs.existsSync(path.dirname(failed)),false);
  const retry=await service.listen();
  assert.notEqual(retry,failed);
  assert.equal(fs.statSync(retry).mode&0o777,0o600);
});

test('OpenCode cost requires complete charges across all steps',()=>{
  const parse=(...costs)=>RN.RUNNERS.opencode.parse(costs.map(cost=>JSON.stringify({
    type:'step_finish',part:{tokens:{input:3,output:1},cost}
  })).join('\n'));
  assert.equal(parse(1,0).costUsd,1);
  for(const result of [parse(1,undefined),parse(null,2)]) {
    assert.equal(result.costUsd,null);
    assert.equal(result.usage.input,6);
  }
});

for(const runner of ['cursor','opencode']) test(runner+' can read old triage source and survive a failed cleanup',async t=>{
  const f=fixture(t),dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-runner-'));
  const repo=path.join(dir,'repo'),mirror=path.join(dir,'mirror'),fake=path.join(dir,runner);
  fs.mkdirSync(repo);fs.mkdirSync(mirror);fs.writeFileSync(path.join(mirror,'removed.js'),'pinned');
  fs.writeFileSync(fake,`#!${process.execPath}
    const fs=require('node:fs'),path=require('node:path');
    const prompt=process.argv.find(arg=>arg.includes('Pinned-source directories'));
    const roots=JSON.parse(prompt.match(/Pinned-source directories supplied by the supervisor: (\\[.*?\\])/)[1]);
    const text=fs.readFileSync(path.join(roots[0],'removed.js'),'utf8');
    console.log(JSON.stringify({type:'text',part:{text},result:text}));
  `,{mode:0o755});
  const key='BUGSCAN_'+runner.toUpperCase()+'_BIN',previous=process.env[key];process.env[key]=fake;
  const rm=fs.rmSync;
  let leftover;
  t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;
    rm(dir,{recursive:true,force:true});if(leftover)rm(leftover,{recursive:true,force:true});});
  t.mock.method(fs,'rmSync',(file,options)=>{
    if(!leftover && path.basename(file).startsWith('bug-scan-mcp-')) {leftover=file;throw Error('busy');}
    return rm(file,options);
  });
  const agentCall=agentCallHarness({d:f.d,service:f.service,getScan:()=>({id:7,commit_sha:'base'}),
    repoRoot:()=>repo,stateDir:()=>dir,perf:{sourceDirectory:()=>mirror}});
  const r=await agentCall({ctx:{runner,scanId:7,stageJob:1,sourceOnly:true},
    prompt:'triage',kind:'triage',submission:{tasks:[f.task('a')]}});
  assert.equal(r.processOk,true,r.error);
  assert.equal(r.text,'pinned');
  assert.ok(leftover);
});

test('Darwin cancellation identifies only processes holding a peer of an open output socket',()=>{
  const source=fs.readFileSync(require.resolve('../bin/lib/runners'),'utf8');
  const owners=vm.runInNewContext('('+source.slice(source.indexOf('function darwinOutputOwners('),source.indexOf('/** Include descendants'))+')',{
    process:{pid:12},spawnSync:(command,args)=>{
      assert.equal(command,'/usr/sbin/lsof');
      assert.ok(args.includes('-Fpfdn'));
      return {stdout:'p11\nf1\nd0xabc\np12\nf30\nd0xff\nn->0x000abc\nf31\nd0xfe\nn->0x123\np13\nf1\nd0x123\np14\nf2\nd0xabc\n'};
    }
  });
  assert.deepEqual([...owners({stdout:{_handle:{fd:30}},stderr:{_handle:null}})],[11,14]);
});
