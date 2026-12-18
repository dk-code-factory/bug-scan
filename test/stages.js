'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const RN = require('../bin/lib/runners');
const P = require('../bin/lib/performance');
const CLI = path.resolve(__dirname, '../bin/bug-scan.js');
const source = 'function request(items) { return items.map(cost); }\nfunction cost(value) { return JSON.parse(JSON.stringify(value)); }\n';
const candidate = { line: 2, severity: 'high', type: 'performance', category: 'serialization', title: 'Serialization round trip per item', detail: 'per request', provisional: ['skip serialization'] };
const fake = require('./fake-runners/performance');
const plan = () => JSON.parse(fake('PERFORMANCE DISCOVERY'));
const assessment = () => RN.extractJson(fake('PERFORMANCE ASSESSMENT'));
const read = (p) => { assert.equal(p, 'src/a.js'); return source.trimEnd().split('\n'); };
const clone = (o) => JSON.parse(JSON.stringify(o));
async function waitFor(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const workerBarrier = (f, parties) => ({ FAKE_WORKER_BARRIER: path.join(f.dir, 'worker-barrier'), FAKE_WORKER_PARTIES: JSON.stringify(parties) });

function fixture(t, runner = 'codex') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-perf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), store = path.join(dir, 'store'), bin = path.join(dir, 'agent');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/a.js'), source);
  fs.writeFileSync(path.join(repo, 'src/b.js'), 'function background() { return 1; }\n');
  fs.writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${path.resolve(__dirname, 'fake-runners/fake-agent.js')}' '${runner}' "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(dir, 'config'), BUGSCAN_HOME: store, BUGSCAN_RUNNER: runner, BUGSCAN_DETECT: 'env', [`BUGSCAN_${runner.toUpperCase()}_BIN`]: bin,
    NODE_NO_WARNINGS: '1', CODEX_HOME: path.join(dir, 'codex'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude') };
  for (const k of Object.keys(env)) if (k.startsWith('CODESCAN_') || k.startsWith('FAKE_')) delete env[k];
  for (const k of ['CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED']) delete env[k];
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); }; commit();
  const cmd = (args, input, extra = {}) => RN.spawnSyncIn(process.execPath, [CLI, ...args.map(String),...((args[0]==='scan' && args.includes('perf') || args[0]==='perf' && args[1]==='scan') && !args.includes('--hot-paths') ? ['--hot-paths','all'] : [])], { cwd: repo, env: { ...env, ...extra }, input: input == null ? '' : JSON.stringify(input), encoding: 'utf8', maxBuffer: 8 << 20 });
  const run = (args, input, extra) => { const r = cmd(args, input, extra); assert.equal(r.status, 0, r.stderr || r.stdout); return r.stdout; };
  const sql = (q, ...args) => { const d = new DatabaseSync(path.join(store, 'codescan.db')); try { d.exec('PRAGMA busy_timeout=5000'); return d.prepare(q).all(...args); } finally { d.close(); } };
  const exec = (q) => { const d = new DatabaseSync(path.join(store, 'codescan.db')); try { d.exec(q); } finally { d.close(); } };
  const profile = (name = 'perf', strategy = 'bidirectional', extra = []) => run(['profile', 'register', name, '--prompt', 'performance', '--model', runner === 'claude' ? 'opus' : `${runner}:m1`, '--chunk-kb', '40', '--strategy', strategy, ...extra]);
  const start = (name = 'perf', extra = []) => Number(run(['perf', 'scan', '--profile', name, '--prepare', '--hot-paths','all', ...extra]).match(/(?:starting|resuming) performance scan (\d+)/)[1]);
  const apply = (id, p = plan()) => run(['perf', 'discovery-submit', id], p);
  const claim = (id, owner = 'reviewer') => Number(run(['claim', id, '--inline', '--reply', '--owner', owner]).match(/^CHUNK (\d+)/m)?.[1]);
  const submit = (id, chunk, findings = [candidate], owner = 'reviewer') => run(['submit', id, chunk, '--owner', owner], { 'src/a.js': findings });
  return { dir, repo, env, run, cmd, sql, exec, git, commit, profile, start, apply, claim, submit };
}


