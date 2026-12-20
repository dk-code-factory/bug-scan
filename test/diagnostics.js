'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const D=require('../bin/lib/diagnostics');
const url=(n=101)=>`https://github.com/dk-code-factory/bug-scan/issues/${n}`;
const existing={url:url(),state:'CLOSED',body:'Grouped parser rejects valid wrapped JSON, not an invalid evidence quote.',title:'Grouped parser failure',kind:'issue'};
const release=(tag)=>({tag,url:`https://github.com/dk-code-factory/bug-scan/releases/tag/${tag}`,publishedAt:'2026-12-01T00:00:00Z',draft:false,prerelease:false});
function fixture(t,extra={},installedVersion='2.7.3') {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close()); D.migrate(db);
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
const resolve=(f,more={})=>f.service.resolve(f.id,{match:'none',authorized:true,rationale:'Read full candidate triggers; none is this grouped decoder defect.',...more});
test('confirmed new defect uses reviewed draft and retains local raw evidence',async t=>{
  const f=fixture(t); await f.service.search(f.id);
  assert.equal((await resolve(f)).status,'known_open_problem');
  assert.equal(f.sent.length,1);assert.match(f.sent[0].body,/bug-scan-defect-/);
  assert.doesNotMatch(JSON.stringify(f.sent),/SECRET|private\/repo/);
  assert.equal(f.service.list()[0].issue.url,url());
  assert.equal(f.service.inspect(f.id).events[0].job_id,'job-2');
});
test('duplicate report is selected by supervisor trigger comparison without creation',async t=>{
  const f=fixture(t,{search:async()=>[existing]});await f.service.search(f.id);
  assert.equal((await resolve(f,{match:existing.url})).status,'release_status_unknown');
  assert.equal(f.sent.length,0);
  assert.match(JSON.parse(f.db.prepare('SELECT decision_json FROM diagnostic_reports').get().decision_json).rationale,/triggers/);
});
test('merged fix without published containment remains unreleased',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4')],contains:async()=>false});await f.service.search(f.id);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(r.status,'fixed_but_unreleased');assert.equal(r.upgrade,undefined);
});
test('published release ancestry establishes fixed version and upgrade for older installation',async t=>{
  const comparisons=[];
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.5'),release('v2.7.3'),release('v2.7.4')],contains:async(sha,tag)=>{comparisons.push([sha,tag]);return tag!=='v2.7.3';}});await f.service.search(f.id);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(r.status,'fixed_in_release');assert.equal(r.fixedVersion,'2.7.4');assert.match(r.upgrade,/2\.7\.4/);
  assert.deepEqual(comparisons.map((r)=>r[0]),['abc','abc','abc']);
  assert.match(r.release,/v2\.7\.4$/);
});
test('already-fixed installed release is a recurrence, not an upgrade recommendation',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4'),release('v2.7.5')],contains:async()=>true},'2.7.5');await f.service.search(f.id);
  const r=await resolve(f,{match:existing.url,fix:102});assert.equal(r.status,'recurrence');assert.equal(r.upgrade,undefined);
});
test('unknown installed build and failed release check cannot claim an upgrade will fix it',async t=>{
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4')],contains:async()=>true},'2.7.5');await f.service.search(f.id);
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
  const f=fixture(t);await f.service.search(f.id);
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
  const f=fixture(t,{search:async()=>visible});await f.service.search(f.id);
  f.provider.create=async(draft)=>{f.sent.push(draft);visible=[{...existing,body:draft.body}];throw Error('response lost after write');};
  assert.equal((await resolve(f)).status,'uncertain');
  assert.equal((await resolve(f)).status,'release_status_unknown');assert.equal(f.sent.length,1);
  f.db.prepare("UPDATE diagnostic_reports SET issue_json=NULL,state='creating',owner='99999999:crashed'").run();visible=[];
  assert.equal((await resolve(f)).status,'uncertain');assert.equal(f.sent.length,1);
});
test('changed candidates and missing authorization prevent publication',async t=>{
  const f=fixture(t);await f.service.search(f.id);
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
  const f=fixture(t,{search:async()=>[existing],releases:async()=>[release('v2.7.4')],contains:async()=>true});await f.service.search(f.id);
  assert.equal((await resolve(f,{match:existing.url,fix:102})).status,'fixed_in_release');
  const other=D.create({db:()=>f.db,installedVersion:'2.7.4',provider:f.provider});
  const id=other.record({key:'recurrence',phase:'triage',code:'internal_error',message:'same cause in new version'});f.assess(other,id);
  assert.equal((await other.resolve(id)).status,'recurrence');
  assert.equal(f.service.list().find((r)=>r.version==='2.7.3').outcome.status,'fixed_in_release');assert.equal(f.sent.length,0);
});
