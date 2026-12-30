'use strict';
const TEST_PAT = require('./test-path');
const CODE_EXT = require('./code-extensions');
const DOC_EXT = require('./documentation-extensions');
const {extname} = require('node:path/posix');

// Persist the output at submission time. Readers must never recompute historical scores.
const POLICY_VERSION = 'perf-tradeoffs-v1';
const WEIGHTS = Object.freeze({
  Hot: Object.freeze({ cpu: .45, allocated_bytes: .30, loc: .15, changed: .10 }),
  Warm: Object.freeze({ cpu: .25, allocated_bytes: .175, loc: .325, changed: .25 }),
  Cold: Object.freeze({ cpu: .05, allocated_bytes: .05, loc: .50, changed: .40 }),
});
const isType = (v) => Object.hasOwn(WEIGHTS,v);
const text = (v, name) => { if (typeof v !== 'string' || !v.trim()) throw Error(`${name} is required`); };
const number = (v, name) => { if (!Number.isFinite(v) || v < 0) throw Error(`${name} must be nonnegative and finite`); };
const integer = (v, name) => { number(v,name); if (!Number.isInteger(v)) throw Error(`${name} must be an integer`); };
const reduction = (before, after) => Math.max(before, after) === 0 ? 0 : (before - after) / Math.max(before, after);
// Equivalent workload partitions can accumulate slightly different floating-point totals.
const sameTotal = (a, b) => Number.isFinite(a) && Number.isFinite(b)
  && (a === b || Math.abs(a-b) <= 1e-12*Math.max(Math.abs(a),Math.abs(b)));