const api = (f,args,input,env) => JSON.parse(f.run([...args,'--json'],input,env));
function ready(t) { const f=fixture(t); f.profile(); const s=api(f,['scan','--type','perf','--profile','perf']); return {f,id:s.scanId}; }
test('scan stops at candidates; next advances one stage and end completes selected remainder', t => {
  const {f,id}=ready(t);
  assert.deepEqual(f.sql('SELECT kind FROM agent_runs').map(r=>r.kind),['discovery','review']);
  let rows=api(f,['findings','list','--scan',id]).results; const finding=rows[0].id;
  assert.equal(rows[0].stages.review.status,'not_requested');
  let r=api(f,['advance','--scan',id,'--ids',finding]);
  assert.equal(r.jobs[0].status,'completed'); assert.equal(r.jobs[0].results.length,1);
  assert.equal(api(f,['findings','show',finding,'--scan',id]).results[0].stages.next,'alternatives');
  r=api(f,['advance','--scan',id,'--ids',finding,'--to','end']);
  assert.equal(r.jobs[0].results[0].stage,'alternatives');
  assert.equal(r.jobs[0].results[0].result.preferred,'copy');
  assert.equal(api(f,['findings','show',finding,'--scan',id]).results[0].stages.next,null);
});
test('end explicitly runs review then alternatives; rejected and inconclusive stop', t => {
  for (const env of [{},{FAKE_PERF_REJECT:'1'},{FAKE_PERF_INCONCLUSIVE:'1'}]) {
    const {f,id}=ready(t);
    const r=api(f,['advance','--scan',id,'--all-ready','--to','end'],null,env).jobs[0];
    assert.equal(r.status,'completed'); assert.equal(r.results.length,Object.keys(env).length?1:2);
    assert.equal(r.counts.blocked,env.FAKE_PERF_INCONCLUSIVE?1:0);
  }
});
test('selection, preview, immutable re-review history and revision binding', t => {
  const {f,id}=ready(t);
  assert.equal(JSON.parse(f.cmd(['advance','--scan',id,'--json']).stdout).error.code,'selection_required');
  assert.equal(JSON.parse(f.cmd(['advance','--scan',id,'--ids',999,'--json']).stdout).error.code,'invalid_selection');
  const p=api(f,['advance','--scan',id,'--all-ready','--to','end','--dry-run']);
  assert.equal(p.estimates.length,2); assert.equal(f.sql('SELECT COUNT(*) n FROM stage_jobs')[0].n,0);
  let r=api(f,['advance','--scan',id,'--all-ready','--to','end']).jobs[0]; const selected=r.selection[0].findingId;
  const before=api(f,['findings','show',selected,'--scan',id]).results[0];
  fs.writeFileSync(path.join(f.repo,'src/a.js'),'changed checkout'); f.commit();
  r=api(f,['advance','--scan',id,'--ids',selected,'--rerun']).jobs[0];
  assert.equal(r.results[0].stage,'review');
  const after=api(f,['findings','show',selected,'--scan',id]).results[0];
  assert.equal(after.stages.alternatives.status,'not_requested'); assert.equal(after.history.length,3);
  assert.equal(after.commit_sha,before.commit_sha); assert.notEqual(after.commit_sha,f.git('rev-parse','HEAD'));
});
test('jobs freeze selection and end target; approvals are per stage and survive resume', t => {
  const {f,id}=ready(t);
  let r=api(f,['advance','--scan',id,'--all-ready','--to','end','--prepare','--approval-threshold-usd','0']).jobs[0];
  const ref=r.jobId;
  r=api(f,['resume','--job',ref]).jobs[0]; assert.equal(r.status,'awaiting_approval'); assert.equal(r.results[0].status,'queued');
  api(f,['cost','approve',ref]);
  r=api(f,['resume','--job',ref]).jobs[0]; assert.equal(r.status,'awaiting_approval'); assert.equal(r.results.length,2);
  assert.equal(r.results[0].status,'completed'); assert.equal(r.results[1].status,'queued');
  api(f,['cost','approve',ref,'alternatives']);
  r=api(f,['resume','--job',ref]).jobs[0]; assert.equal(r.status,'completed'); assert.equal(r.target,'end');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE cost_operation=?",ref)[0].n,2);
});
test('native claims require ownership and validated pinned evidence; duplicate jobs reuse work', t => {
  const {f,id}=ready(t);
  const a=api(f,['advance','--scan',id,'--all-ready','--prepare']).jobs[0];
  const b=api(f,['advance','--scan',id,'--all-ready','--prepare']).jobs[0];
  assert.equal(a.results[0].taskId,b.results[0].taskId);
  const claim=api(f,['job','claim',a.jobId,'--owner','native']).task;
  assert.equal(api(f,['job','claim',b.jobId,'--owner','other']).task,null);
  const review={context:assessment().context,confirmation:'confirmed',rationale:'source checked',evidence:[{path:'src/a.js',line:2,quote:'JSON.parse(JSON.stringify(value))'}],impact:'high',impact_description:'per item'};
  let bad=f.cmd(['job','submit',a.jobId,claim.taskId,'--owner','other','--json'],review); assert.equal(JSON.parse(bad.stdout).error.code,'ownership_lost');
  bad=f.cmd(['job','submit',a.jobId,claim.taskId,'--owner','native','--json'],{...review,evidence:[{path:'src/a.js',line:2,quote:'invented'}]}); assert.equal(JSON.parse(bad.stdout).error.code,'invalid_evidence');
  api(f,['job','submit',a.jobId,claim.taskId,'--owner','native'],review);
  assert.equal(api(f,['status','--job',b.jobId]).jobs[0].status,'completed');
});
test('untracked measurement evidence retains its stage API error code', t => {
  const {f,id}=ready(t);
  api(f,['advance','--scan',id,'--all-ready']);
  const job=api(f,['advance','--scan',id,'--all-ready','--to','end','--prepare']).jobs[0];
  const claim=api(f,['job','claim',job.jobId,'--owner','native']).task;
  assert.equal(claim.stage,'alternatives');
  const {alternatives,preferred,selection_rationale,measurement,current}=assessment();
  Object.assign(alternatives[0].benefit,{evidence:'measured',artifact:{path:'src/untracked.txt',line:1,quote:'a measurement'}});
  const result=f.cmd(['job','submit',job.jobId,claim.taskId,'--owner','native','--json'],{alternatives,preferred,selection_rationale,measurement,current});
  const {error}=JSON.parse(result.stdout);
  assert.equal(error.code,'invalid_evidence');
  assert.match(error.message,/alternatives\[0\].benefit.artifact: source not tracked/);
});
function candidates(t, type='perf', runner='codex') {
  const f=fixture(t,runner);
  f.run(['profile','register','chosen','--type',type,'--stage','scan','--prompt',type==='perf'?'performance':'default','--model',runner==='claude'?'opus':`${runner}:m1`,'--no-plan']);
  const id=api(f,['scan','--type',type,'--profile','chosen','--prepare']).scanId;
  if (type==='perf') f.apply(id);
  const c=f.claim(id);
  const rows=Array.from({length:3},(_,i)=>({...candidate,title:['Serialization round trip per item','Repeated work while copying the request','Buffer ownership validation is missing'][i],category:`separate-${i}`,type:type==='perf'?'performance':'logic'}));
  f.run(['submit',id,c,'--owner','reviewer'],type==='perf'?{'src/a.js':rows}:{'src/a.js':rows,'src/b.js':[]});
  const ids=f.sql('SELECT finding_id FROM seen WHERE scan_id=? ORDER BY finding_id',id).map(r=>r.finding_id);
  assert.equal(ids.length,3); return {f,id,ids};
}
test('bug triage groups selected findings and never runs on scan completion', t=>{
  const {f,id,ids}=candidates(t,'bugs');
  assert.equal(f.sql('SELECT COUNT(*) n FROM stage_jobs')[0].n,0);
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--to','end','--group-size','2']).jobs[0];
  assert.equal(j.status,'completed'); assert.equal(j.counts.completed,3);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='triage'")[0].n,2);
  assert.ok(api(f,['findings','list','--scan',id,'--triage','confirmed']).results.every(r=>r.stages.triage.result.verdict==='real'));
  assert.equal(api(f,['findings','list','--scan',id,'--ready-for','triage']).count,0);
});
test('malformed grouped submissions retain validation diagnostics for recovery', t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const prepared=api(f,['advance','--scan',id,'--ids',ids.join(','),'--prepare']).jobs[0];
  const claimed=api(f,['job','claim',prepared.jobId,'--owner','prepare-reply','--group']).task;
  const raw=fake(claimed.prompt).replace('source checked','unescaped "word"');
  const replyFile=path.join(f.dir,'malformed.json');fs.writeFileSync(replyFile,raw);
  api(f,['job','release',prepared.jobId,'--owner','prepare-reply','--error','prepare reply']);
  const failed=api(f,['resume','--job',prepared.jobId],null,{FAKE_TRIAGE_REPLY:replyFile}).jobs[0];
  assert.equal(failed.status,'failed');assert.equal(failed.counts.failed,3);
  for (const task of failed.results) {
    assert.match(task.error,/group result must be \[\{taskId,result\}\]|invalid_request/);
  }
  assert.equal(f.sql("SELECT COUNT(*) n FROM submission_attempts a JOIN submission_sessions s ON s.id=a.session_id WHERE s.stage='triage' AND a.task_id IS NULL AND json_extract(a.outcome_json,'$.accepted')=0")[0].n,3);
  const rejected=f.sql("SELECT a.task_id,COUNT(*) n FROM submission_attempts a JOIN submission_sessions s ON s.id=a.session_id WHERE s.stage='triage' AND a.task_id IS NOT NULL AND json_extract(a.outcome_json,'$.accepted')=0 GROUP BY a.task_id");
  assert.equal(rejected.length,3);assert.ok(rejected.every(r=>r.n===3));
  const recovered=api(f,['resume','--job',prepared.jobId]).jobs[0];
  assert.equal(recovered.status,'completed');assert.equal(recovered.counts.completed,3);
  assert.ok(recovered.results.every(r=>r.result.note==='source checked'));
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='triage'")[0].n,2);
});
test('triage prompt lists accepted types and explains inclusive pinned evidence ranges', t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.slice(0,2).join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','native','--group']).task;
  assert.match(c.prompt,/type is crash\|memory-safety\|leak\|concurrency\|data-integrity\|logic\|error-handling\|integer\|validation\|security\|dos\|other;/);
  assert.match(c.prompt,/line and end_line are 1-based inclusive bounds; omitted end_line defaults to line/);
  assert.match(c.prompt,/Copy quote exactly from those pinned source lines, joined with newline characters, without an extra trailing newline/);
  const result={verdict:'real',severity:'high',type:'memory-safety',fix_loc:2,note:'checked',evidence:[{path:'src/a.js',line:1,end_line:2,quote:source.trimEnd()}],issue_search:{},issues:[]};
  const bad=f.cmd(['job','submit',j.jobId,c.tasks[0].taskId,'--owner','native','--json'],{...result,type:'use-after-free'});
  assert.equal(JSON.parse(bad.stdout).error.code,'invalid_result');
  api(f,['job','submit',j.jobId,c.tasks[0].taskId,'--owner','native'],result);
  api(f,['job','submit',j.jobId,c.tasks[1].taskId,'--owner','native'],{...result,evidence:[{path:'src/a.js',line:2,quote:source.trimEnd().split('\n')[1]}]});
  assert.equal(api(f,['status','--job',j.jobId]).jobs[0].status,'completed');
});
test('evidence errors identify the offending item, path and effective range', t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids[0],'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','native']).task;
  const good={path:'src/a.js',line:2,quote:'JSON.parse(JSON.stringify(value))'};
  const result={verdict:'real',severity:'high',type:'logic',fix_loc:2,note:'checked',evidence:[good],issue_search:{},issues:[]};
  for (const entry of [null,[],{}, {...good,path:'src/untracked.js'}, {...good,line:0}, {...good,line:1,end_line:0}, {...good,line:1.5}, {...good,end_line:3}, {...good,quote:''}, {...good,line:1,end_line:1,quote:source.trimEnd()}]) {
    const submitted=f.cmd(['job','submit',j.jobId,c.taskId,'--owner','native','--json'],{...result,evidence:[good,entry]});
    const {error}=JSON.parse(submitted.stdout);
    assert.equal(error.code,'invalid_evidence');
    const details={evidenceIndex:1,path:entry?.path ?? null,line:entry?.line ?? null,end_line:entry?.end_line ?? entry?.line ?? null};
    assert.deepEqual(error.details,details);
    assert.ok(error.message.includes(`evidence[1] (path=${JSON.stringify(details.path)}, line=${JSON.stringify(details.line)}, end_line=${JSON.stringify(details.end_line)}):`),error.message);
    if (entry?.path==='src/untracked.js') assert.match(error.message,/source not tracked/);
  }
  // Existing inline source snippets remain valid as well as full-line quotes.
  api(f,['job','submit',j.jobId,c.taskId,'--owner','native'],result);
  assert.equal(api(f,['status','--job',j.jobId]).jobs[0].status,'completed');
});
test('mixed finding states resolve separately; an end job never adds unselected findings', t=>{
  const {f,id,ids}=candidates(t);
  api(f,['advance','--scan',id,'--ids',ids[0]]);
  const j=api(f,['advance','--scan',id,'--ids',ids.slice(0,2).join(','),'--to','end']).jobs[0];
  assert.deepEqual(j.selection.map(p=>p.stage),['alternatives','review']);
  assert.equal(j.results.length,3); assert.equal(j.status,'completed');
  const rows=api(f,['findings','list','--scan',id]).results;
  assert.equal(rows.find(r=>r.id===ids[2]).stages.review.status,'not_requested');
  assert.equal(f.sql('SELECT COUNT(*) n FROM stage_tasks WHERE finding_id=?',ids[2])[0].n,0);
});
test('native grouped submission preserves valid siblings and a live claim cannot be reclaimed implicitly', t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','native','--group']).task;
  assert.equal(c.tasks.length,3);
  assert.equal(JSON.parse(f.cmd(['resume','--job',j.jobId,'--json']).stdout).error.code,'already_running');
  const result={verdict:'real',severity:'high',type:'logic',fix_loc:2,note:'checked',evidence:[{path:'src/a.js',line:2,quote:'JSON.parse(JSON.stringify(value))'}],issue_search:{},issues:[]};
  assert.match(c.prompt,/taskId must be the integer N from the == TASK N == heading, never the candidate's id/);
  const payload=c.tasks.map(t=>({taskId:String(t.taskId),result:{...result}}));
  payload[1].result={...result,evidence:[{path:'src/a.js',line:2,quote:source.trimEnd()}]};
  const submitted=api(f,['job','submit',j.jobId,'group','--owner','native'],payload).result;
  assert.deepEqual(submitted.map(r=>r.status),['completed','failed','completed']);
  assert.match(submitted[1].error,new RegExp(`invalid_evidence: task ${c.tasks[1].taskId}:`));
  assert.match(submitted[1].error,/evidence\[0\] \(path="src\/a.js", line=2, end_line=2\)/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM stage_results')[0].n,2);
  const retry=api(f,['resume','--job',j.jobId,'--prepare']).jobs[0];
  assert.equal(retry.counts.completed,2);
  const claim=api(f,['job','claim',j.jobId,'--owner','retry','--group']).task;
  assert.equal(claim.tasks.length,1);
  assert.equal(claim.taskId,c.tasks[1].taskId);
  api(f,['job','submit',j.jobId,claim.taskId,'--owner','retry'],result);
  assert.equal(api(f,['status','--job',j.jobId]).jobs[0].status,'completed');
});
test('group taskId errors identify malformed items and expected internal IDs without losing leases',t=>{
  const {f,id,ids}=candidates(t,'bugs');
  // Make finding IDs differ from internal task IDs, as in a scan with older findings.
  f.exec('UPDATE findings SET id=id+100; UPDATE seen SET finding_id=finding_id+100');
  const j=api(f,['advance','--scan',id,'--ids',ids.map(id=>id+100).join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','native','--group']).task;
  const payload=c.tasks.map(t=>({taskId:t.taskId,result:{}}));
  for (const bad of [null,{},true,'1.0',c.tasks[0].findingId]) {
    const invalid=clone(payload); invalid[0]=bad===null ? null : {...invalid[0],taskId:bad};
    const error=JSON.parse(f.cmd(['job','submit',j.jobId,'group','--owner','native','--json'],invalid).stdout).error;
    assert.equal(error.code,'invalid_result');
    assert.equal(error.details.itemIndex,0);
    assert.deepEqual(error.details.expectedTaskIds,c.tasks.map(t=>t.taskId));
  }
  for (const invalid of [{},payload.slice(1),[payload[0],{...payload[1],taskId:String(payload[0].taskId)},payload[2]]]) {
    const error=JSON.parse(f.cmd(['job','submit',j.jobId,'group','--owner','native','--json'],invalid).stdout).error;
    assert.equal(error.code,'invalid_result');
    assert.deepEqual(error.details.expectedTaskIds,c.tasks.map(t=>t.taskId));
  }
  assert.equal(f.sql("SELECT COUNT(*) n FROM stage_tasks WHERE state='running' AND owner='native'")[0].n,3);
  const lost=JSON.parse(f.cmd(['job','submit',j.jobId,'group','--owner','other','--json'],payload).stdout).error;
  assert.equal(lost.code,'ownership_lost');
});
test('status keeps queued native tasks claimable after a group failure',t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--group-size','2','--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','native','--group']).task;
  const result=JSON.parse(fake('BUG TRIAGE'));
  api(f,['job','submit',j.jobId,'group','--owner','native'],c.tasks.map((t,i)=>({taskId:t.taskId,result:i?result:{...result,evidence:[]}})));
  assert.equal(api(f,['status','--job',j.jobId]).jobs[0].status,'prepared');
  const last=api(f,['job','claim',j.jobId,'--owner','last','--group']).task;
  assert.equal(last.tasks.length,1);
  assert.equal(api(f,['status','--job',j.jobId]).jobs[0].status,'prepared');
  api(f,['job','submit',j.jobId,last.taskId,'--owner','last'],result);
  assert.equal(api(f,['status','--job',j.jobId]).jobs[0].status,'failed');
});
test('polling detached status cannot stop subsequent batches after a task validation failure',async t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const gate=path.join(f.dir,'triage-gate');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--group-size','2','--detach'],null,
    {FAKE_TRIAGE_BAD_TASK:'1',FAKE_WORKER_GATE:gate,FAKE_WORKER_GATE_MATCH:'Buffer ownership validation is missing'}).jobs[0];
  const pid=Number(f.sql('SELECT runner_task FROM stage_jobs')[0].runner_task?.split(':')[1]);
  const identity=RN.processIdentity(pid);
  try {
    await waitFor(()=>fs.existsSync(`${gate}.started`),'last batch did not start');
    const active=api(f,['status','--job',j.jobId]).jobs[0];
    assert.equal(active.status,'running'); assert.equal(active.counts.failed,1);
    fs.writeFileSync(`${gate}.release`,'');
    await waitFor(()=>api(f,['status','--job',j.jobId]).jobs[0].status==='failed','detached runner did not finish queued batches');
    const s=api(f,['status','--job',j.jobId]).jobs[0];
    assert.equal(s.counts.completed,2); assert.equal(s.counts.failed,1);
    assert.deepEqual(s.results.map(r=>r.status),['failed','completed','completed']);
  } finally {
    fs.writeFileSync(`${gate}.release`,'');
    api(f,['stop','--job',j.jobId,'--now']);
    await waitFor(()=>!identity || RN.processIdentity(pid)!==identity,'detached runner survived cleanup');
  }
});
test('stop and prepared recovery retain an end destination; detached resume launches only saved stages', async t=>{
  const {f,id}=ready(t);
  let j=api(f,['advance','--scan',id,'--all-ready','--to','end','--prepare']).jobs[0];
  j=api(f,['stop','--job',j.jobId]).jobs[0]; assert.equal(j.status,'stopped');
  j=api(f,['resume','--job',j.jobId,'--prepare']).jobs[0]; assert.equal(j.status,'prepared'); assert.equal(j.target,'end');
  api(f,['resume','--job',j.jobId,'--detach']);
  await waitFor(()=>f.sql('SELECT status FROM stage_jobs')[0].status==='completed','detached stage job did not finish');
  assert.equal(api(f,['status','--job',j.jobId]).jobs[0].results.length,2);
});
test('stage profiles declare their type independently of prompt name and reject wrong stage profiles', t=>{
  const {f,id}=ready(t);
  f.run(['profile','register','custom-review','--type','perf','--stage','review','--prompt','default','--model','codex:m1']);
  const spec=JSON.parse(f.sql("SELECT spec_json FROM review_profiles WHERE name='custom-review'")[0].spec_json);
  assert.equal(spec.performance,undefined); assert.equal(spec.type,'perf'); assert.equal(spec.stage,'review');
  const wrong=f.cmd(['advance','--scan',id,'--all-ready','--profile','perf','--prepare','--json']);
  assert.equal(JSON.parse(wrong.stdout).error.code,'configuration_required');
});
for (const [type,stage] of [['bugs','triage'],['perf','review']]) test(`custom ${stage} profile selects findings from the original scan`,t=>{
  const {f,id,ids}=candidates(t,type);
  f.run(['profile','register','independent','--type',type,'--stage',stage,'--prompt','default','--model','codex:m2']);
  const args=['advance','--scan',id,'--ids',ids.slice(0,2).join(','),'--profile','independent'];
  const preview=api(f,[...args,'--dry-run']);
  assert.equal(preview.selection.length,2);
  const job=api(f,[...args,'--prepare']).jobs[0];
  assert.deepEqual(job.selection.map(r=>r.findingId).sort((a,b)=>a-b),ids.slice(0,2));
  assert.equal(job.execution.stages[stage].model,'codex:m2');
  const completed=api(f,['resume','--job',job.jobId]).jobs[0];
  assert.equal(completed.status,'completed');assert.equal(completed.counts.completed,2);
});
test('registering a triage profile does not install it as a scan default',t=>{
  const f=fixture(t);
  f.run(['profile','register','independent','--type','bugs','--stage','triage','--prompt','default','--model','codex:m2']);
  assert.equal(f.sql("SELECT COUNT(*) n FROM config WHERE key IN ('default_profile','default_profile:codex')")[0].n,0);
});
test('config namespace, complete JSON export, and current review filters work consistently',t=>{
  const {f,id}=ready(t);
  api(f,['config','set','cost.approval-threshold-usd','off','--repo']);
  assert.equal(api(f,['config','show']).results.thresholdUsd,null);
  api(f,['config','unset','cost.approval-threshold-usd','--repo']);
  assert.equal(api(f,['config','show']).results.thresholdUsd,50);
  api(f,['advance','--scan',id,'--all-ready']);
  assert.equal(api(f,['findings','list','--scan',id,'--confirmation','confirmed']).count,1);
  const file=path.join(f.dir,'results.json');
  f.run(['findings','list','--scan',id,'--format','json','--out',file]);
  const exported=JSON.parse(fs.readFileSync(file,'utf8')); assert.equal(exported.apiVersion,1); assert.equal(exported.results.length,1);
});
for (const runner of RN.ORDER) test(`explicit performance pipeline uses source-only workers and accounts by job on ${runner}`,t=>{
  const f=fixture(t,runner); f.profile(); const id=api(f,['scan','--type','perf','--profile','perf'],null,{FAKE_REQUIRE_SOURCE_ONLY:'1'}).scanId;
  const j=api(f,['advance','--scan',id,'--all-ready','--to','end'],null,{FAKE_REQUIRE_SOURCE_ONLY:'1'}).jobs[0];
  assert.equal(j.status,'completed');
  const calls=f.sql('SELECT kind,cost_operation,cost_stage FROM agent_runs ORDER BY id');
  assert.deepEqual(calls.map(c=>c.kind),['discovery','review','review','alternatives']);
  assert.ok(calls.slice(2).every(c=>c.cost_operation===j.jobId));
});
test('native Workflow batches ignore empty/misleading summaries and host reads stored stage counts',async t=>{
  const f=fixture(t,'claude');f.profile();const id=api(f,['scan','--type','perf','--profile','perf']).scanId;
  const job=api(f,['advance','--scan',id,'--all-ready','--to','end','--prepare']).jobs[0];
  const script=fs.readFileSync(path.resolve(__dirname,'../workflows/perf.js'),'utf8').replace(/^export const meta =/,'const meta =');
  let workers=0;
  for(let round=0;round<2;round++) {
    const batch=api(f,['job','batch',job.jobId]);assert.equal(batch.work.length,1);
    const context={args:batch,phase:()=>{},log:()=>{},parallel:tasks=>Promise.all(tasks.map(fn=>fn())),agent:async(prompt,opts)=>{
      const work=batch.work[0];assert.ok(prompt.includes(work.prompt));assert.equal(opts.model,job.execution.stages.review.model);
      workers++;api(f,work.submitArgs.filter(x=>x!=='--json'),RN.extractJson(fake(work.prompt)));
      return round ? {submitted:false,counts:{completed:999}} : null;
    }};
    const result=await new vm.Script(`(async()=>{${script}})()`).runInNewContext(context);
    assert.equal(result.batchVersion,2);assert.equal(result.batchId,batch.batchId);assert.equal(result.operation,job.jobId);
    const stored=api(f,['job','batch-status',job.jobId,batch.batchId]);
    assert.equal(stored.counts.completed,round?1:0);
  }
  assert.equal(workers,2);assert.equal(api(f,['status','--job',job.jobId]).jobs[0].status,'completed');
});
test('manual annotations use the canonical namespace without manufacturing stage results',t=>{
  const {f,id}=ready(t);const finding=api(f,['findings','list','--scan',id]).results[0].id;
  api(f,['findings','confirm','confirmed','--ids',finding]);
  api(f,['findings','update','--triage','wontfix','--ids',finding]);
  const row=api(f,['findings','show',finding,'--scan',id]).results[0];
  assert.equal(row.annotations.triage,'wontfix');assert.equal(row.stages.review.status,'not_requested');
  assert.equal(JSON.parse(f.cmd(['advance','--scan',id,'--ids',finding,'--to','alternatives','--json']).stdout).error.code,'prerequisite_missing');
});
test('repeated scan keeps the original snapshot and repeats initial detection only',t=>{
  const {f,id}=ready(t);api(f,['advance','--scan',id,'--all-ready','--to','end']);
  const repeated=api(f,['repeat','--scan',id,'--hot-paths','request,request']);
  assert.notEqual(repeated.scanId,id);assert.equal(repeated.jobs.length,0);
  assert.equal(repeated.status,'done');
  assert.deepEqual(f.sql('SELECT kind FROM agent_runs WHERE scan_id=?',repeated.scanId).map(r=>r.kind),['review']);
});
test('concurrent advance preparations share one task and preserve both selections',async t=>{
  const {f,id}=ready(t);
  const launch=()=>new Promise((resolve,reject)=>{
    const p=spawn(process.execPath,[CLI,'advance','--scan',String(id),'--all-ready','--prepare','--json'],{cwd:f.repo,env:f.env});
    let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.on('error',reject);p.on('close',code=>code?reject(Error(err||out)):resolve(JSON.parse(out)));
  });
  const results=await Promise.all([launch(),launch()]);
  assert.notEqual(results[0].jobs[0].jobId,results[1].jobs[0].jobId);
  assert.equal(results[0].jobs[0].results[0].taskId,results[1].jobs[0].results[0].taskId);
  assert.equal(f.sql('SELECT COUNT(*) n FROM stage_tasks')[0].n,1);
});
test('native cost attribution matches repo/store ownership and leaves missing usage unknown',t=>{
  const f=fixture(t,'claude');f.profile();const id=api(f,['scan','--type','perf','--profile','perf']).scanId;
  const j=api(f,['advance','--scan',id,'--all-ready','--prepare']).jobs[0];
  const claimed=api(f,['job','claim',j.jobId,'--owner','native-cost']).task;
  api(f,claimed.submitArgs.filter(x=>x!=='--json'),RN.extractJson(fake(claimed.prompt)));
  assert.equal(api(f,['status','--job',j.jobId]).jobs[0].spend.unpricedCalls,1);
  const dir=path.join(f.env.CLAUDE_CONFIG_DIR,'projects','p','s','subagents','workflows','w');fs.mkdirSync(dir,{recursive:true});
  const word=s=>`'${String(s).replace(/'/g,"'\\''")}'`;
  const prompt=`Run BUGSCAN_HOME=${word(f.env.BUGSCAN_HOME)} node ${word(CLI)} -C ${word(f.repo)} job claim ${j.jobId} --owner native-cost`;
  const entries=[{type:'user',message:{content:prompt}},{type:'assistant',timestamp:new Date().toISOString(),message:{id:'m',model:'claude-opus-5-5',usage:{input_tokens:100,output_tokens:20}}}];
  fs.writeFileSync(path.join(dir,'agent-owned.jsonl'),entries.map(e=>JSON.stringify(e)).join('\n'));
  const usage=api(f,['status','--job',j.jobId]).jobs[0].spend;
  assert.ok(usage.knownUsd>0);assert.equal(usage.unpricedCalls,0);
  entries[0].message.content=prompt.replace(f.env.BUGSCAN_HOME,path.join(f.dir,'another-store'));
  fs.writeFileSync(path.join(dir,'agent-owned.jsonl'),entries.map(e=>JSON.stringify(e)).join('\n'));
  const unrelated=api(f,['status','--job',j.jobId]).jobs[0].spend;
  assert.equal(unrelated.knownUsd,0);assert.equal(unrelated.unpricedCalls,1);
});
test('group recovery reuses a validated paid response without launching another worker',t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','interrupted','--group']).task;
  const raw=fake(c.prompt);
  const d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));
  try {
    d.prepare('INSERT INTO stage_attempts(task_id,owner,text,created) VALUES(?,?,?,?)').run(c.taskId,'interrupted',raw,new Date().toISOString());
    d.exec("UPDATE stage_tasks SET state='failed',owner=NULL;UPDATE stage_jobs SET status='failed'");
  } finally {d.close();}
  const completed=api(f,['resume','--job',j.jobId]).jobs[0];
  assert.equal(completed.status,'completed');assert.equal(completed.counts.completed,3);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='triage'")[0].n,0);
});
for (const invalid of ['evidence','type','all']) test(`saved group recovery preserves valid siblings after invalid ${invalid}`,t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','interrupted','--group']).task;
  const response=JSON.parse(fake(c.prompt));
  response.forEach((r,i)=>r.result.note=`saved ${i}`);
  if (invalid==='all') response.forEach(r=>r.result.evidence=[]);
  else if (invalid==='evidence') response[1].result.evidence=[];
  else response[1].result.type='invalid';
  const d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));
  try {
    d.prepare('INSERT INTO stage_attempts(task_id,owner,text,created) VALUES(?,?,?,?)').run(c.taskId,'interrupted',JSON.stringify(response),new Date().toISOString());
    d.exec("UPDATE stage_tasks SET state='failed',owner=NULL;UPDATE stage_jobs SET status='failed'");
  } finally {d.close();}
  const completed=api(f,['resume','--job',j.jobId]).jobs[0];
  assert.equal(completed.status,'completed');assert.equal(completed.counts.completed,3);
  assert.deepEqual(f.sql("SELECT unit FROM agent_runs WHERE kind='triage'").map(r=>r.unit),[invalid==='all'?ids.join(','):String(ids[1])]);
  assert.deepEqual(completed.results.map(r=>r.result.note),invalid==='all'?ids.map(()=>'source checked'):['saved 0','source checked','saved 2']);
});
test('saved group recovery combines valid members from multiple attempts newest first',t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','interrupted','--group']).task;
  const older=JSON.parse(fake(c.prompt)),newer=clone(older);
  older.forEach((r,i)=>r.result.note=`older ${i}`);
  newer.forEach((r,i)=>r.result.note=`newer ${i}`);
  older[0].result.evidence=[];
  newer[1].result.evidence=[];newer[2].result.type='invalid';
  const d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));
  try {
    for(const response of [older,newer]) d.prepare('INSERT INTO stage_attempts(task_id,owner,text,created) VALUES(?,?,?,?)').run(c.taskId,'interrupted',JSON.stringify(response),new Date().toISOString());
    d.exec("UPDATE stage_tasks SET state='failed',owner=NULL;UPDATE stage_jobs SET status='failed'");
  } finally {d.close();}
  const completed=api(f,['resume','--job',j.jobId]).jobs[0];
  assert.equal(completed.status,'completed');
  assert.deepEqual(completed.results.map(r=>r.result.note),['newer 0','older 1','older 2']);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='triage'")[0].n,0);
});
test('saved group recovery finds valid siblings after the attempt anchor has completed',t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','interrupted','--group']).task;
  const response=JSON.parse(fake(c.prompt));
  response.forEach((r,i)=>r.result.note=`saved ${i}`);
  response[1].result.evidence=[];
  const d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));
  try { d.prepare('INSERT INTO stage_attempts(task_id,owner,text,created) VALUES(?,?,?,?)').run(c.taskId,'interrupted',JSON.stringify(response),new Date().toISOString()); }
  finally {d.close();}
  api(f,['job','submit',j.jobId,c.taskId,'--owner','interrupted'],response[0].result);
  f.exec("UPDATE stage_tasks SET state='failed',owner=NULL WHERE state='running';UPDATE stage_jobs SET status='failed'");
  let recovered=api(f,['resume','--job',j.jobId],null,{FAKE_FAIL:'worker interrupted'}).jobs[0];
  assert.equal(recovered.status,'failed');
  assert.deepEqual(recovered.results.map(r=>r.status),['completed','failed','completed']);
  recovered=api(f,['resume','--job',j.jobId]).jobs[0];
  assert.equal(recovered.status,'completed');
  assert.deepEqual(recovered.results.map(r=>r.result.note),['saved 0','source checked','saved 2']);
  assert.deepEqual(f.sql("SELECT unit FROM agent_runs WHERE kind='triage'").map(r=>r.unit),[String(ids[1]),String(ids[1])]);
});
for (const size of [1,2]) test(`saved reduced ${size===1?'singleton':'group'} response survives a second interruption`,t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','interrupted','--group']).task;
  const response=JSON.parse(fake(c.prompt));
  response.forEach((r,i)=>r.result.note=`saved ${i}`);
  api(f,['job','submit',j.jobId,c.taskId,'--owner','interrupted'],response[0].result);
  if (size===1) api(f,['job','submit',j.jobId,c.tasks[2].taskId,'--owner','interrupted'],response[2].result);
  const d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));
  try {
    const reduced=size===1?response[1].result:response.slice(1);
    d.prepare('INSERT INTO stage_attempts(task_id,owner,text,created) VALUES(?,?,?,?)').run(c.tasks[1].taskId,'interrupted',JSON.stringify(reduced),new Date().toISOString());
    d.exec("UPDATE stage_tasks SET state='failed',owner=NULL WHERE state='running';UPDATE stage_jobs SET status='failed'");
  } finally {d.close();}
  const completed=api(f,['resume','--job',j.jobId]).jobs[0];
  assert.equal(completed.status,'completed');
  assert.deepEqual(completed.results.map(r=>r.result.note),['saved 0','saved 1','saved 2']);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='triage'")[0].n,0);
});
for (const malformed of ['unknown','duplicate','missing anchor']) test(`saved group recovery rejects ${malformed} task IDs`,t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const j=api(f,['advance','--scan',id,'--ids',ids.join(','),'--prepare']).jobs[0];
  const c=api(f,['job','claim',j.jobId,'--owner','interrupted','--group']).task;
  const response=JSON.parse(fake(c.prompt));
  response.forEach((r,i)=>r.result.note=`saved ${i}`);
  if (malformed==='unknown') response[1].taskId=999;
  else if (malformed==='duplicate') response[1].taskId=response[0].taskId;
  else response.shift();
  const d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));
  try {
    d.prepare('INSERT INTO stage_attempts(task_id,owner,text,created) VALUES(?,?,?,?)').run(c.taskId,'interrupted',JSON.stringify(response),new Date().toISOString());
    d.exec("UPDATE stage_tasks SET state='failed',owner=NULL;UPDATE stage_jobs SET status='failed'");
  } finally {d.close();}
  const completed=api(f,['resume','--job',j.jobId]).jobs[0];
  assert.equal(completed.status,'completed');
  assert.deepEqual(completed.results.map(r=>r.result.note),ids.map(()=>'source checked'));
  assert.deepEqual(f.sql("SELECT unit FROM agent_runs WHERE kind='triage'").map(r=>r.unit),[ids.join(',')]);
});
test('a raised runtime budget resumes unfinished tasks without repeating completed work',t=>{
  const {f,id,ids}=candidates(t,'bugs');
  const response=f.cmd(['advance','--scan',id,'--ids',ids.join(','),'--group-size','1','--max-usd','0.000001','--json']);
  assert.equal(JSON.parse(response.stdout).error.code,'budget_exhausted');
  const ref=`job-${f.sql('SELECT id FROM stage_jobs')[0].id}`;
  let job=api(f,['status','--job',ref]).jobs[0];assert.equal(job.counts.completed,1);assert.equal(job.status,'failed');
  job=api(f,['resume','--job',ref,'--max-usd','off']).jobs[0];
  assert.equal(job.status,'completed');assert.equal(job.limits.maxUsd,null);assert.equal(job.counts.completed,3);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='triage'")[0].n,3);
});
test('invalid approval settings create no job, and detached gates return action arrays',t=>{
  const {f,id}=ready(t);
  const invalid=f.cmd(['advance','--scan',id,'--all-ready','--approval-threshold-usd','invalid','--json']);
  assert.notEqual(invalid.status,0);assert.equal(f.sql('SELECT COUNT(*) n FROM stage_jobs')[0].n,0);
  const waiting=f.cmd(['advance','--scan',id,'--all-ready','--detach','--approval-threshold-usd','0','--json']);
  const result=JSON.parse(waiting.stdout);assert.equal(result.error.code,'approval_required');
  assert.equal(result.nextActions[0].command,'cost');assert.deepEqual(result.nextActions[0].args.slice(0,1),['approve']);
});

