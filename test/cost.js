'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const C = require('../bin/lib/cost');
const price = (model,runner,u) => ({ usd:(u.input*3+u.output*15+u.cacheRead*.3+u.cacheWrite*3.75)/1e6 });
const desc = { operation:'scan-1', stage:'review', model:'m', runner:'codex', units:100, workload:'100 LOC' };
function database() { const d = new DatabaseSync(':memory:'); d.exec('CREATE TABLE agent_runs(id INTEGER)'); C.migrate(d); return d; }
test('cold forecasts preserve prompt tokens without inventing unsupported cache writes', () => {
  const units=9240, raw=C.estimate({...desc,runner:'claude',units},[],[],price);
  for (const runner of ['agy','gemini','codex','copilot']) {
    const e=C.estimate({...desc,runner,units},[],[],price);
    assert.equal(e.usage.cacheWrite,0,runner);
    assert.equal(e.usage.input,raw.usage.input+raw.usage.cacheWrite,runner);
    assert.equal(e.usage.cacheRead,raw.usage.cacheRead,runner);
    assert.equal(e.tokens,raw.tokens,runner);
    assert.match(e.basis,/pooled.*model\/effort/);
    assert.match(e.basis,/thinking/);
  }
  for (const runner of ['claude','opencode','cursor']) assert.equal(C.estimate({...desc,runner,units},[],[],price).usage.cacheWrite,raw.usage.cacheWrite);
  const e=C.estimate({...desc,runner:'agy'},[],[],()=>({usd:1,estimated:true,fallback:false,source:'list'}));
  assert.match(e.basis,/list-price equivalent/); assert.doesNotMatch(e.basis,/unresolved model/);
  assert.match(C.estimate(desc,[],[],()=>({usd:1,estimated:true,fallback:true,source:'fallback'})).basis,/unresolved model/);
});

test('attempt summaries separate charges, estimates, failures, retries and missing data', () => {
  const row={scan_id:1,unit:'7',kind:'review',ok:1,input_tokens:10,output_tokens:20,cache_read:30,cache_write:0,usd:1,usd_source:'reported'};
  const rows=[{...row,ok:0,usd:2,usd_source:'fallback'}, {...row,usd:3,usd_source:'list'},
    {...row,unit:'8',usd:4}, {...row,unit:'8',kind:'fix',usd:5,usd_source:'list'},
    {...row,scan_id:2,usd:6,usd_source:null}];
  const s=C.summarizeAttempts(rows);
  assert.equal(s.usd,20); assert.equal(s.successfulUsd,18); assert.equal(s.failedUsd,2);
  assert.equal(s.retryUsd,8); assert.equal(s.unclassifiedUsd,0);
  assert.deepEqual(s.sources,{reported:4,list:8,fallback:2,legacy:6});
  assert.deepEqual(s.usage,{input:50,output:100,cacheRead:150,cacheWrite:0});
  assert.equal(s.missingUsage,0); assert.equal(s.missingUsd,0);
  const partial=C.summarizeAttempts([...rows,{...row,unit:'9',usd:null,input_tokens:null}]);
  assert.equal(partial.usd,null); assert.equal(partial.knownUsd,20); assert.equal(partial.missingUsd,1); assert.equal(partial.missingUsage,1);
  assert.equal(partial.successfulUsd,null);
  const zero=C.summarizeAttempts([{...row,usd:0,input_tokens:0,output_tokens:0,cache_read:0}]);
  assert.equal(zero.usd,0); assert.equal(zero.missingUsage,0);
  assert.equal(C.summarizeAttempts([]).usd,0);
  const charge=C.summarizeAttempts([{...row,input_tokens:null,output_tokens:null,usd:4}]);
  assert.equal(charge.usd,4); assert.equal(charge.missingUsage,1); assert.equal(charge.sourceCounts.reported,1);
  const workflow=C.summarizeAttempts([{...row,ok:undefined,input_tokens:null,usd:null,known_usd:2,usd_source:'list'}]);
  assert.equal(workflow.usd,null); assert.equal(workflow.knownUsd,2); assert.equal(workflow.unclassifiedUsd,null);
});

test('agy forecasts use measured model/effort thinking rates before the pooled prior', () => {
  const spec={...desc,runner:'agy',model:'agy:gemini-4-neon-high',effort:'high',protocol:'review-v1',units:200};
  const record={signature:C.signature(spec),units:100,usage_json:JSON.stringify({input:1000,output:9000,cacheRead:2000,cacheWrite:0}),usd:2,missing:0};
  const measured=C.estimate(spec,[record],[],price);
  assert.equal(measured.observations,1); assert.equal(measured.usage.output,18000); assert.equal(measured.usage.cacheWrite,0); assert.equal(measured.usd,4);
  for (const change of [{effort:'low'},{model:'agy:gemini-4-carbon-high'},{protocol:'review-v2'}]) {
    assert.equal(C.estimate({...spec,...change},[record],[],price).observations,0);
  }
});

test('pricing-source migration preserves historical dollars and unknown provenance', () => {
  const d=new DatabaseSync(':memory:');
  try {
    d.exec('CREATE TABLE agent_runs(id INTEGER,usd REAL,usd_estimated INTEGER); INSERT INTO agent_runs VALUES(1,2,0)');
    C.migrate(d); C.migrate(d);
    const row=d.prepare('SELECT * FROM agent_runs').get();
    assert.equal(row.usd,2); assert.equal(row.usd_source,null);
    assert.equal(C.summarizeAttempts([row]).sources.legacy,2);
  } finally { d.close(); }
});
test('threshold precedence, inheritance, disabled mode and input validation', () => {
  assert.deepEqual(C.effective(undefined,undefined,undefined),{ thresholdUsd:50,source:'default' });
  assert.equal(C.effective(undefined,undefined,10).source,'user');
  assert.equal(C.effective(undefined,null,10).thresholdUsd,null);
  assert.equal(C.effective(80,20,10).source,'run');
  assert.equal(C.threshold('inherit',true),undefined); assert.equal(C.threshold('off'),null);
  for (const v of ['',-1,'nan',Infinity,true]) assert.throws(() => C.threshold(v));
});
test('exact boundary, only best estimate triggers, notice once and persistent admission', () => {
  const d=database(), notices=[];
  for (const [stage,usd,allowed] of [['a',50,true],['b',50.001,false],['c',49,true]]) {
    const e={ ...C.estimate(desc,[],[],price),stage,usd,range:[0,200] };
    assert.equal(C.admit(d,e,{thresholdUsd:50,source:'default'},(s) => notices.push(s)),allowed);
    assert.equal(C.admit(d,e,{thresholdUsd:0,source:'run'},(s) => notices.push(s)),allowed);
  }
  assert.equal(notices.length,3);
  d.prepare("UPDATE cost_stages SET status='approved',approved='now' WHERE stage='b'").run();
  assert.equal(C.admit(d,{...desc,stage:'b'},{thresholdUsd:0},() => assert.fail()),true);
  d.close();
});
test('off emits no notice; preflight does not mark a stage started', () => {
  const d=database(), e={...C.estimate(desc,[],[],price),usd:100};
  assert.equal(C.admit(d,e,{thresholdUsd:null},() => assert.fail(),false),true);
  assert.equal(d.prepare('SELECT status FROM cost_stages').get().status,'approved'); d.close();
});
test('competing preflights use the winning persisted estimate for admission', () => {
  const d=database(), config={thresholdUsd:50}, notices=[];
  try {
    const high={...C.estimate(desc,[],[],price),usd:100};
    const low={...high,usd:1};
    assert.equal(C.admit(d,high,config,(s)=>notices.push(s),false),false);
    assert.equal(C.admit(d,low,config,()=>assert.fail()),false);
    const row=d.prepare('SELECT * FROM cost_stages').get();
    assert.equal(row.status,'pending'); assert.equal(JSON.parse(row.estimate_json).usd,100);
    assert.equal(row.started,null); assert.equal(notices.length,1);
    const admitted={...low,stage:'other'};
    assert.equal(C.admit(d,admitted,config,()=>{},false),true);
    assert.equal(C.admit(d,{...high,stage:'other'},config,()=>assert.fail()),true);
    assert.equal(d.prepare("SELECT status FROM cost_stages WHERE stage='other'").get().status,'started');
  } finally { d.close(); }
});
test('history matches complete protocol/model/effort, keeps cached tokens and missing usage separate', () => {
  const signature=C.signature(desc);
  const record={ signature,units:50,usage_json:JSON.stringify({input:10,output:20,cacheRead:1000,cacheWrite:4}),usd:3,missing:0 };
  const e=C.estimate(desc,[record],[],price);
  assert.equal(e.usd,6); assert.equal(e.usage.cacheRead,2000); assert.equal(e.tokens,2068);
  assert.equal(C.estimate({...desc,effort:'high'},[record],[],price).observations,0);
  assert.equal(C.estimate({...desc,protocol:'v2'},[record],[],price).observations,0);
  assert.equal(C.estimate(desc,[{...record,missing:1}],[record],price).basis,'compatible other-repository history');
  assert.equal(C.estimate(desc,[{...record,missing:1}],[],price).missingObservations,1);
  assert.equal(C.estimate({...desc,units:0},[],[],price).usd,0);
});
test('historical replay uses only earlier observations', () => {
  const rec=(operation,usd,ended) => ({operation,stage:'review',signature:C.signature(desc),units:100,usage_json:JSON.stringify({input:10,output:10,cacheRead:100,cacheWrite:0}),usd,missing:0,ended});
  const r=C.replay([rec('new',100,'2026-02'),rec('old',1,'2026-01')],price);
  assert.equal(r.rows[0].operation,'old'); assert.equal(r.rows[1].forecast,1); assert.equal(r.missedExpensive,1);
});