const REVIEW_CONTRACT = `Include context: {area_ids: [catalog IDs], trigger: "when it runs", relationship: "link to selected hot path", scoring_type: "Hot|Warm|Cold"}.
scoring_type: Hot = normal frequent foreground, Warm = conditional/prep/maintenance, Cold = rare recovery/lifecycle. Explain why; never invent measured frequency.`;
const ALTERNATIVES_CONTRACT = `Scoring contract (scanner computes all scores — do not return scores or repeat review fields):
- current: {assessment, scope: {id, description, functions: [{path, function, start, end}]}, basis: "counted"|"estimated", support, production_loc?}. Use one common scope of complete non-overlapping production functions (no tests/docs); when basis="counted", production_loc may be omitted (auto-summed from functions).
- Each alternative adds:
  - production_loc: {proposed, changed, basis: "counted"|"estimated", support} (scope_id and current are inherited from current if omitted; count replacements once in changed).
  - resources: null (only if status="unresolved") or {evidence: "modeled"|"measured", scope: "common workload", cpu_unit: "ns or op-units", model: "explicit model (if modeled)", assumptions: [...], artifact: sourceEvidence|null, changes: [{type: "Hot"|"Warm"|"Cold", relationship, frequency, hit_probability, cpu: {before, after}, allocated_bytes: {before, after}}], loc_mix?: [{type, share}]}.
- Resource values are per execution (scanner applies frequency * hit_probability once). All alternatives must share identical baseline (before) CPU/byte totals, scope, and cpu_unit, including unchanged work. Use explicit 0 for zero work; never invent runtime measurements (source-operation work units are fine for modeled). loc_mix defaults to [{type: review scoring_type, share: 1}] if omitted.
- Assessed alternatives MUST be scoreable: every status="assessed" option needs empty questions and complete finite numeric production_loc + resources (no nulls); otherwise mark status="unresolved", list missing inputs in questions, and give a concrete measurement plan.
- Optional retained_current: {decision: "lost"|"unresolved", reason} (unresolved requires a measurement plan even if preferred is set).`;
const CONTRACT = `Performance context/scoring contract v2:
Review: add context:{area_ids:[catalog IDs],trigger:"short activation description",relationship:"relationship to selected hot path, including maintenance/recovery/contention",scoring_type:"Hot|Warm|Cold"}. Cite supporting pinned source evidence. Hot means query/normal frequent foreground, Warm means conditional/preparation/maintenance, Cold means rare recovery/lifecycle. Explain classification, never infer measured frequency.
Alternatives: add current:{assessment:"current implementation assessment",scope:{id:"shared scope",description:"complete production functions compared",functions:[{path,function,start,end}]},production_loc:integer|null,basis:"counted|estimated",support:"count/model and exclusions"}. Use complete functions, one common scope across ALL options, including retained code and new/deleted helpers; exclude tests/non-production. Count replacement lines once in changed LOC.
Each option adds production_loc:{scope_id,current:integer|null,proposed:integer|null,changed:integer|null,basis:"counted|estimated",support:"count or explicit estimate rationale"} and resources:null or {evidence:"modeled|measured",scope:"common workload/time interval",cpu_unit:"ns or another declared CPU unit",model:"explicit CPU/byte model (required for modeled)",assumptions:[strings],artifact:sourceEvidence|null,changes:[{type:"Hot|Warm|Cold",relationship:"work in this operation",frequency:nonnegative number,hit_probability:0..1,cpu:{before,after},allocated_bytes:{before,after}}],loc_mix:[{type:"Hot|Warm|Cold",share:0..1}]}.
Resource values are per execution; the scanner applies frequency × hit_probability EXACTLY ONCE to both sides. Include unaffected work and added foreground work for background optimizations, all against common CPU/byte totals. Zero work is explicit 0; unsupported inputs stay null (whole resources may be null). Never invent runtime numbers. Modeled inputs need an explicit model and assumptions; measured inputs need an existing pinned artifact. loc_mix records the explicit LOC weighting (shares sum to 1), separate from resource frequencies. Use the review scoring type for single-type cases; explain mixed weights in assumptions.
Optional retained_current:{decision:"lost|unresolved",reason:"why retain current code"}; it does not make an unavailable fix score zero. An unresolved retention requires a concrete measurement plan even when preferred is set. Correctness-unresolved options cannot be scored. Do not supply computed scores; scanner owns policy/version/breakdown.`;
const ASSESSED_CONTRACT = `Assessed alternatives MUST be scoreable. For every status=assessed option, questions must be empty, production_loc current/proposed/changed must be finite nonnegative integers, and resources must contain a complete numerical model or pinned measurements. Every frequency, hit_probability, CPU before/after and allocated_bytes before/after must be finite; null is not accepted for an assessed option. Submission fails rather than completing an assessed option with an unavailable score.
Source-only analysis may use explicitly declared source-operation work units as a CPU proxy instead of guessing nanoseconds. State a concrete modeled workload, operation weights, allocation-layout assumptions and source support; include unchanged work, index/cache construction and added coordination in the common totals. Such scores are estimates, not measured speedups. Do not fabricate measurements or replace unknown costs with zero. If a defensible complete model cannot be established, use status=unresolved, record the missing inputs in questions and give a concrete source-investigation/measurement plan.
Return alternatives output only: current, alternatives, preferred, selection_rationale, measurement (text or null), and optional retained_current. Do not repeat protected review fields: confirmation, evidence, impact, impact_description, rationale or context. With current.basis=counted, current.production_loc is the sum of end-start+1 across the complete function ranges. The scanner computes, returns and persists every assessed option's signed score and breakdown.`;
function retentionIssue(retained) {
  if (!['lost','unresolved'].includes(retained?.decision)) return 'invalid retained-current decision';
  if (typeof retained.reason !== 'string' || !retained.reason.trim()) return 'retained-current reason is required';
  return null;
}
function validateContext(context, plan, evidence) {
  if (!context || !Array.isArray(context.area_ids) || !context.area_ids.length || new Set(context.area_ids).size !== context.area_ids.length) throw Error('context requires unique area_ids');
  for (const id of context.area_ids) if (!plan.areas?.some((a) => a.id === id) || (plan.selected_area_ids && !plan.selected_area_ids.includes(id))) throw Error(`unknown or unselected area ${id}`);
  text(context.trigger,'execution trigger'); text(context.relationship,'hot path relationship');
  if (!isType(context.scoring_type)) throw Error('scoring_type must be Hot|Warm|Cold');
  if (!evidence?.length) throw Error('context requires supporting source evidence');
}
function evaluate(a, read, sourceEvidence, { requireAssessedScores = true } = {}) {
  const current = a.current;
  if (!current) throw Error('current implementation assessment is required');
  text(current.assessment,'current assessment'); text(current.scope?.id,'LOC scope id'); text(current.scope?.description,'LOC scope description');
  if (!Array.isArray(current.scope.functions) || !current.scope.functions.length) throw Error('LOC scope requires complete production functions');
  const ranges = new Map(); let counted = 0;
  for (const f of current.scope.functions) {
    text(f.function,'complete function name');
    const ext = extname(f.path).toLowerCase();
    const documentation = /(^|\/)docs\//.test(f.path) || DOC_EXT.has(ext) || ext === '.mdx';
    if (TEST_PAT.test(f.path) || /(^|\/)(tests?|benches|examples|fixtures)(\/|\.)|(?:[._-](?:test|spec)\.)/.test(f.path) || documentation && !CODE_EXT.has(ext)) throw Error('LOC scope must exclude non-production content');
    const lines = read(f.path);
    if (!Number.isInteger(f.start) || !Number.isInteger(f.end) || f.start < 1 || f.end < f.start || f.end > lines.length) throw Error('invalid LOC function range');
    const prior = ranges.get(f.path) || [];
    if (prior.some((p) => f.start <= p.end && f.end >= p.start)) throw Error('LOC scope functions must not overlap');
    prior.push(f); ranges.set(f.path,prior); counted += f.end-f.start+1;
  }
  if (!['counted','estimated'].includes(current.basis)) throw Error('current LOC basis must be counted|estimated');
  text(current.support,'current LOC support');
  if (current.basis === 'counted' && current.production_loc === undefined) current.production_loc = counted;
  if (current.production_loc !== null) integer(current.production_loc,'current production LOC');
  if (current.basis === 'counted' && current.production_loc !== counted) throw Error('counted current LOC must match complete function ranges');
  const issue = a.retained_current != null && retentionIssue(a.retained_current);
  if (issue) throw Error(issue);
  let resourceBaseline;
  const results = a.alternatives.map((alt) => {
    const loc = alt.production_loc;
    if (loc && typeof loc === 'object') {
      if (loc.scope_id === undefined) loc.scope_id = current.scope.id;
      if (loc.current === undefined) loc.current = current.production_loc;
    }
    if (!loc || loc.scope_id !== current.scope.id || loc.current !== current.production_loc) throw Error('all alternatives require the same current LOC and comparison scope');
    if (!['counted','estimated'].includes(loc.basis)) throw Error('LOC basis must be counted|estimated');
    text(loc.support,'LOC support');
    for (const k of ['current','proposed','changed']) if (loc[k] !== null) integer(loc[k],`${k} LOC`);
    if (loc.current !== null && loc.proposed !== null && loc.changed !== null && loc.changed < Math.abs(loc.proposed-loc.current)) throw Error('changed LOC cannot be smaller than total LOC difference');
    const r = alt.resources;
    let weights = null, totals = null, resource = null;
    if (r !== null) {
      if (!r || !['modeled','measured'].includes(r.evidence)) throw Error('resources require modeled|measured evidence, or null');
      text(r.scope,'resource comparison scope'); text(r.cpu_unit,'CPU unit');
      if (!Array.isArray(r.assumptions) || !r.assumptions.length || r.assumptions.some((x) => typeof x !== 'string' || !x.trim())) throw Error('resource assumptions required');
      if (r.evidence === 'modeled') text(r.model,'resource model');
      else sourceEvidence(r.artifact,read);
      if (r.loc_mix === undefined && isType(a.context?.scoring_type)) r.loc_mix = [{ type: a.context.scoring_type, share: 1 }];
      if (!Array.isArray(r.loc_mix) || !r.loc_mix.length || new Set(r.loc_mix.map((m)=>m.type)).size !== r.loc_mix.length) throw Error('unique LOC weighting required');
      weights = {cpu:0,allocated_bytes:0,loc:0,changed:0}; let shares = 0;
      for (const m of r.loc_mix) {
        if (!isType(m.type)) throw Error('invalid LOC scoring type'); number(m.share,'LOC share'); shares += m.share;
        for (const k of Object.keys(weights)) weights[k] += WEIGHTS[m.type][k]*m.share;
      }
      if (Math.abs(shares-1) > 1e-9) throw Error('LOC weighting shares must sum to 1');
      if (!Array.isArray(r.changes) || !r.changes.length) throw Error('resource changes required');
      const types = new Set([...r.loc_mix,...r.changes].map((x)=>x.type));
      if (types.size === 1 && !types.has(a.context?.scoring_type)) throw Error('single-type models must use the review scoring type');
      totals = {cpu:{before:0,after:0},allocated_bytes:{before:0,after:0}};
      resource = {cpu:0,allocated_bytes:0};
      const contributions = [];
      for (const c of r.changes) {
        if (!isType(c.type)) throw Error('invalid resource scoring type'); text(c.relationship,'resource relationship');
        if (c.frequency !== null) number(c.frequency,'execution frequency');
        if (c.hit_probability !== null) number(c.hit_probability,'hit probability');
        if (c.hit_probability > 1) throw Error('hit probability must be 0..1');
        const factor=c.frequency === null || c.hit_probability === null ? null : c.frequency*c.hit_probability;
        const contribution={type:c.type,factor};
        for (const k of Object.keys(totals)) {
          if (!c[k]) throw Error(`missing ${k} inputs`);
          for (const side of ['before','after']) {
            if (c[k][side] !== null) number(c[k][side],`${k} ${side}`);
            if (factor===null || c[k][side]===null) totals[k][side]=null;
            else if (totals[k][side]!==null) totals[k][side] += c[k][side]*factor;
          }
          contribution[k]=factor===null || c[k].before===null || c[k].after===null ? null : (c[k].before-c[k].after)*factor*WEIGHTS[c.type][k];
        }
        contributions.push(contribution);
      }
      const baseline={scope:r.scope,unit:r.cpu_unit,cpu:totals.cpu.before,allocated_bytes:totals.allocated_bytes.before};
      if (resourceBaseline && (baseline.scope!==resourceBaseline.scope || baseline.unit!==resourceBaseline.unit
        || ['cpu','allocated_bytes'].some((k)=>baseline[k]!==null && resourceBaseline[k]!==null && !sameTotal(baseline[k],resourceBaseline[k])))) throw Error('alternatives must share the same current resource totals, scope and CPU unit');
      resourceBaseline=resourceBaseline ? {...baseline,...Object.fromEntries(['cpu','allocated_bytes'].map((k)=>[k,resourceBaseline[k] ?? baseline[k]]))} : baseline;
      for (const k of Object.keys(resource)) {
        if (totals[k].before===null || totals[k].after===null) { resource[k]=null; continue; }
        number(totals[k].before,'resource total'); number(totals[k].after,'resource total');
        const denominator=Math.max(totals[k].before,totals[k].after);
        resource[k]=denominator ? contributions.reduce((sum,c)=>sum+c[k],0)/denominator : 0;
      }
    }
    const eligible=alt.status === 'assessed' && !alt.questions.length;
    const available=eligible && resource && Object.values(resource).every((v)=>v!==null) && ['current','proposed','changed'].every((k)=>loc[k] !== null);
    if (requireAssessedScores && alt.status === 'assessed' && !available) {
      throw Error(`assessed alternative ${alt.id} requires a calculated score: supply complete numerical resource and production LOC inputs with no correctness questions, or mark it unresolved`);
    }
    const breakdown=available ? {cpu:resource.cpu,allocated_bytes:resource.allocated_bytes,
      loc:-weights.loc*Math.log2((100+loc.proposed)/(100+loc.current)),changed:-weights.changed*Math.log2(1+loc.changed/100)} : null;
    const score=breakdown ? 100*Object.values(breakdown).reduce((sum,v)=>sum+v,0) : null;
    if (score !== null && !Number.isFinite(score)) throw Error('nonfinite score');
    return {alternative_id:alt.id,score,status:!eligible?'unresolved':score===null?'unavailable':'evaluated',breakdown,
      inputs:{production_loc:loc,resources:r,loc_weights:weights,resource_totals:totals},estimated:current.basis==='estimated' || loc.basis==='estimated' || r?.evidence==='modeled'};
  });
  const best=results.filter((r)=>r.score !== null).sort((x,z)=>z.score-x.score || (x.alternative_id < z.alternative_id ? -1 : x.alternative_id > z.alternative_id ? 1 : 0))[0];
  return {policy_version:POLICY_VERSION,baseline:0,score:best?.score ?? null,selected_fix:best?.alternative_id ?? null,
    status:best?'evaluated':results.some((r)=>r.status==='unresolved')?'unresolved':'unavailable',
    retained_current:a.retained_current || null,alternatives:results};
}
module.exports={POLICY_VERSION,WEIGHTS,REVIEW_CONTRACT,ALTERNATIVES_CONTRACT,CONTRACT,ASSESSED_CONTRACT,reduction,validateContext,retentionIssue,evaluate};