test('area catalog is persisted before selection, reused across resume/repeat, and selections isolate review reuse',t=>{
  const f=fixture(t);f.profile();
  const p=plan();
  p.targets.push({id:'background',path:'src/b.js',function:'background',start:1,end:1,hotness:'periodic maintenance',confidence:.7});
  p.paths.push({id:'maintenance',operation:'refresh',frequency:'periodic',kind:'background',nodes:['background'],edges:[]});
  p.areas.push({id:'maintenance',name:'Metadata maintenance',description:'Periodic refresh',component:'proxy',paths:['maintenance'],related_paths:[]});
  const file=path.join(f.dir,'areas.json');fs.writeFileSync(file,JSON.stringify(p));
  const initial=api(f,['scan','--type','perf','--profile','perf','--hot-paths',''],null,{FAKE_PERF_DISCOVERY:file});
  const id=initial.scanId;
  assert.equal(initial.performance.selection_required,true);assert.equal(initial.performance.areas.length,2);
  assert.equal(f.sql('SELECT COUNT(*) n FROM chunks')[0].n,0);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details')[0].n,0);
  assert.equal(JSON.parse(f.run(['perf','areas','--scan',id,'--json'])).areas.length,2);
  api(f,['resume','--scan',id]);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n,1);
  api(f,['resume','--scan',id,'--hot-paths','request']);
  const firstHash=f.sql('SELECT plan_hash FROM perf_scans WHERE scan_id=?',id)[0].plan_hash;
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=? AND path=?',id,'src/b.js')[0].state,'excluded');
  const frozen=JSON.parse(f.cmd(['resume','--scan',id,'--hot-paths','maintenance','--json']).stdout);
  assert.match(frozen.error.message,/frozen/);
  const other=api(f,['scan','--type','perf','--profile','perf','--hot-paths','maintenance','--prepare']);
  const secondHash=f.sql('SELECT plan_hash FROM perf_scans WHERE scan_id=?',other.scanId)[0].plan_hash;
  assert.notEqual(firstHash,secondHash);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=? AND path=?',other.scanId,'src/b.js')[0].state,'pending');
  api(f,['resume','--scan',other.scanId]);
  const repeated=api(f,['repeat','--scan',id,'--hot-paths','request,request']);
  assert.deepEqual(repeated.performance.selected_area_ids,['request']);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n,1);
  assert.equal(repeated.performance.areas.length,2);
  const cached=api(f,['scan','--type','perf','--profile','perf','--hot-paths','','--prepare']);
  assert.equal(cached.performance.selection_required,true);
  const reused=api(f,['resume','--scan',cached.scanId,'--hot-paths','request']);
  assert.equal(reused.status,'done');
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=? AND path=?',cached.scanId,'src/a.js')[0].state,'unchanged');
});

