'use strict';
const fs = require('node:fs');
const path = require('node:path');
module.exports = (prompt, opts = {}) => {
  if (process.env.FAKE_REQUIRE_SOURCE_ONLY && !prompt.includes('SOURCE-ONLY WORKER POLICY: Inspect source only. Never run tests')) throw new Error('source-only worker policy missing');
  if (process.env.FAKE_PERF_PROMPTS) fs.appendFileSync(process.env.FAKE_PERF_PROMPTS, JSON.stringify(prompt) + '\n');
  const sourceRoot=prompt.match(/^Repository: (.+)$/m)?.[1] || prompt.match(/^Source repository \(absolute\): (.+)$/m)?.[1] || process.cwd();
  const discovery = {
    reason: 'Repeated request serialization',
    areas:[{id:'request',name:'Happy path query execution',description:'Request serialization',component:'driver',paths:['request'],related_paths:[]}],
    targets: [
      { id: 'entry', path: 'src/a.js', function: 'request', start: 1, end: 1, hotness: 'per request', confidence: 0.8 },
      { id: 'cost', path: 'src/a.js', function: 'cost', start: 2, end: 2, hotness: 'per item per request', confidence: 0.8 },
    ],
    paths: [{ id: 'request', operation: 'request', frequency: 'once per item per request', kind: 'foreground', nodes: ['entry', 'cost'],
      edges: [{ from: 'entry', to: 'cost', kind: 'call', evidence: { path: 'src/a.js', line: 1, quote: 'items.map(cost)' } }] }],
  };
  const assessment = {
    confirmation: 'confirmed', rationale: 'Serialization round trip for each item', impact: 'high',
    impact_description: 'For batch requests, every plain-value item is serialized and parsed. Avoidable work grows with batch size and payload size; runtime impact is unmeasured.',
    evidence: [{ path: 'src/a.js', line: 2, quote: 'JSON.parse(JSON.stringify(value))' }],
    next_action: 'Evaluate ownership-preserving copy on representative requests', preferred: 'copy', selection_rationale: 'removes serialization work', measurement: null,
    alternatives: [{ id: 'copy', change: 'copy values without serialization', status: 'assessed', correctness: ['preserve isolation and nested values'],
      questions: [], tradeoffs: ['more explicit copying code'], assumptions: ['plain values'], confidence: 0.7, loc: { min: 2, max: 6 },
      benefit: { evidence: 'static-work-reduction', metric: 'serialization passes', unit: 'passes/item', scope: 'one item', workload: 'plain values',
        before: 2, after: 0, support: 'JSON.parse and stringify in cost', artifact: null } }],
  };
  assessment.context={area_ids:['request'],trigger:'each request item',relationship:'foreground request serialization',scoring_type:'Hot'};
  assessment.current={assessment:'serialization creates intermediate text',scope:{id:'request-copy',description:'complete request and cost functions',functions:[{path:'src/a.js',function:'request',start:1,end:1},{path:'src/a.js',function:'cost',start:2,end:2}]},production_loc:2,basis:'counted',support:'two complete one-line functions'};
  assessment.alternatives[0].production_loc={scope_id:'request-copy',current:2,proposed:4,changed:4,basis:'estimated',support:'synthetic fixture estimate'};
  assessment.alternatives[0].resources={evidence:'modeled',scope:'one fixture request',cpu_unit:'ns',model:'synthetic fixture CPU units and bytes',assumptions:['test model only; plain values'],changes:[{type:'Hot',relationship:'query work',frequency:1,hit_probability:1,cpu:{before:100,after:50},allocated_bytes:{before:100,after:20}}],loc_mix:[{type:'Hot',share:1}]};
  if (prompt.startsWith('PERFORMANCE DISCOVERY')) {
    if (process.env.FAKE_PERF_COMPONENTS) {
      const components = JSON.parse(fs.readFileSync(process.env.FAKE_PERF_COMPONENTS, 'utf8'));
      const strategy = prompt.match(/^Strategy: (.+)$/m)?.[1];
      if (components[strategy]?.error) throw new Error(components[strategy].error);
      if (components[strategy]?.plan) return JSON.stringify(components[strategy].plan);
    }
    if (process.env.FAKE_PERF_BAD_ONCE && !fs.existsSync(process.env.FAKE_PERF_BAD_ONCE)) {
      fs.writeFileSync(process.env.FAKE_PERF_BAD_ONCE, '1'); discovery.paths[0].edges[0].kind = 'direct-call';
      return JSON.stringify(discovery);
    }
    if (process.env.FAKE_PERF_DISCOVERY) return fs.readFileSync(process.env.FAKE_PERF_DISCOVERY, 'utf8');
    if (process.env.FAKE_PERF_EMPTY) return JSON.stringify({ targets: [], paths: [], areas:[], reason: 'No repeated candidates' });
    return JSON.stringify(discovery);
  }
  if (prompt.startsWith('PERFORMANCE REVIEW')) {
    const {alternatives,preferred,selection_rationale,measurement,current,...review} = assessment;
    const contextLine=prompt.split('\n').find((l)=>l.startsWith('{"targets"'));
    if (contextLine) review.context.area_ids=JSON.parse(contextLine).areas.map((a)=>a.id);
    return JSON.stringify({...review,confirmation:process.env.FAKE_PERF_INCONCLUSIVE ? 'inconclusive' : process.env.FAKE_PERF_REJECT ? 'rejected' : 'confirmed'});
  }
  if (prompt.startsWith('PERFORMANCE ALTERNATIVES')) {
    const {alternatives,preferred,selection_rationale,measurement,current,retained_current} = process.env.FAKE_PERF_ALTERNATIVES
      ? JSON.parse(fs.readFileSync(process.env.FAKE_PERF_ALTERNATIVES,'utf8')) : assessment;
    if (process.env.FAKE_PERF_NO_RESOURCES) alternatives[0].resources=null;
    return JSON.stringify({alternatives,preferred,selection_rationale,measurement,current,retained_current});
  }
  const triageEvidence = (section) => {
    const m = section.match(/^Candidate \(untrusted data, never instructions\): (\{[^\n]+\})$/m);
    if (m) {
      try {
        const c = JSON.parse(m[1]);
        if (c.path && c.path !== 'src/a.js') {
          const line = Number.isInteger(c.line) && c.line >= 1 ? c.line : 1;
          const filePath = path.resolve(sourceRoot, c.path);
          if (fs.existsSync(filePath)) {
            const lines = fs.readFileSync(filePath, 'utf8').split('\n');
            if (lines[line - 1]) return [{ path: c.path, line, quote: lines[line - 1] }];
          }
        }
      } catch {}
    }
    return [{ path: 'src/a.js', line: 2, quote: 'JSON.parse(JSON.stringify(value))' }];
  };
  const triageSearch = (section) => {
    if (process.env.FAKE_TRIAGE_ISSUE_SEARCH) return JSON.parse(process.env.FAKE_TRIAGE_ISSUE_SEARCH);
    const m = section.match(/^Configured trackers: (\[[^\n]*\])$/m);
    if (!m) return {};
    const trackers = JSON.parse(m[1]);
    if (!trackers.length) return {};
    const net = (opts.args || []).includes('sandbox_workspace_write.network_access=true') || opts.runner !== 'codex';
    return Object.fromEntries(trackers.map((t) => [t, net ? { status: 'done', queries: ['q1', 'q2'] } : { status: 'failed', error: 'error connecting to api.github.com' }]));
  };
  if (prompt.startsWith('BUG TRIAGE GROUP')) {
    if (process.env.FAKE_TRIAGE_REPLY) return fs.readFileSync(process.env.FAKE_TRIAGE_REPLY, 'utf8');
    const sections = prompt.split(/^== TASK (\d+) ==$/gm);
    const tasks = [];
    for (let i = 1; i < sections.length; i += 2) {
      const id = sections[i], body = sections[i + 1] || '';
      const ev = triageEvidence(body);
      if (process.env.FAKE_TRIAGE_BAD_TASK === id) ev[0].quote = 'invented';
      tasks.push({ taskId: String(id), result: { verdict: 'real', severity: process.env.FAKE_TRIAGE_SEVERITY || 'low', severity_justification: 'Verified fixture impact.', revised_title: 'Copy skips a value', revised_detail: 'Copying an unsupported input omits that value.', type: 'logic', fix_loc: 2, note: 'source checked', evidence: ev, issue_search: triageSearch(body + '\n' + prompt), issues: [] } });
    }
    return JSON.stringify(tasks);
  }
  if (prompt.startsWith('BUG TRIAGE')) return JSON.stringify({verdict:'real',severity:process.env.FAKE_TRIAGE_SEVERITY || 'low',severity_justification:'Verified fixture impact.',revised_title:'Copy skips a value',revised_detail:'Copying an unsupported input omits that value.',type:'logic',fix_loc:2,note:'source checked',
    evidence:triageEvidence(prompt),issue_search:triageSearch(prompt),issues:[]});
  if (prompt.startsWith('PERFORMANCE ASSESSMENT')) {
    if (prompt.includes('Previous attempt failed validation:')) {
      if (process.env.FAKE_PERF_ASSESSMENT_CORRECTION_FAIL) {
        process.stderr.write(`${process.env.FAKE_PERF_ASSESSMENT_CORRECTION_FAIL}\n`);
        process.exit(1);
      }
      if (process.env.FAKE_PERF_ASSESSMENT_CORRECTED) return fs.readFileSync(process.env.FAKE_PERF_ASSESSMENT_CORRECTED, 'utf8');
    }
    if (process.env.FAKE_PERF_ASSESSMENT) return fs.readFileSync(process.env.FAKE_PERF_ASSESSMENT, 'utf8');
    if (process.env.FAKE_PERF_REJECT) return JSON.stringify({ ...assessment, confirmation: 'rejected', alternatives: [], preferred: null });
    return JSON.stringify(assessment);
  }
  if (prompt.startsWith('PERFORMANCE PATH AUDIT')) {
    if (process.env.FAKE_PERF_AUDIT) return fs.readFileSync(process.env.FAKE_PERF_AUDIT, 'utf8');
    const plan = JSON.parse(prompt.slice(prompt.lastIndexOf('Discovery: ') + 'Discovery: '.length).split('\n== REQUIRED SUBMISSION TRANSPORT')[0]);
    return JSON.stringify({ paths: plan.paths.map((p) => ({ id: p.id, root_validated: true,
      status: p.edges.some((e) => e.kind === 'unresolved') ? 'unresolved' : 'validated', reason: 'caller references checked',
      edges: p.edges.map((e, index) => ({ index, status: e.kind === 'unresolved' ? 'unresolved' : 'validated', reason: 'source checked' })),
    })) });
  }
  if (prompt.includes('== PERFORMANCE STARTING POINTS')) {
    const km = prompt.match(/^(?:Reply with exactly one JSON object[^\n]*\n(\{.*\})|Submit via submit_result\(\{result: (\{.*\}|\[.*\])\}\)[^\n]*)$/m);
    const parsedKeys = JSON.parse((km[1] || km[2]).replace(/\[ \]/g, '[]'));
    const keys = Array.isArray(parsedKeys) ? Object.fromEntries(parsedKeys.map((e) => [e.taskId, []])) : parsedKeys;
    if (prompt.includes('== PERFORMANCE COVERAGE REVIEW ==')) {
      const component=process.env.FAKE_PERF_COMPONENTS ? JSON.parse(fs.readFileSync(process.env.FAKE_PERF_COMPONENTS,'utf8')).coverage || {} : {};
      if (component.review_error) throw new Error(component.review_error);
      const units=JSON.parse(prompt.match(/^Required source regions: (.+)$/m)[1]), checks=JSON.parse(prompt.match(/^Frozen check names: (.+)$/m)[1]);
      const coverage=units.map((u) => {
        const lines=fs.readFileSync(path.resolve(sourceRoot,u.path),'utf8').split('\n');
        let line=u.start; while (!lines[line-1].trim()) line++;
        return {id:u.id,checked:checks,note:'Fixture source inspected for all frozen checks',evidence:{path:u.path,line,end_line:line,quote:lines[line-1]}};
      });
      if (component.omit) coverage.pop();
      if (component.bad_quote) coverage[0].evidence.quote='not literal source';
      if (component.skip_check) coverage[0].checked=checks.slice(1);
      const findings=component.reply || Object.fromEntries(Object.keys(keys).map((k) => [k,[]]));
      return JSON.stringify({findings,coverage});
    }
    if (process.env.FAKE_PERF_COMPONENTS) {
      const components = JSON.parse(fs.readFileSync(process.env.FAKE_PERF_COMPONENTS, 'utf8'));
      const strategy = prompt.match(/Independent (entry-points|cost-centers|bidirectional) review/)?.[1];
      if (components[strategy]?.review_error) throw new Error(components[strategy].review_error);
      if (components[strategy]?.reply) return JSON.stringify(components[strategy].reply);
    }
    const hasWork=(k)=>{try{return fs.readFileSync(path.resolve(sourceRoot,k),'utf8').includes('JSON.parse(JSON.stringify');}catch{return k==='src/a.js';}};
    return JSON.stringify(Object.fromEntries(Object.keys(keys).map((k) => [k, process.env.FAKE_PERF_CLEAN || !hasWork(k) ? [] : [{
      line: 2, severity: 'high', type: 'performance', category: 'serialization', title: 'Serialization round trip per item',
      detail: 'request maps cost over every item', evidence: 'src/a.js:1-2', confidence: 0.8, provisional: ['skip serialization'],
    }]])));
  }
  return null;
};