test('Workflow usage counts repeated cached context once per message and keeps stages separate', () => {
  const W=require('../bin/lib/cost-workflow'), fs=require('node:fs'), os=require('node:os'), path=require('node:path');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-cost-workflow-')), file=path.join(dir,'a.jsonl');
  try {
    const message={type:'assistant',timestamp:'2026-12-01',message:{id:'one',model:'m',usage:{input_tokens:5,output_tokens:2,cache_read_input_tokens:100}}};
    fs.writeFileSync(file,[{type:'user',message:{content:'Run node cli -C /repo plan-context 1'}},message,message,{...message,message:{...message.message,id:'two'}}].map(JSON.stringify).join('\n'));
    const [row]=W.rows([{path:file}],()=>1);
    assert.equal(row.kind,'plan'); assert.equal(row.cache_read,200); assert.equal(row.input_tokens,10); assert.equal(row.usd,2);
    const absent={type:'assistant',timestamp:'2026-12-02',message:{id:'missing',model:'m'}};
    fs.appendFileSync(file,'\n'+JSON.stringify(absent)+'\n'+JSON.stringify(absent));
    const [partial]=W.rows([{path:file}],()=>1);
    assert.equal(partial.input_tokens,null); assert.equal(partial.known_input_tokens,10); assert.equal(partial.usd,2);
    fs.appendFileSync(file,'\n'+JSON.stringify({...message,message:{...message.message,id:'missing'}}));
    const [completed]=W.rows([{path:file}],()=>1);
    assert.equal(completed.input_tokens,15); assert.equal(completed.usd,3);
    assert.equal(completed.usd_source,'list');
    const [fallback]=W.rows([{path:file}],()=>1,()=> 'fallback');
    assert.equal(fallback.usd_source,'fallback'); assert.equal(fallback.usd,3);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('Workflow readers ignore non-object JSONL entries and retain task and usage records', () => {
  const W=require('../bin/lib/cost-workflow'), fs=require('node:fs'), os=require('node:os'), path=require('node:path');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-cost-records-')), file=path.join(dir,'a.jsonl');
  try {
    const task='Run node cli -C /repo plan-context 1';
    fs.writeFileSync(file,[null,42,false,'usage',{type:'user',message:{content:task}},null,
      {type:'assistant',message:{id:'one',model:'m',usage:{input_tokens:5,output_tokens:2}}},null].map(JSON.stringify).join('\n'));
    assert.equal(W.task(file),task);
    const [row]=W.rows([{path:file}],()=>1);
    assert.equal(row.kind,'plan'); assert.equal(row.input_tokens,5); assert.equal(row.output_tokens,2); assert.equal(row.usd,1);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('Workflow null required counts stay incomplete while retaining known token subtotals', () => {
  const W=require('../bin/lib/cost-workflow'), fs=require('node:fs'), os=require('node:os'), path=require('node:path');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-cost-null-')), file=path.join(dir,'a.jsonl');
  try {
    for (const usage of [{input_tokens:null,output_tokens:2},{input_tokens:5,output_tokens:null},{input_tokens:null,output_tokens:null}]) {
      fs.writeFileSync(file,JSON.stringify({type:'assistant',message:{id:'one',model:'m',usage}}));
      const [row]=W.rows([{path:file}],()=>1);
      assert.equal(row.input_tokens,null); assert.equal(row.known_input_tokens,usage.input_tokens || 0);
      assert.equal(row.output_tokens,usage.output_tokens || 0);
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('replay seeds earlier calibration without scoring it and never uses concurrent future completion', () => {
  const usage_json=JSON.stringify({input:10,output:10,cacheRead:100,cacheWrite:0});
  const seed={operation:'seed',stage:'review',signature:C.signature(desc),units:100,usage_json,usd:1,missing:0,started:'2026-01-01',ended:'2026-01-02'};
  const concurrent={...seed,operation:'concurrent',usd:100,started:'2026-02-15',ended:'2026-04-01'};
  const late={...seed,operation:'late',usd:100,started:'2026-03-01',ended:'2026-03-02'};
  const r=C.replay([late,concurrent,seed],price,50,{startAfter:'2026-02'});
  assert.equal(r.calibrationStages,1); assert.equal(r.stages,2);
  assert.equal(r.rows.find((x)=>x.operation==='late').forecast,1);
});

function contextFixture() {
  const d=database();
  d.exec(`CREATE TABLE files(scan_id INTEGER,path TEXT,blob_sha TEXT,state TEXT,reason TEXT,slices_json TEXT,slices_done TEXT);
    CREATE TABLE scans(id INTEGER,status TEXT,kind TEXT,cal_id INTEGER);
    CREATE TABLE triage_runs(id INTEGER,status TEXT);
    CREATE TABLE submission_sessions(id TEXT,operation TEXT,stage TEXT);
    CREATE TABLE submission_receipts(id TEXT,session_id TEXT);
    CREATE TABLE perf_trials(scan_id INTEGER,benchmark_id INTEGER,round INTEGER);
    CREATE TABLE perf_benchmarks(id INTEGER,status TEXT);
    CREATE TABLE calibrations(id INTEGER,init_id INTEGER,model TEXT,effort TEXT,profile_name TEXT,sample_json TEXT,sample_bytes INTEGER,medium_kb INTEGER,single INTEGER,init_opts TEXT,role TEXT,status TEXT);
    CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT);`);
  let reads=0;
  const hashes={a:'one\ntwo',b:'one\ntwo\nthree\nfour\n',test:'test\n'};
  const h={db:()=>d,tx:(fn)=>{d.exec('BEGIN IMMEDIATE');try{const r=fn(d);d.exec('COMMIT');return r;}catch(e){d.exec('ROLLBACK');throw e;}},
    cfgGet:(k)=>d.prepare('SELECT value FROM config WHERE key=?').get(k)?.value ?? null,
    cfgSet:(k,v)=>d.prepare('INSERT OR REPLACE INTO config VALUES(?,?)').run(k,v),
    catBlob:(sha)=>{reads++;return hashes[sha];},getScan:(id)=>({id,options_json:'{}',profile_hash:'p'}),scanSpec:()=>null,
    price,emit:()=>{},cachedComponent:()=>null,isTest:(p)=>p.startsWith('test/'),runnerOf:()=> 'codex',hash:JSON.stringify,calProtocol:()=> 'p',stateDir:()=>'/unused',cacheRoots:()=>[]};
  return {d,h,c:require('../bin/lib/cost-context').create(h),reads:()=>reads};
}
test('cold performance preview and replay use the admission rate per finding',()=>{
  for (const stage of ['review','alternatives']) {
    const job={...desc,operation:'job-1',mode:'perf',stage,units:1};
    const actual=C.estimate(job,[],[],price);
    assert.equal(actual.usage.cacheRead,Math.round(C.EMPIRICAL.rates['perf:assessment'].usage.cacheRead));
    assert.deepEqual(C.estimate({...job,operation:'preview'},[],[],price).usage,actual.usage);
    const history=[{operation:job.operation,stage,signature:actual.signature,units:1,missing:0,usd:10,ended:'2026-01'}];
    assert.equal(C.replay(history,price).rows[0].forecast,actual.usd);
  }
});
test('ensemble discovery counts components and review weights the selected chunk perspectives',()=>{
  const {d,h}=contextFixture();
  try {
    d.exec(`CREATE TABLE perf_scans(scan_id INTEGER,discovery_state TEXT);
      INSERT INTO perf_scans VALUES(1,'pending');
      CREATE TABLE chunks(id INTEGER PRIMARY KEY,scan_id INTEGER,state TEXT,items_json TEXT);
      INSERT INTO files VALUES(1,'a','a','pending',NULL,NULL,'[]'),(1,'b','b','pending',NULL,NULL,'[]');
      INSERT INTO chunks VALUES(1,1,'pending','[{"path":"a"}]'),(2,1,'pending','[{"path":"b"}]')`);
    const performance=require('../bin/lib/performance').snapshot('ensemble');
    const [a,b]=performance.components.map(({strategy})=>({strategy}));
    const plan={targets:[{path:'a',origins:[a,{...b,selected:false}]},{path:'b',origins:[a,b]}]};
    h.getScan=()=>({id:1,options_json:'{}',plan_json:JSON.stringify(plan)});
    h.scanSpec=()=>({performance});
    const c=require('../bin/lib/cost-context').create(h);
    assert.equal(c.descriptor('scan-1','discovery').units,18);
    h.cachedComponent=(_scan,component)=>component.strategy===a.strategy;
    assert.equal(c.descriptor('scan-1','discovery').units,12);
    h.cachedComponent=()=>true;
    assert.equal(c.descriptor('scan-1','discovery').units,0);
    plan.components=[{...a,reused_from:{scan:2}},b,performance.components[2]];
    assert.equal(c.descriptor('scan-1','discovery',true).units,12);
    h.cachedComponent=()=>false;
    d.exec("UPDATE perf_scans SET discovery_state='awaiting_selection'");
    assert.equal(c.descriptor('scan-1','discovery').units,0);
    d.exec("UPDATE perf_scans SET discovery_state='done'");
    assert.equal(c.descriptor('scan-1','review').units,2*2+4*3);
    d.exec(`DELETE FROM chunks; INSERT INTO chunks VALUES(3,1,'pending','[{"path":"a"},{"path":"b"}]')`);
    assert.equal(c.descriptor('scan-1','review').units,6*3);
  } finally { d.close(); }
});
test('read-only history must use compatible verification and ensemble protocols', t=>{
  const {d,h}=contextFixture();
  t.after(()=>d.close());
  const fs=require('node:fs'),path=require('node:path');
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'cost-shared-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'other');
  fs.mkdirSync(dir);
  const performance=require('../bin/lib/performance').snapshot('ensemble');
  h.scanSpec=()=>({performance});
  h.cacheRoots=()=>[root];
  d.exec("CREATE TABLE perf_scans(scan_id INTEGER,discovery_state TEXT); INSERT INTO files VALUES(1,'a','a','pending',NULL,NULL,'[]')");
  const c=require('../bin/lib/cost-context').create(h);
  const store=new DatabaseSync(path.join(dir,'codescan.db'));
  try {
    store.exec('CREATE TABLE cost_observations(signature TEXT,units REAL,usage_json TEXT,usd REAL,missing INTEGER,ended TEXT)');
    const add=store.prepare("INSERT INTO cost_observations VALUES(?,1,?,100,0,'2026-01')");
    const usage=JSON.stringify({input:1,output:1,cacheRead:0,cacheWrite:0});
    const verification={...desc,stage:'verification',protocol:C.verificationProtocol(true)};
    add.run(C.signature({...verification,protocol:'isolated-v1'}),usage);
    assert.equal(c.forecast(verification).observations,0);
    add.run(C.signature(verification),usage);
    assert.equal(c.forecast(verification).observations,1);
    for (const stage of ['discovery','review']) {
      const current=c.descriptor('scan-1',stage);
      const legacy=JSON.stringify({version:performance.version,instructions:performance.instructions,
        review:performance.review,assessment:performance.assessmentVersion,components:performance.components});
      add.run(C.signature({...current,protocol:legacy}),usage);
      assert.equal(c.forecast(current).observations,0);
      add.run(C.signature(current),usage);
      assert.equal(c.forecast(current).observations,1);
    }
  } finally { store.close(); }
});
test('verification harvest uses accepted submissions even after a failed exit',()=>{
  const {d,c}=contextFixture();
  try {
    d.exec(`DROP TABLE agent_runs;
      CREATE TABLE agent_runs(id INTEGER,cost_operation TEXT,cost_stage TEXT,input_tokens INTEGER,output_tokens INTEGER,usd REAL,started TEXT,ended TEXT,ok INTEGER);
      INSERT INTO agent_runs VALUES(1,'verification-a','verification',1,2,3,'2026-01','2026-02',1),
        (2,'verification-b','verification',3,4,5,'2026-01','2026-02',0);
      INSERT INTO submission_sessions VALUES('a','verification-a','verification'),('b','verification-b','verification');
      INSERT INTO submission_receipts VALUES('accepted','b');`);
    for (const operation of ['verification-a','verification-b']) {
      const e=C.estimate({...desc,operation,stage:'verification',units:1},[],[],price);
      C.admit(d,e,{thresholdUsd:null},()=>{});
    }
    c.harvest();
    assert.deepEqual(c.observations().map(r=>[r.operation,r.usd]),[['verification-b',5]]);
    assert.equal(JSON.parse(c.observations()[0].signature).protocol,C.verificationProtocol(true));
    d.exec("INSERT INTO submission_receipts VALUES('later','a')");
    c.harvest();
    assert.equal(c.observations().length,2);
  } finally { d.close(); }
});
test('disabled cost notices include the estimation progress message', () => {
  const {d,h}=contextFixture(), notices=[];
  try {
    h.emit=(s)=>notices.push(s);
    const context=require('../bin/lib/cost-context').create(h);
    context.ensure(desc.operation,desc.stage,{flag:'off',desc});
    assert.deepEqual(notices,[]);
    const next={...desc,operation:'scan-2'};
    assert.throws(()=>context.ensure(next.operation,next.stage,{flag:'0',desc:next}),{code:'COST_APPROVAL'});
    assert.match(notices[0],/^Estimating cost/);
    assert.match(notices[1],/APPROVAL run cost approve/);
  } finally { d.close(); }
});
test('performance compatibility includes frozen reviewer and prompt instructions', () => {
  const {d,h}=contextFixture();
  try {
    const original={model:'m',runner:'codex',prompt:'original',reviewer:{reply:'first'},performance:{strategy:'bidirectional',version:1,instructions:'discover'}};
    let spec=original; h.scanSpec=()=>spec;
    // create() captures scanSpec when constructed.
    const context=require('../bin/lib/cost-context').create(h);
    const first={...context.descriptor('scan-1','review'),units:100};
    const record={signature:C.signature(first),units:100,usage_json:JSON.stringify({input:1,output:1,cacheRead:0,cacheWrite:0}),usd:100,missing:0};
    assert.equal(C.estimate(first,[record],[],price).observations,1);
    for (const change of [{reviewer:{reply:'second'}},{prompt:'changed'}]) {
      spec={...original,...change};
      const next={...context.descriptor('scan-1','review'),units:100};
      assert.equal(C.estimate(next,[record],[],price).observations,0);
    }
  } finally { d.close(); }
});
test('blob LOC caching honors EOF, exclusions, incremental reuse, partial and completed work', () => {
  const {d,c,reads}=contextFixture();
  const put=d.prepare('INSERT INTO files VALUES(1,?,?,?,?,?,?)');
  for(const [p,sha,state,slices,done] of [['src/a','a','pending',null,'[]'],['src/b','b','partial','[{},{}]','[0]'],
    ['src/done','a','reviewed',null,'[]'],['src/reuse','a','unchanged',null,'[]'],['src/excluded','a','excluded',null,'[]'],['test/explicit','test','pending',null,'[]']]) put.run(p,sha,state,null,slices,done);
  assert.equal(c.scanLoc(1,true),5); assert.equal(c.scanLoc(1),9); assert.equal(reads(),3);
  assert.equal(c.descriptor('scan-1','review').units,5); d.close();
});
test('benchmark preflight sums all candidates and fixed rounds under one parent admission', () => {
  const {d,c}=contextFixture();
  const put=d.prepare('INSERT INTO calibrations VALUES(?,1,?,?,?,?,100000,8,0,?,?,?)');
  for(const [id,effort] of [[1,'low'],[2,'high']]) put.run(id,'codex:m',effort,'default',JSON.stringify([{path:'src/a',sha:'a'}]),JSON.stringify({fixed:true,sizes:[8,16,32]}),'fixed','running');
  const desc=c.descriptor('init-1','benchmark');
  assert.equal(desc.candidates.length,2); assert.equal(desc.units,12);
  assert.throws(()=>c.ensure('init-1','benchmark',{flag:'0'}),{code:'COST_APPROVAL'});
  assert.equal(d.prepare('SELECT COUNT(*) n FROM cost_stages').get().n,1);
  assert.equal(d.prepare('SELECT COUNT(*) n FROM agent_runs').get().n,0); d.close();
});

test('a lower run override applies before first worker admission; explicit approval survives it', () => {
  const d=database(), e={...C.estimate(desc,[],[],price),usd:40};
  assert.equal(C.admit(d,e,{thresholdUsd:50},()=>{},false),true);
  assert.equal(C.admit(d,e,{thresholdUsd:10},()=>{},false),false);
  d.prepare("UPDATE cost_stages SET status='approved',approved='now'").run();
  assert.equal(C.admit(d,e,{thresholdUsd:0},()=>{}),true); d.close();
});

test('cold LOC priming batches at most 64 blobs, reuses cache, and never caches unavailable blobs as zero', () => {
  const {d,h,c}=contextFixture(), batches=[];
  const put=d.prepare("INSERT INTO files VALUES(1,?,?,'pending',NULL,NULL,'[]')");
  for(let i=0;i<150;i++) put.run(`src/${i}`,`sha${i}`);
  h.countBlobs=(shas)=>{batches.push(shas.length);return new Map(shas.map((s)=>[s,2]));};
  assert.equal(c.scanLoc(1),300); assert.deepEqual(batches,[64,64,22]);
  assert.equal(c.scanLoc(1),300); assert.equal(batches.length,3);
  put.run('src/unavailable','absent'); h.countBlobs=(shas)=>new Map(shas.map((s)=>[s,null]));
  assert.throws(()=>c.scanLoc(1),/source Git blob unavailable/);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM cost_loc WHERE blob='absent'").get().n,0); d.close();
});

test('historical scan and calibration LOC reads are local-only, current source reads can fetch', () => {
  const {d,h}=contextFixture(), reads=[];
  try {
    d.exec(`INSERT INTO files VALUES(1,'src/a','a','reviewed',NULL,NULL,'[]'),
      (1,'src/b','b','excluded','performance: not selected',NULL,'[]');
      ALTER TABLE scans ADD COLUMN options_json TEXT;
      ALTER TABLE scans ADD COLUMN profile_hash TEXT;`);
    h.countBlobs=(shas,{historical})=>{
      reads.push({shas,historical}); return new Map(shas.map((sha)=>[sha,2]));
    };
    const context=require('../bin/lib/cost-context').create(h);
    assert.equal(context.descriptor('scan-1','review',true).units,2);
    assert.deepEqual(reads,[{shas:['a'],historical:true},{shas:['b'],historical:true}]);
    d.exec('DELETE FROM cost_loc'); reads.length=0;
    assert.equal(context.descriptor('scan-1','review').units,0);
    assert.ok(reads.length > 0); assert.ok(reads.every((r)=>r.historical === false));
    d.prepare(`INSERT INTO calibrations(id,model,sample_json,init_opts,status) VALUES(1,'codex:m',?,'{"fixed":true,"sizes":[8]}','done')`)
      .run(JSON.stringify([{path:'src/old',sha:'old'}]));
    reads.length=0;
    context.descriptor('calibration-1','calibration',true);
    assert.deepEqual(reads,[{shas:['old'],historical:true}]);
  } finally { d.close(); }
});

test('runner accounting distinguishes missing or partial usage from reported zero', () => {
  const {RUNNERS}=require('../bin/lib/runners');
  const shapes=[
    ['claude', (u)=>({result:'ok',...(u === undefined ? {} : {usage:u})}),{input_tokens:0,output_tokens:0},{input_tokens:1}],
    ['gemini', (u)=>({response:'ok',...(u === undefined ? {} : {stats:{models:{m:{tokens:u}}}})}),{prompt:0,candidates:0},{prompt:1}],
    ['agy', (u)=>({response:'ok',...(u === undefined ? {} : {usage:u})}),{input_tokens:0,output_tokens:0},{input_tokens:1}],
    ['copilot', (u)=>({type:'assistant.message',data:{content:'ok',...(u === undefined ? {} : {usage:u})}}),{inputTokens:0,outputTokens:0},{inputTokens:1}],
    ['cursor', (u)=>({result:'ok',...(u === undefined ? {} : {usage:u})}),{inputTokens:0,outputTokens:0},{inputTokens:1}],
    ['opencode', (u)=>[{type:'text',part:{text:'ok'}},{type:'step_finish',part:u === undefined ? {} : {tokens:u}}],{input:0,output:0},{input:1}],
  ];
  for (const [runner,shape,zero,partial] of shapes) {
    const parse=(u)=>{const events=shape(u);return RUNNERS[runner].parse((Array.isArray(events)?events:[events]).map(JSON.stringify).join('\n'));};
    assert.equal(parse().text,'ok',runner);
    assert.equal(parse().usage,null,runner);
    assert.equal(parse({}).usage,null,runner);
    assert.equal(parse(partial).usage,null,runner);
    assert.deepEqual(parse(zero).usage,{input:0,output:0,cacheRead:0,cacheWrite:0},runner);
  }
  assert.equal(RUNNERS.opencode.parse(JSON.stringify({type:'text',part:{text:'ok'}})).usage,null);
  assert.equal(RUNNERS.claude.parse(JSON.stringify({result:'ok',total_cost_usd:3})).costUsd,3);
});

test('whole-job history includes failed calibration spend without treating failed rounds as complete samples', () => {
  const {d,h}=contextFixture();
  try {
    d.exec(`DROP TABLE agent_runs;
      CREATE TABLE agent_runs(id INTEGER,scan_id INTEGER,kind TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read INTEGER,cache_write INTEGER,usd REAL,started TEXT,ended TEXT,cost_operation TEXT);
      ALTER TABLE scans ADD COLUMN options_json TEXT;
      ALTER TABLE scans ADD COLUMN profile_hash TEXT;`);
    d.prepare("INSERT INTO calibrations(id,init_id,model,profile_name,sample_json,sample_bytes,medium_kb,single,init_opts,role,status) VALUES(1,1,'codex:m','default',?,100,8,1,'{}','bracket','running')").run(JSON.stringify([{path:'src/a',sha:'a'}]));
    d.exec(`INSERT INTO scans VALUES(1,'done','calibration',1,'{}','p'),(2,'failed','calibration',1,'{}','p');
      INSERT INTO files VALUES(1,'src/a','a','reviewed',NULL,NULL,'[]');
      INSERT INTO agent_runs VALUES(1,1,'review',10,20,0,0,20,'2026-12-01','2026-12-02',NULL),(2,2,'review',30,40,0,0,40,'2026-12-03','2026-12-04',NULL);`);
    h.getScan=(id)=>d.prepare('SELECT * FROM scans WHERE id=?').get(id);
    const context=require('../bin/lib/cost-context').create(h);
    context.harvest();
    assert.equal(context.observations().some((r)=>r.operation==='init-1'),false);
    d.exec("UPDATE calibrations SET status='abandoned',init_id=NULL");
    require('../bin/lib/cost-context').create(h).harvest();
    assert.equal(context.observations().some((r)=>r.operation==='calibration-1'),false);
    d.exec("UPDATE calibrations SET status='done',init_id=1");
    context.harvest();
    const rows=context.observations(), job=rows.find((r)=>r.operation==='init-1');
    assert.equal(job.usd,60); assert.equal(job.missing,0);
    assert.deepEqual(JSON.parse(job.usage_json),{input:40,output:60,cacheRead:0,cacheWrite:0});
    assert.equal(rows.some((r)=>r.operation==='scan-2'),false);
    assert.equal(rows.find((r)=>r.operation==='scan-1').sample_only,1);
    const replay=C.replay(rows,price);
    assert.equal(replay.stages,1); assert.equal(replay.rows[0].actual,60);
    d.prepare('UPDATE calibrations SET sample_json=?').run(JSON.stringify([{path:'src/old',sha:'unavailable'}]));
    d.exec('DELETE FROM cost_observations');
    h.countBlobs=(shas)=>new Map(shas.map((sha)=>[sha,sha === 'unavailable' ? null : 2]));
    const fresh=require('../bin/lib/cost-context').create(h);
    const estimate=fresh.ensure('verification-fresh','verification',{flag:'off',desc:{...desc,operation:'verification-fresh',stage:'verification'}});
    assert.ok(estimate.usd > 0);
    assert.equal(fresh.observations().some((r)=>r.operation==='init-1'),false);
    assert.equal(d.prepare("SELECT COUNT(*) n FROM cost_loc WHERE blob='unavailable'").get().n,0);
  } finally { d.close(); }
});

test('assessment ignores unavailable historical source while requiring its current source', () => {
  const {d,h}=contextFixture();
  try {
    d.exec(`ALTER TABLE scans ADD COLUMN options_json TEXT;
      ALTER TABLE scans ADD COLUMN profile_hash TEXT;
      CREATE TABLE perf_scans(scan_id INTEGER,discovery_state TEXT);
      CREATE TABLE perf_details(scan_id INTEGER,state TEXT);
      INSERT INTO scans VALUES(1,'active','scan',NULL,'{}','p'),(2,'done','scan',NULL,'{}','p');
      INSERT INTO files VALUES(1,'src/a','a','pending',NULL,NULL,'[]'),(2,'src/old','unavailable','reviewed',NULL,NULL,'[]');
      INSERT INTO perf_scans VALUES(1,'done'),(2,'done');
      INSERT INTO perf_details VALUES(2,'done');`);
    h.getScan=(id)=>d.prepare('SELECT * FROM scans WHERE id=?').get(id);
    h.scanSpec=()=>({model:'m',runner:'codex',performance:{strategy:'bidirectional'}});
    h.countBlobs=(shas,{historical})=>new Map(shas.map((sha)=>{
      assert.equal(historical,sha === 'unavailable');
      return [sha,sha === 'a' ? 2 : null];
    }));
    const context=require('../bin/lib/cost-context').create(h);
    const estimate=context.descriptor('scan-1','assessment');
    assert.match(estimate.workload,/bundled.*candidate density/);
    assert.equal(estimate.units,2*C.EMPIRICAL.assessmentCandidatesPerLoc);
    d.exec("UPDATE files SET blob_sha='missing-current' WHERE scan_id=1");
    assert.throws(()=>context.descriptor('scan-1','assessment'),{code:'COST_BLOB_UNAVAILABLE'});
  } finally { d.close(); }
});

test('preflight follows workload and model changes until the stage starts',()=>{
  const {d,c}=contextFixture();
  try {
    const check=(spec,opts={})=>c.ensure(desc.operation,desc.stage,{desc:spec,...opts});
    const small=check(desc,{flag:'off',start:false});
    const large={...desc,units:desc.units*10};
    assert.throws(()=>check(large,{flag:String(small.usd*2)}),{code:'COST_APPROVAL'});
    const saved=()=>d.prepare('SELECT * FROM cost_stages').get();
    assert.equal(JSON.parse(saved().estimate_json).units,large.units);
    d.exec("UPDATE cost_stages SET status='approved',approved='now'");
    const other={...large,model:'another'};
    assert.throws(()=>check(other),{code:'COST_APPROVAL'});
    assert.equal(saved().approved,null);
    assert.equal(JSON.parse(saved().estimate_json).model,other.model);
    const started=check(other,{flag:'off'});
    assert.deepEqual(check(desc,{flag:'0'}),started);
  } finally { d.close(); }
});

test('enabling a numeric threshold after an off preflight publishes the saved estimate once',()=>{
  const d=database(), notices=[], e=C.estimate(desc,[],[],price);
  try {
    const emit=s=>notices.push(s);
    C.admit(d,e,{thresholdUsd:null},emit,false);
    for (let i=0;i<2;i++) assert.ok(C.admit(d,e,{thresholdUsd:e.usd},emit));
    assert.equal(notices.length,1);
    assert.equal(JSON.parse(d.prepare('SELECT threshold_json FROM cost_stages').get().threshold_json).thresholdUsd,e.usd);
  } finally { d.close(); }
});

test('alternatives replay uses admission units while subsequent estimates learn from actual units',()=>{
  const spec={...desc,operation:'job-1',mode:'perf',stage:'alternatives',units:1};
  const unit=C.estimate(spec,[],[],price);
  const {d,c,h}=contextFixture();
  d.exec("CREATE TABLE stage_jobs(id INTEGER,status TEXT); INSERT INTO stage_jobs VALUES(1,'completed')");
  h.jobDescriptor=()=>spec;
  h.jobRows=(id,stage)=>stage===spec.stage?[{input_tokens:10,output_tokens:20,usd:8,started:'2026-01',ended:'2026-01'}]:[];
  C.admit(d,C.estimate({...spec,units:2},[],[],price),{thresholdUsd:null},()=>{});
  c.harvest();
  const [row]=c.observations();
  d.close();
  assert.equal(row.units,1);
  assert.equal(JSON.parse(row.payload_json).admissionUnits,2);
  const result=C.replay([row,{...row,operation:'job-2',started:'2026-02',ended:'2026-02',payload_json:null}],price,unit.usd*1.5);
  assert.equal(result.rows[0].approval,true);
  assert.equal(result.rows[1].forecast,8);
});

test('plan history uses saved admission units across planner exclusions/inclusions and handles mutated legacy scans separately', t => {
  const {d,h}=contextFixture();
  t.after(()=>d.close());
  d.exec(`DROP TABLE agent_runs;
    CREATE TABLE agent_runs(id INTEGER,scan_id INTEGER,kind TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read INTEGER,cache_write INTEGER,usd REAL,started TEXT,ended TEXT,cost_operation TEXT);
    ALTER TABLE scans ADD COLUMN options_json TEXT;
    ALTER TABLE scans ADD COLUMN profile_hash TEXT;
    ALTER TABLE scans ADD COLUMN plan_json TEXT;`);
  const lines = (n) => Array.from({length:n},(_,i)=>`line ${i}`).join('\n')+'\n';
  const blobs = { b100: lines(100), b900: lines(900) };
  h.catBlob = (sha) => blobs[sha];
  h.getScan = (id) => d.prepare('SELECT * FROM scans WHERE id=?').get(id);
  const context = require('../bin/lib/cost-context').create(h);

  // Scan 1: admitted with 1000 LOC (100 + 900); planner excludes 90% leaving 100 LOC.
  d.exec(`INSERT INTO scans VALUES(1,'active','scan',NULL,'{"model":"m"}','p',NULL);
    INSERT INTO files VALUES(1,'src/keep.js','b100','pending',NULL,NULL,'[]'),(1,'src/drop.js','b900','pending',NULL,NULL,'[]');`);
  const admitted1 = context.ensure('scan-1','plan',{flag:'off'});
  assert.equal(admitted1.units, 1000);
  d.prepare("UPDATE files SET state='excluded', reason='plan: generated' WHERE scan_id=1 AND path='src/drop.js'").run();
  d.prepare("UPDATE scans SET status='done', plan_json=? WHERE id=1").run(JSON.stringify({exclude:[{glob:'src/drop.js'}]}));
  d.exec("INSERT INTO agent_runs VALUES(1,1,'plan',100,50,0,0,10,'2026-01-01','2026-01-02',NULL)");

  // Scan 2: admitted with 1000 LOC; planner excludes 100% leaving 0 LOC.
  d.exec(`INSERT INTO scans VALUES(2,'active','scan',NULL,'{"model":"m"}','p',NULL);
    INSERT INTO files VALUES(2,'src/keep.js','b100','pending',NULL,NULL,'[]'),(2,'src/drop.js','b900','pending',NULL,NULL,'[]');`);
  assert.equal(context.ensure('scan-2','plan',{flag:'off'}).units, 1000);
  d.prepare("UPDATE files SET state='excluded', reason='plan: all' WHERE scan_id=2").run();
  d.prepare("UPDATE scans SET status='done', plan_json=? WHERE id=2").run(JSON.stringify({exclude:[{glob:'src/**'}]}));
  d.exec("INSERT INTO agent_runs VALUES(2,2,'plan',100,50,0,0,6,'2026-01-03','2026-01-04',NULL)");

  // Scan 3: admitted with 100 LOC; planner includes an extra 900 LOC file.
  d.exec(`INSERT INTO scans VALUES(3,'active','scan',NULL,'{"model":"m"}','p',NULL);
    INSERT INTO files VALUES(3,'src/keep.js','b100','pending',NULL,NULL,'[]'),(3,'src/extra.js','b900','excluded','test',NULL,'[]');`);
  assert.equal(context.ensure('scan-3','plan',{flag:'off'}).units, 100);
  d.prepare("UPDATE files SET state='reviewed', reason=NULL WHERE scan_id=3 AND path='src/extra.js'").run();
  d.prepare("UPDATE scans SET status='done', plan_json=? WHERE id=3").run(JSON.stringify({include:[{glob:'src/extra.js'}]}));
  d.exec("INSERT INTO agent_runs VALUES(3,3,'plan',10,5,0,0,1,'2026-01-05','2026-01-06',NULL)");

  // Scan 4: older scan with NO cost_stages row and planner exclusions + pre-existing stale observation.
  d.prepare("INSERT INTO scans VALUES(4,'done','scan',NULL,'{\"model\":\"m\"}','p',?)").run(JSON.stringify({exclude:[{glob:'src/drop.js'}]}));
  d.exec(`INSERT INTO files VALUES(4,'src/keep.js','b100','reviewed',NULL,NULL,'[]'),(4,'src/drop.js','b900','excluded','plan: generated',NULL,'[]');
    INSERT INTO agent_runs VALUES(4,4,'plan',100,50,0,0,99,'2026-01-07','2026-01-08',NULL);
    INSERT INTO cost_observations(operation,stage,signature,units,usage_json,usd,missing,ended) VALUES('scan-4','plan','stale',100,'{}',99,0,'2026-01-08');`);

  // Scan 5: older scan with NO cost_stages row and an unmutated plan (no include/exclude).
  d.prepare("INSERT INTO scans VALUES(5,'done','scan',NULL,'{\"model\":\"m\"}','p',?)").run(JSON.stringify({units:[{name:'core',globs:['src/**']}]}));
  d.exec(`INSERT INTO files VALUES(5,'src/keep.js','b100','reviewed',NULL,NULL,'[]');
    INSERT INTO agent_runs VALUES(5,5,'plan',10,5,0,0,0.8,'2026-01-09','2026-01-10',NULL);`);

  context.harvest();
  const byOp = new Map(context.observations().map((r) => [r.operation, r]));
  assert.equal(byOp.get('scan-1').units, 1000);
  assert.equal(byOp.get('scan-1').usd, 10);
  assert.equal(byOp.get('scan-2').units, 1000);
  assert.equal(byOp.get('scan-2').usd, 6);
  assert.equal(byOp.get('scan-3').units, 100);
  assert.equal(byOp.get('scan-3').usd, 1);
  assert.equal(byOp.has('scan-4'), false);
  assert.equal(byOp.get('scan-5').units, 100);
  assert.equal(byOp.get('scan-5').usd, 0.8);

  // Forecast for a fresh 1000 LOC scan uses rates [0.01, 0.006, 0.01, 0.008] -> median 0.009 -> $9 (not inflated by scan-1/scan-4).
  d.exec(`INSERT INTO scans VALUES(6,'active','scan',NULL,'{"model":"m"}','p',NULL);
    INSERT INTO files VALUES(6,'src/keep.js','b100','pending',NULL,NULL,'[]'),(6,'src/drop.js','b900','pending',NULL,NULL,'[]');`);
  const next = context.forecast(context.descriptor('scan-6','plan'));
  assert.equal(next.observations, 4);
  assert.ok(Math.abs(next.usd - 9) < 1e-9, `expected $9, got ${next.usd}`);

  // Read-only shared store with legacy pre-fix plan signature is not matched.
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'cost-plan-shared-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir = path.join(root,'other'); fs.mkdirSync(dir);
  const store = new DatabaseSync(path.join(dir,'codescan.db'));
  t.after(()=>store.close());
  store.exec('CREATE TABLE cost_observations(signature TEXT,units REAL,usage_json TEXT,usd REAL,missing INTEGER,ended TEXT)');
  const legacySig = C.signature({stage:'plan',model:'other-model',runner:'codex',effort:null,mode:'bug',strategy:null,protocol:'p'});
  store.prepare("INSERT INTO cost_observations VALUES(?,10,?,100,0,'2026-01')").run(legacySig,JSON.stringify({input:1,output:1,cacheRead:0,cacheWrite:0}));
  h.cacheRoots = () => [root];
  d.exec(`INSERT INTO scans VALUES(7,'active','scan',NULL,'{"model":"other-model"}','p',NULL);
    INSERT INTO files VALUES(7,'src/keep.js','b100','pending',NULL,NULL,'[]');`);
  const freshCtx = require('../bin/lib/cost-context').create(h);
  assert.equal(freshCtx.forecast(freshCtx.descriptor('scan-7','plan')).observations, 0);
});

test('native triage harvest reconciles accepted sessions with transcripts and preserves complete history', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const W = require('../bin/lib/cost-workflow');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'cost-triage-reconcile-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const repo = path.join(dir,'repo'), store = path.join(dir,'store');
  const {d,h}=contextFixture();
  t.after(()=>d.close());
  d.exec(`DROP TABLE agent_runs;
    CREATE TABLE agent_runs(id INTEGER,scan_id INTEGER,triage_run_id INTEGER,kind TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read INTEGER,cache_write INTEGER,usd REAL,started TEXT,ended TEXT,cost_operation TEXT,submission_session_id TEXT);
    DROP TABLE triage_runs;
    CREATE TABLE triage_runs(id INTEGER,status TEXT,model TEXT,runner TEXT,effort TEXT,group_size INTEGER,created TEXT);
    CREATE TABLE triage_groups(run_id INTEGER,gid INTEGER,ids_json TEXT,state TEXT);
    DROP TABLE submission_sessions;
    CREATE TABLE submission_sessions(id TEXT,operation TEXT,stage TEXT,repository TEXT,owner TEXT);
    DROP TABLE submission_receipts;
    CREATE TABLE submission_receipts(id TEXT,session_id TEXT);`);
  h.stateDir = () => store;
  const writeTranscript = (name, header, input, output) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, [
      {type:'user',message:{content:header}},
      {type:'assistant',timestamp:'2026-01-01T00:00:00Z',message:{id:'m1',model:'claude-opus-5-5',usage:{input_tokens:input,output_tokens:output}}},
    ].map(JSON.stringify).join('\n')+'\n');
    return file;
  };
  const filesByRun = new Map();
  h.workflowTriageRows = (run) => {
    const files = (filesByRun.get(run.id) || []).filter((p) => fs.existsSync(p));
    return W.rows(files.map((p) => ({path:p,created:run.created})), (_m, u) => (u.input_tokens + u.output_tokens) / 100).map((r) => ({...r,kind:'triage'}));
  };
  const context = require('../bin/lib/cost-context').create(h);

  // Run 1: two accepted native sessions, both transcripts present initially.
  d.exec(`INSERT INTO triage_runs VALUES(1,'done','claude-opus-5-5','claude',NULL,2,'2026-01-01');
    INSERT INTO triage_groups VALUES(1,1,'[1,2]','done'),(1,2,'[3,4]','done');`);
  d.prepare("INSERT INTO submission_sessions VALUES(?,?,?,?,?)").run('s1','triage-1','triage',repo,'owner-1');
  d.prepare("INSERT INTO submission_sessions VALUES(?,?,?,?,?)").run('s2','triage-1','triage',repo,'owner-2');
  d.exec("INSERT INTO submission_receipts VALUES('r1','s1'),('r2','s2')");
  const t1 = writeTranscript('t1.jsonl', W.triageMarker(repo, store, 's1', 'owner-1') + '\ntriage group 1', 100, 100);
  const t2 = writeTranscript('t2.jsonl', W.triageMarker(repo, store, 's2', 'owner-2') + '\ntriage group 2', 200, 100);
  filesByRun.set(1, [t1, t2]);

  context.harvest();
  const obs1 = context.observations().find((r) => r.operation === 'triage-1');
  assert.equal(obs1.missing, 0);
  assert.equal(obs1.units, 4);
  assert.equal(obs1.usd, 5);

  // Delete s2's transcript and trigger a fresh harvest via another completed run.
  fs.unlinkSync(t2);

  // Run 2: two accepted native sessions; TWO transcripts exist for s3, ZERO for s4.
  d.exec(`INSERT INTO triage_runs VALUES(2,'done','claude-opus-5-5','claude',NULL,2,'2026-01-02');
    INSERT INTO triage_groups VALUES(2,1,'[5,6]','done'),(2,2,'[7,8]','done');`);
  d.prepare("INSERT INTO submission_sessions VALUES(?,?,?,?,?)").run('s3','triage-2','triage',repo,'owner-3');
  d.prepare("INSERT INTO submission_sessions VALUES(?,?,?,?,?)").run('s4','triage-2','triage',repo,'owner-4');
  d.exec("INSERT INTO submission_receipts VALUES('r3','s3'),('r4','s4')");
  const t3a = writeTranscript('t3a.jsonl', W.triageMarker(repo, store, 's3', 'owner-3') + '\ntriage attempt 1', 100, 0);
  const t3b = writeTranscript('t3b.jsonl', W.triageMarker(repo, store, 's3', 'owner-3') + '\ntriage attempt 2', 100, 0);
  filesByRun.set(2, [t3a, t3b]);

  // Run 3: pre-marker legacy validated-submit transcript format still satisfies coverage.
  d.exec(`INSERT INTO triage_runs VALUES(3,'done','claude-opus-5-5','claude',NULL,2,'2026-01-03');
    INSERT INTO triage_groups VALUES(3,1,'[9,10]','done');`);
  d.prepare("INSERT INTO submission_sessions VALUES(?,?,?,?,?)").run('s5','triage-3','triage',repo,'owner-5');
  d.exec("INSERT INTO submission_receipts VALUES('r5','s5')");
  const t5 = writeTranscript('t5.jsonl', `BUGSCAN_HOME='${store}' node '/cli' -C '${repo}' 'auto-triage' 'validated-submit' 's5' '--owner' 'owner-5'`, 100, 100);
  filesByRun.set(3, [t5]);

  context.harvest();
  const byOp = new Map(context.observations().map((r) => [r.operation, r]));
  // Run 1's earlier complete history is preserved instead of replaced by the partial surviving row.
  assert.equal(byOp.get('triage-1').missing, 0);
  assert.equal(byOp.get('triage-1').usd, 5);
  // Run 2 has missing = 1 (s4 uncovered despite two transcripts for s3), so it cannot qualify for estimates.
  assert.equal(byOp.get('triage-2').missing, 1);
  assert.equal(byOp.get('triage-2').usd, 2);
  // Run 3's legacy validated-submit transcript covers s5 cleanly.
  assert.equal(byOp.get('triage-3').missing, 0);
  assert.equal(byOp.get('triage-3').usd, 2);
  const est = C.estimate(context.descriptor('triage-2','triage',true), [byOp.get('triage-2')], [], price);
  assert.equal(est.observations, 0);
  assert.equal(est.missingObservations, 1);

  // Run 4: a pre-fix poisoned observation (missing=0 without triageReconciled in payload_json)
  // is corrected to missing=1 on upgrade re-harvest when an accepted native session is uncovered.
  d.exec(`INSERT INTO triage_runs VALUES(4,'done','claude-opus-5-5','claude',NULL,2,'2026-01-04');
    INSERT INTO triage_groups VALUES(4,1,'[11,12]','done'),(4,2,'[13,14]','done');`);
  d.prepare("INSERT INTO submission_sessions VALUES(?,?,?,?,?)").run('s6','triage-4','triage',repo,'owner-6');
  d.prepare("INSERT INTO submission_sessions VALUES(?,?,?,?,?)").run('s7','triage-4','triage',repo,'owner-7');
  d.exec("INSERT INTO submission_receipts VALUES('r6','s6'),('r7','s7')");
  const t6 = writeTranscript('t6.jsonl', W.triageMarker(repo, store, 's6', 'owner-6') + '\ntriage group 1', 100, 100);
  filesByRun.set(4, [t6]);
  const desc4 = context.descriptor('triage-4','triage',true);
  d.prepare(`INSERT INTO cost_observations(operation,stage,signature,units,usage_json,usd,missing,ended,payload_json) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run('triage-4','triage',C.signature(desc4),desc4.units,JSON.stringify({input:100,output:100,cacheRead:0,cacheWrite:0}),2,0,'2026-01-04',JSON.stringify(desc4));
  context.harvest();
  const obs4 = context.observations().find((r) => r.operation === 'triage-4');
  assert.equal(obs4.missing, 1);

  // Minimal schema without submission_sessions.owner/repository still matches modern marker-bearing transcripts via validated-submit.
  const min = contextFixture();
  t.after(()=>min.d.close());
  min.d.exec(`DROP TABLE agent_runs;
    CREATE TABLE agent_runs(id INTEGER,scan_id INTEGER,triage_run_id INTEGER,kind TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read INTEGER,cache_write INTEGER,usd REAL,started TEXT,ended TEXT,cost_operation TEXT);
    DROP TABLE triage_runs;
    CREATE TABLE triage_runs(id INTEGER,status TEXT,model TEXT,runner TEXT,effort TEXT,group_size INTEGER,created TEXT);
    CREATE TABLE triage_groups(run_id INTEGER,gid INTEGER,ids_json TEXT,state TEXT);
    INSERT INTO triage_runs VALUES(1,'done','claude-opus-5-5','claude',NULL,2,'2026-01-01');
    INSERT INTO triage_groups VALUES(1,1,'[1,2]','done');
    INSERT INTO submission_sessions VALUES('s-min','triage-1','triage');
    INSERT INTO submission_receipts VALUES('r-min','s-min');`);
  const tMin = writeTranscript('t-min.jsonl', `${W.triageMarker(repo, store, 's-min', 'owner-min')}\nSubmit through BUGSCAN_HOME='${store}' node '/cli' -C '${repo}' 'auto-triage' 'validated-submit' 's-min' '--owner' 'owner-min'`, 100, 100);
  min.h.stateDir = () => store;
  min.h.workflowTriageRows = (run) => W.rows([{path:tMin,created:run.created}], (_m, u) => (u.input_tokens + u.output_tokens) / 100).map((r) => ({...r,kind:'triage'}));
  const minCtx = require('../bin/lib/cost-context').create(min.h);
  minCtx.harvest();
  assert.equal(minCtx.observations().find((r) => r.operation === 'triage-1').missing, 0);
});

test('partial performance rescan density counts only findings from reviewed LOC files while keeping queued counts intact', t => {
  const {d,h}=contextFixture();
  t.after(()=>d.close());
  d.exec(`ALTER TABLE scans ADD COLUMN options_json TEXT;
    ALTER TABLE scans ADD COLUMN profile_hash TEXT;
    CREATE TABLE perf_scans(scan_id INTEGER,discovery_state TEXT);
    CREATE TABLE findings(id INTEGER PRIMARY KEY,path TEXT);
    CREATE TABLE perf_details(finding_id INTEGER,scan_id INTEGER,state TEXT);`);
  h.getScan = (id) => d.prepare('SELECT * FROM scans WHERE id=?').get(id);
  h.scanSpec = () => ({model:'m',runner:'codex',performance:{strategy:'bidirectional'}});
  const context = require('../bin/lib/cost-context').create(h);

  // Findings: id 1 in src/a (2 LOC), ids 2 & 3 in src/b (4 LOC).
  d.exec(`INSERT INTO findings VALUES(1,'src/a'),(2,'src/b'),(3,'src/b');
    INSERT INTO scans VALUES(1,'done','scan',NULL,'{}','p'),(2,'done','scan',NULL,'{}','p'),(3,'active','scan',NULL,'{}','p');
    INSERT INTO perf_scans VALUES(1,'done'),(2,'done'),(3,'done');
    -- Scan 1: full scan (6 LOC, 3 findings -> 0.5/LOC)
    INSERT INTO files VALUES(1,'src/a','a','reviewed',NULL,NULL,'[]'),(1,'src/b','b','reviewed',NULL,NULL,'[]');
    INSERT INTO perf_details VALUES(1,1,'done'),(2,1,'done'),(3,1,'done');
    -- Scan 2: partial rescan (--force-path src/a): src/a reviewed (2 LOC, 1 finding), src/b unchanged (2 reused findings copied to perf_details)
    INSERT INTO files VALUES(2,'src/a','a','reviewed',NULL,NULL,'[]'),(2,'src/b','b','unchanged',NULL,NULL,'[]');
    INSERT INTO perf_details VALUES(1,2,'done'),(2,2,'done'),(3,2,'done');
    -- Scan 3: active scan with 4 pending LOC (src/b) and 1 already-queued pending detail
    INSERT INTO files VALUES(3,'src/a','a','unchanged',NULL,NULL,'[]'),(3,'src/b','b','pending',NULL,NULL,'[]');
    INSERT INTO perf_details VALUES(1,3,'pending');`);

  // Pooled density = (3 + 1) / (6 + 2) = 0.5 candidates/LOC; Scan 3 forecast = 1 queued + 4 * 0.5 = 3.0.
  const est = context.descriptor('scan-3','assessment');
  assert.equal(est.units, 3);
  assert.match(est.workload, /1 queued; historical candidate density/);

  // Even when only the partial rescan (Scan 2) is in history, density stays 1/2 = 0.5 (not 3/2 = 1.5).
  d.exec("UPDATE scans SET status='deleted' WHERE id=1");
  const estPartialOnly = context.descriptor('scan-3','assessment');
  assert.equal(estPartialOnly.units, 3);
});

test('benchmark replay includes zero-candidate prior trials in assessment density', () => {
  const assess = (op, units, loc = 1000) => ({
    operation: op, stage: 'assessment', model: 'm', runner: 'codex', effort: null,
    mode: 'perf', strategy: 'bidirectional', protocol: 'p1',
    units, productionLoc: loc, scopeLoc: loc, passes: 1,
  });
  const bench = (op, candidates, usd, started, ended) => ({
    operation: op, stage: 'benchmark',
    signature: C.signature({stage:'benchmark',model:null,runner:null,effort:null,mode:'bug',strategy:null,protocol:null}),
    units: candidates.reduce((n,c) => n + c.units, 0),
    usage_json: JSON.stringify({input:10,output:10,cacheRead:0,cacheWrite:0}),
    usd, missing: 0, started, ended, sample_only: 0,
    payload_json: JSON.stringify({operation:op,stage:'benchmark',candidates}),
  });

  // Zero-only history: Round 1 reviewed 1000 LOC and found 0 candidates (no standalone assessment observation).
  const r1Zero = bench('perf-benchmark-1-round-1', [assess('scan-1', 0, 1000)], 5, '2026-01-01', '2026-01-02');
  const r2Zero = bench('perf-benchmark-1-round-2', [assess('scan-2', 0, 1000)], 5, '2026-01-03', '2026-01-04');
  const zeroReplay = C.replay([r1Zero, r2Zero], price);
  assert.ok(zeroReplay.rows[0].forecast > 0, 'first round falls back to empirical rate');
  assert.equal(zeroReplay.rows[1].forecast, 0, 'second round uses 0/1000 historical density instead of bundled rate');

  // Mixed history: Round 1 has scan-1 (0 candidates, 1000 LOC) + scan-2 (2 candidates, 1000 LOC, $4 standalone).
  const s2Standalone = {
    operation: 'scan-2', stage: 'assessment', signature: C.signature(assess('scan-2', 2, 1000)),
    units: 2, production_loc: 1000, usage_json: JSON.stringify({input:100,output:100,cacheRead:0,cacheWrite:0}),
    usd: 4, missing: 0, started: '2026-01-01', ended: '2026-01-02', sample_only: 1,
  };
  const r1Mixed = bench('perf-benchmark-2-round-1', [assess('scan-1', 0, 1000), assess('scan-2', 2, 1000)], 10, '2026-01-01', '2026-01-02');
  const r2Mixed = bench('perf-benchmark-2-round-2', [assess('scan-3', 0, 1000)], 5, '2026-01-03', '2026-01-04');
  const mixedReplay = C.replay([s2Standalone, r1Mixed, r2Mixed], price);
  // Density = (2 + 0) / (1000 + 1000) = 0.001; forecast for 1000 LOC = 1 candidate * ($4 / 2) = $2 (not $4).
  assert.equal(mixedReplay.rows[1].forecast, 2);

  // Deduplication: repeating the same zero-candidate trial in another benchmark payload counts it once.
  const r1Dup = bench('perf-benchmark-2', [assess('scan-1', 0, 1000)], 10, '2026-01-01', '2026-01-02');
  const dupReplay = C.replay([s2Standalone, r1Mixed, r1Dup, r2Mixed], price);
  assert.equal(dupReplay.rows.find((r) => r.operation === 'perf-benchmark-2-round-2').forecast, 2);

  // Missing usage on a positive trial in Round 1 must not drop it while keeping the zero-candidate trial
  // (which would asymmetrically bias density to 0); both trials contribute to density symmetrically.
  const s2Missing = { ...s2Standalone, missing: 1, usd: null };
  const r1Missing = { ...r1Mixed, missing: 1 };
  const r2AfterMissing = bench('perf-benchmark-3-round-2', [assess('scan-4', 0, 1000)], 5, '2026-01-03', '2026-01-04');
  const missingRoundReplay = C.replay([s2Missing, r1Missing, r2AfterMissing], price);
  // Density is (2 + 0) / (1000 + 1000) = 0.001 -> 1 candidate priced with bundled prior (strictly > 0, not biased to $0).
  const expectedUnit = C.estimate(assess('scan-4', 1, 1000), [], [], price).usd;
  assert.ok(Math.abs(missingRoundReplay.rows[0].forecast - expectedUnit) < 1e-9);
});

test('harvest does not poison harvestVersion when a transient error aborts harvesting', t => {
  const {d,h}=contextFixture();
  t.after(()=>d.close());
  d.exec("CREATE TABLE stage_jobs(id INTEGER,status TEXT); INSERT INTO stage_jobs VALUES(1,'completed')");
  let attempts = 0;
  h.jobDescriptor = () => {
    attempts++;
    if (attempts === 1) throw Error('transient SQLITE_BUSY');
    return {...desc,operation:'job-1',stage:'triage',units:2};
  };
  h.jobRows = (_id, stage) => stage === 'triage'
    ? [{input_tokens:10,output_tokens:20,usd:3,started:'2026-01',ended:'2026-01'}] : [];
  const context = require('../bin/lib/cost-context').create(h);
  assert.throws(() => context.harvest(), /transient SQLITE_BUSY/);
  assert.equal(context.observations().length, 0);
  // Retry in the same process with identical table counts must re-run harvest and persist observations.
  context.harvest();
  assert.equal(attempts, 2);
  assert.equal(context.observations().length, 1);
  assert.equal(context.observations()[0].usd, 3);
  // Subsequent call with unchanged state is now properly memoized.
  context.harvest();
  assert.equal(attempts, 2);
});

test('summarizeAttempts scopes retry deduplication by operation, stage, kind, and run', () => {
  const base = {scan_id:1,unit:'7',ok:1,input_tokens:10,output_tokens:10,cache_read:0,cache_write:0,usd_source:'reported'};
  const distinctStages = [
    {...base,cost_operation:'scan-1',cost_stage:'review',kind:'review',usd:2},
    {...base,cost_operation:'scan-1',cost_stage:'assessment',kind:'assessment',usd:3},
    {...base,cost_operation:'job-1',cost_stage:'review',kind:'review',usd:4},
    {...base,cost_operation:'job-1',cost_stage:'alternatives',kind:'alternatives',usd:5},
  ];
  const s1 = C.summarizeAttempts(distinctStages);
  assert.equal(s1.usd, 14);
  assert.equal(s1.retryUsd, 0);

  const withRetries = [
    ...distinctStages,
    {...base,cost_operation:'scan-1',cost_stage:'assessment',kind:'assessment',usd:6},
    {...base,cost_operation:'scan-1',cost_stage:'discovery',kind:'discovery-fix',unit:'0',usd:1},
  ];
  const s2 = C.summarizeAttempts(withRetries);
  assert.equal(s2.usd, 21);
  assert.equal(s2.retryUsd, 7);

  // Legacy triage rows without cost_operation do not collide across triage runs.
  const triageRows = [
    {scan_id:null,triage_run_id:1,unit:'1',kind:'triage',ok:1,input_tokens:1,output_tokens:1,cache_read:0,cache_write:0,usd:2,usd_source:'reported'},
    {scan_id:null,triage_run_id:2,unit:'1',kind:'triage',ok:1,input_tokens:1,output_tokens:1,cache_read:0,cache_write:0,usd:3,usd_source:'reported'},
  ];
  const s3 = C.summarizeAttempts(triageRows);
  assert.equal(s3.usd, 5);
  assert.equal(s3.retryUsd, 0);
});

test('workflow NEXT and auto-triage batch emit absolute home for default and relative BUGSCAN_HOME (#410, #411)', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const cli = path.resolve(__dirname, '../bin/bug-scan.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-wf-home-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const sub = path.join(repo, 'sub');
  const xdg = path.join(dir, 'xdg');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });
  fs.writeFileSync(path.join(sub, 'a.js'), 'export const x = 1;\n');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  git('add', '.');
  git('commit', '-q', '-m', 'init');

  // #411: default-store scan NEXT includes absolute home matching the resolved default store directory.
  const defaultEnv = { ...process.env, XDG_CACHE_HOME: xdg };
  delete defaultEnv.BUGSCAN_HOME;
  execFileSync('node', [cli, '-C', repo, 'profile', 'register', 'p', '--prompt', 'default', '--model', 'sonnet', '--no-plan'], { env: defaultEnv, encoding: 'utf8' });
  const startOut = execFileSync('node', [cli, '-C', repo, 'start', '--profile', 'p'], { env: defaultEnv, encoding: 'utf8' });
  const nextLine = startOut.split('\n').find((l) => l.startsWith('NEXT '));
  assert.ok(nextLine, 'expected NEXT line');
  const next = JSON.parse(nextLine.slice(5));
  assert.ok(next.home && path.isAbsolute(next.home), `expected absolute default store home, got ${next.home}`);
  assert.ok(next.home.startsWith(path.join(xdg, 'bug-scan') + path.sep), `expected home under XDG cache, got ${next.home}`);

  // #410: auto-triage batch invoked from subdirectory with relative BUGSCAN_HOME resolves home against caller cwd.
  const relEnv = { ...process.env, BUGSCAN_HOME: './rel-store', XDG_CACHE_HOME: xdg };
  execFileSync('node', [cli, 'profile', 'register', 'p', '--prompt', 'default', '--model', 'sonnet', '--no-plan'], { cwd: sub, env: relEnv, encoding: 'utf8' });
  execFileSync('node', [cli, 'start', '--profile', 'p'], { cwd: sub, env: relEnv, encoding: 'utf8' });
  const claimOut = execFileSync('node', [cli, 'claim', '1', '--owner', 'o1'], { cwd: sub, env: relEnv, encoding: 'utf8' });
  const chunkId = Number(claimOut.match(/CHUNK (\d+)/)[1]);
  execFileSync('node', [cli, 'submit', '1', String(chunkId), '--owner', 'o1'], {
    cwd: sub,
    env: relEnv,
    encoding: 'utf8',
    input: JSON.stringify({ 'sub/a.js': [{ line: 1, end_line: 1, severity: 'low', type: 'logic', category: 'bug', title: 't', detail: 'd', evidence: 'e', confidence: 0.9 }] }),
  });
  execFileSync('node', [cli, 'auto-triage', 'start', '--model', 'sonnet'], { cwd: sub, env: relEnv, encoding: 'utf8' });
  const batchJson = JSON.parse(execFileSync('node', [cli, 'auto-triage', 'batch', '1', '--json'], { cwd: sub, env: relEnv, encoding: 'utf8' }));
  assert.equal(batchJson.home, path.resolve(sub, './rel-store'));
});