test('scoring persists with stage identities; both command families read one view and stale parents hide old scores',t=>{
  const {f,id}=ready(t);api(f,['advance','--scan',id,'--all-ready','--to','end']);
  const modern=api(f,['findings','list','--scan',id]).results[0];
  const legacy=JSON.parse(f.run(['perf','findings','--scan',id,'--json']))[0];
  assert.ok(modern.score>0);assert.equal(modern.score,legacy.score);
  for(const key of ['scoring','area_ids','production_loc','trigger','hot_path_relationship','scoring_type']) assert.deepEqual(modern[key],legacy[key]);
  assert.equal(modern.scoring.commit_sha,modern.commit_sha);
  assert.equal(modern.scoring.review_task_id,modern.stages.review.taskId);
  assert.equal(modern.scoring.alternatives_task_id,modern.stages.alternatives.taskId);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_scores')[0].n,1);
  for(const format of ['table','md','csv']) {
    const a=f.run(['findings','list','--scan',id,'--format',format]);
    const b=f.run(['perf','findings','--scan',id,'--format',format]);
    assert.equal((format==='table'?b.split('\n').slice(1).join('\n'):b).trimEnd(),a.trimEnd());
    assert.match(a,/Hot-path type|scoring_type/);
  }
  assert.equal(api(f,['findings','list','--scan',id,'--area','request','--scoring-type','Hot']).count,1);
  assert.equal(api(f,['findings','list','--scan',id,'--component','proxy']).count,0);
  const saved=f.sql('SELECT payload_json FROM perf_scores')[0].payload_json;
  api(f,['findings','show',modern.id,'--scan',id]);
  assert.equal(f.sql('SELECT payload_json FROM perf_scores')[0].payload_json,saved);
  api(f,['advance','--scan',id,'--ids',modern.id,'--to','review','--rerun','--prepare']);
  const pending=api(f,['findings','show',modern.id,'--scan',id]).results[0];
  assert.equal(pending.score,null);assert.equal(pending.scoring,null);assert.equal(pending.scoring_type,null);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_scores')[0].n,1);
  assert.equal(pending.history.length,2); // completed results stay in history while the new task is pending
});

