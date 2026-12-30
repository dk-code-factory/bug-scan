'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const S=require('../bin/lib/performance-scoring');
const V=require('../bin/lib/performance-findings');
const fake=require('./fake-runners/performance');
const RN=require('../bin/lib/runners');
const assessment=()=>RN.extractJson(fake('PERFORMANCE ASSESSMENT'));
const read=()=>['function request(items) { return items.map(cost); }','function cost(value) { return JSON.parse(JSON.stringify(value)); }'];
const evaluate=(a)=>S.evaluate(a,read,()=>{throw Error('measurement artifact required');});
const legacyEvaluate=(a)=>S.evaluate(a,read,()=>{throw Error('measurement artifact required');},{requireAssessedScores:false});
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-10,`${a} != ${b}`);
test('approved policy weights, zero baselines and signed reductions',()=>{
  assert.equal(S.POLICY_VERSION,'perf-tradeoffs-v1');
  for(const type of Object.keys(S.WEIGHTS)) {
    const a=assessment(),alt=a.alternatives[0];
    a.context.scoring_type=type;
    alt.production_loc={...alt.production_loc,current:2,proposed:2,changed:0};
    alt.resources.loc_mix=[{type,share:1}]; alt.resources.changes[0].type=type;
    for(const k of ['cpu','allocated_bytes']) alt.resources.changes[0][k]={before:0,after:0};
    assert.equal(evaluate(a).score,0);
    alt.resources.changes[0].cpu={before:0,after:100};
    near(evaluate(a).score,-100*S.WEIGHTS[type].cpu);
    alt.resources.changes[0].cpu={before:100,after:0};
    near(evaluate(a).score,100*S.WEIGHTS[type].cpu);
  }
  assert.equal(S.reduction(0,0),0);assert.equal(S.reduction(0,1),-1);assert.equal(S.reduction(1,0),1);
});
test('single-type models retain the confirmed review classification',()=>{
  for (const type of Object.keys(S.WEIGHTS)) {
    const a=assessment();a.context.scoring_type=type;
    const r=a.alternatives[0].resources;
    for (const submitted of Object.keys(S.WEIGHTS)) {
      r.loc_mix=[{type:submitted,share:1}];r.changes[0].type=submitted;
      if (submitted===type) assert.ok(Number.isFinite(evaluate(a).score));
      else assert.throws(()=>evaluate(a),/single-type models must use the review scoring type/);
    }
  }
});
test('shared resource baselines tolerate fractional partition roundoff at different scales',()=>{
  for (const scale of [1e-20,1,1e20]) {
    const a=assessment(),first=a.alternatives[0],second=structuredClone(first);
    second.id='partitioned';a.alternatives.push(second);
    const change=first.resources.changes[0];
    for (const k of ['cpu','allocated_bytes']) change[k]={before:.3*scale,after:.15*scale};
    second.resources.changes=[.1,.2].map((value)=>({...structuredClone(change),
      cpu:{before:value*scale,after:value*scale/2},allocated_bytes:{before:value*scale,after:value*scale/2}}));
    const result=evaluate(a);
    near(result.alternatives[0].score,result.alternatives[1].score);
    second.resources.changes[0].cpu.before+=.001*scale;
    assert.throws(()=>evaluate(a),/same current resource totals/);
  }
  const a=assessment(),second=structuredClone(a.alternatives[0]);second.id='different';a.alternatives.push(second);
  a.alternatives[0].resources.changes[0].cpu.before=0;
  second.resources.changes[0].cpu.before=1e-20;
  assert.throws(()=>evaluate(a),/same current resource totals/);
});
test('shared baselines reject overflowed totals in unresolved partial models',()=>{
  for (const resource of ['cpu','allocated_bytes']) {
    for (const reverse of [false,true]) {
      const a=assessment(),first=a.alternatives[0],partial=structuredClone(first);
      partial.id='partial';partial.status='unresolved';partial.questions=['resource cost unknown'];
      for (const alt of [first,partial]) {
        const c=alt.resources.changes[0];
        c.frequency=1;c.hit_probability=1;
        c.cpu={before:1,after:1};c.allocated_bytes={before:1,after:1};
      }
      const c=partial.resources.changes[0];
      c.frequency=2;c[resource]={before:1e308,after:null};
      const other=resource==='cpu'?'allocated_bytes':'cpu';c[other]={before:.5,after:.5};
      a.alternatives=reverse?[partial,first]:[first,partial];
      assert.throws(()=>evaluate(a),/same current resource totals/);
    }
  }
});
test('formula includes total and changed LOC with negative best fixes preserved',()=>{
  const a=assessment(),alt=a.alternatives[0];
  alt.resources.changes[0].cpu={before:100,after:110};
  const expected=100*(.45*(-10/110)+.30*.8-.15*Math.log2(104/102)-.10*Math.log2(1.04));
  near(evaluate(a).score,expected);
  alt.resources.changes[0].allocated_bytes={before:100,after:100};
  a.retained_current={decision:'lost',reason:'fix adds CPU and LOC'};
  const r=evaluate(a);assert.ok(r.score<0);assert.equal(r.baseline,0);assert.equal(r.retained_current.decision,'lost');
  const second=structuredClone(alt);second.id='worse';second.production_loc.proposed=50;second.production_loc.changed=50;a.alternatives.push(second);
  assert.equal(evaluate(a).selected_fix,alt.id);
});
test('mixed Hot/Warm costs use common totals and apply frequency/hits once',()=>{
  const a=assessment(),alt=a.alternatives[0];
  alt.production_loc={...alt.production_loc,proposed:2,changed:0};
  alt.resources.loc_mix=[{type:'Hot',share:.25},{type:'Warm',share:.75}];
  alt.resources.changes=[
    {type:'Warm',relationship:'background maintenance reduction',frequency:4,hit_probability:.25,cpu:{before:100,after:0},allocated_bytes:{before:200,after:0}},
    {type:'Hot',relationship:'added query-path coordination',frequency:100,hit_probability:.5,cpu:{before:10,after:11},allocated_bytes:{before:10,after:12}},
  ];
  const r=evaluate(a),best=r.alternatives[0],t=best.inputs.resource_totals;
  assert.deepEqual(t,{cpu:{before:600,after:550},allocated_bytes:{before:700,after:600}});
  near(r.score,100*((.25*100-.45*50)/600+(.175*200-.30*100)/700));
  near(best.inputs.loc_weights.loc,.25*.15+.75*.325);
  // A corrected recurrence changes the comparison, rather than reusing a stale numeric score.
  alt.resources.changes[0].frequency=8;assert.notEqual(evaluate(a).score,r.score);
});
test('legacy unknown and correctness-unresolved fixes remain distinct from retained-current zero',()=>{
  const a=assessment();a.alternatives[0].resources=null;
  a.retained_current={decision:'unresolved',reason:'resource evidence missing'};
  let r=legacyEvaluate(a);assert.equal(r.score,null);assert.equal(r.baseline,0);assert.equal(r.status,'unavailable');
  a.alternatives[0].status='unresolved';a.alternatives[0].questions=['ownership contract unknown'];
  r=evaluate(a);assert.equal(r.score,null);assert.equal(r.status,'unresolved');
});
test('assessed alternatives require complete scores instead of silently returning null',()=>{
  for (const mutate of [
    a=>a.alternatives[0].resources=null,
    a=>a.alternatives[0].resources.changes[0].cpu.after=null,
    a=>a.alternatives[0].resources.changes[0].allocated_bytes.before=null,
    a=>a.alternatives[0].resources.changes[0].frequency=null,
    a=>a.alternatives[0].resources.changes[0].hit_probability=null,
    a=>a.alternatives[0].production_loc.proposed=null,
    a=>a.alternatives[0].production_loc.changed=null,
    a=>a.alternatives[0].questions=['ownership unresolved'],
  ]) {
    const a=assessment();mutate(a);
    assert.throws(()=>evaluate(a),/assessed alternative copy requires a calculated score/);
  }
  const a=assessment();a.alternatives[0].resources=null;
  a.alternatives[0].status='unresolved';a.alternatives[0].questions=['allocation model unknown'];a.preferred=null;
  assert.equal(evaluate(a).status,'unresolved');assert.equal(evaluate(a).score,null);
});
test('explicit source-operation models yield estimated scores without runtime measurements',()=>{
  const a=assessment(),r=a.alternatives[0].resources;
  r.cpu_unit='source-operation units';r.model='Declared fixture scenario: traversal/serialization operation weights, including retained request work';
  r.assumptions=['Synthetic modeled workload, not runtime measurements'];
  const result=evaluate(a);
  assert.ok(Number.isFinite(result.score));assert.equal(result.alternatives[0].estimated,true);
  assert.equal(result.alternatives[0].inputs.resources.cpu_unit,'source-operation units');
  const missing=structuredClone(a.alternatives[0]);missing.id='missing';missing.resources=null;a.alternatives.push(missing);
  assert.throws(()=>evaluate(a),/assessed alternative missing requires a calculated score/);
});
test('deployed browser source can be scored under docs while documentation and test scopes are rejected',()=>{
  for (const path of ['src/docs/render.go','docs/Search.vue','docs/app.js','docs/runtime.mjs','docs/view.ts','src/api/docs.go','src/api/docs.py']) {
    const a=assessment();for (const f of a.current.scope.functions) f.path=path;
    assert.ok(Number.isFinite(evaluate(a).score));
  }
  for (const path of ['docs/README.md','docs/guide.unknown','src/docs.adoc','docs.markdown','docs.mdx','docs/app.test.js','docs/examples/app.js','fixtures/app.js','src/__tests__/parser.js','src/test_parser.py']) {
    const a=assessment();a.current.scope.functions[0].path=path;
    assert.throws(()=>evaluate(a),/non-production/);
  }
});
test('reject inconsistent scopes, unsupported models, LOC and resource inputs',()=>{
  for(const mutate of [
    a=>a.alternatives[0].production_loc.scope_id='different',
    a=>a.alternatives[0].production_loc.current=3,
    a=>a.alternatives[0].production_loc.changed=0,
    a=>a.alternatives[0].resources.model=null,
    a=>a.alternatives[0].resources.assumptions=[],
    a=>a.alternatives[0].resources.changes[0].hit_probability=1.1,
    a=>a.alternatives[0].resources.changes[0].cpu.after=-1,
    a=>a.alternatives[0].resources.loc_mix[0].share=.5,
    a=>a.alternatives[0].resources.evidence='measured',
    a=>a.current.scope.functions.push(a.current.scope.functions[0]),
    a=>a.current.scope.functions[0].path='test/spec.js',
    a=>a.current.production_loc=99,
  ]) {const a=assessment();mutate(a);assert.throws(()=>evaluate(a));}
});
test('shared view ordering includes negative scores, unknowns last, ties by ID and component groups',()=>{
  const rows=[{id:213,score:null,components:['proxy']},{id:192,score:-4,components:['proxy']},{id:117,score:2,components:['driver']},{id:101,score:2,components:['driver']}];
  assert.deepEqual(V.select(rows).map(r=>r.id),[101,117,192,213]);
  assert.deepEqual(V.select(rows,{sort:'score:asc'}).map(r=>r.id),[192,101,117,213]);
  assert.deepEqual(V.select(rows,{'group-by':'component'}).map(r=>r.id),[101,117,192,213]);
  assert.throws(()=>V.select(rows,{'scoring-type':'hot'}));assert.throws(()=>V.select(rows,{sort:'score:foo'}));
});


