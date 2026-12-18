'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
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
  assert.equal(f.submit(s,{value:'bad'}).outcomes[0].error.code,'ownership_lost');
  assert.equal(f.service.request(s.id,'wrong','submission_status').error.code,'unauthorized');
  f.service.revoke('scan-1');assert.equal(f.submit(s,{value:'bad'}).error.code,'expired_session');
  const expired=f.open([f.task('b')]);f.d.prepare("UPDATE submission_sessions SET expires='2000-01-01' WHERE id=?").run(expired.id);
  assert.equal(f.submit(expired,{value:'bad'}).error.code,'expired_session');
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
  if(['gemini','agy','cursor'].includes(runner)) {
    const rel={gemini:'.gemini/settings.json',agy:'.agents/mcp_config.json',cursor:'.cursor/mcp.json'}[runner];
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
test('revocation between request authorization and the result transaction prevents persistence',t=>{
  const f=fixture(t),s=f.open([f.task('a')]);
  f.beforeTransaction(()=>f.service.revoke('scan-1'));
  const response=f.submit(s,{value:'must not persist'});
  assert.equal(response.accepted,false);assert.equal(response.outcomes[0].error.code,'expired_session');
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n,0);
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_receipts').get().n,0);
  assert.equal(f.service.status(s.id).state,'revoked');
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