test('assessed alternatives cannot complete without scores; valid computed scores persist atomically',t=>{
  const {f,id}=ready(t);
  const job=api(f,['advance','--scan',id,'--all-ready','--to','end','--prepare']).jobs[0];
  assert.equal(job.execution.stages.alternatives.protocolVersion,3);
  assert.match(job.execution.stages.alternatives.prompt,/Assessed alternatives MUST be scoreable/);
  assert.match(job.execution.stages.alternatives.prompt,/source-operation work units/);
  const owner='score-regression';
  let claim=api(f,['job','claim',job.jobId,'--owner',owner]).task;
  const {current,alternatives,preferred,selection_rationale,measurement,next_action,...review}=assessment();
  api(f,['job','submit',job.jobId,claim.taskId,'--owner',owner],review);
  claim=api(f,['job','claim',job.jobId,'--owner',owner]).task;
  const payload={current,alternatives,preferred,selection_rationale,measurement};
  for (const mutate of [
    a=>a.alternatives[0].resources=null,
    a=>a.alternatives[0].resources.changes[0].cpu.after=null,
    a=>a.alternatives[0].resources.changes[0].allocated_bytes.before=null,
    a=>a.alternatives[0].resources.changes[0].frequency=null,
    a=>a.alternatives[0].production_loc.proposed=null,
  ]) {
    const invalid=clone(payload);mutate(invalid);
    const result=JSON.parse(f.cmd(['job','submit',job.jobId,claim.taskId,'--owner',owner,'--json'],invalid).stdout);
    assert.equal(result.error.code,'invalid_result');assert.match(result.error.message,/requires a calculated score/);
    assert.equal(f.sql('SELECT COUNT(*) n FROM perf_scores')[0].n,0);
    assert.equal(f.sql('SELECT COUNT(*) n FROM stage_results')[0].n,1); // review only
    assert.equal(f.sql('SELECT state FROM stage_tasks WHERE id=?',claim.taskId)[0].state,'running');
  }
  const worse=clone(payload.alternatives[0]);worse.id='more-work';
  worse.resources.changes[0].cpu.after=110;worse.resources.changes[0].allocated_bytes.after=110;
  payload.alternatives.push(worse);payload.scoring={score:999999};
  const completed=api(f,['job','submit',job.jobId,claim.taskId,'--owner',owner],payload).result;
  assert.equal(completed.status,'completed');
  const scores=completed.result.scoring;
  assert.equal(scores.alternatives.length,2);
  assert.ok(scores.alternatives.every(a=>Number.isFinite(a.score)));
  assert.ok(scores.alternatives.find(a=>a.alternative_id==='more-work').score<0);
  assert.ok(scores.score>0 && scores.score!==999999);
  const stored=f.sql('SELECT * FROM perf_scores')[0];
  assert.deepEqual(JSON.parse(stored.payload_json),scores);
  assert.equal(stored.review_task_id,completed.parentTaskId);assert.equal(stored.alternatives_task_id,completed.taskId);
  assert.equal(api(f,['status','--job',job.jobId]).jobs[0].status,'completed');
  const finding=api(f,['findings','list','--scan',id]).results[0];
  assert.equal(finding.score,scores.score);assert.equal(finding.scoring_type,'Hot');
  assert.deepEqual(finding.area_ids,['request']);
  const table=f.run(['findings','list','--scan',id]);
  assert.match(table,/Score \| Score state \| Finding \| Hot-path type \| Area/);
  assert.ok(table.includes(scores.score.toFixed(2)));assert.match(table,/Hot/);assert.match(table,/Happy path query execution/);
  assert.equal(f.sql('SELECT payload_json FROM perf_scores')[0].payload_json,stored.payload_json);
});