test('evaluate auto-derives omitted counted current LOC, scope_id, current, and default loc_mix',()=>{
  const a=assessment();
  delete a.current.production_loc;
  delete a.alternatives[0].production_loc.scope_id;
  delete a.alternatives[0].production_loc.current;
  delete a.alternatives[0].resources.loc_mix;
  const r=evaluate(a);
  assert.equal(a.current.production_loc,2);
  assert.equal(a.alternatives[0].production_loc.scope_id,a.current.scope.id);
  assert.equal(a.alternatives[0].production_loc.current,2);
  assert.deepEqual(a.alternatives[0].resources.loc_mix,[{type:a.context.scoring_type,share:1}]);
  assert.ok(Number.isFinite(r.score));
});

test('partial resource and frequency evidence stays unknown without discarding supported inputs',()=>{
  for (const field of ['cpu','allocated_bytes','frequency','hit_probability']) {
    const a=assessment(),r=a.alternatives[0].resources;
    if (['frequency','hit_probability'].includes(field)) r.changes[0][field]=null;
    else r.changes[0][field].after=null;
    const result=legacyEvaluate(a);assert.equal(result.score,null);assert.equal(result.status,'unavailable');
    assert.deepEqual(result.alternatives[0].inputs.resources,r);
  }
});

test('historical overlap pairs remain separate findings with their shared provenance',()=>{
  const groups=require('../experiments/performance/rust-identities.json').groups;
  const pairs=[[101,117],[192,213]];
  const rows=pairs.flatMap((pair,index)=>{
    const overlap=groups.find((g)=>pair.every((id)=>g.findings.includes(id)));
    assert.ok(overlap);assert.ok(overlap.source);assert.ok(overlap.reason);
    return pair.map((id)=>({id,score:null,overlap,components:[index?'proxy':'driver']}));
  });
  const sorted=V.select(rows,{'group-by':'component'});
  assert.deepEqual(sorted.map((r)=>r.id),[101,117,192,213]);
  const exported=JSON.parse(V.list(sorted,'json'));
  for (const pair of pairs) assert.deepEqual(exported.find((r)=>r.id===pair[0]).overlap,exported.find((r)=>r.id===pair[1]).overlap);
});

test('area IDs win over colliding names and lists tolerate spaces',()=>{
  const rows=[
    {id:1,area_ids:['query'],components:['driver']},
    {id:2,area_ids:['proxy-query'],areas:[{name:'query'}],components:['proxy']},
  ];
  assert.deepEqual(V.select(rows,{area:'query'}),[rows[0]]);
  assert.deepEqual(V.select(rows,{area:'query, proxy-query',component:'driver, proxy'}),rows);
});
