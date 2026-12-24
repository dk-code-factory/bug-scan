'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const D=require('../bin/lib/diagnostics');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const url=(n=101)=>`https://github.com/dk-code-factory/bug-scan/issues/${n}`;
const existing={url:url(),state:'CLOSED',body:'Grouped parser rejects valid wrapped JSON, not an invalid evidence quote.',title:'Grouped parser failure',kind:'issue'};
const release=(tag)=>({tag,url:`https://github.com/dk-code-factory/bug-scan/releases/tag/${tag}`,publishedAt:'2026-12-01T00:00:00Z',draft:false,prerelease:false});
function fixture(t,extra={},installedVersion='2.7.3',file=':memory:') {
  const db=new DatabaseSync(file); t.after(()=>db.close()); D.migrate(db);
  const sent=[];
  const provider={search:async()=>[],create:async(draft)=>{sent.push(draft);return {...existing,state:'OPEN',body:draft.body};},
    get:async()=>existing,pull:async()=>({url:'https://github.com/dk-code-factory/bug-scan/pull/102',mergedAt:'2026-12-01',mergeCommit:'abc'}),
    releases:async()=>[],contains:async()=>false,...extra};
  const service=D.create({db:()=>db,installedVersion,provider});
  const id=service.record({key:'failure-1',phase:'triage',code:'internal_error',message:'private/repo credential=SECRET: parser rejects valid object',scanId:7,jobId:'job-2'});
  const assess=(s=service,i=id)=>s.assess(i,{classification:'plugin_defect',rationale:'Synthetic valid JSON is rejected by the grouped decoder.',cause:'parser-grouped-valid-json',sanitized:true,report:{title:'Grouped decoder rejects valid wrapped objects',body:'Version 2.7.3, triage. Synthetic wrapped valid JSON is rejected; expected acceptance. Recovery leaves the task failed.',queries:['grouped parser']}});
  assess();
  return {db,provider,service,id,sent,assess};
}
async function search(f) { f.searchId=(await f.service.search(f.id)).searchId; }
const resolve=(f,more={})=>f.service.resolve(f.id,{searchId:f.searchId,match:'none',authorized:true,rationale:'Read full candidate triggers; none is this grouped decoder defect.',...more});
test('confirmed new defect uses reviewed draft and retains local raw evidence',async t=>{
  const f=fixture(t); await search(f);
  assert.equal((await resolve(f)).status,'known_open_problem');
  assert.equal(f.sent.length,1);assert.match(f.sent[0].body,/bug-scan-defect-/);
  assert.doesNotMatch(JSON.stringify(f.sent),/SECRET|private\/repo/);
  assert.equal(f.service.list()[0].issue.url,url());
  assert.equal(f.service.inspect(f.id).events[0].job_id,'job-2');
});
test('duplicate report is selected by supervisor trigger comparison without creation',async t=>{
  const f=fixture(t,{search:async()=>[existing]});await search(f);
  assert.equal((await resolve(f,{match:existing.url})).status,'release_status_unknown');
  assert.equal(f.sent.length,0);
  assert.match(JSON.parse(f.db.prepare('SELECT decision_json FROM diagnostic_reports').get().decision_json).rationale,/triggers/);
});
test('merged fix without published containment remains unreleased',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4')],contains:async()=>false});await search(f);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(r.status,'fixed_but_unreleased');assert.equal(r.upgrade,undefined);
});
test('published release ancestry establishes fixed version and upgrade for older installation',async t=>{
  const comparisons=[];
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.5'),release('v2.7.3'),release('v2.7.4')],contains:async(sha,tag)=>{comparisons.push([sha,tag]);return tag!=='v2.7.3';}});await search(f);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(r.status,'fixed_in_release');assert.equal(r.fixedVersion,'2.7.4');assert.match(r.upgrade,/2\.7\.4/);
  assert.deepEqual(comparisons.map((r)=>r[0]),['abc','abc','abc']);
  assert.match(r.release,/v2\.7\.4$/);
});
test('refreshing a linked issue updates the report and selects a newer fixed branch',async t=>{
  const f=fixture(t,{releases:async()=>['v2.8.1','v2.7.6','v2.8.0'].map(release),contains:async(sha,tag)=>tag!=='v2.8.0'},'2.8.0');
  await search(f);await resolve(f);
  assert.equal(f.service.list()[0].issue.state,'OPEN');
  const result=await resolve(f,{fix:102});
  assert.deepEqual(f.service.list()[0].issue,existing);
  assert.equal(result.status,'fixed_in_release');
  assert.equal(result.fixedVersion,'2.8.1');
});
test('already-fixed installed release is a recurrence, not an upgrade recommendation',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4'),release('v2.7.5')],contains:async()=>true},'2.7.5');await search(f);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(r.status,'recurrence');assert.equal(r.upgrade,undefined);
});
test('unknown installed build and failed release check cannot claim an upgrade will fix it',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4')],contains:async()=>true},'2.7.5');await search(f);
  assert.equal((await resolve(f,{match:existing.url,fix:102})).status,'release_status_unknown');
  f.provider.contains=async()=>{throw Error('offline');};assert.equal((await resolve(f,{fix:102})).status,'release_status_unknown');assert.equal(f.sent.length,0);
});
test('failed duplicate search retains draft and never creates a report',async t=>{
  const f=fixture(t,{search:async()=>{throw Error('authentication');}});
  const r=await resolve(f);assert.equal(r.status,'search_failed');assert.ok(r.draft.body);assert.equal(f.sent.length,0);
  assert.equal(f.db.prepare('SELECT search_json FROM diagnostic_reports').get().search_json,null);
});
test('repeated and concurrent supervisors create at most one report',async t=>{
  let unblock,entered,deadline;
  const barrier=new Promise((r)=>{unblock=r;}),started=new Promise((resolve,reject)=>{entered=resolve;deadline=setTimeout(()=>reject(Error('create was not reached')),2000);});
  const f=fixture(t);await search(f);
  f.provider.create=async(draft)=>{f.sent.push(draft);entered();await barrier;return {...existing,body:draft.body};};
  const first=resolve(f);
  try {
    await started;
    assert.equal((await resolve(f)).status,'busy');
    f.service.record({key:'failure-2',phase:'triage',code:'internal_error',message:'private/repo credential=SECRET: parser rejects valid object',scanId:7,jobId:'job-2'});
  } finally { clearTimeout(deadline);unblock();await first; }
  await first;await resolve(f);assert.equal(f.sent.length,1);assert.equal(f.service.list()[0].occurrences,2);
});
test('ambiguous create and dead-supervisor intent reconcile without another create',async t=>{
  let visible=[];
  const f=fixture(t,{search:async()=>visible});await search(f);
  f.provider.create=async(draft)=>{f.sent.push(draft);visible=[{...existing,body:draft.body}];throw Error('response lost after write');};
  assert.equal((await resolve(f)).status,'uncertain');
  assert.equal((await resolve(f)).status,'release_status_unknown');assert.equal(f.sent.length,1);
  f.db.prepare("UPDATE diagnostic_reports SET issue_json=NULL,state='creating',owner=?").run(JSON.stringify({pid:99999999,birth:'dead-process'}));visible=[];
  assert.equal((await resolve(f)).status,'uncertain');assert.equal(f.sent.length,1);
});
test('changed candidates and missing authorization prevent publication',async t=>{
  const f=fixture(t);await search(f);
  assert.equal((await resolve(f,{authorized:false})).status,'authorization_required');
  f.provider.search=async()=>[existing];
  assert.equal((await resolve(f)).status,'needs_assessment');assert.equal(f.sent.length,0);
});
test('correctly rejected evidence is expected and cannot publish without diagnosis',async t=>{
  const f=fixture(t);
  const id=f.service.record({key:'bad-quote',phase:'triage',code:'invalid_evidence',message:'quote does not match pinned lines'});
  assert.equal(f.service.inspect(id).classification,'expected');assert.equal(f.service.list().some((r)=>r.signature===id),false);
  await assert.rejects(f.service.resolve(id,{authorized:true,match:'none'}),/supervisor-confirmed/);assert.equal(f.sent.length,0);
});
test('shared cause keeps version-specific release outcomes and reuses the issue',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4')],contains:async()=>true});await search(f);
  assert.equal((await resolve(f,{match:existing.url,fix:102})).status,'fixed_in_release');
  const other=D.create({db:()=>f.db,installedVersion:'2.7.4',provider:f.provider});
  const id=other.record({key:'failure-1',phase:'triage',code:'internal_error',message:'same cause in new version'});f.assess(other,id);
  assert.equal((await other.resolve(id)).status,'recurrence');
  assert.equal(f.service.list().find((r)=>r.version==='2.7.3').outcome.status,'fixed_in_release');assert.equal(f.sent.length,0);
});
test('a claim rereads another process uncertain write committed after the initial snapshot',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-diagnostic-race-'));
  const file=path.join(dir,'ledger.db'),writes=path.join(dir,'writes');
  const f=fixture(t,{},'2.7.3',file);t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  await search(f);
  let injected=false;
  const wrapped={prepare(sql) {
    if (!injected && sql.startsWith('UPDATE diagnostic_reports SET owner=?')) {
      injected=true;
      const script=`const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs');const D=require(${JSON.stringify(require.resolve('../bin/lib/diagnostics'))});const db=new DatabaseSync(${JSON.stringify(file)});const s=D.create({db:()=>db,installedVersion:'2.7.3',provider:{search:async()=>[],create:async()=>{fs.appendFileSync(${JSON.stringify(writes)},'create\\n');throw Error('lost response');}}});s.resolve(${JSON.stringify(f.id)},{searchId:${JSON.stringify(f.searchId)},match:'none',authorized:true,rationale:'no matching cause'}).then(r=>{if(r.status!=='uncertain')process.exitCode=1;db.close();}).catch(e=>{console.error(e);process.exitCode=1;db.close();});`;
      const child=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:5000});
      assert.equal(child.status,0,child.error || child.stderr);
    }
    return f.db.prepare(sql);
  }};
  const competing=D.create({db:()=>wrapped,installedVersion:'2.7.3',provider:f.provider});
  const r=await competing.resolve(f.id,{searchId:f.searchId,match:'none',authorized:true,rationale:'no matching cause'});
  assert.equal(r.status,'uncertain');assert.equal(f.sent.length,0);assert.equal(fs.readFileSync(writes,'utf8'),'create\n');
});
test('a reused PID does not retain the crashed supervisor claim',async t=>{
  const f=fixture(t);await search(f);
  f.db.prepare("UPDATE diagnostic_reports SET state='uncertain',owner=?").run(JSON.stringify({pid:4242,birth:'old-birth',nonce:'old-owner'}));
  const s=D.create({db:()=>f.db,installedVersion:'2.7.3',provider:f.provider,identity:(pid)=>pid===4242?'new-birth':'this-birth'});
  assert.equal((await s.resolve(f.id)).status,'uncertain');assert.equal(f.sent.length,0);
  assert.equal(f.db.prepare('SELECT owner FROM diagnostic_reports').get().owner,null);
});
test('assessment cannot change the cause or classification of an owned report',t=>{
  const f=fixture(t);
  f.db.prepare('UPDATE diagnostic_reports SET owner=?').run('active-owner');
  assert.throws(()=>f.service.assess(f.id,{classification:'expected',rationale:'competing diagnosis'}),/owned/);
  assert.equal(f.service.inspect(f.id).classification,'plugin_defect');
});
test('corrected diagnosis drops the previous cause release outcome',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4')],contains:async()=>true});await search(f);
  assert.equal((await resolve(f,{match:existing.url,fix:102})).status,'fixed_in_release');
  f.service.assess(f.id,{classification:'unknown',rationale:'The original trigger was disproved.'});
  let row=f.service.list().find((r)=>r.signature===f.id);assert.equal(row.outcome,null);assert.equal(row.issue,null);
  f.service.assess(f.id,{classification:'plugin_defect',rationale:'A different synthetic trigger was confirmed.',cause:'different-component-trigger',sanitized:true,report:{title:'Different component rejects input',body:'Synthetic input is rejected by a different component.'}});
  row=f.service.list().find((r)=>r.signature===f.id);assert.equal(row.outcome,null);assert.equal(row.issue,null);
  f.provider.search=async()=>{throw Error('offline');};assert.equal((await resolve(f)).status,'search_failed');
  assert.equal(f.service.list().find((r)=>r.signature===f.id).outcome,null);
});
test('published prerelease containment counts as shipped while a draft does not',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[{...release('v2.8.0'),draft:true},{...release('v2.7.4-rc.2'),prerelease:true},{...release('v2.7.4-rc.1'),prerelease:true}],contains:async()=>true});await search(f);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(r.status,'fixed_in_release');assert.equal(r.fixedVersion,'2.7.4-rc.1');assert.equal(r.prerelease,true);assert.match(r.upgrade,/prerelease/);
});
test('build metadata releases are checked for shipment and exact installed recurrence',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4+build.1')],contains:async()=>true});await search(f);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(r.status,'fixed_in_release');assert.equal(r.fixedVersion,'2.7.4+build.1');
  const s=D.create({db:()=>f.db,installedVersion:'2.7.4+build.1',provider:f.provider});
  const id=s.record({key:'metadata-version',phase:'triage',message:'synthetic recurrence'});f.assess(s,id);
  assert.equal((await s.resolve(id)).status,'recurrence');
  const other=D.create({db:()=>f.db,installedVersion:'2.7.4+build.2',provider:f.provider});
  const otherId=other.record({key:'other-metadata',phase:'triage',message:'unverified build'});f.assess(other,otherId);
  assert.equal((await other.resolve(otherId)).status,'release_status_unknown');
});
test('an unversioned published tag cannot produce a false unreleased conclusion',async t=>{
  let checked=false;
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('release-december')],contains:async()=>{checked=true;return true;}});await search(f);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(checked,true);assert.equal(r.status,'release_status_unknown');assert.equal(r.fixedTag,'release-december');assert.equal(r.upgrade,undefined);
});

test('another supervisor cannot replace the search that approved a new issue',async t=>{
  const f=fixture(t);
  await search(f);
  f.provider.search=async()=>[existing];
  const other=D.create({db:()=>f.db,installedVersion:'2.7.3',provider:f.provider});
  const reviewed=await other.search(f.id);
  const stale=await resolve(f);
  assert.equal(stale.status,'needs_assessment');
  assert.equal(stale.searchId,reviewed.searchId);
  assert.equal((await resolve(f,{searchId:undefined})).status,'needs_assessment');
  assert.equal((await resolve(f,{searchId:reviewed.searchId,match:existing.url})).status,'release_status_unknown');
  assert.equal(f.sent.length,0);
});

test('a title-only change requires another candidate assessment',async t=>{
  const f=fixture(t,{search:async()=>[existing]});
  await search(f);
  f.provider.search=async()=>[{...existing,title:'Different trigger'}];
  const stale=await resolve(f);
  assert.equal(stale.status,'needs_assessment');
  assert.notEqual(stale.searchId,f.searchId);
  assert.equal(f.sent.length,0);
});