test('unresolved resource models stay explicit and do not become assessed zero-score fixes',t=>{
  const {f,id}=ready(t);
  api(f,['advance','--scan',id,'--all-ready']);
  const job=api(f,['advance','--scan',id,'--all-ready','--prepare']).jobs[0];
  const claim=api(f,['job','claim',job.jobId,'--owner','unresolved']).task;
  const {current,alternatives}=assessment();
  alternatives[0].status='unresolved';alternatives[0].questions=['allocation cost unknown'];alternatives[0].resources=null;
  api(f,['job','submit',job.jobId,claim.taskId,'--owner','unresolved'],{current,alternatives,preferred:null,selection_rationale:'requires allocation investigation',measurement:'Trace allocation ownership and sizes in the pinned source.'});
  const finding=api(f,['findings','list','--scan',id]).results[0];
  assert.equal(finding.recommendation.status,'investigate');assert.equal(finding.score,null);assert.equal(finding.score_status,'unresolved');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_scores')[0].n,1);
  assert.equal(JSON.parse(f.sql('SELECT payload_json FROM perf_scores')[0].payload_json).baseline,0);
});

test('headless end jobs fail unscored assessments and resume with computed persisted scores',t=>{
  const {f,id}=ready(t);
  const failed=api(f,['advance','--scan',id,'--all-ready','--to','end'],null,{FAKE_PERF_NO_RESOURCES:'1'}).jobs[0];
  assert.equal(failed.status,'failed');assert.equal(failed.counts.failed,1);
  assert.match(failed.results.find(r=>r.stage==='alternatives').error,/requires a calculated score/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_scores')[0].n,0);
  assert.equal(f.sql('SELECT COUNT(*) n FROM stage_results')[0].n,1);
  const resumed=api(f,['resume','--job',failed.jobId]).jobs[0];
  assert.equal(resumed.status,'completed');assert.equal(resumed.counts.completed,1);
  assert.ok(Number.isFinite(resumed.results.find(r=>r.stage==='alternatives').result.scoring.score));
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review' AND cost_operation=?",failed.jobId)[0].n,1);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='alternatives' AND cost_operation=?",failed.jobId)[0].n,2);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_scores')[0].n,1);
});

test('frozen protocol v2 jobs retain their historical unknown-score contract',t=>{
  const {f,id}=ready(t);api(f,['advance','--scan',id,'--all-ready']);
  const job=api(f,['advance','--scan',id,'--all-ready','--prepare']).jobs[0];
  f.exec("UPDATE stage_tasks SET config_json=json_set(config_json,'$.protocolVersion',2) WHERE stage='alternatives'");
  const claim=api(f,['job','claim',job.jobId,'--owner','legacy']).task;
  assert.equal(claim.configuration.protocolVersion,2);
  const {current,alternatives,preferred,selection_rationale,measurement}=assessment();alternatives[0].resources=null;
  api(f,['job','submit',job.jobId,claim.taskId,'--owner','legacy'],{current,alternatives,preferred,selection_rationale,measurement});
  const finding=api(f,['findings','list','--scan',id]).results[0];
  assert.equal(finding.score,null);assert.equal(finding.score_status,'unavailable');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_scores')[0].n,1);
});

for(const runner of RN.ORDER) test(`${runner}: every performance stage rejects then corrects through MCP in one process`,t=>{
  const f=fixture(t,runner);f.profile();
  const scan=api(f,['scan','--type','perf','--profile','perf'],null,{FAKE_INJECT_REJECTION:'1',FAKE_EMPTY_FINAL:'1'});
  assert.equal(scan.status,'done');
  const result=api(f,['advance','--scan',scan.scanId,'--all-ready','--to','end'],null,{FAKE_INJECT_REJECTION:'1',FAKE_EMPTY_FINAL:'1'}).jobs[0];
  assert.equal(result.status,'completed');
  assert.deepEqual(f.sql('SELECT kind FROM agent_runs ORDER BY id').map(r=>r.kind),['discovery','review','review','alternatives']);
  assert.ok(f.sql('SELECT attempts FROM submission_tasks').every(r=>r.attempts===2));
  assert.equal(f.sql('SELECT COUNT(*) n FROM submission_receipts')[0].n,4);
});
for(const variant of ['FAKE_EMPTY_FINAL','FAKE_CRASH_AFTER_ACCEPT','FAKE_NO_SUBMISSION']) test(`completion follows receipts with ${variant}`,t=>{
  const f=fixture(t);f.profile();
  const execution=f.cmd(['scan','--type','perf','--profile','perf','--json'],null,{[variant]:'1',...(variant==='FAKE_NO_SUBMISSION'?{FAKE_FALSE_SUCCESS:'1'}:{})});
  assert.equal(execution.status,variant==='FAKE_NO_SUBMISSION'?1:0,execution.stderr);const result=JSON.parse(execution.stdout);
  if(variant==='FAKE_NO_SUBMISSION') {
    assert.notEqual(result.status,'done');assert.equal(f.sql('SELECT COUNT(*) n FROM submission_receipts')[0].n,0);
  } else {
    assert.equal(result.status,'done');assert.equal(f.sql('SELECT COUNT(*) n FROM submission_receipts')[0].n,2);
    if(variant==='FAKE_CRASH_AFTER_ACCEPT')assert.ok(f.sql('SELECT ok FROM agent_runs').every(r=>r.ok===0));
  }
});

test('tracker match submissions reject unassigned issues and preserve accepted siblings',t=>{
  const {f,ids}=candidates(t,'bugs');
  f.run(['tracker-import','jira'],[{key:'BUG-1',summary:'Serialization round trip per item',description:'Repeated serialization in src/a.js cost',status:'Open',url:'https://tracker.example/BUG-1'}]);
  f.run(['match']);
  const prepared=JSON.parse(f.run(['match','prepare']));assert.ok(prepared.batches.length);
  const batch=prepared.batches[0],first=batch.assignments[0];
  const payload=batch.assignments.map((x,i)=>({taskId:x.finding.id,result:i?[]:[{tracker:'jira:BUG',key:'OUTSIDE-1'}]}));
  const file=path.join(f.dir,'matches.json');fs.writeFileSync(file,JSON.stringify(payload));
  let result=JSON.parse(f.run(['match','submit',batch.sessionId,'--owner',batch.owner,'--file',file]));
  assert.equal(result.accepted,false);assert.deepEqual(result.unresolved,[String(first.finding.id)]);
  const match=first.candidates[0];fs.writeFileSync(file,JSON.stringify([{taskId:first.finding.id,result:[{tracker:match.tracker,key:match.key}]}]));
  result=JSON.parse(f.run(['match','submit',batch.sessionId,'--owner',batch.owner,'--file',file]));assert.equal(result.accepted,true);
  assert.equal(f.sql('SELECT COUNT(*) n FROM filings')[0].n,1);
  const replay=JSON.parse(f.run(['match','submit',batch.sessionId,'--owner',batch.owner,'--file',file]));assert.equal(replay.outcomes[0].idempotent,true);
  assert.equal(f.sql('SELECT COUNT(*) n FROM filings')[0].n,1);
});
test('verification outcomes validate assigned issue identity and record atomically without publication',t=>{
  const {f,ids}=candidates(t,'bugs'),id=ids[0],base=f.git('rev-parse','HEAD');
  const file=path.join(f.dir,'outcome.json'),args=['verification-submit',id,'--repo','acme/toy','--base',base,'--operation','verification-fixture','--file',file];
  fs.writeFileSync(file,JSON.stringify({verdict:'confirmed',note:'Pinned source checked',issue:{number:7,url:'https://github.com/other/repo/issues/7',kind:'filed'}}));
  let result=JSON.parse(f.run(args));assert.equal(result.accepted,false);assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,0);
  fs.writeFileSync(file,JSON.stringify({verdict:'confirmed',note:'Pinned source checked',issue:{number:7,url:'https://github.com/acme/toy/issues/7',kind:'filed'}}));
  result=JSON.parse(f.run(args));assert.equal(result.accepted,true);
  assert.equal(JSON.parse(f.run(args)).outcomes[0].idempotent,true);
  assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,1);assert.equal(f.sql('SELECT COUNT(*) n FROM filings')[0].n,1);
  assert.equal(f.sql('SELECT triage FROM findings WHERE id=?',id)[0].triage,'confirmed');
  assert.notEqual(f.cmd(args.map((x)=>x==='acme/toy'?'other/repo':x)).status,0);
});
test('native batch recovery trusts stored receipts when an agent falsely claims submission',async t=>{
  const {f,id,ids}=candidates(t,'bugs','claude');
  const job=api(f,['advance','--scan',id,'--ids',String(ids[0]),'--prepare']).jobs[0],batch=api(f,['job','batch',job.jobId]);
  const script=fs.readFileSync(path.resolve(__dirname,'../workflows/bugs.js'),'utf8').replace(/^export const meta =/,'const meta =');
  await new vm.Script(`(async()=>{${script}})()`).runInNewContext({args:batch,log:()=>{},phase:()=>{},parallel:xs=>Promise.all(xs.map(x=>x())),agent:async()=>({submitted:true})});
  assert.equal(api(f,['status','--job',job.jobId]).jobs[0].counts.completed,0);
  const recovered=api(f,['job','batch-status',job.jobId,batch.batchId]);assert.equal(recovered.counts.failed,1);assert.equal(recovered.counts.completed,0);
});
test('verification recovery reuses its accepted receipt and upstream binding before launching another worker',t=>{
  const {f,ids}=candidates(t,'bugs'),id=ids[0],base='a'.repeat(40);
  const prompt=f.run(['verify-prompt',id,'--repo','acme/toy','--base',base,'--worktree',f.repo]);
  const file=path.join(f.dir,'verification.md');fs.writeFileSync(file,prompt);
  const args=['run-prompt',file,'--operation','verification-recovery'];
  f.run(args,null,{FAKE_EMPTY_FINAL:'1'});
  assert.equal(f.sql("SELECT commit_sha FROM submission_sessions WHERE stage='verification'")[0].commit_sha,base);
  assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,1);
  const recovered=JSON.parse(f.run(args,null,{FAKE_FAIL:'must not start another worker'}));assert.equal(recovered.verdict,'false_positive');
  assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,1);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='verification'")[0].n,1);
});
for(const runner of RN.ORDER) test(`${runner}: selected bug triage corrects a rejected group without another agent`,t=>{
  const {f,id,ids}=candidates(t,'bugs',runner);
  const job=api(f,['advance','--scan',id,'--ids',ids.join(','),'--to','triage'],null,{FAKE_INJECT_REJECTION:'1',FAKE_EMPTY_FINAL:'1'}).jobs[0];
  assert.equal(job.status,'completed');assert.equal(job.counts.completed,3);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='triage'")[0].n,1);
  assert.ok(f.sql("SELECT attempts FROM submission_tasks t JOIN submission_sessions s ON s.id=t.session_id WHERE s.stage='triage'").every(r=>r.attempts===2));
});
test('a crash after rejection preserves the failure and resumes unfinished discovery',t=>{
  const f=fixture(t);f.profile();
  const result=f.cmd(['scan','--type','perf','--profile','perf','--json'],null,{FAKE_INJECT_REJECTION:'1',FAKE_CRASH_AFTER_REJECT:'1'});
  assert.equal(result.status,1);const scanId=f.sql('SELECT MAX(id) id FROM scans')[0].id;
  assert.equal(f.sql('SELECT COUNT(*) n FROM submission_receipts')[0].n,0);
  assert.equal(f.sql('SELECT attempts FROM submission_tasks')[0].attempts,1);
  assert.equal(api(f,['resume','--scan',scanId]).status,'done');
});
for(const kind of ['scan','cal','slices']) test(`automatic ${kind} chunk retry omits accepted siblings from prompt and tasks`,t=>{
  const f=fixture(t);f.run(['profile','register','bugs','--prompt','default','--model','codex:m1','--no-plan','--chunk-kb','40']);
  const scan=api(f,['scan','--type','bugs','--profile','bugs','--prepare']).scanId;
  if(kind==='cal') f.exec(`UPDATE scans SET kind='cal' WHERE id=${scan}`);
  const first=kind==='slices'?['src/a.js#0','src/a.js#1']:['src/a.js','src/b.js'],remaining=first[1];
  if(kind==='slices') f.exec(`UPDATE files SET state='excluded' WHERE scan_id=${scan} AND path='src/b.js';
    UPDATE files SET slices_json='[{"start":1,"end":1},{"start":2,"end":2}]' WHERE scan_id=${scan} AND path='src/a.js';
    UPDATE chunks SET items_json='[{"path":"src/a.js","slice":0,"start":1,"end":1},{"path":"src/a.js","slice":1,"start":2,"end":2}]' WHERE scan_id=${scan}`);
  const marker=path.join(f.dir,'first-submission'),log=path.join(f.dir,'assigned.jsonl'),agent=path.join(f.dir,'partial-agent');
  fs.writeFileSync(agent,`#!${process.execPath}\nconst fs=require('node:fs'),assert=require('node:assert/strict'),MCP=require(${JSON.stringify(path.resolve(__dirname,'fake-runners/mcp-client.js'))});
if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}
const prompt=fs.readFileSync(0,'utf8'),keys=JSON.parse(prompt.match(/Assigned taskIds: (\\[.*\\])/)[1]),first=${JSON.stringify(first)},remaining=${JSON.stringify(remaining)};
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(keys)+'\\n');
(async()=>{const c=await MCP.client(MCP.config('codex',process.argv.slice(2)));try{
if(!fs.existsSync(${JSON.stringify(marker)})){
  assert.deepEqual(keys,first);fs.writeFileSync(${JSON.stringify(marker)},'started');
  const result=await c.request('tools/call',{name:'submit_result',arguments:{result:{[first[0]]:[{line:1,severity:'high',type:'logic',category:'fixture',title:'Accepted once',detail:'source checked'}],[first[1]]:null}}});
  assert.equal(result.structuredContent.outcomes[0].accepted,true);process.exitCode=8;
}else{
  assert.deepEqual(keys,[remaining]);assert.deepEqual(Object.keys(JSON.parse(prompt.match(/^Reply with exactly one JSON object[^\\n]*\\n(.+)$/m)[1])),[remaining]);
  const result=await c.request('tools/call',{name:'submit_result',arguments:{result:{[remaining]:[]}}});assert.equal(result.structuredContent.accepted,true);
}
}finally{c.close();}})().catch(e=>{console.error(e);process.exitCode=1});\n`,{mode:0o755});
  f.run(['run',scan],null,{BUGSCAN_CODEX_BIN:agent});
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',scan)[0].status,'done');
  assert.deepEqual(fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse),[first,[remaining]]);
  assert.equal(f.sql("SELECT findings_n FROM files WHERE scan_id=? AND path='src/a.js'",scan)[0].findings_n,1);
  assert.equal(f.sql(`SELECT COUNT(*) n FROM ${kind==='cal'?'cal_findings':'seen'} WHERE scan_id=?`,scan)[0].n,1);
  const assigned=f.sql("SELECT allowed_tasks_json FROM submission_sessions WHERE stage='review' ORDER BY created").map(r=>JSON.parse(r.allowed_tasks_json));
  assert.deepEqual(assigned,[first,[remaining]]);
});
function mixedNativeJob(t,gate) {
  const f=fixture(t,'claude');f.profile();const id=api(f,['scan','--type','perf','--profile','perf']).scanId;
  const original=api(f,['findings','list','--scan',id]).results[0].id;
  f.exec(`INSERT INTO findings(fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated,type)
    SELECT fingerprint||'-second',first_scan,last_scan,commit_sha,path,line,severity,'separate','Second candidate',created,updated,type FROM findings WHERE id=${original};
    INSERT INTO seen(finding_id,scan_id,profile_id,severity,type,category,line,title)
    SELECT last_insert_rowid(),scan_id,profile_id,severity,type,'separate',line,'Second candidate' FROM seen WHERE finding_id=${original};`);
  const job=api(f,['advance','--scan',id,'--all-ready','--to','end','--concurrency','2','--prepare',...(gate==='approval'?['--approval-threshold-usd','0']:[])]).jobs[0];
  if(gate==='approval') {assert.equal(f.cmd(['job','claim',job.jobId,'--owner','blocked','--json']).status,2);api(f,['cost','approve',job.jobId,'review']);}
  const claim=api(f,['job','claim',job.jobId,'--owner','seed']).task;
  api(f,['job','submit',job.jobId,claim.taskId,'--owner','seed'],RN.extractJson(fake(claim.prompt)));
  api(f,['job','release',job.jobId,'--owner','seed']);
  if(gate==='runner') f.exec(`UPDATE stage_tasks SET config_json=json_set(config_json,'$.runner','codex') WHERE stage='alternatives'`);
  return {f,job};
}
test('native batch persists admitted work when a later stage awaits approval',t=>{
  const {f,job}=mixedNativeJob(t,'approval'),batch=api(f,['job','batch',job.jobId]);
  assert.equal(batch.work.length,1);assert.equal(batch.work[0].stage,'review');
  assert.equal(f.sql('SELECT COUNT(*) n FROM native_batches')[0].n,1);
  assert.equal(f.sql("SELECT COUNT(*) n FROM stage_tasks WHERE state='running'")[0].n,1);
  const recovered=api(f,['job','batch-status',job.jobId,batch.batchId]);
  assert.equal(f.sql("SELECT COUNT(*) n FROM stage_tasks WHERE state='running'")[0].n,0);
  assert.equal(recovered.counts.failed,1);
});
test('native batch preparation releases every owner after a later unsupported runner',t=>{
  const {f,job}=mixedNativeJob(t,'runner'),response=JSON.parse(f.cmd(['job','batch',job.jobId,'--json']).stdout);
  assert.equal(response.error.code,'capability_missing');
  assert.equal(f.sql("SELECT COUNT(*) n FROM stage_tasks WHERE state='running'")[0].n,0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM submission_sessions WHERE state='active' AND operation=?",job.jobId)[0].n,0);
  assert.equal(f.sql('SELECT COUNT(*) n FROM native_batches')[0].n,0);
});

for(const conflict of [false,true]) test(`concurrent native verification creation serializes ${conflict?'conflicting':'identical'} retries`,{timeout:15000},async t=>{
  const {f,ids}=candidates(t,'bugs'),id=ids[0],base=f.git('rev-parse','HEAD');
  const gate=path.join(f.dir,'verification-gate.cjs');
  fs.writeFileSync(gate,`const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
    const exec=DatabaseSync.prototype.exec;let first=true;
    DatabaseSync.prototype.exec=function(sql){if(first&&sql==='BEGIN IMMEDIATE'){
      first=false;fs.writeFileSync(path.join(__dirname,'verification-ready-'+process.pid),'');const deadline=Date.now()+5000;
      while(fs.readdirSync(__dirname).filter(f=>f.startsWith('verification-ready-')).length<2){if(Date.now()>deadline)throw Error('verification barrier timed out');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}
    }return exec.call(this,sql);};`);
  const runs=[0,1].map(i=>{
    const file=path.join(f.dir,`outcome-${i}.json`);
    fs.writeFileSync(file,JSON.stringify({verdict:conflict&&i?'wontfix':'confirmed',note:'Pinned source checked',issue:null}));
    return new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[CLI,'verification-submit',String(id),'--repo','acme/toy','--base',base,'--operation','verification-concurrent','--file',file],{cwd:f.repo,env:{...f.env,NODE_OPTIONS:`--require=${gate}`}});
      t.after(()=>child.kill('SIGKILL'));let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
      child.on('error',reject);child.on('close',code=>{try{assert.equal(code,0,stderr);resolve(JSON.parse(stdout));}catch(e){reject(e);}});
    });
  });
  const results=await Promise.all(runs);
  assert.equal(f.sql("SELECT COUNT(*) n FROM submission_sessions WHERE operation='verification-concurrent'")[0].n,1);
  assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,1);
  assert.equal(new Set(results.map(r=>r.sessionId)).size,1);
  if(conflict) {assert.equal(results.filter(r=>r.accepted).length,1);assert.equal(results.find(r=>!r.accepted).outcomes[0].error.code,'accepted_conflict');}
  else {assert.ok(results.every(r=>r.accepted));assert.equal(new Set(results.map(r=>r.outcomes[0].receiptId)).size,1);assert.equal(results.filter(r=>r.outcomes[0].idempotent).length,1);}
  assert.equal(f.sql('SELECT COUNT(*) n FROM filings')[0].n,0);
});

test('a verification operation cannot overwrite a headless receipt through a native session',t=>{
  const {f,ids}=candidates(t,'bugs'),id=ids[0],base=f.git('rev-parse','HEAD');
  const prompt=f.run(['verify-prompt',id,'--repo','acme/toy','--base',base,'--worktree',f.repo]);
  const promptFile=path.join(f.dir,'verify.md');fs.writeFileSync(promptFile,prompt);
  f.run(['run-prompt',promptFile,'--operation','shared-verification']);
  const file=path.join(f.dir,'outcome.json'),args=['verification-submit',id,'--repo','acme/toy','--base',base,'--operation','shared-verification','--file',file];
  fs.writeFileSync(file,JSON.stringify({verdict:'confirmed',note:'Conflicting retry',issue:null}));
  assert.equal(JSON.parse(f.run(args)).outcomes[0].error.code,'accepted_conflict');
  assert.equal(f.sql('SELECT triage FROM findings WHERE id=?',id)[0].triage,'false_positive');
  assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,1);
  fs.writeFileSync(file,JSON.stringify({verdict:'false_positive',note:'Pinned source checked',issue:null}));
  assert.equal(JSON.parse(f.run(args)).accepted,true);
  assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,1);
  // An explicitly independent check remains free to reach a different conclusion.
  const independent=args.map(v=>v==='shared-verification'?'independent-verification':v);
  fs.writeFileSync(file,JSON.stringify({verdict:'wontfix',note:'Independent source check',issue:null}));
  assert.equal(JSON.parse(f.run(independent)).accepted,true);
  assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,2);
});

for(const family of ['job','match','legacy-triage','verification']) test(`${family}: malformed native files consume only unresolved attempts and persist diagnostics`,t=>{
  const {f,id,ids}=candidates(t,'bugs','claude');
  const file=path.join(f.dir,'native-result.json');let args,sessionId,unwrap=r=>r;
  if(family==='job') {
    const job=api(f,['advance','--scan',id,'--ids',ids.slice(0,2).join(','),'--to','triage','--prepare']).jobs[0];
    const claim=api(f,['job','claim',job.jobId,'--owner','native-json','--group']).task;
    sessionId=claim.sessionId;args=[...claim.submitArgs,'--file',file];unwrap=r=>r.result;
    fs.writeFileSync(file,JSON.stringify(claim.tasks.map((t,i)=>({taskId:t.taskId,result:i?{}:{verdict:'real',severity:'high',type:'logic',fix_loc:2,note:'Pinned source checked',evidence:[{path:'src/a.js',line:2,quote:source.trimEnd().split('\n')[1]}],issue_search:{},issues:[]}}))));
    assert.equal(unwrap(JSON.parse(f.run(args))).outcomes[0].accepted,true);
    assert.equal(f.sql('SELECT scan_id FROM submission_sessions WHERE id=?',sessionId)[0].scan_id,id);
    f.exec(`UPDATE submission_sessions SET scan_id=NULL WHERE id='${sessionId}'`);
    assert.equal(JSON.parse(f.run(['submission','status','--session',sessionId])).sessions[0].scan_id,id);
  } else if(family==='match') {
    f.run(['tracker-import','jira'],[{key:'BUG-1',summary:'Serialization round trip per item',description:'Repeated serialization in src/a.js cost',status:'Open',url:'https://tracker.example/BUG-1'}]);f.run(['match']);
    const batch=JSON.parse(f.run(['match','prepare'])).batches[0];assert.ok(batch.assignments.length>=2);
    sessionId=batch.sessionId;args=['match','submit',sessionId,'--owner',batch.owner,'--file',file];
    fs.writeFileSync(file,JSON.stringify(batch.assignments.map((t,i)=>({taskId:t.finding.id,result:i?{}:[]}))));
    assert.equal(JSON.parse(f.run(args)).outcomes[0].accepted,true);
  } else if(family==='legacy-triage') {
    f.run(['auto-triage','start',ids.slice(0,2).join(','),'--runner','claude']);
    const batch=JSON.parse(f.run(['auto-triage','batch',1,'--json'])),work=batch.work[0];
    args=work.submitArgs.map(v=>v==='<result-file>'?file:v);sessionId=args[2];
    fs.writeFileSync(file,JSON.stringify(ids.slice(0,2).map((id,i)=>({taskId:id,result:i?{}:{id,verdict:'real',severity:'high',type:'logic',fix_loc:2,issue:null,issue_search:{},note:'Pinned source checked'}}))));
    assert.equal(JSON.parse(f.run(args)).outcomes[0].accepted,true);
  } else {
    args=['verification-submit',ids[0],'--repo','acme/toy','--base',f.git('rev-parse','HEAD'),'--operation','malformed-verification','--file',file];
  }
  // A missing file is an ordinary read failure and never consumes a validation attempt.
  fs.rmSync(file,{force:true});assert.notEqual(f.cmd(args).status,0);
  fs.writeFileSync(file,'{');
  for(let malformed=1;malformed<=3;malformed++) {
    const result=unwrap(JSON.parse(f.run(args)));sessionId ??=result.sessionId ?? f.sql("SELECT id FROM submission_sessions WHERE operation='malformed-verification'")[0].id;
    assert.equal(result.error.code,'invalid_json');assert.equal(result.error.retryable,family==='verification'?malformed<3:malformed<2);
    const state=JSON.parse(f.run(['submission','status','--session',sessionId])).sessions[0];
    assert.deepEqual(result.unresolved,state.unresolved);assert.ok(result.unresolved.length);
    for(const task of state.tasks) {
      if(task.accepted) {assert.equal(task.attempts,1);continue;}
      assert.equal(task.attempts,Math.min(3,malformed+(family==='verification'?0:1)));
      assert.deepEqual(task.error,result.outcomes.find(o=>o.taskId===task.taskId).error);
    }
    const attempts=JSON.parse(f.run(['submission','export','--session',sessionId])).sessions[0].attempts;
    const latest=JSON.parse(attempts[attempts.length-1].outcome_json);assert.deepEqual(latest,result);
    assert.equal(JSON.parse(attempts[attempts.length-1].payload_json).rawResult,'{');
  }
  if(family!=='verification') assert.equal(f.sql('SELECT COUNT(*) n FROM submission_receipts WHERE session_id=?',sessionId)[0].n,1);
  else assert.equal(f.sql('SELECT COUNT(*) n FROM verification_outcomes')[0].n,0);
});
