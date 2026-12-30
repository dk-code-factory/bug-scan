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
const assessment = () => P.extractAssessment(fake('PERFORMANCE ASSESSMENT'));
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

test('finalization excludes concurrent submissions across both completion counts (scan 25)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.apply(scan);
  f.exec(`UPDATE files SET state='reviewed' WHERE scan_id=${scan} AND state!='excluded'`);
  const database = path.join(f.env.BUGSCAN_HOME, 'codescan.db'), d = new DatabaseSync(database), competitor = new DatabaseSync(database);
  t.after(() => { competitor.close(); d.close(); });
  let attempted = false;
  const wrapper = { prepare: (sql) => {
    const st = d.prepare(sql);
    if (!sql.includes("FROM perf_details WHERE scan_id=? AND state!='done'")) return st;
    return { get: (...args) => {
      attempted = true;
      assert.throws(() => competitor.prepare("UPDATE files SET state='pending' WHERE scan_id=?").run(scan), /locked/);
      return st.get(...args);
    } };
  } };
  const p = P.create({ db: () => wrapper,
    tx: (fn) => { d.exec('BEGIN IMMEDIATE'); try { const r = fn(d); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; } },
    getScan: (id) => d.prepare('SELECT * FROM scans WHERE id=?').get(id),
    setScanStatus: (id, status) => d.prepare('UPDATE scans SET status=? WHERE id=?').run(status, id) });
  assert.equal(p.finalize(scan), true); assert.ok(attempted);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'done');
});

test('audit-only continuation terminates workers and clears its reservation on signals (scan 25)', { timeout: 15000 }, async (t) => {
  let child, ready;
  t.after(() => {
    if (child) child.kill('SIGKILL');
    if (ready && fs.existsSync(ready)) for (const pid of fs.readFileSync(ready, 'utf8').trim().split('\n').map(Number)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  });
  const f = fixture(t); f.profile('base');
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')]);
  ready = path.join(f.dir, 'audit-worker');
  const bin = path.join(f.dir, 'slow-auditor');
  fs.writeFileSync(bin, `#!${process.execPath}\nconst fs=require('node:fs');
    if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}
    const prompt=fs.readFileSync(0,'utf8');if(!prompt.startsWith('PERFORMANCE PATH AUDIT'))throw Error('expected audit-only work');
    fs.appendFileSync(${JSON.stringify(ready)},process.pid+'\\n');setInterval(()=>{},1000);`, { mode: 0o755 });
  child = spawn(process.execPath, [CLI, 'perf', 'benchmark', 'continue', 1, '--reaudit'],
    { cwd: f.repo, env: { ...f.env, BUGSCAN_CODEX_BIN: bin }, stdio: 'ignore' });
  const done = once(child, 'close');
  await waitFor(() => fs.existsSync(ready), 'audit worker did not start');
  const pids = fs.readFileSync(ready, 'utf8').trim().split('\n').map(Number);
  child.kill('SIGTERM');
  assert.equal((await done)[0], 130);
  await waitFor(() => pids.every((pid) => !RN.processIdentity(pid)), 'audit worker survived its parent');
  assert.equal(f.sql("SELECT COUNT(*) n FROM config WHERE key='perf_benchmark_runner:1'")[0].n, 0);
});

test('ordinary strategy snapshots match bundled strategies and return independent copies', () => {
  const bundled = require('../bin/lib/performance-strategies.json').strategies;
  for (const strategy of P.STRATEGIES) {
    const expected = bundled[strategy];
    assert.equal(expected.strategy, strategy);
    assert.equal(expected.instructions.split('\n== REVISED DISCOVERY PROCEDURE ==\n').length, 2);
    assert.deepEqual(P.snapshot(strategy), expected);
    const copy = P.snapshot(strategy); copy.instructions = 'changed';
    assert.deepEqual(P.snapshot(strategy), expected);
  }
  assert.equal(P.snapshot().strategy, 'bidirectional');
});

test('old explicit profiles and their repeats retain baseline snapshots after builtin promotion', (t) => {
  const f = fixture(t), oldRoot = path.join(f.dir, 'old-plugin');
  for (const dir of ['bin', 'agents', 'prompts', 'profiles']) fs.cpSync(path.resolve(__dirname, '..', dir), path.join(oldRoot, dir), { recursive: true });
  const data = require('../bin/lib/performance-strategies.json');
  const previous = clone(data);
  for (const spec of Object.values(previous.strategies)) {
    spec.version = 1; spec.instructions = spec.instructions.split('\n== REVISED DISCOVERY PROCEDURE ==\n')[0];
  }
  fs.writeFileSync(path.join(oldRoot, 'bin/lib/performance-strategies.json'), JSON.stringify(previous));
  const oldCli = path.join(oldRoot, 'bin/bug-scan.js');
  fs.writeFileSync(oldCli, fs.readFileSync(oldCli, 'utf8').replace('PERF.profileSnapshot(f.strategy)', 'PERF.snapshot(f.strategy)'));
  const registered = RN.spawnSyncIn(process.execPath, [path.join(oldRoot, 'bin/bug-scan.js'), 'profile', 'register', 'perf', '--prompt', 'performance', '--model', 'codex:m1', '--chunk-kb', '40'],
    { cwd: f.repo, env: f.env, input: '', encoding: 'utf8' });
  assert.equal(registered.status, 0, registered.stderr);
  const old = f.start('perf@1');
  const frozen = f.sql('SELECT spec_json FROM review_profiles WHERE name=\'perf\' AND version=1')[0].spec_json;
  assert.equal(JSON.parse(frozen).performance.version, 1);
  f.profile('perf'); const next = f.start('perf@2'); assert.notEqual(old, next);
  assert.deepEqual(JSON.parse(f.sql('SELECT spec_json FROM review_profiles WHERE name=\'perf\' AND version=2')[0].spec_json).performance, P.profileSnapshot());
  f.run(['run', old]);
  const repeat = Number(f.run(['repeat', old]).match(/^scan (\d+)/m)[1]);
  assert.equal(f.sql('SELECT p.spec_json FROM scans s JOIN review_profiles p ON p.id=s.profile_id WHERE s.id=?', repeat)[0].spec_json, frozen);
  assert.equal(f.sql('SELECT spec_json FROM review_profiles WHERE name=\'perf\' AND version=1')[0].spec_json, frozen);
});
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
  const cmd = (args, input, extra = {}) => RN.spawnSyncIn(process.execPath, [CLI, ...args.map(String),...((args[0]==='scan' && args.includes('perf') || args[0]==='perf' && args[1]==='scan') && !args.includes('--hot-paths') ? ['--hot-paths','all'] : [])], { cwd: repo, env: { ...env, ...extra }, input: input == null ? '' : JSON.stringify(input), encoding: 'utf8', maxBuffer: 8 << 20, timeout: 30000, killSignal: 'SIGKILL' });
  const run = (args, input, extra) => { if (args[0] === 'run' && sql('SELECT status FROM scans WHERE id=?',Number(args[1]))[0]?.status === 'done') return cmd(['status','--scan',args[1]]).stdout; const r = cmd(args, input, extra); assert.equal(r.status, 0, r.stderr || r.stdout); return r.stdout; };
  const sql = (q, ...args) => { const d = new DatabaseSync(path.join(store, 'codescan.db')); try { d.exec('PRAGMA busy_timeout=5000'); return d.prepare(q).all(...args); } finally { d.close(); } };
  const exec = (q) => { const d = new DatabaseSync(path.join(store, 'codescan.db')); try { d.exec(q); } finally { d.close(); } };
  const profile = (name = 'perf', strategy = 'bidirectional', extra = []) => run(['profile', 'register', name, '--prompt', 'performance', '--model', runner === 'claude' ? 'opus' : `${runner}:m1`, '--chunk-kb', '40', '--strategy', strategy, ...extra]);
  const start = (name = 'perf', extra = []) => Number(run(['perf', 'scan', '--profile', name, '--prepare', '--hot-paths','all', ...extra]).match(/(?:starting|resuming) performance scan (\d+)/)[1]);
  const apply = (id, p = plan()) => run(['perf', 'discovery-submit', id], p);
  const claim = (id, owner = 'reviewer') => Number(run(['claim', id, '--inline', '--reply', '--owner', owner]).match(/^CHUNK (\d+)/m)?.[1]);
  const submit = (id, chunk, findings = [candidate], owner = 'reviewer') => run(['submit', id, chunk, '--owner', owner], { 'src/a.js': findings });
  const advance = (id, extra={}) => JSON.parse(run(['advance','--scan',id,'--all-ready','--to','end','--json'],null,extra));
  // Frozen combined-assessment coverage belongs to explicit benchmark trials, not ordinary scans.
  const trial = (id) => {
    const d=new DatabaseSync(path.join(store,'codescan.db'));
    try {
      const b=d.prepare("INSERT INTO perf_benchmarks(commit_sha,settings_json,created,status) SELECT commit_sha,'{}',created,'active' FROM scans WHERE id=?").run(id).lastInsertRowid;
      d.prepare("INSERT INTO perf_trials(benchmark_id,strategy,round,scan_id) VALUES(?,'bidirectional',1,?)").run(b,id);
      d.prepare("UPDATE scans SET status='active' WHERE id=?").run(id);
    } finally {d.close();}
  };
  return { advance,trial,dir, repo, env, run, cmd, sql, exec, git, commit, profile, start, apply, claim, submit };
}

test('run provenance compares each profile with its matching reviewer prompt', (t) => {
  const f = fixture(t), root = path.join(f.dir, 'plugin');
  for (const dir of ['bin', 'agents', 'prompts', 'profiles']) fs.cpSync(path.resolve(__dirname, '..', dir), path.join(root, dir), { recursive: true });
  const run = (...args) => {
    const r = RN.spawnSyncIn(process.execPath, [path.join(root, 'bin/bug-scan.js'), ...args.map(String)], { cwd: f.repo, env: f.env, input: '', encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return r.stdout;
  };
  for (const prompt of ['performance', 'default']) run('profile', 'register', prompt, '--prompt', prompt, '--model', 'codex:m1', '--chunk-kb', '40');
  run('profile', 'register', 'typed-perf', '--type', 'perf', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--chunk-kb', '40');
  const start = (name) => {
    run('start', '--profile', name, '--new');
    return JSON.parse(f.sql('SELECT run_json FROM scans ORDER BY id DESC LIMIT 1')[0].run_json).reviewerDrift;
  };
  assert.deepEqual(start('performance'), []);
  assert.deepEqual(start('default'), []);
  assert.deepEqual(start('typed-perf'), []);
  fs.appendFileSync(path.join(root, 'prompts/reviewer.md'), '\nChanged bug reviewer instructions.\n');
  assert.deepEqual(start('performance'), []);
  assert.deepEqual(start('default'), ["prompts/reviewer.md (runner reviewers get the profile's copy)"]);
  fs.appendFileSync(path.join(root, 'prompts/performance-reviewer.md'), '\nChanged performance reviewer instructions.\n');
  assert.deepEqual(start('performance'), ["prompts/performance-reviewer.md (runner reviewers get the profile's copy)"]);
});

test('discovery validates ranges, quotes, connectivity, explicit dispatch and overlapping paths', () => {
  const p = plan(); P.validateDiscovery(p, read, new Set(['src/a.js']));
  p.paths.push({ ...clone(p.paths[0]), id: 'overlapping' }); p.areas[0].paths.push('overlapping'); P.validateDiscovery(p, read, new Set(['src/a.js']));
  for (const mutation of [
    (x) => { x.targets[0].end = 3; },
    (x) => { x.targets[0].start = 0; },
    (x) => { x.targets[0].confidence = 2; },
    (x) => { x.paths[0].edges[0].evidence.quote = 'invented'; },
    (x) => { x.paths[0].edges[0].evidence.line = 2; },
    (x) => { x.paths[0].edges = []; },
    (x) => { x.paths[0].edges[0].kind = 'unresolved'; },
    (x) => { x.paths[0].edges[0].to = 'unknown'; },
  ]) { const bad = plan(); mutation(bad); assert.throws(() => P.validateDiscovery(bad, read, new Set(['src/a.js']))); }
  for (const kind of ['branch', 'async', 'recursion']) { const x = plan(); x.paths[0].edges[0].kind = kind; P.validateDiscovery(x, read, new Set(['src/a.js'])); }
  const unresolved = plan(); unresolved.paths[0].edges.push({ from: 'entry', to: null, kind: 'unresolved', reason: 'dynamic callback', evidence: { path: 'src/a.js', line: 1, quote: 'items.map(cost)' } });
  P.validateDiscovery(unresolved, read, new Set(['src/a.js']));
  const derived = plan(); delete derived.paths[0].nodes; delete derived.areas[0].related_paths;
  P.validateDiscovery(derived, read, new Set(['src/a.js']));
  assert.deepEqual(derived.paths[0].nodes, ['entry', 'cost']);
  assert.deepEqual(derived.areas[0].related_paths, []);
  P.validateDiscovery({ targets: [], paths: [], reason: 'none' }, read, new Set());
});

test('assessment keeps confirmation, solution status and benefit evidence distinct', () => {
  const a = assessment(); P.validateAssessment(a, read);
  assert.equal(a.alternatives[0].benefit_per_loc.max, 1);
  const unknown = assessment(); Object.assign(unknown.alternatives[0].benefit, { evidence: 'unknown', before: null, after: null });
  P.validateAssessment(unknown, read); assert.equal(unknown.alternatives[0].benefit_per_loc, undefined);
  for (const mutation of [
    (x) => { x.confirmation = 'rejected'; },
    (x) => { x.alternatives[0].status = 'unresolved'; },
    (x) => { x.alternatives[0].questions = ['ownership unknown']; },
    (x) => { x.alternatives[0].benefit.evidence = 'unknown'; },
    (x) => { x.alternatives[0].benefit.evidence = 'measured'; },
    (x) => { x.alternatives[0].loc.min = -1; },
    (x) => { x.impact = 'critical'; },
  ]) { const bad = assessment(); mutation(bad); assert.throws(() => P.validateAssessment(bad, read)); }
  const rejected = assessment(); Object.assign(rejected, { confirmation: 'rejected', alternatives: [], preferred: null }); P.validateAssessment(rejected, read);
  const measure = assessment(); Object.assign(measure, { alternatives: [], preferred: null, measurement: 'Measure serializer CPU per request across representative payloads' }); P.validateAssessment(measure, read);
});

test('combined retention validates the decision, reason and unresolved plan even with a preferred option', () => {
  const a=assessment();
  assert.ok(a.preferred);
  for (const retained_current of [{}, {decision:'other',reason:'bad'}, {decision:'lost',reason:'  '}]) {
    assert.throws(()=>P.validateAssessment({...a,retained_current},read),/retained-current/);
  }
  a.retained_current={decision:'unresolved',reason:'unknown CPU cost'};
  assert.throws(()=>P.validateAssessment(a,read),/concrete measurement/);
  a.measurement='Measure serializer CPU per request across representative payloads';
  P.validateAssessment(a,read);
});

test('combined trial filters reflect the displayed recommendation, benefit and LOC', t => {
  const f=fixture(t);f.profile();const scan=f.start();f.trial(scan);f.apply(scan);f.submit(scan,f.claim(scan));
  const owner='assessor';
  const id=Number(f.run(['perf','assessment-claim',scan,'--owner',owner]).match(/ASSESSMENT (\d+)/)[1]);
  const a=assessment();
  a.retained_current={decision:'lost',reason:'fix adds CPU'};
  f.run(['perf','assessment-submit',scan,id,'--owner',owner],a);
  const list=(...flags)=>JSON.parse(f.run(['findings','list','--scan',scan,'--json',...flags])).results;
  const [retained]=list('--recommendation','retained','--benefit-evidence','unknown');
  assert.equal(retained.id,id);
  assert.equal(retained.benefit.evidence,'unknown');
  assert.equal(list('--confirmation','confirmed','--recommendation','retained')[0].id,id);
  assert.equal(list('--confirmation','pending','--recommendation','retained').length,0);
  assert.equal(list('--confirmation','unchecked').length,0);
  assert.equal(list('--recommendation','pending').length,0);
  assert.equal(list('--recommendation','assessed,retained').length,1);
  assert.equal(list('--benefit-evidence',a.alternatives[0].benefit.evidence).length,0);
  assert.equal(list('--min-loc',0).length,0);
  f.exec("UPDATE perf_details SET assessment_json=json_set(assessment_json,'$.retained_current',json('{}'))");
  const [legacy]=list('--recommendation','investigate');
  assert.match(legacy.next_action,/invalid retained-current decision/);
  assert.doesNotMatch(f.run(['perf','show',id]),/undefined/);
});

test('new assessment contracts require scenario descriptions and preserve evaluated discovery', () => {
  for (const strategy of P.SCAN_STRATEGIES) {
    const { assessment, assessmentVersion, areaVersion, ...discovery } = P.profileSnapshot(strategy);
    const { assessment: previous, ...evaluated } = P.snapshot(strategy);
    assert.equal(areaVersion,1);
    assert.ok(discovery.instructions.startsWith(evaluated.instructions));
    assert.match(discovery.instructions,/AREA CATALOG/);
    assert.equal(assessmentVersion, 2); assert.notEqual(assessment, previous);
  }
  const a = assessment(); delete a.next_action;
  P.validateAssessment(a, read, 2);
  for (const description of [undefined, '', '  ', 123]) {
    const bad = { ...a, impact_description: description };
    assert.throws(() => P.validateAssessment(bad, read, 2), /impact description/);
  }
  const legacy = assessment(); delete legacy.impact_description;
  P.validateAssessment(legacy, read); // Historical frozen contracts are still valid.
  const rejected = { ...a, confirmation: 'rejected', alternatives: [], preferred: null };
  delete rejected.impact_description; P.validateAssessment(rejected, read, 2);
});

test('performance bulk selection searches scenarios, binds LOC to assessed proposals and exports complete results', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.apply(scan);
  f.submit(scan, f.claim(scan), [candidate, { ...candidate, category: 'allocation', title: 'Transient representation creates redundant allocation' }]);
  const owner = 'assessor';
  const first = Number(f.run(['perf', 'assessment-claim', scan, '--owner', owner]).match(/ASSESSMENT (\d+)/)[1]);
  const a = assessment(); delete a.next_action;
  a.impact_description = 'Large batches\n\twith wide payloads repeat unnecessary serialization; runtime impact unmeasured.';
  f.run(['perf', 'assessment-submit', scan, first, '--owner', owner], a);
  const second = Number(f.run(['perf', 'assessment-claim', scan, '--owner', owner]).match(/ASSESSMENT (\d+)/)[1]);
  const investigate = { ...assessment(), preferred: null, alternatives: [], measurement: 'Inspect ownership across callers before choosing a copy strategy' };
  f.run(['perf', 'assessment-submit', scan, second, '--owner', owner], investigate);
  const selected = JSON.parse(f.run(['perf', 'findings', '--text', 'wide payloads', '--recommendation', 'assessed', '--max-loc', 6, '--json']));
  assert.deepEqual(selected.map((x) => x.id), [first]);
  assert.equal(selected[0].scan_id, scan); assert.equal(selected[0].commit_sha, f.git('rev-parse', 'HEAD'));
  assert.equal(selected[0].path, 'src/a.js'); assert.equal(selected[0].line, 2);
  assert.equal(selected[0].recommendation.alternative_id, 'copy');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_alternatives WHERE finding_id=? AND scan_id=?', first, scan)[0].n, 1);
  const text = f.run(['perf', 'findings', '--max-loc', 6]);
  assert.match(text, /1 excluded because recommended-proposal LOC is unknown/);
  assert.match(text, /Large batches with wide payloads/); assert.doesNotMatch(text, /impact high|static-work-reduction|Evaluate ownership/);
  assert.match(text, /src\/a.js:2/);
  const unresolved = JSON.parse(f.run(['perf', 'findings', '--recommendation', 'investigate', '--json']));
  assert.deepEqual(unresolved.map((x) => x.id), [second]); assert.equal(unresolved[0].estimated_loc, null);
  assert.equal(unresolved[0].recommendation.action, investigate.measurement);
  assert.deepEqual(JSON.parse(f.run(['perf', 'findings', '--sort', 'loc', '--json'])).map((x) => x.id), [first, second]);
  assert.equal(selected[0].performance.assessment.alternatives, undefined); // Proposals have one public home.
  assert.equal(selected[0].performance.provisional_json, undefined);
  assert.notEqual(f.cmd(['perf', 'findings', '--min-loc', 7, '--max-loc', 6]).status, 0);
  assert.notEqual(f.cmd(['perf', 'findings', '--recommendation', 'ready']).status, 0);
  for (const format of ['json', 'md', 'csv']) {
    const file = path.join(f.dir, `findings.${format}`);
    f.run(['perf', 'findings', '--format', format, '--out', file]);
    const exported = fs.readFileSync(file, 'utf8');
    assert.match(exported, /Transient representation/);
    if (format === 'json') assert.equal(JSON.parse(exported).length, 2);
    if (format === 'csv') { assert.match(exported, /id,title,path,line/); assert.match(exported, /impact_description,recommendation_status,proposal_id/); }
    if (format === 'md') { assert.match(exported, /^\| Score \| Score state \| Finding \| Hot-path type \| Area/); assert.match(exported, /Changed LOC/); }
  }
  const empty = path.join(f.dir, 'empty.json');
  f.run(['perf', 'findings', '--text', 'absent', '--json', '--out', empty]);
  assert.deepEqual(JSON.parse(fs.readFileSync(empty, 'utf8')), []);
  const detail = f.run(['perf', 'show', first]);
  assert.match(detail, /Latest recorded assessment: scan/); assert.match(detail, /Proposal copy \(recommended\)/);
  assert.match(detail, /Correctness constraints: preserve isolation/); assert.match(detail, /Supported estimate: 2 → 0 passes\/item/);
  assert.doesNotMatch(detail, /"confirmation"|skip serialization/);
  const verify = f.run(['verify-prompt', first, '--repo', 'owner/repo', '--base', f.git('rev-parse', 'HEAD'), '--worktree', f.repo]);
  assert.match(verify, /SOURCE-ONLY WORKER POLICY/);
  assert.doesNotMatch(verify, /You may add a temporary test|Build\/test only|write a minimal test/);
  const validation = path.join(f.dir, 'validation.json');
  const checked = spawnSync(process.execPath, [path.resolve(__dirname, '../experiments/performance/validate-assessments.js'), f.env.BUGSCAN_HOME, String(scan), f.repo, validation], { env: f.env, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  assert.equal(JSON.parse(fs.readFileSync(validation, 'utf8')).validation_ok, true);
});

test('legacy performance descriptions remain unavailable and latest pending assessments do not inherit old recommendations', (t) => {
  const f = fixture(t); f.profile(); const old = f.start(); f.run(['run', old]); f.advance(old);
  const id = f.sql('SELECT id FROM findings')[0].id;
  const legacy = assessment(); delete legacy.impact_description;
  f.exec(`DELETE FROM stage_tasks WHERE scan_id=${old}`); // Simulate a pre-stage historical observation.
  f.exec(`UPDATE perf_details SET assessment_json='${JSON.stringify(legacy).replace(/'/g, "''")}' WHERE scan_id=${old}`);
  assert.match(f.run(['perf', 'show', id]), /Impact description unavailable/);
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--json']))[0].impact_description, null);
  f.profile('next', 'entry-points'); const next = f.start('next'); f.apply(next);
  f.submit(next, f.claim(next), [{ ...candidate, detail: 'next-scan-only detail' }]);
  const latest = JSON.parse(f.run(['perf', 'findings', '--json']))[0];
  assert.equal(latest.scan_id, next); assert.equal(latest.confirmation, 'pending');
  assert.equal(latest.detail, 'next-scan-only detail');
  assert.equal(latest.recommendation.status, 'pending'); assert.equal(latest.estimated_loc, null);
  const detail = f.run(['perf', 'show', id]);
  assert.match(detail, new RegExp(`Historical assessment: scan ${old}`));
  assert.match(detail, new RegExp(`Latest recorded assessment: scan ${next}`));
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--scan', old, '--json']))[0].recommendation.status, 'assessed');
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--profile', 'perf', '--json']))[0].scan_id, old);
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--profile', 'perf', '--json']))[0].detail, 'request maps cost over every item');
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--profile', 'next', '--json']))[0].scan_id, next);
  f.run(['profile', 'register', 'bugs', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const bugScan = Number(f.run(['start', '--profile', 'bugs', '--force']).match(/^scan (\d+)/m)[1]);
  assert.ok(bugScan > next);
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--latest', '--json']))[0].scan_id, next);
  fs.appendFileSync(path.join(f.repo, 'src/a.js'), '// changed\n'); f.commit();
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--scan', old, '--stale', '--json']))[0].stale, 1);
  assert.deepEqual(JSON.parse(f.run(['perf', 'findings', '--scan', old, '--no-stale', '--json'])), []);
  assert.notEqual(f.cmd(['perf', 'show', id, '--scan', 999]).status, 0);
});

test('automatic bulk retyping preserves performance findings and assessed recommendations', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.run(['run', scan]);
  const before = f.sql('SELECT id,type,type_locked FROM findings')[0];
  assert.equal(before.type, 'performance'); assert.equal(before.type_locked, 0);
  const assessed = JSON.parse(f.run(['perf', 'findings', '--json']))[0];
  f.run(['retype', '--auto', '--force']);
  assert.deepEqual(f.sql('SELECT id,type,type_locked FROM findings')[0], before);
  assert.deepEqual(JSON.parse(f.run(['perf', 'findings', '--json']))[0].performance, assessed.performance);
  assert.match(f.run(['perf', 'show', before.id]), /Latest recorded assessment/);
  assert.match(f.run(['query']), /no findings match/);
  assert.match(f.run(['status', scan]), /all findings \(open\+confirmed\): 0/);
});

test('ordinary performance queries scope confirmation to the selected observation', (t) => {
  const f = fixture(t); f.profile(); const old = f.start(); f.run(['run', old]); f.advance(old);
  const id = f.sql('SELECT id FROM findings')[0].id;
  f.profile('next', 'entry-points'); const next = f.start('next'); f.apply(next); f.submit(next, f.claim(next));
  assert.equal(f.sql('SELECT confirmation FROM findings WHERE id=?', id)[0].confirmation, 'confirmed');
  const query = (...args) => f.run(['query', ...args]);
  assert.match(query('--scan', next, '--confirmation', 'confirmed'), /no findings match/);
  const pending = JSON.parse(query('--scan', next, '--confirmation', 'unchecked', '--format', 'json'));
  assert.equal(pending.length, 1); assert.equal(pending[0].confirmation, null);
  assert.doesNotMatch(query('--scan', next), /\topen C\t/);
  assert.equal(JSON.parse(query('--type', 'performance', '--format', 'json'))[0].confirmation, null);
  assert.equal(JSON.parse(query('--type', 'performance', '--profile', 'next', '--format', 'json'))[0].confirmation, null);
  assert.equal(JSON.parse(query('--scan', old, '--confirmation', 'confirmed', '--format', 'json'))[0].confirmation, 'confirmed');
  assert.equal(JSON.parse(query('--type', 'performance', '--profile', 'perf', '--format', 'json'))[0].confirmation, 'confirmed');
  f.exec(`UPDATE perf_details SET state='failed' WHERE finding_id=${id} AND scan_id=${next}`);
  assert.match(query('--scan', next, '--confirmation', 'confirmed'), /no findings match/);
  f.exec(`UPDATE perf_details SET state='done',confirmation='rejected' WHERE finding_id=${id} AND scan_id=${next}`);
  assert.equal(JSON.parse(query('--scan', next, '--confirmation', 'not_confirmed', '--format', 'json'))[0].confirmation, 'not_confirmed');
  assert.equal(JSON.parse(query('--scan', old, '--format', 'json'))[0].confirmation, 'confirmed');
});

test('perf scan resumes only matching current commit/profile and preserves older open scans', (t) => {
  const f = fixture(t); f.profile(); const first = f.start();
  assert.equal(f.start(), first);
  fs.appendFileSync(path.join(f.repo, 'src/b.js'), '// new caller context\n'); f.commit();
  const second = f.start(); assert.notEqual(second, first);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', first)[0].status, 'active');
  f.profile('perf', 'cost-centers'); const third = f.start(); assert.notEqual(third, second);
  assert.match(f.run(['continue', '--scan', first]), /HEAD is/);
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', first)[0].discovery_state, 'pending');
  assert.equal(f.run(['claim', first]).trim(), 'NONE (waiting for successful performance discovery)');
});

test('performance profile derives host settings and missing model requests existing init', (t) => {
  const f = fixture(t); assert.equal(f.cmd(['perf', 'scan', '--prepare']).status, 2);
  f.run(['profile', 'register', 'bugs', '--prompt', 'default', '--model', 'codex:m1', '--chunk-kb', 12, '--effort', 'low']);
  const id = Number(f.run(['perf', 'scan', '--prepare']).match(/starting performance scan (\d+)/)[1]);
  const spec = JSON.parse(f.sql('SELECT p.spec_json FROM scans s JOIN review_profiles p ON p.id=s.profile_id WHERE s.id=?', id)[0].spec_json);
  assert.equal(spec.model, 'codex:m1'); assert.equal(spec.effort, 'low'); assert.equal(spec.chunkKb, 12); assert.equal(spec.performance.strategy, 'bidirectional');
  assert.match(f.run(['profile', 'default']), /bugs/);
});

test('performance discovery gates planning, validates scope, and records complete context in claims', (t) => {
  const f = fixture(t); f.profile(); const id = f.start();
  assert.equal(f.sql('SELECT COUNT(*) n FROM chunks')[0].n, 0);
  assert.notEqual(f.cmd(['apply-plan', id], { units: [] }).status, 0);
  const invalid = plan(); invalid.targets[0].end = 99;
  assert.notEqual(f.cmd(['perf', 'discovery-submit', id], invalid).status, 0);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json, null);
  f.apply(id);
  const claim = f.run(['claim', id, '--inline', '--owner', 'owner']); assert.match(claim, /request.*cost/s); assert.match(claim, /performance.*provisional/s);
  const chunk = Number(claim.match(/^CHUNK (\d+)/)[1]);
  assert.notEqual(f.cmd(['submit', id, chunk, '--owner', 'wrong'], { 'src/a.js': [candidate] }).status, 0);
  assert.notEqual(f.cmd(['submit', id, chunk, '--owner', 'owner'], { 'src/a.js': [{ ...candidate, path: 'src/b.js' }] }).status, 0);
  assert.notEqual(f.cmd(['submit', id, chunk, '--owner', 'owner'], { 'src/a.js': [{ ...candidate, severity: 'critical' }] }).status, 0);
  f.submit(id, chunk, [candidate], 'owner');
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  assert.match(f.run(['perf', 'findings']), /unavailable.*pending/s);
  assert.match(f.run(['status', '--scan', id]), /1 not requested/);
});

for (const runner of RN.ORDER) test(`explicit performance end execution and accounting through ${runner}`, (t) => {
  const f = fixture(t, runner); f.profile();
  const result = f.run(['perf', 'scan', '--profile', 'perf'], null, { FAKE_REQUIRE_SOURCE_ONLY: '1' }); assert.match(result, /completed candidates/); f.advance(1,{FAKE_REQUIRE_SOURCE_ONLY:'1'});
  const data = JSON.parse(f.run(['perf', 'findings', '--json']));
  assert.equal(data.length, 1); assert.equal(data[0].confirmation, 'confirmed'); assert.equal(data[0].performance.alternatives.length, 1);
  assert.equal(data[0].impact_description, assessment().impact_description);
  assert.equal(data[0].recommendation.status, 'assessed');
  assert.equal(data[0].recommendation.alternative_id, 'copy');
  assert.equal(data[0].next_action, assessment().alternatives[0].change);
  assert.deepEqual(data[0].performance.provisional, ['skip serialization']);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='alternatives'")[0].n, 1);
  assert.deepEqual(f.sql('SELECT DISTINCT kind FROM agent_runs ORDER BY kind').map((x) => x.kind), ['alternatives', 'discovery', 'review']);
  assert.match(f.run(['query']), /no findings match/);
  assert.match(f.run(['query', '--type', 'performance']), /round trip/);
  assert.match(f.run(['query', '--scan', data[0].performance.scan_id]), /round trip/);
  assert.match(f.run(['status', '--scan', data[0].performance.scan_id]), /all findings \(open\+confirmed\): 0/);
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--impact', 'high', '--confirmation', 'confirmed', '--benefit-evidence', 'static-work-reduction', '--max-loc', 6, '--json'])).length, 1);
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--max-loc', 1, '--json'])).length, 0);
  assert.equal(JSON.parse(f.run(['perf', 'show', data[0].id, '--json'])).observations.length, 1);
});

test('failed discovery remains resumable; empty discovery and clean review are separate completions', (t) => {
  const f = fixture(t); f.profile(); const id = f.start();
  const bad = path.join(f.dir, 'bad.json'); fs.writeFileSync(bad, '{}');
  assert.notEqual(f.cmd(['run', id], null, { FAKE_PERF_DISCOVERY: bad }).status, 0);
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans')[0].discovery_state, 'failed');
  assert.equal(f.sql('SELECT COUNT(*) n FROM chunks')[0].n, 0);
  f.run(['continue', '--scan', id]); assert.match(f.run(['run', id]), /completed candidates/);
  const empty = f.start('perf', ['--force']);
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?',empty)[0].discovery_state,'pending');
  assert.match(f.run(['run', empty], null, { FAKE_PERF_EMPTY: '1' }), /completed discovery with no candidates/);
  f.profile('clean', 'cost-centers'); const cleanId = f.start('clean');
  assert.match(f.run(['run', cleanId], null, { FAKE_PERF_CLEAN: '1' }), /completed review with no findings/);
  assert.notEqual(empty, id);
});

test('rejected findings skip solutions and failed assessments preserve provisional suggestions', (t) => {
  const f = fixture(t); f.profile(); const id = f.start();
  f.run(['run', id]); f.advance(id,{FAKE_PERF_REJECT:'1'});
  let d = JSON.parse(f.run(['perf', 'findings', '--confirmation', 'rejected', '--json']))[0];
  assert.equal(d.performance.alternatives.length, 0); assert.equal(d.confirmation, 'rejected');
  const next = f.start('perf', ['--force']); f.trial(next);
  const bad = assessment(); bad.alternatives[0].status = 'unresolved';
  const file = path.join(f.dir, 'assessment.json'); fs.writeFileSync(file, JSON.stringify(bad));
  assert.notEqual(f.cmd(['run', next], null, { FAKE_PERF_ASSESSMENT: file }).status, 0);
  d = JSON.parse(f.run(['perf', 'findings', '--scan', next, '--json']))[0];
  assert.equal(d.performance.state, 'failed'); assert.equal(d.confirmation, 'pending'); assert.equal(d.performance.assessment, null);
  assert.match(d.next_action, /provisional/);
  assert.match(f.run(['status', '--scan', next]), /assessment failure/);
  f.run(['continue', '--scan', next]); f.run(['run', next]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', next)[0].status, 'done');
});

test('discovery shares only compatible snapshots; review reuse requires full profile and call context', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.run(['run', id]);
  const reused = f.start(); assert.equal(f.sql('SELECT reused_from FROM perf_scans WHERE scan_id=?', reused)[0].reused_from, id);
  assert.equal(f.sql("SELECT COUNT(*) n FROM files WHERE scan_id=? AND state='unchanged'", reused)[0].n, 1);
  f.run(['run', reused]);
  f.profile('compatible', 'bidirectional', ['--model', 'codex:other']);
  const differentModel = f.start('compatible'); assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', differentModel)[0].discovery_state, 'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM files WHERE scan_id=? AND state='pending'", differentModel)[0].n, 1);
  f.profile('different', 'entry-points'); const differentStrategy = f.start('different');
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', differentStrategy)[0].discovery_state, 'pending');
  f.profile('scoped', 'bidirectional', ['--only', 'src/a.js']); const scoped = f.start('scoped');
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', scoped)[0].discovery_state, 'pending');
  fs.appendFileSync(path.join(f.repo, 'src/b.js'), '// changed caller\n'); f.commit(); const changed = f.start();
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', changed)[0].discovery_state, 'pending');
  assert.notEqual(f.cmd(['start', '--profile', 'perf', '--new', '--incremental-from', 'any-profile']).status, 0);
});

test('performance repeat preserves plan, chunks and context; changed commits require fresh discovery', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.run(['run', id]);
  const replay = Number(f.run(['repeat', id]).match(/^scan (\d+)/m)[1]);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', replay)[0].plan_json, f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json);
  assert.equal(f.sql('SELECT context_json FROM chunks WHERE scan_id=?', replay)[0].context_json, f.sql('SELECT context_json FROM chunks WHERE scan_id=?', id)[0].context_json);
  f.run(['run', replay]); assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 1);
  fs.appendFileSync(path.join(f.repo, 'src/b.js'), '// changed\n'); const head = f.commit();
  const output = f.run(['repeat', id, '--commit', head]);
  const changed = Number(output.match(/^scan (\d+)/m)[1]);
  assert.match(output, /discovery and review use the new pinned commit/);
  assert.doesNotMatch(output, /same profile and plan/);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', changed)[0].plan_json, null);
});

test('historical assessments retain distinct observations and cannot replace newer confirmation', (t) => {
  const f = fixture(t); f.profile(); const old = f.start(); f.apply(old); f.submit(old, f.claim(old));
  const owner = 'old-assessor'; assert.match(f.run(['perf', 'assessment-claim', old, '--owner', owner]), /ASSESSMENT/);
  f.run(['stop', '--scan', old]);
  f.profile('new', 'bidirectional', ['--model', 'codex:other']);
  const next = f.start('new', ['--force']); f.run(['run', next]); f.advance(next,{ FAKE_PERF_REJECT: '1' });
  const id = f.sql('SELECT id FROM findings')[0].id;
  f.run(['perf', 'assessment-submit', old, id, '--owner', owner], assessment());
  assert.equal(f.sql('SELECT confirmation FROM findings')[0].confirmation, 'not_confirmed');
  const obs = JSON.parse(f.run(['perf', 'show', id, '--json'])).observations;
  assert.deepEqual(obs.map((x) => x.confirmation), ['confirmed', 'rejected']);
});

test('bug findings cannot merge with performance findings even at the same title and location', (t) => {
  const f = fixture(t); f.profile(); const perf = f.start(); f.run(['run', perf]);
  f.run(['profile', 'register', 'bugs', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const bugs = Number(f.run(['start', '--profile', 'bugs', '--force']).match(/^scan (\d+)/m)[1]);
  let claim; while ((claim = f.run(['claim', bugs, '--owner', 'bugs'])).startsWith('CHUNK')) {
    const chunk = Number(claim.match(/^CHUNK (\d+)/)[1]); const items = JSON.parse(f.sql('SELECT items_json FROM chunks WHERE id=?', chunk)[0].items_json);
    f.run(['submit', bugs, chunk, '--owner', 'bugs'], Object.fromEntries(items.map((it) => [it.path, it.path === 'src/a.js' ? [{ ...candidate, type: 'logic' }] : []])));
  }
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 2);
  f.run(['dupes', 'cluster', '--type', 'performance,logic']); assert.equal(f.sql('SELECT COUNT(*) n FROM dupe_groups')[0].n, 0);
  assert.match(f.run(['query']), /1 finding/);
});

test('benchmark persists one round per strategy with identical settings and incomplete reports', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'codex', '--prompt', 'default', '--model', 'codex:m1', '--chunk-kb', 8]);
  const commit = f.git('rev-parse', 'HEAD');
  f.run(['perf', 'benchmark', 'start', '--profile', 'codex', '--commit', commit, '--prepare']);
  const trials = f.sql('SELECT * FROM perf_trials'); assert.equal(trials.length, 3);
  assert.ok(trials.every((x) => x.round === 1));
  for (const t of trials) { const s = f.sql('SELECT options_json FROM scans WHERE id=?', t.scan_id)[0]; const o = JSON.parse(s.options_json); assert.equal(o.chunkKb, 40); assert.equal(o.maxUsd, undefined); }
  let report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json'])); assert.equal(report.complete, false); assert.equal(report.recommendation, null); assert.equal(report.next_experiment_projection.cost, null);
  f.run(['perf', 'benchmark', 'continue', 1]);
  report = JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json'])); assert.equal(report.complete, true); assert.equal(report.trials.length, 3);
  assert.equal(report.union.confirmed_findings, 1); assert.equal(report.trials[0].coverage.findings, 1); assert.ok(report.actual_cost > 0);
  assert.ok(report.next_experiment_projection.cost.length === 2); assert.equal(f.sql('SELECT status FROM perf_benchmarks')[0].status, 'awaiting-decision');
  const before = report.recommendation;
  for (const [index, trial] of trials.entries()) {
    const a = assessment(); a.impact = index ? 'low' : 'high';
    if (!index) a.alternatives.push(...Array.from({ length: 8 }, (_, i) => ({ ...clone(a.alternatives[0]), id: `extra-${i}` })));
    f.exec(`UPDATE perf_details SET assessment_json='${JSON.stringify(a).replace(/'/g, "''")}' WHERE scan_id=${trial.scan_id}`);
  }
  report = JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json']));
  assert.equal(report.recommendation, before); // Extra prose/alternatives and subjective impact do not buy a win.
  assert.ok(report.strategies.every((s) => s.best_trial.assessed_findings === 1));
  assert.ok(report.strategies.every((s) => !s.best_trial.selection_basis.includes('high=3')));
  assert.equal(f.sql('SELECT MAX(round) n FROM perf_trials')[0].n, 1);
  assert.notEqual(f.cmd(['perf', 'benchmark', 'continue', 1, '--round', 6]).status, 0);
});

test('discovery-only persists the plan without starting review, and normal execution reuses it', (t) => {
  const f = fixture(t); f.profile(); const id = f.start();
  f.run(['run', id, '--discovery-only']);
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', id)[0].discovery_state, 'done');
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='done'", id)[0].n, 0);
  assert.equal(f.sql('SELECT workflow_task FROM scans WHERE id=?', id)[0].workflow_task, null);
  assert.deepEqual(f.sql('SELECT kind FROM agent_runs').map((x) => x.kind), ['discovery']);
  f.run(['run', id]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n, 1);
  assert.equal(f.sql("SELECT COUNT(*) n FROM perf_details WHERE state='pending'")[0].n, 1);
});

test('benchmark overlaps trials within phase barriers and a shared review budget', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD'), '--prepare']);
  f.run(['perf', 'benchmark', 'continue', 1], null, workerBarrier(f, { discovery: 3, work: 2, 'path-audit': 3 }));
  const calls = f.sql('SELECT scan_id,kind,started,ended FROM agent_runs').map((r) => ({ ...r, start: Date.parse(r.started), end: Date.parse(r.ended) }));
  const discovery = calls.filter((r) => r.kind === 'discovery');
  const audits = calls.filter((r) => r.kind === 'path-audit');
  const work = calls.filter((r) => ['review', 'assessment'].includes(r.kind));
  assert.equal(discovery.length, 3); assert.equal(audits.length, 3);
  const peak = (rows) => Math.max(...rows.map((r) => rows.filter((x) => x.start <= r.start && x.end > r.start).length));
  assert.equal(peak(discovery), 3); assert.equal(peak(audits), 3);
  assert.ok(Math.min(...work.map((r) => r.start)) >= Math.max(...discovery.map((r) => r.end)));
  assert.ok(Math.min(...audits.map((r) => r.start)) >= Math.max(...work.map((r) => r.end)));
  assert.ok(work.some((r) => work.some((x) => x.scan_id !== r.scan_id && x.start < r.end && x.end > r.start)));
  assert.equal(JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json'])).complete, true);
});

test('benchmark aggregate review and assessment never exceed the smallest configured lane limit', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD'), '--prepare']);
  f.exec("UPDATE scans SET options_json=json_set(options_json,'$.lanes',2)");
  f.run(['perf', 'benchmark', 'continue', 1], null, workerBarrier(f, { discovery: 2, work: 2, 'path-audit': 2 }));
  const calls = f.sql('SELECT scan_id,kind,started,ended FROM agent_runs').map((r) => ({ ...r, start: Date.parse(r.started), end: Date.parse(r.ended) }));
  const peak = (rows) => Math.max(...rows.map((r) => rows.filter((x) => x.start <= r.start && x.end > r.start).length));
  assert.equal(peak(calls), 2);
  for (const id of new Set(calls.map((r) => r.scan_id))) assert.ok(peak(calls.filter((r) => r.scan_id === id)) <= 2);
  assert.equal(calls.filter((r) => r.kind === 'assessment').length, 3);
  assert.equal(JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json'])).complete, true);
});

test('nested lane budgets release capacity when parent admission fails', async () => {
  let failed = false;
  const acquire = P.createLaneBudget(1, async () => {
    if (!failed) { failed = true; throw new Error('admission failed'); }
    return () => {};
  });
  await assert.rejects(acquire(), /admission failed/);
  const release = await acquire(); release(); release();
  (await acquire())();
});

test('benchmark checks every trial owner before starting parallel discovery', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD'), '--prepare']);
  const id = f.sql('SELECT MAX(scan_id) id FROM perf_trials')[0].id;
  f.exec(`UPDATE scans SET workflow_task='pid:${process.pid}' WHERE id=${id}`);
  assert.match(f.cmd(['perf', 'benchmark', 'continue', 1]).stderr, /already has a runner/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n, 0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM perf_scans WHERE discovery_state='pending'")[0].n, 3);
});

test('benchmark continuation reclaims review chunks from dead trial runners in one invocation', (t) => {
  const f = fixture(t); f.profile('base');
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD'), '--prepare']);
  const trials = f.sql('SELECT scan_id FROM perf_trials');
  for (const { scan_id: id } of trials) {
    f.run(['run', id, '--discovery-only']);
    assert.ok(f.claim(id, 'orphaned-reviewer'));
    f.exec(`UPDATE scans SET workflow_task='pid:2147483647' WHERE id=${id}`);
  }
  assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE state='claimed'")[0].n, 3);
  f.run(['perf', 'benchmark', 'continue', 1]);
  assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE state='claimed'")[0].n, 0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM scans WHERE status='done'")[0].n, 3);
  assert.equal(JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json'])).complete, true);
});

test('Workflow performance entry uses the identical pinned executor with fake runners', async (t) => {
  const f = fixture(t, 'claude'); f.profile(); const id = f.start();
  const script = fs.readFileSync(path.resolve(__dirname, '../workflows/scan.js'), 'utf8').replace(/^export const meta =/, 'const meta =');
  const context = { args: { batchVersion:2, performance: true, cli: CLI, root: f.repo, home: f.env.BUGSCAN_HOME, scanId: id }, log:()=>{}, phase: () => {}, parallel: (tasks) => Promise.all(tasks.map((task) => task())),
    agent: async (prompt) => { assert.match(prompt, new RegExp(`run ${id}`)); f.run(['run', id]); return { scan: id, completed: true }; } };
  const result = await new vm.Script(`(async () => {${script}\n})()`).runInNewContext(context);
  assert.equal(result.batchVersion,2); assert.equal(result.operations[0].id,id); assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('explicit close prevents pending legacy performance assessments from being claimed', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id); f.submit(id, f.claim(id));
  assert.equal(f.sql('SELECT state FROM perf_details WHERE scan_id=?',id)[0].state,'pending');
  assert.equal(JSON.parse(f.run(['stop','--scan',id,'--close','--json'])).status,'closed');
  assert.equal(f.run(['perf','assessment-claim',id,'--owner','late']).trim(),'NONE');
});

test('a failed OpenCode source mirror releases the performance claim before rendering', t=>{
  const f=fixture(t,'opencode'); f.profile(); const id=f.start(); f.apply(id);
  const sha=f.git('rev-parse','HEAD:src/b.js');
  const preload=path.join(f.dir,'missing-blob.cjs');
  fs.writeFileSync(preload,`const cp=require('node:child_process'), spawn=cp.spawnSync;
    cp.spawnSync=(command,args,...rest)=>command==='git' && args[0]==='cat-file' && args[2]==='${sha}'
      ? {status:1} : spawn(command,args,...rest);`);
  const result=f.cmd(['claim',id,'--owner','first'],null,{NODE_OPTIONS:'--require='+preload});
  assert.notEqual(result.status,0); assert.match(result.stderr,new RegExp('cannot read pinned Git blob '+sha));
  assert.equal(f.sql('SELECT state FROM chunks WHERE scan_id=? AND state!=?',id,'void')[0].state,'pending');
  assert.match(f.run(['claim',id,'--owner','retry']),/Pinned-source mirror/);
});

test('stop preserves completed detection unless a legacy performance worker owns an assessment', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id); f.submit(id, f.claim(id));
  const stop = () => JSON.parse(f.run(['stop', '--scan', id, '--json'])).status;
  assert.equal(stop(), 'done');
  const claim = f.run(['perf', 'assessment-claim', id, '--owner', 'external']);
  assert.match(claim, /^ASSESSMENT /);
  assert.equal(stop(), 'stopped');
  const finding = f.sql('SELECT id FROM findings')[0].id;
  f.run(['perf', 'assessment-submit', id, finding, '--owner', 'external'], assessment());
  assert.equal(stop(), 'done');
});

test('performance assessment ownership survives stop and rejects reclaimed workers', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id); f.submit(id, f.claim(id));
  const finding = f.sql('SELECT id FROM findings')[0].id;
  f.run(['perf', 'assessment-claim', id, '--owner', 'old']); f.run(['stop', '--scan', id]);
  assert.equal(f.run(['perf', 'assessment-claim', id, '--owner', 'stopped']).trim(), 'NONE');
  f.exec(`CREATE TRIGGER require_reclaim_before_resume BEFORE UPDATE OF status ON scans
    WHEN NEW.id=${id} AND NEW.status='active' AND EXISTS
      (SELECT 1 FROM perf_details WHERE scan_id=NEW.id AND owner='old')
    BEGIN SELECT RAISE(ABORT, 'old assessment claim must be released before resuming'); END`);
  f.run(['continue', '--scan', id, '--reclaim']);
  assert.match(f.run(['perf', 'assessment-claim', id, '--owner', 'new']), /ASSESSMENT/);
  assert.notEqual(f.cmd(['perf', 'assessment-submit', id, finding, '--owner', 'old'], assessment()).status, 0);
  f.run(['perf', 'assessment-submit', id, finding, '--owner', 'new'], assessment());
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('an invalid continue limit leaves the stopped assessment and its claim intact', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id); f.submit(id, f.claim(id));
  assert.match(f.run(['perf', 'assessment-claim', id, '--owner', 'waiting']), /^ASSESSMENT /);
  f.run(['stop', '--scan', id]);
  const result = f.cmd(['continue', '--scan', id, '--max-usd', 'invalid']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /max-usd needs a number/);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'stopped');
  assert.equal(f.sql('SELECT owner FROM perf_details WHERE scan_id=?', id)[0].owner, 'waiting');
});

test('closed scans reject owned assessments without changing shared finding state', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id); f.submit(id, f.claim(id));
  const finding = f.sql('SELECT id FROM findings')[0].id;
  f.run(['perf', 'assessment-claim', id, '--owner', 'external']);
  f.run(['stop', '--scan', id, '--close']);
  const before = f.sql('SELECT confirmation,severity FROM findings WHERE id=?', finding)[0];
  const result = f.cmd(['perf', 'assessment-submit', id, finding, '--owner', 'external'], assessment());
  assert.notEqual(result.status, 0); assert.match(result.stderr, /no longer accepts assessments/);
  assert.deepEqual(f.sql('SELECT confirmation,severity FROM findings WHERE id=?', finding)[0], before);
  assert.equal(f.sql('SELECT state FROM perf_details WHERE finding_id=?', finding)[0].state, 'confirming');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_alternatives')[0].n, 0);
});

test('performance spending limit gates discovery and assessment without losing pending work', (t) => {
  const f = fixture(t); f.profile(); const id = f.start();
  f.exec(`INSERT INTO agent_runs(scan_id,kind,runner,started,ended,usd) VALUES(${id},'discovery','codex','2026-01-01','2026-01-01',1)`);
  f.run(['limits', '--scan', id, '--max-usd', '0.5']);
  f.run(['run', id]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'stopped');
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', id)[0].discovery_state, 'pending');
  f.run(['continue', '--scan', id, '--max-usd', '10']); f.apply(id); f.submit(id, f.claim(id));
  f.run(['limits', '--scan', id, '--max-usd', '0.5']);
  assert.equal(f.run(['perf', 'assessment-claim', id, '--owner', 'limited']).trim(), 'NONE');
  assert.equal(f.sql('SELECT state FROM perf_details')[0].state, 'pending');
  f.run(['continue', '--scan', id, '--max-usd', '10']); f.run(['run', id]); f.advance(id);
  assert.equal(f.sql('SELECT state FROM perf_details')[0].state, 'done');
});

test('OpenCode native reads receive a pinned source mirror even when HEAD changes', (t) => {
  const f = fixture(t, 'opencode'); f.profile(); const id = f.start(); const commit = f.git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.repo, 'src/a.js'), 'changed\n'); f.commit();
  const context = f.run(['perf', 'discovery-context', id]);
  const mirror = context.match(/Pinned-source mirror: ([^\n]+)\. Use native/)[1];
  assert.equal(fs.readFileSync(path.join(mirror, 'src/a.js'), 'utf8'), source);
  assert.match(mirror, new RegExp(commit));
  assert.equal(fs.readFileSync(path.join(f.repo, 'src/a.js'), 'utf8'), 'changed\n');
  f.run(['run', id]); assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('performance defaults can use the configured host model before a saved init choice', (t) => {
  const f = fixture(t); fs.mkdirSync(f.env.CODEX_HOME, { recursive: true }); fs.writeFileSync(path.join(f.env.CODEX_HOME, 'config.toml'), 'model = "host-configured"\n');
  const id = Number(f.run(['perf', 'scan', '--prepare', '--label', 'named']).match(/starting performance scan (\d+)/)[1]);
  const spec = JSON.parse(f.sql('SELECT p.spec_json FROM scans s JOIN review_profiles p ON p.id=s.profile_id WHERE s.id=?', id)[0].spec_json);
  assert.equal(spec.model, 'codex:host-configured'); assert.equal(f.sql('SELECT label FROM scans WHERE id=?', id)[0].label, 'named');
});

test('mixed profile batches keep separate planners and route every Workflow scan', async (t) => {
  const f = fixture(t, 'claude'); f.profile('first'); f.profile('second', 'cost-centers');
  f.run(['profile', 'register', 'bug', '--prompt', 'default', '--model', 'opus', '--no-plan']);
  const output = f.run(['start', '--profile', 'first,second,bug']);
  const nexts = output.split('\n').filter((l) => l.startsWith('NEXT ')); assert.equal(nexts.length, 1);
  const next = JSON.parse(nexts[0].slice(5)); assert.equal(next.follow.length, 2); assert.equal(next.performance, true);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_scans')[0].n, 2);
  assert.ok(f.sql('SELECT plan_json FROM scans').every((s) => s.plan_json === null));
});

test('inconclusive benchmark evidence never starts another round automatically', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')]);
  f.exec("UPDATE perf_trials SET path_audit_json=NULL WHERE strategy='entry-points'");
  let report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json'])); assert.equal(report.complete, false); assert.equal(report.recommendation, null); assert.ok(report.actual_cost > 0);
  assert.notEqual(f.cmd(['perf', 'benchmark', 'continue', '--round', 2]).status, 0);
  f.run(['perf', 'benchmark', 'continue']);
  assert.equal(f.sql('SELECT MAX(round) n FROM perf_trials')[0].n, 1);
  f.run(['perf', 'benchmark', 'continue', '--round', 2, '--prepare']);
  report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json'])); assert.equal(report.complete, false); assert.equal(report.trials.length, 6);
});

test('ordinary any-profile reuse and planner reuse exclude performance scans', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.run(['run', id]);
  f.run(['profile', 'register', 'bugs', '--prompt', 'default', '--model', 'codex:m1']);
  const bugs = Number(f.run(['start', '--profile', 'bugs', '--incremental-from', 'any-profile']).match(/^scan (\d+)/m)[1]);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', bugs)[0].plan_json, null);
  assert.equal(f.sql("SELECT COUNT(*) n FROM files WHERE scan_id=? AND state='unchanged'", bugs)[0].n, 0);
  const claim = f.run(['claim', bugs, '--owner', 'bug']); const chunk = Number(claim.match(/^CHUNK (\d+)/)[1]);
  const items = JSON.parse(f.sql('SELECT items_json FROM chunks WHERE id=?', chunk)[0].items_json);
  const bad = Object.fromEntries(items.map((x) => [x.path, [{ ...candidate, type: undefined, category: 'performance' }]]));
  assert.notEqual(f.cmd(['submit', bugs, chunk, '--owner', 'bug'], bad).status, 0);
});

test('scan removal cleans performance state and retains benchmark trials for reports', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id); f.submit(id, f.claim(id));
  f.run(['stop', '--scan', id]); f.run(['scans', 'rm', id]);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details')[0].n, 0);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_alternatives')[0].n, 0);
  f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD'), '--prepare']);
  const trial = f.sql('SELECT scan_id FROM perf_trials')[0].scan_id;
  f.run(['stop', '--scan', trial]);
  const rejected = f.cmd(['scans', 'rm', trial]); assert.notEqual(rejected.status, 0); assert.match(rejected.stderr, /retain it/);
});

test('unresolved dispatch cannot become validated benchmark coverage', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  const unresolved = plan(); unresolved.paths[0].edges.push({ from: 'cost', to: null, kind: 'unresolved', reason: 'generic callback', evidence: { path: 'src/a.js', line: 2, quote: 'JSON.parse' } });
  const file = path.join(f.dir, 'unresolved.json'); fs.writeFileSync(file, JSON.stringify(unresolved));
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')], null, { FAKE_PERF_DISCOVERY: file });
  const report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json']));
  assert.equal(report.complete, true); assert.equal(report.recommendation, null); assert.equal(report.union.paths, 0);
  assert.ok(report.trials.every((t) => t.path_completeness.unresolved === 1));
});

test('ordinary model benchmark publication excludes static performance scans', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.run(['run', id]);
  const config = path.join(f.dir, 'export.json'), dest = path.join(f.dir, 'site.json');
  fs.writeFileSync(config, JSON.stringify({ minScanKb: 0.001, stores: { store: { repo: 'fixture' } }, effortStudies: [{ store: 'store', scans: [id] }] }));
  const empty = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/site-export.js'), '--home', f.dir, '--config', config, '--out', dest], { cwd: f.repo, env: f.env, encoding: 'utf8' });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /Site data has no projects/);
  assert.equal(fs.existsSync(dest), false);
  f.run(['profile', 'register', 'bug', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  f.run(['scan', '--profile', 'bug', '--json']);
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/site-export.js'), '--home', f.dir, '--config', config, '--out', dest], { cwd: f.repo, env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(fs.readFileSync(dest, 'utf8'));
  assert.equal(data.repos.length, 1);
  assert.equal(data.repos[0].scans.length, 1);
  assert.equal((data.repos[0].efforts || []).length, 0);
});

test('concurrent perf scan selection creates only one matching open scan', async (t) => {
  const f = fixture(t); f.profile();
  const children = [];
  const launch = async () => {
    const child = spawn(process.execPath, [CLI, 'perf', 'scan', '--profile', 'perf', '--prepare'], { cwd: f.repo, env: f.env });
    children.push(child);
    let out = '', err = ''; child.stdout.on('data', (b) => { out += b; }); child.stderr.on('data', (b) => { err += b; });
    const [code] = await once(child, 'close', { signal: AbortSignal.timeout(10000) });
    assert.equal(code, 0, err);
    return Number(out.match(/(?:starting|resuming) performance scan (\d+)/)[1]);
  };
  try {
    const ids = await Promise.all([launch(), launch()]); assert.equal(ids[0], ids[1]); assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, 1);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('review and independent assessment share one total concurrency budget', (t) => {
  const f = fixture(t); f.profile();
  for (const file of ['src/a.js', 'src/b.js']) fs.writeFileSync(path.join(f.repo, file), source + '//' + 'padding'.repeat(7000) + '\n');
  f.commit();
  const discovery = plan();
  discovery.targets.push(...clone(discovery.targets).map((x) => ({ ...x, id: x.id + '2', path: 'src/b.js' })));
  const second = clone(discovery.paths[0]); second.id += '2'; second.nodes = second.nodes.map((x) => x + '2'); second.edges.forEach((e) => { e.from += '2'; e.to += '2'; e.evidence.path = 'src/b.js'; }); discovery.paths.push(second); discovery.areas[0].paths.push(second.id);
  const file = path.join(f.dir, 'discovery.json'); fs.writeFileSync(file, JSON.stringify(discovery));
  const id=f.start(); f.trial(id); f.run(['run',id,'--concurrency',2], null, { FAKE_PERF_DISCOVERY: file, FAKE_SLEEP_MS: '100' });
  const runs = f.sql("SELECT started,ended FROM agent_runs WHERE kind IN ('review','assessment')");
  const events = runs.flatMap((r) => [[Date.parse(r.started), 1], [Date.parse(r.ended), -1]]).sort((a,b) => a[0]-b[0] || a[1]-b[1]);
  let active = 0, max = 0; for (const [,delta] of events) { active += delta; max = Math.max(max, active); }
  assert.ok(max <= 2); assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='assessment'")[0].n, 2);
});

test('repeating a reused review retains its donor candidate and provisional context', (t) => {
  const f = fixture(t); f.profile(); const first = f.start(); f.run(['run', first]);
  const reused = f.start(); f.run(['run', reused]);
  const before = f.sql('SELECT candidate_json,provisional_json FROM perf_details WHERE scan_id=?', reused)[0];
  assert.deepEqual(JSON.parse(before.provisional_json), ['skip serialization']);
  const repeat = Number(f.run(['repeat', reused]).match(/^scan (\d+)/m)[1]);
  assert.deepEqual(f.sql('SELECT candidate_json,provisional_json FROM perf_details WHERE scan_id=?', repeat)[0], before);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', repeat)[0].status, 'done');
  f.run(['run', repeat]); assert.equal(f.sql('SELECT status FROM scans WHERE id=?', repeat)[0].status, 'done');
  assert.equal(JSON.parse(f.run(['perf', 'findings', '--scan', repeat, '--json'])).length, 1);
});

test('replacement discovery cannot discard an already inherited review context', (t) => {
  const f = fixture(t); f.profile(); const first = f.start(); f.run(['run', first]);
  const reused = f.start();
  assert.equal(f.sql("SELECT state FROM files WHERE scan_id=? AND path='src/a.js'", reused)[0].state, 'unchanged');
  const before = f.sql('SELECT plan_json FROM scans WHERE id=?', reused)[0].plan_json;
  const observations = f.sql('SELECT * FROM seen WHERE scan_id=?', reused);
  const details = f.sql('SELECT * FROM perf_details WHERE scan_id=?', reused);
  assert.equal(observations.length, 1); assert.equal(details.length, 1);
  const changed = plan(); changed.reason = 'A distinct discovery context';
  for (const replacement of [{ targets: [], paths: [], reason: 'none' }, changed]) {
    const result = f.cmd(['perf', 'discovery-submit', reused], replacement);
    assert.notEqual(result.status, 0); assert.match(result.stderr, /including reused reviews/);
    assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', reused)[0].plan_json, before);
    assert.deepEqual(f.sql('SELECT * FROM seen WHERE scan_id=?', reused), observations);
    assert.deepEqual(f.sql('SELECT * FROM perf_details WHERE scan_id=?', reused), details);
  }
  f.run(['run', reused]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', reused)[0].status, 'done');
});

for (const sameCategory of [false, true]) test(`candidate payloads follow assigned finding IDs after historical reuse (${sameCategory ? 'same' : 'different'} categories)`, (t) => {
  const f = fixture(t); f.profile();
  const first = f.start(); f.apply(first);
  f.submit(first, f.claim(first), [{ ...candidate, category: 'owning-copy', title: 'Prior request preparation' }]);
  f.run(['run', first]);
  const historical = f.sql('SELECT finding_id FROM perf_details WHERE scan_id=?', first)[0].finding_id;

  const id = f.start('perf', ['--force']); f.apply(id);
  const reports = [
    { ...candidate, category: 'owning-copy', title: 'Repeated request preparation', detail: 'Copy payload.', provisional: ['Transfer ownership.'] },
    { ...candidate, category: sameCategory ? 'owning-copy' : 'unused-preparation', title: 'Repeated request preparation', detail: 'Prepare before guard.', provisional: ['Check the guard first.'] },
  ];
  f.submit(id, f.claim(id), reports);
  const rows = f.sql('SELECT finding_id,candidate_json,provisional_json FROM perf_details WHERE scan_id=? ORDER BY finding_id', id);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].finding_id, historical);
  for (let i = 0; i < rows.length; i++) {
    assert.equal(JSON.parse(rows[i].candidate_json).detail, reports[i].detail);
    assert.equal(JSON.parse(rows[i].candidate_json).category, reports[i].category);
    assert.deepEqual(JSON.parse(rows[i].provisional_json), reports[i].provisional);
    const prompt = f.run(['perf', 'assessment-claim', id, '--owner', `assessor-${i}`]);
    assert.match(prompt, new RegExp(`^ASSESSMENT ${rows[i].finding_id}\\n`));
    assert.ok(prompt.includes(reports[i].detail));
    assert.ok(prompt.includes(reports[i].provisional[0]));
    f.run(['perf', 'assessment-submit', id, rows[i].finding_id, '--owner', `assessor-${i}`], assessment());
  }
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('reports sharing one assigned identity retain its first submitted assessment payload', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id);
  const reports = [
    { ...candidate, detail: 'First source observation.', provisional: ['First suggestion.'] },
    { ...candidate, detail: 'Later source observation.', provisional: ['Later suggestion.'] },
  ];
  f.submit(id, f.claim(id), reports);
  const rows = f.sql('SELECT candidate_json,provisional_json FROM perf_details WHERE scan_id=?', id);
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].candidate_json).detail, reports[0].detail);
  assert.deepEqual(JSON.parse(rows[0].provisional_json), reports[0].provisional);
});

test('discovery corrects a rejected submission in the same accounted session',t=>{
  const f=fixture(t);f.profile();const id=f.start();f.run(['run',id],null,{FAKE_PERF_BAD_ONCE:path.join(f.dir,'bad-once')});
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',id)[0].status,'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n,1);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery-fix'")[0].n,0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM submission_attempts a JOIN submission_sessions s ON s.id=a.session_id WHERE s.stage='discovery'")[0].n,2);
});

test('source-supported static reductions can remain unquantified without a fabricated benefit per LOC', () => {
  for (const [before, after] of [[null, null], ['N allocations', 'one allocation']]) {
    const a = assessment(); Object.assign(a.alternatives[0].benefit, { before, after });
    P.validateAssessment(a, read);
    assert.equal(a.alternatives[0].benefit.quantified, false);
    assert.equal(a.alternatives[0].benefit_per_loc, undefined);
  }
  const measured = assessment(); Object.assign(measured.alternatives[0].benefit, { evidence: 'measured', before: 'N allocations', after: 'one allocation' });
  assert.throws(() => P.validateAssessment(measured, read));
  const mixed = assessment(); Object.assign(mixed.alternatives[0].benefit, { before: 3, after: null });
  assert.throws(() => P.validateAssessment(mixed, read));
});

test('assessment recovery receives validator error and preserves raw replies privately', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.trial(id); f.apply(id); f.submit(id, f.claim(id));
  f.exec("UPDATE perf_details SET state='failed',error='evidence quote does not match src/a.js:2'");
  f.run(['continue', '--scan', id]);
  const prompt = f.run(['perf', 'assessment-claim', id, '--owner', 'recover']);
  assert.match(prompt, /Previous attempt failed validation: evidence quote does not match/);
  f.run(['continue', '--scan', id, '--reclaim']); f.run(['run', id]);
  assert.equal(f.sql("SELECT COUNT(*) n FROM submission_receipts r JOIN submission_sessions s ON s.id=r.session_id WHERE s.stage='assessment'")[0].n,1);
});

for(const corrected of [true,false]) test(`assessment submission correction is bounded (${corrected})`,t=>{
  const f=fixture(t);f.profile();const id=f.start();f.trial(id);f.apply(id);f.submit(id,f.claim(id));
  const bad=assessment();bad.evidence[0].quote='invented source';delete bad.rationale;bad.impact='critical';
  bad.evidence.push({ path: 'src/untracked.js', line: 1, quote: 'another invented quote' });
  Object.assign(bad.alternatives[0].benefit, { evidence: 'measured', artifact: { path: 'src/a.js', line: 2, quote: 'invented measurement' } });
  const invalid=path.join(f.dir,'invalid.json'),valid=path.join(f.dir,'valid.json'),prompts=path.join(f.dir,'prompts.jsonl');
  fs.writeFileSync(invalid,JSON.stringify(bad));fs.writeFileSync(valid,JSON.stringify(assessment()));
  const r=f.cmd(['run',id],null,{FAKE_PERF_ASSESSMENT:invalid,...(corrected?{FAKE_PERF_ASSESSMENT_CORRECTED:valid}:{}),FAKE_PERF_PROMPTS:prompts,FAKE_REQUIRE_SOURCE_ONLY:'1'});
  assert.equal(r.status,corrected?0:1,r.stderr || r.stdout);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='assessment'")[0].n,1);
  const attempts=f.sql("SELECT a.* FROM submission_attempts a JOIN submission_sessions s ON s.id=a.session_id WHERE s.stage='assessment' ORDER BY a.id");
  assert.equal(attempts.length,corrected?2:3);assert.match(attempts[0].outcome_json,/quote does not match/);
  assert.match(attempts[0].outcome_json,/rationale is required/);
  assert.equal(f.sql('SELECT state FROM perf_details')[0].state,corrected?'done':'failed');
  if(!corrected){assert.equal(f.sql('SELECT assessment_json FROM perf_details')[0].assessment_json,null);assert.equal(f.sql('SELECT COUNT(*) n FROM perf_alternatives')[0].n,0);}
  assert.match(attempts[0].outcome_json,/untracked.js/);
  assert.match(attempts[0].outcome_json,/benefit.artifact/);
  assert.equal(f.sql("SELECT COUNT(*) n FROM diagnostic_events WHERE phase='assessment'")[0].n,corrected?0:1);
});
test('assessment feedback reports invalid finding and measurement evidence together', () => {
  const a = assessment(); a.evidence[0].quote = 'invented finding evidence';
  Object.assign(a.alternatives[0].benefit, { evidence: 'measured', artifact: { path: 'src/a.js', line: 1, quote: 'invented measurement' } });
  assert.throws(() => P.validateAssessment(a, read), (e) => /quote does not match src\/a.js:2/.test(e.message) && /quote does not match src\/a.js:1/.test(e.message));
});

test('rejected assessments report forbidden solutions with any finding evidence errors', () => {
  const a = assessment(); a.confirmation = 'rejected'; a.evidence[0].quote = 'invented source';
  Object.assign(a.alternatives[0].benefit, { evidence: 'measured', artifact: { path: 'src/a.js', line: 1, quote: 'invented measurement' } });
  assert.throws(() => P.validateAssessment(a, read), (e) => {
    assert.match(e.message, /evidence\[0\]: evidence quote does not match/);
    assert.match(e.message, /rejected findings must skip solution analysis/);
    assert.doesNotMatch(e.message, /benefit.artifact/);
    return true;
  });
});

for (const reply of ['', '{"confirmation":"confirmed",']) test(`an ${reply ? 'incomplete' : 'empty'} reply from a successful runner receives an assessment correction`, (t) => {
  let reason = 'assessment reply is empty';
  if (reply) assert.throws(() => JSON.parse(reply), (error) => { reason = error.message; return error instanceof SyntaxError; });
  const f = fixture(t, 'claude'); f.profile(); const id = f.start(); f.trial(id); f.apply(id); f.submit(id, f.claim(id));
  const invalid = path.join(f.dir, 'invalid.json'), valid = path.join(f.dir, 'valid.json'), prompts = path.join(f.dir, 'prompts.jsonl');
  fs.writeFileSync(invalid, reply); fs.writeFileSync(valid, JSON.stringify(assessment()));
  f.run(['run', id], null, { FAKE_PERF_ASSESSMENT: invalid, FAKE_PERF_ASSESSMENT_CORRECTED: valid, FAKE_PERF_PROMPTS: prompts });
  assert.ok(f.sql("SELECT a.outcome_json FROM submission_attempts a JOIN submission_sessions s ON s.id=a.session_id WHERE s.stage='assessment'").some((r)=>JSON.parse(r.outcome_json).accepted===false));
  assert.equal(f.sql('SELECT state FROM perf_details WHERE scan_id=?', id)[0].state, 'done');
});

test('assessment runner failures do not launch a validation correction', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.trial(id); f.apply(id); f.submit(id, f.claim(id));
  assert.notEqual(f.cmd(['run', id], null, { FAKE_FAIL: 'authentication unavailable' }).status, 0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='assessment'")[0].n, 1);
  assert.equal(f.sql('SELECT state FROM perf_details')[0].state, 'failed');
});

test('a failed correction preserves validation feedback for the next assessment claim', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.trial(id); f.apply(id); f.submit(id, f.claim(id));
  const bad = assessment(); bad.evidence[0].quote = 'invented source';
  const file = path.join(f.dir, 'invalid.json'); fs.writeFileSync(file, JSON.stringify(bad));
  const result = f.cmd(['run', id], null, { FAKE_PERF_ASSESSMENT: file, FAKE_PERF_ASSESSMENT_CORRECTION_FAIL: 'runner unavailable' });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.deepEqual(f.sql("SELECT ok FROM agent_runs WHERE kind='assessment' ORDER BY id").map((r) => r.ok), [0]);
  f.run(['continue', '--scan', id]);
  const claim = f.run(['perf', 'assessment-claim', id, '--owner', 'retry']);
  assert.match(claim, /evidence\[0\]: evidence quote does not match src\/a.js:2/);
  assert.match(claim,/quote does not match/);
});

test('assessment validation corrections obey spending admission', (t) => {
  const f = fixture(t, 'claude'); f.profile(); const id = f.start('perf', ['--max-usd', '0.01']); f.trial(id); f.apply(id); f.submit(id, f.claim(id));
  const bad = assessment(); bad.evidence[0].quote = 'invented source';
  const file = path.join(f.dir, 'invalid.json'); fs.writeFileSync(file, JSON.stringify(bad));
  f.cmd(['run', id], null, { FAKE_PERF_ASSESSMENT: file });
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='assessment'")[0].n, 1);
  assert.equal(f.sql('SELECT assessment_json FROM perf_details')[0].assessment_json, null);
  assert.equal(f.sql("SELECT COUNT(*) n FROM submission_attempts a JOIN submission_sessions s ON s.id=a.session_id WHERE s.stage='assessment'")[0].n,3);
});

test('stopping an assessment prevents its validation correction from launching', async (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.trial(id); f.apply(id); f.submit(id, f.claim(id));
  const bad = assessment(); bad.evidence[0].quote = 'invented source';
  const file = path.join(f.dir, 'invalid.json'), gate = path.join(f.dir, 'assessment-gate'); fs.writeFileSync(file, JSON.stringify(bad));
  const child = spawn(process.execPath, [CLI, 'run', String(id)], { cwd: f.repo, env: { ...f.env, FAKE_PERF_ASSESSMENT: file, FAKE_WORKER_GATE: gate }, stdio: 'ignore', detached: true });
  const done = once(child, 'exit', { signal: AbortSignal.timeout(10000) });
  done.catch(() => {});
  try {
    await waitFor(() => fs.existsSync(`${gate}.started`), 'assessment must start before stop');
    f.run(['stop', '--scan', id]);
    fs.writeFileSync(`${gate}.release`, '');
    await done;
    assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='assessment'")[0].n, 1);
    assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'stopped');
    assert.equal(f.sql('SELECT assessment_json FROM perf_details')[0].assessment_json, null);
  } finally {
    fs.writeFileSync(`${gate}.release`, '');
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
  }
});

test('a same-session correction cannot submit after ownership is reclaimed',async t=>{
  const f=fixture(t);f.profile();const id=f.start();f.trial(id);f.apply(id);f.submit(id,f.claim(id));
  const bad=assessment();bad.evidence[0].quote='invented source';const file=path.join(f.dir,'bad.json'),valid=path.join(f.dir,'valid.json'),gate=path.join(f.dir,'rejected');
  fs.writeFileSync(file,JSON.stringify(bad));fs.writeFileSync(valid,JSON.stringify(assessment()));
  const child=spawn(process.execPath,[CLI,'run',String(id)],{cwd:f.repo,env:{...f.env,FAKE_PERF_ASSESSMENT:file,FAKE_PERF_ASSESSMENT_CORRECTED:valid,FAKE_SUBMISSION_REJECTION_GATE:gate},stdio:'ignore',detached:true});
  const done=once(child,'exit',{signal:AbortSignal.timeout(10000)});done.catch(()=>{});
  try{await waitFor(()=>fs.existsSync(gate+'.started'),'worker must receive rejection');
    f.exec("UPDATE perf_details SET owner='replacement' WHERE state IN ('confirming','alternatives')");
    fs.writeFileSync(gate+'.release','');await done;
    assert.equal(f.sql('SELECT owner FROM perf_details')[0].owner,'replacement');assert.equal(f.sql('SELECT assessment_json FROM perf_details')[0].assessment_json,null);
    assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='assessment'")[0].n,1);
  }finally{fs.writeFileSync(gate+'.release','');if(child.exitCode===null)try{process.kill(-child.pid,'SIGKILL');}catch{}}
});

test('assessment parsing encodes literal controls without changing verdicts, evidence or structure', () => {
  const a = assessment(); a.rationale = 'Quotes " and escaped backslashes \\ remain literal\nFinal answer:\n```json\n[]\n```';
  Object.assign(a.evidence[0], { line: 1, end_line: 2, quote: source.trimEnd() });
  const raw = JSON.stringify(a).replaceAll('\\n', '\n');
  assert.throws(() => JSON.parse(raw));
  for (const reply of [raw, `\`\`\`json\n${raw}\n\`\`\``]) {
    const parsed = P.extractAssessment(reply);
    assert.match(parsed.format_normalization, /literal control/);
    delete parsed.format_normalization; assert.deepEqual(parsed, a);
    P.validateAssessment(parsed, read);
  }
  assert.deepEqual(P.extractAssessment(JSON.stringify(a)), a);
  assert.throws(() => P.validateAssessment(P.extractAssessment(raw.slice(0, -1)), read));
  const unsupported = raw.replace('items.map(cost)', 'invented work');
  assert.throws(() => P.validateAssessment(P.extractAssessment(unsupported), read), /quote does not match/);
});

for (const saved of [false, true]) test(`literal-newline assessment ${saved ? 'recovery reuses the independent saved reply' : 'succeeds in its original independent run'}`, (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.trial(id); f.apply(id); f.submit(id, f.claim(id));
  const a = assessment(); Object.assign(a.evidence[0], { line: 1, end_line: 2, quote: source.trimEnd() });
  const raw = JSON.stringify(a).replaceAll('\\n', '\n');
  const dir = path.join(f.env.BUGSCAN_HOME, 'scans', String(id), 'assessments');
  if (saved) {
    const detail = f.sql('SELECT finding_id FROM perf_details WHERE scan_id=?', id)[0];
    const key = f.sql('SELECT context_key FROM perf_scans WHERE scan_id=?', id)[0].context_key;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${detail.finding_id}-saved.json`), JSON.stringify({ context_key: key, text: raw }), { mode: 0o600 });
    f.exec("UPDATE perf_details SET state='failed',error='confirmation must be confirmed|rejected'");
  }
  const replyFile = path.join(f.dir, 'reply.json'); fs.writeFileSync(replyFile, raw);
  f.run(['run', id], undefined, { FAKE_PERF_ASSESSMENT: replyFile });
  const detail = f.sql('SELECT state,confirmation,assessment_json FROM perf_details WHERE scan_id=?', id)[0];
  assert.equal(detail.state, 'done'); assert.equal(detail.confirmation, 'confirmed');
  assert.match(JSON.parse(detail.assessment_json).format_normalization, /literal control/);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='assessment'", id)[0].n, saved ? 0 : 1);
  if(saved){const files=fs.readdirSync(dir);assert.equal(files.length,1);assert.equal(JSON.parse(fs.readFileSync(path.join(dir,files[0]),'utf8')).text,raw);}
  else assert.equal(f.sql("SELECT COUNT(*) n FROM submission_receipts r JOIN submission_sessions s ON s.id=r.session_id WHERE s.stage='assessment'")[0].n,1);
});

test('five explicit improvement cycles retain frozen strategy revisions and execution settings', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1', '--effort', 'low']);
  const commit = f.git('rev-parse', 'HEAD');
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', commit]);
  const original = f.sql('SELECT p.spec_json FROM perf_trials t JOIN scans s ON s.id=t.scan_id JOIN review_profiles p ON p.id=s.profile_id WHERE t.round=1');
  for (let round = 2; round <= 5; round++) {
    const revision = { version: round, rationale: `Observed gaps from round ${round - 1}`, strategies: Object.fromEntries(P.STRATEGIES.map((s) => [s, `Cycle ${round} procedure for ${s}`])) };
    const file = path.join(f.dir, `revision-${round}.json`); fs.writeFileSync(file, JSON.stringify(revision));
    f.run(['perf', 'benchmark', 'continue', 1, '--round', round, '--revision-file', file]);
    const report = JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json'])); assert.equal(report.complete, true);
    for (const trial of report.trials.filter((x) => x.round === round)) {
      assert.equal(trial.execution.model, 'codex:m1'); assert.equal(trial.execution.effort, 'low'); assert.equal(trial.execution.chunk_kb, 40);
      assert.equal(trial.strategy_snapshot.version, round); assert.match(trial.strategy_snapshot.instructions, new RegExp(`Cycle ${round}`));
      assert.equal(trial.revision.rationale, revision.rationale);
    }
  }
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_trials')[0].n, 15);
  assert.deepEqual(f.sql('SELECT p.spec_json FROM perf_trials t JOIN scans s ON s.id=t.scan_id JOIN review_profiles p ON p.id=s.profile_id WHERE t.round=1'), original);
  assert.notEqual(f.cmd(['perf', 'benchmark', 'continue', 1, '--round', 6]).status, 0);
});

test('old four-round trial stores upgrade without losing their retained rows', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD'), '--prepare']);
  const original = f.sql('SELECT benchmark_id,strategy,round,scan_id,path_audit_json FROM perf_trials');
  f.exec(`ALTER TABLE perf_trials RENAME TO perf_trials_new;
    CREATE TABLE perf_trials (benchmark_id INTEGER NOT NULL,strategy TEXT NOT NULL,round INTEGER NOT NULL CHECK(round BETWEEN 1 AND 4),scan_id INTEGER NOT NULL,path_audit_json TEXT,PRIMARY KEY(benchmark_id,strategy,round));
    INSERT INTO perf_trials SELECT benchmark_id,strategy,round,scan_id,path_audit_json FROM perf_trials_new;
    DROP TABLE perf_trials_new;`);
  f.run(['perf', 'benchmark', 'report', 1, '--json']);
  assert.deepEqual(f.sql('SELECT benchmark_id,strategy,round,scan_id,path_audit_json FROM perf_trials'), original);
  assert.deepEqual(f.sql('SELECT * FROM perf_trials_v1_backup'), original);
});

test('assessment source offsets can correct unique literal quotes without changing their text', () => {
  const a = assessment(); a.evidence[0].line = 1;
  assert.throws(() => P.validateAssessment(a, read));
  P.locateAssessmentEvidence(a, read); P.validateAssessment(a, read);
  assert.equal(a.evidence[0].submitted_line, 1); assert.equal(a.evidence[0].line, 2);
  const duplicate = assessment(); duplicate.evidence[0].line = 3;
  P.locateAssessmentEvidence(duplicate, () => [source.trimEnd().split('\n')[1], source.trimEnd().split('\n')[1]]);
  assert.equal(duplicate.evidence[0].line, 3);
  const invented = assessment(); invented.evidence[0].quote = 'invented source';
  P.locateAssessmentEvidence(invented, read); assert.throws(() => P.validateAssessment(invented, read));
});

test('validated core functions retain coverage when an audited side branch remains unresolved', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  const discovery = plan(); discovery.paths[0].edges.push({ from: 'entry', to: null, kind: 'unresolved', reason: 'callback receiver unknown', evidence: { path: 'src/a.js', line: 1, quote: 'items.map(cost)' } });
  const dfile = path.join(f.dir, 'discovery.json'); fs.writeFileSync(dfile, JSON.stringify(discovery));
  const audit = { paths: [{ id: 'request', status: 'unresolved', reason: 'core call proven, side branch unknown', root_validated: true,
    edges: [{ index: 0, status: 'validated', reason: 'map references cost' }, { index: 1, status: 'unresolved', reason: 'unknown receiver' }] }] };
  const afile = path.join(f.dir, 'audit.json'); fs.writeFileSync(afile, JSON.stringify(audit));
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')], null, { FAKE_PERF_DISCOVERY: dfile, FAKE_PERF_AUDIT: afile });
  const report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json']));
  assert.equal(report.complete, true); assert.equal(report.union.functions, 2); assert.equal(report.union.paths, 0);
  assert.ok(report.trials.every((t) => t.path_completeness.unresolved === 1 && t.coverage.functions === 1));
  assert.equal(report.overlap.length, 3); assert.ok(report.overlap.every((o) => o.functions.length === 2));
  assert.ok(report.strategies.every((s) => s.best_trial.round === 1)); assert.equal(report.recommendation, null);
});

test('best strategy revisions can be transferred to a distinct target benchmark', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  const file = path.join(f.dir, 'best.json');
  const revision = { version: 5, versions: { 'entry-points': 3, 'cost-centers': 4, bidirectional: 2 }, rationale: 'Transfer each strategy best trial without target-specific findings',
    strategies: Object.fromEntries(P.STRATEGIES.map((s) => [s, `Best ${s} procedure`])) };
  fs.writeFileSync(file, JSON.stringify(revision));
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD'), '--revision-file', file, '--prepare']);
  const report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json']));
  for (const t of report.trials) {
    assert.equal(t.strategy_snapshot.version, revision.versions[t.strategy]); assert.match(t.strategy_snapshot.instructions, /Best/);
    assert.equal(t.strategy_snapshot.instructions.split('\n== REVISED DISCOVERY PROCEDURE ==\n').length, 2);
    assert.equal(t.strategy_snapshot.instructions.endsWith(revision.strategies[t.strategy]), true);
  }
});

test('benchmark validated union honors reviewed duplicate identities without losing observations', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')]);
  const original = f.sql('SELECT id FROM findings')[0].id;
  f.exec(`INSERT INTO findings(fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated,type)
    SELECT fingerprint||'-duplicate',first_scan,last_scan,commit_sha,path,line,severity,category,'Different wording for same bottleneck',created,updated,type FROM findings WHERE id=${original};`);
  const duplicate = f.sql('SELECT MAX(id) id FROM findings')[0].id;
  const trial = f.sql("SELECT scan_id FROM perf_trials WHERE strategy='cost-centers'")[0].scan_id;
  f.exec(`UPDATE seen SET finding_id=${duplicate} WHERE finding_id=${original} AND scan_id=${trial};
    UPDATE perf_details SET finding_id=${duplicate} WHERE finding_id=${original} AND scan_id=${trial};
    UPDATE perf_alternatives SET finding_id=${duplicate} WHERE finding_id=${original} AND scan_id=${trial};`);
  assert.equal(JSON.parse(f.run(['perf', 'benchmark', 'report', '--json'])).union.confirmed_findings, 2);
  f.run(['dupes', 'merge', original, duplicate]);
  const report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json']));
  assert.equal(report.union.confirmed_findings, 1);
  assert.ok(report.overlap.every((x) => x.findings.length === 1));
  assert.equal(report.trials.find((x) => x.scan === trial).finding_identities[0].finding_id, duplicate);
});

test('explicit reaudits retain previous replies and do not rerun discovery or assessment', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')]);
  const before = f.sql("SELECT kind,COUNT(*) n FROM agent_runs WHERE kind!='path-audit' GROUP BY kind");
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_audit_history')[0].n, 3);
  f.run(['perf', 'benchmark', 'continue', 1, '--reaudit']);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_audit_history')[0].n, 6);
  assert.deepEqual(f.sql("SELECT kind,COUNT(*) n FROM agent_runs WHERE kind!='path-audit' GROUP BY kind"), before);
});

test('failed requested reaudits invalidate prior completion while preserving history', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')]);
  const original = f.sql('SELECT * FROM perf_audit_history');
  const invalid = path.join(f.dir, 'invalid-audit.json'); fs.writeFileSync(invalid, JSON.stringify({ paths: [] }));
  for (const env of [{ FAKE_PERF_AUDIT: invalid }, { FAKE_FAIL: 'audit runner unavailable' }]) {
    f.run(['perf', 'benchmark', 'continue', 1, '--reaudit'], null, env);
    const report = JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json']));
    assert.equal(report.complete, false); assert.equal(report.recommendation, null);
    assert.ok(report.trials.every((trial) => trial.path_audit === null));
    assert.ok(report.strategies.every((strategy) => strategy.best_trial === null));
    assert.equal(f.sql('SELECT status FROM perf_benchmarks')[0].status, 'incomplete');
    assert.deepEqual(f.sql('SELECT * FROM perf_audit_history WHERE id<=3'), original);
    f.run(['perf', 'benchmark', 'continue', 1]);
    assert.equal(JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json'])).complete, true);
  }
});

test('a live benchmark audit keeps recorded cost incomplete after scan workers finish', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')]);
  assert.equal(JSON.parse(f.run(['perf', 'benchmark', 'report', '--json'])).actual_cost_complete, true);
  f.exec(`INSERT INTO config(key,value) VALUES('perf_benchmark_runner:1','pid:${process.pid}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;`);
  const report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json']));
  assert.equal(report.complete, true); assert.equal(report.actual_cost_complete, false);
  assert.equal(report.next_experiment_projection.cost, null);
});

test('pending trial audits do not report baseline coverage as lost', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD')]);
  f.run(['perf', 'benchmark', 'continue', 1, '--round', 2, '--prepare']);
  const pending = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json']));
  assert.equal(pending.complete, false);
  assert.ok(pending.trials.filter((x) => x.round === 2).every((x) => x.change_from_previous_cycle === null));
  f.run(['perf', 'benchmark', 'continue', 1]);
  const complete = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json']));
  assert.ok(complete.trials.filter((x) => x.round === 2).every((x) => x.change_from_previous_cycle.validated_functions_lost.length === 0));
});

test('qualified label variations do not inflate source-function or path coverage', (t) => {
  const f = fixture(t); f.run(['profile', 'register', 'base', '--prompt', 'default', '--model', 'codex:m1']);
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', f.git('rev-parse', 'HEAD'), '--prepare']);
  for (const trial of f.sql('SELECT strategy,scan_id FROM perf_trials')) {
    const discovery = plan();
    if (trial.strategy === 'entry-points') discovery.targets[1].function = '<module::Cost as Callable>::cost';
    f.apply(trial.scan_id, discovery);
  }
  f.run(['perf', 'benchmark', 'continue', 1]);
  const report = JSON.parse(f.run(['perf', 'benchmark', 'report', '--json']));
  assert.equal(report.union.functions, 2); assert.equal(report.union.paths, 1);
  assert.ok(report.trials.every((x) => x.coverage.functions === 1 && x.coverage.paths === 1));
  assert.ok(report.overlap.every((x) => x.functions.length === 2 && x.paths.length === 1));
  assert.match(f.sql("SELECT plan_json FROM scans WHERE id=(SELECT scan_id FROM perf_trials WHERE strategy='entry-points')")[0].plan_json, /Callable/);
});

test('ensemble union preserves exclusive regions, provenance, overlapping paths and unresolved edges', () => {
  const first = plan(), second = plan();
  first.targets[0].selected = false;
  second.targets[0].function = 'qualified::request';
  second.paths[0].edges.push({ from: 'cost', to: null, kind: 'unresolved', reason: 'external callback', evidence: { path: 'src/a.js', line: 2, quote: 'JSON.parse' } });
  const merged = P.mergeDiscoveries([{ strategy: 'entry-points', plan: first }, { strategy: 'cost-centers', plan: second },
    { strategy: 'bidirectional', plan: { targets: [], paths: [], reason: 'No additional targets' } }]);
  P.validateDiscovery(merged, read, new Set(['src/a.js']));
  assert.equal(merged.targets.length, 2); assert.equal(merged.targets[0].selected, true);
  assert.equal(merged.targets[0].origins[1].function, 'qualified::request');
  assert.equal(merged.paths.length, 2); assert.equal(merged.paths[1].edges.at(-1).to, null);
  assert.deepEqual(P.snapshot('ensemble').components, P.STRATEGIES.map((s) => P.snapshot(s)));
  assert.throws(() => P.mergeDiscoveries([{ strategy: 'x', plan: first }, { strategy: 'x', plan: second }]));
  assert.throws(() => P.mergeCandidates([{ 'src/other.js': [] }], ['src/a.js']));
});

test('ensemble archive replay retains every ScyllaDB discovery and all 95 observed finding families', () => {
  const { gunzipSync } = require('node:zlib');
  const archive = JSON.parse(gunzipSync(fs.readFileSync(path.resolve(__dirname, '../experiments/performance/scylladb-holdout.json.gz'))));
  const parts = archive.evidence.map((e) => ({ strategy: archive.report.trials.find((t) => t.scan === e.scan).strategy, plan: e.discovery }));
  const merged = P.mergeDiscoveries(parts);
  const region = (t) => JSON.stringify([t.path, t.start, t.end]);
  const expected = new Set(parts.flatMap((p) => p.plan.targets.filter((t) => t.selected !== false).map(region)));
  assert.deepEqual(new Set(merged.targets.filter((t) => t.selected !== false).map(region)), expected);
  assert.equal(merged.paths.length, parts.reduce((n, p) => n + p.plan.paths.length, 0));
  const keys = [...new Set(archive.evidence.flatMap((e) => e.findings.map((f) => f.path)))];
  const replies = archive.evidence.map((e) => Object.fromEntries(keys.map((k) => [k,
    e.findings.filter((f) => f.path === k).map((f) => ({ ...f.candidate, replay_finding_id: f.finding_id }))])));
  const combined = Object.values(P.mergeCandidates(replies, keys)).flat();
  const groups = require('../experiments/performance/scylladb-identities.json').groups;
  const canonical = (id) => groups.find((g) => g.findings.includes(id))?.findings[0] ?? id;
  assert.deepEqual(new Set(combined.map((f) => canonical(f.replay_finding_id))), new Set(archive.report.trials.flatMap((t) => t.confirmed.map(canonical))));
  assert.equal(new Set(combined.map((f) => canonical(f.replay_finding_id))).size, 95);
  assert.equal(new Set(archive.report.trials.flatMap((t) => t.confirmed)).size, 95);
});

function ensembleFixture(f) {
  f.profile('ensemble', 'ensemble');
  const file = path.join(f.dir, 'components.json');
  const titles = ['Repeated payload encoding', 'Redundant index traversal', 'Unnecessary retained buffer'];
  const data = Object.fromEntries(P.STRATEGIES.map((strategy, i) => [strategy, { plan: plan(),
    reply: { 'src/a.js': [{ ...candidate, title: titles[i], category: `distinct-${i}` }] } }]));
  fs.writeFileSync(file, JSON.stringify(data));
  return { data, file, env: { FAKE_PERF_COMPONENTS: file, FAKE_REQUIRE_SOURCE_ONLY: '1' }, save: () => fs.writeFileSync(file, JSON.stringify(data)) };
}

test('coverage requires every owned region, every frozen check, and literal evidence within the region', () => {
  const protocol=P.snapshot('ensemble').review, units=P.coverageUnits([{path:'src/a.js'}],read,1);
  assert.deepEqual(units.map((u) => [u.start,u.end]),[[1,1],[2,2]]);
  const valid={findings:{'src/a.js':[]},coverage:units.map((u) => ({id:u.id,checked:[...protocol.checks],note:'Inspected source work and guards',
    evidence:{path:u.path,line:u.start,quote:read(u.path)[u.start-1]}}))};
  assert.deepEqual(P.validateCoverage(clone(valid),units,protocol.checks,read,['src/a.js']),{'src/a.js':[]});
  for (const mutate of [
    (r) => r.coverage.pop(),
    (r) => {r.coverage[1].id='w1';},
    (r) => {r.coverage[0].checked.pop();},
    (r) => {r.coverage[0].note='';},
    (r) => {r.coverage[0].evidence.path='src/b.js';},
    (r) => {r.coverage[0].evidence.quote='invented source';},
    (r) => {r.coverage[1].evidence=clone(r.coverage[0].evidence);},
    (r) => {r.findings['src/unowned.js']=[];},
  ]) {const invalid=clone(valid);mutate(invalid);assert.throws(() => P.validateCoverage(invalid,units,protocol.checks,read,['src/a.js']));}
  const misplaced=clone(valid);misplaced.coverage[0].evidence.line=99;
  P.validateCoverage(misplaced,units,protocol.checks,read,['src/a.js']);
  assert.equal(misplaced.coverage[0].evidence.line,1);assert.equal(misplaced.coverage[0].evidence.submitted_line,99);
  assert.throws(() => P.coverageUnits([{path:'src/a.js',slice:0}],read,240));
  assert.throws(() => P.coverageUnits([{path:'src/a.js'}],read,0));
  assert.deepEqual(P.coverageUnits([{path:'blank'}],() => ['','',''],1),[]);
});

test('coverage pass can find a candidate absent from all discovery perspectives', (t) => {
  const f=fixture(t),x=ensembleFixture(f),prompts=path.join(f.dir,'prompts.jsonl');
  for (const s of P.STRATEGIES) x.data[s].reply={'src/a.js':[]};
  x.data.coverage={reply:{'src/a.js':[{...candidate,title:'Secondary cost found by coverage',category:'coverage'}]}};x.save();
  const id=f.start('ensemble');f.run(['run',id],null,{...x.env,FAKE_PERF_PROMPTS:prompts});
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',id)[0].status,'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n,4);
  f.advance(id);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='alternatives'")[0].n,1);
  const coveragePrompt=fs.readFileSync(prompts,'utf8').trim().split('\n').map(JSON.parse).find(p=>p.includes('== PERFORMANCE COVERAGE REVIEW =='));
  assert(coveragePrompt.includes('Frozen check names:'));assert(!coveragePrompt.includes('Secondary cost found by coverage'));
});

test('incomplete coverage blocks submission and resumes only its missing review with attempts preserved', (t) => {
  const f=fixture(t),x=ensembleFixture(f),id=f.start('ensemble');x.data.coverage={omit:true};x.save();
  f.cmd(['run',id],null,x.env);
  assert.notEqual(f.sql('SELECT status FROM scans WHERE id=?',id)[0].status,'done');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details')[0].n,0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n,4);
  const base=path.join(f.env.BUGSCAN_HOME,'scans',String(id),'ensemble-reviews'),dir=path.join(base,fs.readdirSync(base)[0]);
  const rejected=f.sql("SELECT a.* FROM submission_attempts a JOIN submission_sessions s ON s.id=a.session_id WHERE s.stage='review' AND json_extract(a.outcome_json,'$.accepted')=0");
  assert.equal(rejected.length,3);assert.match(rejected[0].outcome_json,/every source region/);
  delete x.data.coverage.omit;x.save();f.run(['continue','--scan',id]);f.run(['run',id],null,x.env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',id)[0].status,'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n,5);
  const saved=JSON.parse(fs.readFileSync(path.join(dir,'coverage.json')));
  assert.equal(saved.coverage_units.length,1);assert.equal(saved.validated_coverage.length,1);

});

test('direct clean ensemble submissions require validated coverage before updating files', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  f.run(['run', id, '--discovery-only'], null, x.env);
  const chunk = f.claim(id, 'external');
  for (const args of [[], ['--file', 'src/a.js']]) {
    const result = f.cmd(['submit', id, chunk, '--owner', 'external', ...args], args.length ? [] : { 'src/a.js': [] });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /validated ensemble coverage required/);
    assert.notEqual(f.sql("SELECT state FROM files WHERE scan_id=? AND path='src/a.js'", id)[0].state, 'reviewed');
    assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details WHERE scan_id=?', id)[0].n, 0);
    assert.notEqual(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  }
  f.run(['release', id, '--owner', 'external']); f.run(['run', id], null, x.env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('coverage spans complete owned files beyond discovery regions', (t) => {
  const f=fixture(t),x=ensembleFixture(f),text=source+Array.from({length:260},(_,i)=>`// context ${i}`).join('\n')+'\n';
  fs.writeFileSync(path.join(f.repo,'src/a.js'),text);f.commit();const id=f.start('ensemble');f.run(['run',id],null,x.env);
  const base=path.join(f.env.BUGSCAN_HOME,'scans',String(id),'ensemble-reviews'),dir=path.join(base,fs.readdirSync(base)[0]);
  const saved=JSON.parse(fs.readFileSync(path.join(dir,'coverage.json')));
  assert.deepEqual(saved.coverage_units.map(u=>[u.start,u.end]),[[1,240],[241,262]]);
  assert.equal(saved.validated_coverage.length,2);
});

test('stored ensemble v1 profiles retain three passes and exact repeat context', (t) => {
  const {gunzipSync}=require('node:zlib'),archive=JSON.parse(gunzipSync(fs.readFileSync(path.resolve(__dirname,'../experiments/performance/scylladb-ensemble.json.gz'))));
  const f=fixture(t),x=ensembleFixture(f),d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));
  try {d.prepare("UPDATE review_profiles SET spec_json=?,hash=? WHERE name='ensemble'").run(JSON.stringify(archive.profile),archive.summary.profile_hash);}finally{d.close();}
  const id=f.start('ensemble@1');f.run(['run',id],null,x.env);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='review'",id)[0].n,3);
  f.profile('ensemble','ensemble');assert.equal(JSON.parse(f.sql("SELECT spec_json FROM review_profiles WHERE name='ensemble' AND version=2")[0].spec_json).performance.version,2);
  const repeat=Number(f.run(['repeat',id]).match(/^scan (\d+)/m)[1]);
  const spec=JSON.parse(f.sql('SELECT p.spec_json FROM scans s JOIN review_profiles p ON p.id=s.profile_id WHERE s.id=?',repeat)[0].spec_json);
  assert.deepEqual(spec,archive.profile);assert.equal(spec.performance.review,undefined);
});

test('ensemble detects the union, then explicitly advances each candidate through separate stages', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  f.run(['run', id], null, x.env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n, 3);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n, 4);
  f.advance(id);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='alternatives'")[0].n, 3);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details')[0].n, 3);
  const stored = JSON.parse(f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json);
  assert.equal(stored.targets.length, 2); assert.equal(stored.paths.length, 3);
});

test('ensemble failed discovery blocks review and resumes only missing components', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  x.data['cost-centers'].error = 'discovery unavailable'; x.save();
  assert.notEqual(f.cmd(['run', id], null, x.env).status, 0);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json, null);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n, 0);
  delete x.data['cost-centers'].error; x.save(); f.run(['continue', '--scan', id]); f.run(['run', id], null, x.env);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n, 4);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('forced ensemble continuation recovers accepted discovery receipts from its own scan', (t) => {
  const f = fixture(t);
  for (const strategy of P.STRATEGIES) {
    f.profile(strategy, strategy); const previous = f.start(strategy); f.run(['run', previous, '--discovery-only']);
  }
  const x = ensembleFixture(f), id = f.start('ensemble', ['--force']);
  x.data['cost-centers'].error = 'discovery unavailable'; x.save();
  assert.notEqual(f.cmd(['run', id], null, x.env).status, 0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='discovery'", id)[0].n, 3);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json, null);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='review'", id)[0].n, 0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM submission_receipts r JOIN submission_sessions s ON s.id=r.session_id WHERE s.operation=? AND s.stage='discovery'", `scan-${id}`)[0].n, 2);
  delete x.data['cost-centers'].error; x.save();
  f.run(['continue', '--scan', id]); f.run(['run', id], null, x.env);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='discovery'", id)[0].n, 4);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('ensemble keeps successful independent review replies across continuation and repacking', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  x.data['cost-centers'].review_error = 'review unavailable'; x.save();
  f.cmd(['run', id], null, x.env);
  assert.notEqual(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details')[0].n, 0);
  const before = f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review' AND ok=1")[0].n;
  assert.equal(before, 3);
  f.run(['continue', '--scan', id]);
  const chunk = f.claim(id, 'external');
  const submitted = f.cmd(['submit', id, chunk, '--owner', 'external'], { 'src/a.js': [] });
  assert.notEqual(submitted.status, 0); assert.match(submitted.stderr, /validated ensemble cost-centers required/);
  assert.notEqual(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details WHERE scan_id=?', id)[0].n, 0);
  f.run(['release', id, '--owner', 'external']);
  delete x.data['cost-centers'].review_error; x.save(); f.run(['continue', '--scan', id]); f.run(['run', id], null, x.env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review' AND ok=1")[0].n, before + 1);
});

test('ensemble repeats launch fresh perspective and coverage reviewers without reusing older scan receipts',t=>{
  const f=fixture(t),x=ensembleFixture(f),original=f.start('ensemble');
  f.run(['run',original],null,x.env);
  const repeated=Number(f.run(['repeat',original]).match(/^scan (\d+)/m)[1]);
  f.run(['run',repeated],null,x.env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',repeated)[0].status,'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='review'",repeated)[0].n,4);
  const receipts=f.sql("SELECT s.operation,s.allowed_tasks_json,d.details_json FROM submission_sessions s JOIN submission_descriptors d ON d.session_id=s.id WHERE s.stage='review'");
  assert.equal(receipts.length,8);
  const keys=id=>receipts.filter(r=>r.operation===`scan-${id}`).map(r=>JSON.parse(r.details_json).cacheKey);
  assert.equal(new Set([...keys(original),...keys(repeated)]).size,8);
  // Discovery's separate semantic cache still applies to a fresh repeat.
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='discovery'",repeated)[0].n,0);
});

test('ensemble same-scan continuation restores accepted review receipts after artifact loss',t=>{
  const f=fixture(t),x=ensembleFixture(f),id=f.start('ensemble');
  x.data['cost-centers'].review_error='review unavailable';x.save();
  f.cmd(['run',id],null,x.env);
  const count=f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='review'",id)[0].n;
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='review' AND ok=1",id)[0].n,3);
  const base=path.join(f.env.BUGSCAN_HOME,'scans',String(id),'ensemble-reviews');
  fs.rmSync(base,{recursive:true,force:true});
  delete x.data['cost-centers'].review_error;x.save();
  f.run(['continue','--scan',id]);f.run(['run',id],null,x.env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',id)[0].status,'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='review'",id)[0].n,count+1);
  const dir=path.join(base,fs.readdirSync(base)[0]);
  for(const strategy of ['entry-points','bidirectional','coverage'])assert.equal(JSON.parse(fs.readFileSync(path.join(dir,`${strategy}.json`))).recovered_receipt,true);
});

test('ensemble candidate validation retries only the malformed independent review', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  x.data['cost-centers'].reply['src/a.js'][0].line = 99; x.save();
  f.cmd(['run', id], null, x.env);
  assert.notEqual(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  const base = path.join(f.env.BUGSCAN_HOME, 'scans', String(id), 'ensemble-reviews');
  const dir = path.join(base, fs.readdirSync(base)[0]);
  const preserved = ['entry-points', 'bidirectional', 'coverage'].map((strategy) => [strategy, fs.readFileSync(path.join(dir, `${strategy}.json`), 'utf8')]);
  assert.equal(fs.existsSync(path.join(dir, 'cost-centers.json')), false);
  const before = f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n;
  x.data['cost-centers'].reply['src/a.js'][0].line = 2; x.save();
  f.run(['continue', '--scan', id]); f.run(['run', id], null, x.env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n, before + 1);
  for (const [strategy, text] of preserved) assert.equal(fs.readFileSync(path.join(dir, `${strategy}.json`), 'utf8'), text);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details WHERE scan_id=?', id)[0].n, 3);
});

test('external ensemble submission cannot discard a saved candidate union', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  f.run(['run', id], null, x.env);
  // Re-open the completed ownership chunk to model interruption after all replies were persisted.
  f.exec(`UPDATE scans SET status='stopped' WHERE id=${id};
    DELETE FROM perf_details WHERE scan_id=${id}; DELETE FROM perf_alternatives WHERE scan_id=${id};
    UPDATE files SET state='pending',slices_done='[]' WHERE scan_id=${id} AND path='src/a.js';
    UPDATE chunks SET state='pending',owner=NULL WHERE scan_id=${id};`);
  f.run(['continue', '--scan', id]); const chunk = f.claim(id, 'external');
  for (const findings of [[], x.data['entry-points'].reply['src/a.js']]) {
    const result = f.cmd(['submit', id, chunk, '--owner', 'external'], { 'src/a.js': findings });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /preserve every saved independent candidate/);
    assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details WHERE scan_id=?', id)[0].n, 0);
  }
  const union = P.mergeCandidates(P.STRATEGIES.map((s) => x.data[s].reply), ['src/a.js']);
  f.run(['submit', id, chunk, '--owner', 'external'], union);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details WHERE scan_id=?', id)[0].n, 3);
});

test('ensemble queued discovery honors spending admission and the run concurrency override', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble', ['--max-usd', '0.01']);
  assert.equal(JSON.parse(f.sql('SELECT options_json FROM scans WHERE id=?', id)[0].options_json).lanes || 10, 10);
  f.cmd(['run', id, '--concurrency', '1'], null, { ...x.env, FAKE_SLEEP_MS: '50' });
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json, null);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n, 1);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n, 0);
});

test('ensemble common candidates receive one explicitly requested alternatives result', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  for (const strategy of P.STRATEGIES) x.data[strategy].reply = x.data['entry-points'].reply;
  x.save(); f.run(['run', id], null, x.env);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n, 4);
  f.advance(id);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='alternatives'")[0].n, 1);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details')[0].n, 1);
});

test('ensemble rejects unowned component output without silently completing review', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  x.data['cost-centers'].reply['src/b.js'] = []; x.save();
  f.cmd(['run', id], null, x.env);
  assert.notEqual(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_details')[0].n, 0);
  delete x.data['cost-centers'].reply['src/b.js']; x.save(); f.run(['continue', '--scan', id]); f.run(['run', id], null, x.env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('ensemble independent calls share the configured review and assessment concurrency budget', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble', ['--concurrency', '1']);
  f.run(['run', id, '--concurrency', '2'], null, { ...x.env, ...workerBarrier(f, { discovery: 2, work: 2 }) });
  const calls = f.sql('SELECT kind,started,ended FROM agent_runs');
  const points = calls.flatMap((r) => [[Date.parse(r.started), 1], [Date.parse(r.ended), -1]])
    .sort((a,b) => a[0] - b[0] || a[1] - b[1]);
  let active = 0, peak = 0;
  for (const [,n] of points) { active += n; peak = Math.max(peak, active); }
  assert.ok(peak <= 2); assert.equal(peak, 2);
  const discovery = calls.filter((r) => r.kind === 'discovery');
  assert.equal(Math.max(...discovery.map((r) => discovery.filter((x) => x.started <= r.started && x.ended > r.started).length)), 2);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});


test('ensemble rejects partial or pruned externally submitted discovery', (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble');
  assert.notEqual(f.cmd(['perf', 'discovery-submit', id], plan()).status, 0);
  const merged = P.mergeDiscoveries(P.STRATEGIES.map((strategy) => ({ strategy, plan: x.data[strategy].plan })));
  const pruned = clone(merged); pruned.targets[0].selected = false;
  assert.notEqual(f.cmd(['perf', 'discovery-submit', id], pruned).status, 0);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json, null);
  f.apply(id, merged); assert.match(f.run(['perf', 'paths', '--scan', id]), /discovery_source/);
});

test('ensemble reuses compatible component discoveries without reusing their review results', (t) => {
  const f = fixture(t), sources = [];
  for (const strategy of P.STRATEGIES) {
    f.profile(strategy, strategy); const id = f.start(strategy); f.run(['run', id]); sources.push(id);
  }
  const x = ensembleFixture(f), id = f.start('ensemble');
  f.run(['cost','check',`scan-${id}`,'discovery','--threshold-usd','0']);
  f.run(['run', id,'--threshold-usd','off'], null, x.env);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='discovery'", id)[0].n, 0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='review'", id)[0].n, 4);
  const p = JSON.parse(f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json);
  assert.deepEqual(p.components.map((c) => c.reused_from.scan), sources);
  const passes=(scan)=>JSON.parse(f.sql("SELECT estimate_json FROM cost_stages WHERE operation=? AND stage='discovery'",`scan-${scan}`)[0].estimate_json).passes;
  assert.equal(passes(id),0);
  f.exec(`DELETE FROM perf_discoveries WHERE source_scan=${id}`);
  const forced=f.start('ensemble',['--force']);
  f.run(['cost','check',`scan-${forced}`,'discovery']);
  assert.equal(passes(forced),3);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'done');
});

test('ensemble stop prevents queued component workers from starting', async (t) => {
  const f = fixture(t), x = ensembleFixture(f), id = f.start('ensemble', ['--concurrency', '1']);
  const gate = path.join(f.dir, 'discovery-gate');
  const child = spawn(process.execPath, [CLI, 'run', String(id)], { cwd: f.repo, env: { ...f.env, ...x.env, FAKE_WORKER_GATE: gate }, stdio: 'ignore', detached: true });
  const done = once(child, 'exit', { signal: AbortSignal.timeout(10000) });
  done.catch(() => {}); // Observation may fail before the bounded exit promise is awaited.
  try {
    await waitFor(() => fs.existsSync(`${gate}.started`), 'discovery worker did not start');
    assert.equal(fs.readFileSync(`${gate}.started`, 'utf8').trim().split('\n').length, 1);
    f.run(['stop', '--scan', id]);
    fs.writeFileSync(`${gate}.release`, '');
    await done;
    assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n, 1);
    assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', id)[0].plan_json, null);
    assert.equal(f.sql('SELECT status FROM scans WHERE id=?', id)[0].status, 'stopped');
  } finally {
    fs.writeFileSync(`${gate}.release`, '');
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
  }
});

test('LOC sorting orders multiple assessed recommendations in both directions', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id);
  f.submit(id, f.claim(id), [candidate, { ...candidate, category: 'allocation', title: 'Repeated allocation per item' }]);
  const ids = [];
  for (const max of [6, 3]) {
    const finding = Number(f.run(['perf', 'assessment-claim', id, '--owner', 'sort']).match(/ASSESSMENT (\d+)/)[1]);
    const a = assessment(); a.alternatives[0].loc = { min: 2, max };
    f.run(['perf', 'assessment-submit', id, finding, '--owner', 'sort'], a); ids.push(finding);
  }
  for (const [sort, expected] of [['loc', [...ids].reverse()], ['loc:asc', [...ids].reverse()], ['loc:desc', ids]]) {
    assert.deepEqual(JSON.parse(f.run(['perf', 'findings', '--sort', sort, '--json'])).map((x) => x.id), expected);
  }
});

test('detached perf scan executes its reserved scan to candidates without follow-up stages', async (t) => {
  const f = fixture(t); f.profile();
  const output = f.run(['perf', 'scan', '--profile', 'perf', '--detach']);
  const id = Number(output.match(/starting performance scan (\d+)/)[1]);
  assert.match(output, /RUNNING scan/);
  try {
    await waitFor(() => {const row=f.sql('SELECT status,workflow_task FROM scans WHERE id=?',id)[0];return row.status==='done' && !row.workflow_task;}, 'detached scan did not complete');
    assert.equal(f.sql("SELECT COUNT(*) n FROM perf_details WHERE scan_id=? AND state='pending'", id)[0].n, 1);
    assert.deepEqual(f.sql('SELECT kind FROM agent_runs WHERE scan_id=? ORDER BY id', id).map((x) => x.kind), ['discovery', 'review']);
  } finally {
    if (f.sql('SELECT status FROM scans WHERE id=?', id)[0].status !== 'done') f.run(['stop', '--scan', id, '--now']);
  }
});

test('assessment queues skip prior observations and only fill missing records', (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id); f.submit(id, f.claim(id));
  const d = new DatabaseSync(path.join(f.env.BUGSCAN_HOME, 'codescan.db'));
  try {
    d.exec(`CREATE TABLE queue_attempts (finding_id INTEGER);
      CREATE TRIGGER count_queue_attempts BEFORE INSERT ON perf_details BEGIN INSERT INTO queue_attempts VALUES(NEW.finding_id); END;`);
    const api = P.create({ db: () => d, now: () => new Date().toISOString() });
    api.enqueue({ id }, new Map());
    api.enqueue({ id });
    assert.equal(d.prepare('SELECT COUNT(*) n FROM queue_attempts').get().n, 0);
    const finding = d.prepare('SELECT finding_id FROM perf_details WHERE scan_id=?').get(id).finding_id;
    d.prepare('DELETE FROM perf_details WHERE scan_id=?').run(id);
    api.enqueue({ id }, new Map([[finding, candidate]]));
    assert.equal(d.prepare('SELECT COUNT(*) n FROM queue_attempts').get().n, 1);
    assert.equal(JSON.parse(d.prepare('SELECT candidate_json FROM perf_details WHERE scan_id=?').get(id).candidate_json).title, candidate.title);
    api.enqueue({ id }, new Map([[finding, candidate]]));
    assert.equal(d.prepare('SELECT COUNT(*) n FROM queue_attempts').get().n, 1);
  } finally { d.close(); }
});

test('assessment source trees are reused per pinned commit and refreshed for a new commit', async (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id);
  f.submit(id, f.claim(id), [candidate, { ...candidate, category: 'allocation', title: 'Repeated allocation per item' }]);
  const d = new DatabaseSync(path.join(f.env.BUGSCAN_HOME, 'codescan.db'));
  let trees = 0;
  const api = P.create({ db: () => d, now: () => new Date().toISOString(), tx: (fn) => fn(d),
    getScan: (scan) => d.prepare('SELECT * FROM scans WHERE id=?').get(scan),
    scanSpec: (scan) => JSON.parse(d.prepare('SELECT spec_json FROM review_profiles WHERE id=?').get(scan.profile_id).spec_json),
    setScanStatus: (scan, status) => d.prepare('UPDATE scans SET status=? WHERE id=?').run(status, scan),
    readInput: () => JSON.stringify(assessment()), catBlob: (sha) => f.git('cat-file', 'blob', sha),
    lsTree: (sha) => {
      trees++;
      return f.git('ls-tree', '-r', sha).split('\n').map((line) => { const [, object, name] = line.match(/^\d+ blob ([a-f0-9]+)\t(.+)$/); return { path: name, sha: object }; });
    },
  });
  try {
    for (let i = 0; i < 2; i++) {
      const finding = f.run(['perf', 'assessment-claim', id, '--owner', 'source']).match(/ASSESSMENT (\d+)/)[1];
      await api.command({ pos: ['assessment-submit', id, finding], f: { owner: 'source' } });
    }
    assert.equal(trees, 1);
    fs.writeFileSync(path.join(f.repo, 'src/b.js'), 'function changed() { return 2; }\n'); f.commit();
    const next = f.start(); f.apply(next); f.submit(next, f.claim(next));
    const finding = f.run(['perf', 'assessment-claim', next, '--owner', 'source']).match(/ASSESSMENT (\d+)/)[1];
    await api.command({ pos: ['assessment-submit', next, finding], f: { owner: 'source' } });
    assert.equal(trees, 2);
  } finally { d.close(); }
});

test('reused observations belong to the recipient profile when names share a spec', (t) => {
  const f = fixture(t); f.profile('donor'); const donor = f.start('donor'); f.run(['run', donor]);
  f.profile('recipient'); const id = f.start('recipient');
  assert.equal(f.sql("SELECT COUNT(*) n FROM files WHERE scan_id=? AND state='unchanged'", id)[0].n, 1);
  const profile = f.sql('SELECT profile_id FROM scans WHERE id=?', id)[0].profile_id;
  assert.equal(f.sql('SELECT profile_id FROM seen WHERE scan_id=?', id)[0].profile_id, profile);
  f.run(['run', id]);
  const rows = JSON.parse(f.run(['perf', 'findings', '--profile', 'recipient', '--json']));
  assert.equal(rows.length, 1); assert.equal(rows[0].performance.scan_id, id);
});

test('assessment revalidation preserves CRLF quotes and native EOF bounds', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, 'src/a.js'), source.replaceAll('\n', '\r\n')); f.commit();
  f.profile(); const id = f.start(); f.apply(id); f.submit(id, f.claim(id));
  const finding = f.run(['perf', 'assessment-claim', id, '--owner', 'crlf']).match(/ASSESSMENT (\d+)/)[1];
  const reply = assessment(); reply.evidence = [{ path: 'src/a.js', line: 1, end_line: 2, quote: source.replaceAll('\n', '\r\n').replace(/\n$/, '') }];
  f.run(['perf', 'assessment-submit', id, finding, '--owner', 'crlf'], reply);
  const destination = path.join(f.dir, 'validation.json');
  const validate = () => spawnSync(process.execPath, [path.resolve(__dirname, '../experiments/performance/validate-assessments.js'), f.env.BUGSCAN_HOME, String(id), f.repo, destination], { env: f.env, encoding: 'utf8' });
  const result = validate(); assert.equal(result.status, 0, result.stdout || result.stderr);
  reply.evidence[0].quote += '\n';
  assert.throws(() => P.validateAssessment(reply, () => source.replaceAll('\n', '\r\n').replace(/\n$/, '').split('\n'), 2));
  f.exec(`UPDATE perf_details SET assessment_json='${JSON.stringify(reply).replace(/'/g, "''")}' WHERE scan_id=${id}`);
  assert.notEqual(validate().status, 0);
});

test('token inventory separates unreported usage from reported zero totals', (t) => {
  const f = fixture(t); f.profile(); const id = f.start();
  f.exec(`INSERT INTO agent_runs(scan_id,kind,runner,started,input_tokens,cache_read,cache_write,output_tokens)
    VALUES(${id},'assessment','codex','2026-01-01',NULL,NULL,NULL,NULL),
    (${id},'assessment','codex','2026-01-01',0,0,0,0),
    (${id},'assessment','codex','2026-01-01',0,NULL,NULL,NULL),
    (${id},'assessment','codex','2026-01-01',NULL,8,NULL,NULL)`);
  const ids = f.sql('SELECT id FROM agent_runs ORDER BY id').map((x) => x.id);
  const destination = path.join(f.dir, 'tokens.json');
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../experiments/performance/token-consumption.js'), f.env.BUGSCAN_HOME, String(id), destination], { env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(fs.readFileSync(destination));
  assert.equal(report.totals.calls_without_token_usage, 1);
  assert.deepEqual(report.totals.calls_with_zero_reported_tokens, [ids[1], ids[2]]);
  assert.equal(report.totals.total_reported_tokens, 8);
});

test('empty assessment lanes avoid scan-plan reads, budget work and write reservations', async (t) => {
  const f = fixture(t); f.profile(); const id = f.start(); f.apply(id);
  const d = new DatabaseSync(path.join(f.env.BUGSCAN_HOME, 'codescan.db'));
  let fullReads = 0, transactions = 0, budgetChecks = 0;
  const scan = d.prepare('SELECT * FROM scans WHERE id=?').get(id);
  const api = P.create({ db: () => d, now: () => new Date().toISOString(),
    tx: (fn) => { transactions++; return fn(d); },
    getScan: (ref) => { fullReads++; return d.prepare('SELECT * FROM scans WHERE id=?').get(ref); },
    stopping: () => false, runnerTask: () => 'idle', log: () => {},
    limitReason: () => { budgetChecks++; return null; },
  });
  try {
    await api.execute(scan, {}, 10, async () => {
      fullReads = 0;
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    assert.equal(fullReads, 0); assert.equal(transactions, 0); assert.equal(budgetChecks, 0);
  } finally { d.close(); }
});

test('scan cost approvals cover discovery and detection, with follow-up requested separately', (t) => {
  const f=fixture(t); f.profile(); const scan=f.start('perf',['--threshold-usd','0']);
  let r=f.cmd(['run',scan]); assert.equal(r.status,2,r.stderr); assert.match(r.stderr,/cost approve scan-1 discovery/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n,0);
  f.run(['cost','approve',`scan-${scan}`,'discovery']);
  f.run(['run',scan,'--discovery-only']);
  r=f.cmd(['run',scan]); assert.equal(r.status,2,r.stderr);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n,0);
  f.run(['cost','approve',`scan-${scan}`,'review']);
  r=f.cmd(['run',scan]); assert.equal(r.status,0,r.stderr);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='review'")[0].n,1);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='assessment'")[0].n,0);
  assert.equal(f.sql('SELECT state FROM perf_details')[0].state,'pending');
  f.advance(scan);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',scan)[0].status,'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM cost_stages WHERE operation=?",`scan-${scan}`)[0].n,2);
  assert.ok(f.sql("SELECT * FROM agent_runs WHERE cost_operation NOT LIKE 'job-%'").every((r) => r.cost_operation === `scan-${scan}` && r.cost_stage));
});

test('cost preflight blocks detached launch and off clears a pending gate without launching estimators', (t) => {
  const f=fixture(t); f.profile(); const scan=f.start('perf',['--threshold-usd','0']);
  const r=f.cmd(['run',scan,'--detach']); assert.equal(r.status,2,r.stderr);
  assert.equal(f.sql('SELECT workflow_task FROM scans WHERE id=?',scan)[0].workflow_task,null);
  assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n,0);
  const resumed=f.cmd(['run',scan,'--threshold-usd','off']); assert.equal(resumed.status,0,resumed.stderr);
  assert.doesNotMatch(resumed.stderr,/^COST /m);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',scan)[0].status,'done');
});

test('prepared performance benchmarks retain run thresholds until execution', (t) => {
  const f=fixture(t); f.profile('base');
  f.run(['cost-config','--repo','--threshold-usd','0']);
  f.run(['perf','benchmark','start','--profile','base','--commit',f.git('rev-parse','HEAD'),'--prepare','--threshold-usd','off']);
  const operation='perf-benchmark-1-round-1';
  let config=JSON.parse(f.run(['cost-config','--operation',operation,'--json']));
  assert.equal(config.thresholdUsd,null); assert.equal(config.source,'run');
  assert.equal(f.sql('SELECT COUNT(*) n FROM cost_stages')[0].n,0);
  assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n,0);
  f.run(['perf','benchmark','continue',1]);
  assert.equal(f.sql('SELECT status FROM cost_stages WHERE operation=?',operation)[0].status,'started');
  f.run(['perf','benchmark','start','--profile','base','--commit',f.git('rev-parse','HEAD'),'--prepare','--threshold-usd','0']);
  config=JSON.parse(f.run(['cost-config','--operation','perf-benchmark-2-round-1','--json']));
  assert.equal(config.thresholdUsd,0); assert.equal(config.source,'run');
  const before=f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n;
  const pending=f.cmd(['perf','benchmark','continue',2]);
  assert.equal(pending.status,2,pending.stderr);
  assert.match(pending.stderr,/cost approve perf-benchmark-2-round-1 benchmark/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n,before);
});

test('cost configuration inheritance, user overrides and linked worktree repo settings', (t) => {
  const f=fixture(t), config=path.join(f.dir,'config'), extra={ XDG_CONFIG_HOME:config, XDG_CACHE_HOME:path.join(f.dir,'cache'), BUGSCAN_HOME:undefined };
  const call=(args) => f.run(args,null,extra);
  assert.equal(JSON.parse(call(['cost-config','--json'])).source,'default');
  call(['cost-config','--user','--threshold-usd','70']);
  assert.equal(JSON.parse(call(['cost-config','--json'])).thresholdUsd,70);
  call(['cost-config','--repo','--threshold-usd','90']);
  const worktree=path.join(f.dir,'worktree'); f.git('worktree','add','--detach',worktree);
  const r=spawnSync(process.execPath,[CLI,'-C',worktree,'cost-config','--json'],{env:{...f.env,...extra},encoding:'utf8'});
  assert.equal(r.status,0,r.stderr); assert.equal(JSON.parse(r.stdout).thresholdUsd,90);
  call(['cost-config','--repo','--threshold-usd','inherit']);
  assert.equal(JSON.parse(call(['cost-config','--json'])).source,'user');
  call(['cost-config','--user','--threshold-usd','inherit']);
  assert.equal(JSON.parse(call(['cost-config','--json'])).source,'default');
});

test('simultaneous preflights publish one pending request and no workers', {timeout:15000}, async (t) => {
  const f=fixture(t); f.profile(); const scan=f.start('perf',['--threshold-usd','0']);
  const children=[], completions=[];
  let requests;
  try {
    for (let i=0;i<3;i++) {
      const child=spawn(process.execPath,[CLI,'cost','check',`scan-${scan}`,'discovery'],{cwd:f.repo,env:f.env,timeout:5000,killSignal:'SIGKILL'});
      children.push(child);
      completions.push(new Promise((resolve) => {
        let output='',error=null;
        child.stderr.on('data',(s)=>{output+=s;}); child.on('error',(e)=>{error=e;});
        child.on('close',(code)=>resolve({code,output,error}));
      }));
    }
    requests=await Promise.all(completions);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(completions);
  }
  assert.ok(requests.every((r)=>!r.error));
  assert.ok(requests.every((r) => r.code === 2));
  assert.equal(requests.reduce((n,r) => n+(r.output.match(/^COST /gm)||[]).length,0),1);
  assert.equal(f.sql('SELECT COUNT(*) n FROM cost_stages')[0].n,1);
  assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n,0);
});

test('verification approval reuses its operation and complete invocations receive a fresh check', (t) => {
  const f=fixture(t), prompt=path.join(f.dir,'verify.md'); fs.writeFileSync(prompt,'Review this isolated fixture.');
  const first=f.cmd(['run-prompt',prompt,'--model','codex:m1','--threshold-usd','0']);
  assert.equal(first.status,2,first.stderr);
  const row=f.sql('SELECT operation,stage FROM cost_stages')[0]; assert.equal(row.stage,'verification');
  const second=f.cmd(['run-prompt',prompt,'--model','codex:m1']); assert.equal(second.status,2,second.stderr);
  assert.equal(f.sql('SELECT COUNT(*) n FROM cost_stages')[0].n,1);
  f.run(['cost','approve',row.operation,'verification']);
  // A failed runner keeps its operation for recovery; successful work clears only the pending-file mapping.
  const admitted=f.cmd(['run-prompt',prompt,'--model','codex:m1']);
  assert.equal(admitted.status,0,admitted.stderr);
  assert.equal(f.sql('SELECT COUNT(*) n FROM cost_stages')[0].n,1);
  const fresh=f.cmd(['run-prompt',prompt,'--model','codex:m1','--threshold-usd','0']);
  assert.equal(fresh.status,2,fresh.stderr);
  assert.equal(f.sql('SELECT COUNT(*) n FROM cost_stages')[0].n,2);
});
for(const runner of RN.ORDER) test(`${runner}: ensemble and combined assessments correct submissions in the original process`,t=>{
  const f=fixture(t,runner),env={FAKE_INJECT_REJECTION:'1',FAKE_EMPTY_FINAL:'1'};
  f.profile('ensemble','ensemble');const scan=f.start('ensemble');f.run(['run',scan],null,env);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',scan)[0].status,'done');
  f.profile('combined');const combined=f.start('combined');f.trial(combined);f.run(['run',combined],null,env);
  assert.equal(f.sql('SELECT state FROM perf_details WHERE scan_id=?',combined)[0].state,'done');
  assert.ok(f.sql('SELECT attempts FROM submission_tasks').every(r=>r.attempts===2));
  const kinds=f.sql('SELECT DISTINCT stage FROM submission_sessions').map(r=>r.stage);
  for(const kind of ['discovery','review','assessment'])assert.ok(kinds.includes(kind),kind);
});
test('reclaiming an assessment while it waits for a shared lane prevents obsolete admission',async t=>{
  const f=fixture(t);f.profile();const id=f.start();f.trial(id);f.apply(id);f.submit(id,f.claim(id));
  const d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));t.after(()=>d.close());
  let stopped=false,queued=false,unblock,launched=0,ownedBeforeWait=false;
  const gate=new Promise(resolve=>{unblock=resolve;});
  const getScan=(scan)=>d.prepare('SELECT * FROM scans WHERE id=?').get(scan);
  const logs=[];
  const p=P.create({db:()=>d,tx:fn=>fn(d),getScan,
    scanSpec:scan=>JSON.parse(d.prepare('SELECT spec_json FROM review_profiles WHERE id=?').get(scan.profile_id).spec_json),
    now:()=>new Date().toISOString(),stateDir:()=>f.env.BUGSCAN_HOME,repoRoot:()=>f.repo,log:message=>logs.push(message),out:()=>{},
    runnerTask:()=>`pid:${process.pid}`,stopping:()=>stopped,limitReason:()=>null,costStage:()=>{},
    setScanStatus:(scan,status)=>d.prepare('UPDATE scans SET status=? WHERE id=?').run(status,scan),
    catBlob:sha=>f.git('cat-file','blob',sha),
    lsTree:sha=>f.git('ls-tree','-r',sha).split('\n').map(line=>{const [,blob,name]=line.match(/^\d+ blob ([a-f0-9]+)\t(.+)$/);return {path:name,sha:blob};}),
    agentCall:async({ctx})=>{
      ownedBeforeWait=!!ctx.ownsWork?.();
      const release=await ctx.acquire();
      try {if(!ctx.ownsWork || ctx.ownsWork())launched++;return {ok:false,error:'worker no longer owns the task'};}finally{release();}
    },
  });
  const execution=p.execute(getScan(id),{acquire:async()=>{queued=true;await gate;return ()=>{};}},1,async()=>{});
  try {
    await waitFor(()=>queued,`assessment did not wait for lane: ${logs.join('; ')}`);
    assert.equal(ownedBeforeWait,true);
    assert.equal(f.sql("SELECT COUNT(*) n FROM perf_details WHERE state='confirming'")[0].n,1);
    f.run(['continue','--scan',id,'--reclaim']);
    assert.equal(f.sql('SELECT owner FROM perf_details')[0].owner,null);
    stopped=true;unblock();await execution;
    assert.equal(launched,0);
    assert.equal(f.sql('SELECT assessment_json FROM perf_details')[0].assessment_json,null);
  } finally {stopped=true;unblock();await execution;}
});

for(const kind of ['discovery','assessment']) test(`immediate stop revokes ${kind} sessions charged to their parent and preserves sibling scans`,{timeout:15000},async t=>{
  const f=fixture(t);f.profile();const id=f.start();f.trial(id);
  if(kind==='assessment') {f.apply(id);f.submit(id,f.claim(id));}
  const gate=path.join(f.dir,`parent-${kind}`);
  const child=spawn(process.execPath,[CLI,'run',String(id)],{cwd:f.repo,env:{...f.env,FAKE_WORKER_GATE:gate},stdio:'ignore',detached:true});
  const done=once(child,'exit',{signal:AbortSignal.timeout(10000)});done.catch(()=>{});
  t.after(()=>{if(fs.existsSync(f.dir))fs.writeFileSync(`${gate}.release`,'');if(child.exitCode===null && child.signalCode===null)try{process.kill(-child.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}});
  await waitFor(()=>fs.existsSync(`${gate}.started`),'parent-attributed worker must start');
  const session=f.sql('SELECT * FROM submission_sessions WHERE stage=? AND state=?',kind,'active')[0];
  assert.match(session.operation,/^perf-benchmark-/);assert.equal(session.scan_id,id);
  const d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));d.exec('PRAGMA busy_timeout=5000');t.after(()=>d.close());
  const S=require('../bin/lib/submissions'),service=S.create({db:()=>d,tx:fn=>{d.exec('BEGIN IMMEDIATE');try{const r=fn(d);d.exec('COMMIT');return r;}catch(e){d.exec('ROLLBACK');throw e;}}});t.after(()=>service.close());
  const binding={repository:f.repo,commit:session.commit_sha,operation:session.operation,owner:'unrelated-worker',stage:'path-audit'};
  const sibling=service.open({...binding,scanId:id+100},[{id:'sibling-audit',submit:()=>{}}]);
  const audit=service.open({...binding,scanId:id},[{id:`audit-${id}`,submit:()=>{}}]);
  // Graceful stops retain in-flight sessions even under shared parent accounting.
  f.run(['stop','--scan',id]);
  assert.equal(f.sql('SELECT state FROM submission_sessions WHERE id=?',session.id)[0].state,'active');
  assert.equal(service.status(audit.id).state,'active');
  f.run(['stop','--scan',id,'--now']);
  assert.equal(f.sql('SELECT state FROM submission_sessions WHERE id=?',session.id)[0].state,'revoked');
  assert.equal(service.status(audit.id).state,'revoked');assert.equal(service.status(sibling.id).state,'active');
  assert.equal(f.sql('SELECT operation,scan_id FROM submission_sessions WHERE id=?',session.id)[0].operation,session.operation);
  fs.writeFileSync(`${gate}.release`,'');
  await done;
});

test('historical parent-attributed sessions recover their scan binding from accounting records',t=>{
  const f=fixture(t);f.profile();const id=f.start();f.trial(id);f.run(['run',id]);
  const sessions=f.sql('SELECT id,operation,commit_sha,allowed_tasks_json,state FROM submission_sessions WHERE scan_id=?',id);
  assert.ok(sessions.length);assert.ok(sessions.every(s=>s.operation.startsWith('perf-benchmark-')));
  f.exec(`UPDATE submission_sessions SET scan_id=NULL WHERE scan_id=${id}`);
  const restored=JSON.parse(f.run(['submission','status','--operation',sessions[0].operation])).sessions;
  assert.equal(restored.length,sessions.length);
  for(const session of restored) {
    assert.equal(session.scan_id,id);
    const old=sessions.find(s=>s.id===session.id);
    for(const key of ['operation','commit_sha','allowed_tasks_json','state']) assert.equal(session[key],old[key]);
  }
});

test('empty ensemble completes without losing its catalog', t => {
  const f=fixture(t); f.profile('empty','ensemble');
  const id=f.start('empty');
  f.run(['run',id],null,{FAKE_PERF_EMPTY:'1'});
  const row=f.sql('SELECT status,catalog_json FROM scans s JOIN perf_scans p ON s.id=p.scan_id WHERE s.id=?',id)[0];
  assert.equal(row.status,'done');
  assert.deepEqual(JSON.parse(row.catalog_json).areas,[]);
});

test('obsolete area IDs preserve discovery and a completed context-only selection stays frozen', t => {
  const f=fixture(t); f.profile();
  const p=plan();
  p.targets.push({id:'bg',path:'src/b.js',function:'background',start:1,end:1,hotness:'context',confidence:.5,selected:false});
  p.paths.push({id:'bg',operation:'refresh',frequency:'daily',kind:'background',nodes:['bg'],edges:[]});
  p.areas.push({id:'bg',name:'Refresh',description:'Refresh context',component:'proxy',paths:['bg'],related_paths:[]});
  const file=path.join(f.dir,'areas.json');fs.writeFileSync(file,JSON.stringify(p));
  const initial=JSON.parse(f.run(['scan','--type','perf','--profile','perf','--hot-paths','obsolete','--json'],null,{FAKE_PERF_DISCOVERY:file}));
  assert.equal(initial.performance.selection_required,true);
  assert.deepEqual(initial.performance.areas,p.areas);
  const resume=(area)=>f.cmd(['resume','--scan',initial.scanId,'--hot-paths',area,'--json']);
  assert.equal(JSON.parse(resume('bg').stdout).status,'done');
  const catalog=()=>f.sql('SELECT catalog_json,discovery_state,selected_json FROM perf_scans WHERE scan_id=?',initial.scanId)[0];
  const saved=catalog();
  const replacement=f.cmd(['perf','discovery-submit',initial.scanId],plan());
  assert.notEqual(replacement.status,0);
  assert.deepEqual(catalog(),saved);
  assert.match(JSON.parse(resume('request').stdout).error.message,/frozen/);
  assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE state='pending'")[0].n,0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='discovery'")[0].n,1);
});

test('historical performance filters and source fields stay on the chosen observation', t => {
  const f=fixture(t); f.profile();
  const first=f.start(); f.apply(first);
  const old={...candidate,confidence:.9};delete old.detail;
  f.submit(first,f.claim(first),[old]);
  const blob=f.git('rev-parse','HEAD:src/a.js');
  fs.appendFileSync(path.join(f.repo,'src/a.js'),'// later revision\n');f.commit();
  const next=f.start(); f.apply(next);
  f.submit(next,f.claim(next),[{...candidate,confidence:.4,severity:'low',detail:'later detail',evidence:'later evidence'}]);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n,1);
  const rows=(scan,...flags)=>JSON.parse(f.run(['perf','findings','--scan',scan,'--json',...flags]));
  const [before]=rows(first,'--min-confidence','.8','--severity','high');
  assert.equal(before.confidence,.9);
  assert.equal(before.blob_sha,blob);
  assert.equal(before.detail,null);
  assert.equal(before.evidence,null);
  assert.equal(rows(next,'--min-confidence','.8').length,0);
  assert.equal(rows(next)[0].detail,'later detail');
});

test('performance sorting and limit use the chosen observation before a later confidence reversal', t => {
  const f=fixture(t);f.profile();
  const record=(confidence,other)=>{
    const id=f.start();f.apply(id);
    f.submit(id,f.claim(id),[{...candidate,confidence},
      {...candidate,line:1,title:'Redundant array allocation',category:'allocation',confidence:other}]);
    return id;
  };
  const first=record(.9,.6);
  fs.appendFileSync(path.join(f.repo,'src/a.js'),'// later revision\n');f.commit();
  const next=record(.4,.8);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n,2);
  const top=(scan)=>JSON.parse(f.run(['perf','findings','--scan',scan,'--sort','confidence:desc','--limit',1,'--json']));
  assert.deepEqual(top(first).map(r=>[r.title,r.confidence]),[[candidate.title,.9]]);
  assert.deepEqual(top(next).map(r=>[r.title,r.confidence]),[['Redundant array allocation',.8]]);
});

test('cross-profile fuzzy matches show snippets from the selected scan even with stale snapshots', t => {
  const f=fixture(t);f.profile('x');f.profile('y','entry-points');
  const record=(name,confidence)=>{
    const id=f.start(name); f.apply(id); f.submit(id,f.claim(id),[{...candidate,confidence}]); return id;
  };
  const first=record('x',.3);
  const revised=source.replace('JSON.parse(JSON.stringify(value))','JSON.parse(JSON.stringify(value, null, 2))');
  fs.writeFileSync(path.join(f.repo,'src/a.js'),revised);f.commit();
  const middle=record('y',.9);
  const latest=record('x',.4);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n,1);
  const snapshot=f.sql('SELECT payload_json FROM finding_observations WHERE scan_id=?',middle)[0];
  assert.equal(JSON.parse(snapshot.payload_json).snippet,revised.trim().split('\n')[1]);
  f.exec(`UPDATE finding_observations SET payload_json=json_set(payload_json,'$.snippet','stale snippet') WHERE scan_id=${middle}`);
  const rows=(...flags)=>JSON.parse(f.run(['perf','findings','--json',...flags]));
  f.exec(`UPDATE perf_details SET candidate_json=json_remove(candidate_json,'$.snippet') WHERE scan_id=${middle}`);
  const [selected]=rows('--profile','y','--min-confidence','.8');
  assert.equal(selected.scan_id,middle);
  assert.equal(selected.snippet,revised.trim().split('\n')[1]);
  assert.equal(rows('--scan',first)[0].snippet,source.trim().split('\n')[1]);
  assert.equal(rows('--scan',`${middle},${latest}`,'--min-confidence','.8').length,0);
  const historical=JSON.parse(f.run(['findings','list','--scan',middle,'--json'])).results[0];
  assert.equal(historical.snippet,selected.snippet);
});

test('saved performance snippets survive an unavailable blob without invoking git cat-file', t => {
  const f=fixture(t);f.profile();
  const id=f.start();f.apply(id);f.submit(id,f.claim(id));
  const trace=path.join(f.dir,'git.trace');
  f.exec(`UPDATE files SET blob_sha='${'0'.repeat(40)}' WHERE scan_id=${id} AND path='src/a.js'`);
  const [row]=JSON.parse(f.run(['perf','findings','--scan',id,'--limit',1,'--json'],null,{GIT_TRACE:trace}));
  assert.equal(row.snippet,source.trim().split('\n')[1]);
  const commands=fs.readFileSync(trace,'utf8');
  assert.match(commands,/ls-tree/);
  assert.doesNotMatch(commands,/cat-file blob/);
});

test('explicit retention supersedes a preferred proposal and unresolved retention shows its investigation', t => {
  const f=fixture(t); f.profile();const id=f.start();f.run(['run',id]);
  const a=assessment(), file=path.join(f.dir,'assessment.json');
  a.retained_current={decision:'lost',reason:'extra CPU outweighs savings'};
  a.alternatives[0].resources.changes[0].cpu={before:10,after:100};
  fs.writeFileSync(file,JSON.stringify(a));
  f.advance(id,{FAKE_PERF_ALTERNATIVES:file});
  const list=(recommendation)=>JSON.parse(f.run(['perf','findings','--scan',id,'--recommendation',recommendation,'--json']));
  assert.equal(list('assessed').length,0);
  const [retained]=list('retained');
  assert.equal(retained.recommendation.alternative_id,null);
  assert.match(retained.next_action,/extra CPU/);
  assert.equal(JSON.parse(f.run(['findings','list','--scan',id,'--recommendation','retained','--json'])).count,1);
  a.retained_current={decision:'unresolved',reason:'missing measurements'};
  a.preferred=null;a.measurement='Collect allocation samples for large request payloads.';
  fs.writeFileSync(file,JSON.stringify(a));
  f.run(['advance','--scan',id,'--ids',retained.id,'--to','alternatives','--rerun','--json'],null,{FAKE_PERF_ALTERNATIVES:file});
  assert.match(list('investigate')[0].next_action,/Collect allocation samples/);
  assert.match(f.run(['perf','show',retained.id]),/Collect allocation samples/);
});

test('benchmark measurement counts distinguish unresolved retention from a losing option', t => {
  const f=fixture(t);f.profile('base');
  f.run(['perf','benchmark','start','--profile','base','--commit',f.git('rev-parse','HEAD')]);
  const [unresolved,lost]=f.sql('SELECT scan_id FROM perf_trials ORDER BY scan_id');
  f.exec(`UPDATE perf_details SET assessment_json=json_set(assessment_json,
      '$.retained_current',json_object('decision','unresolved','reason','missing samples'),
      '$.measurement','Collect allocation samples for normal requests') WHERE scan_id=${unresolved.scan_id};
    UPDATE perf_details SET assessment_json=json_set(assessment_json,
      '$.retained_current',json_object('decision','lost','reason','higher CPU cost'),
      '$.preferred',null) WHERE scan_id=${lost.scan_id}`);
  const report=JSON.parse(f.run(['perf','benchmark','report','--json']));
  const quality=trial=>report.trials.find(r=>r.scan===trial.scan_id).alternative_quality;
  assert.equal(report.trials.find(r=>r.scan===unresolved.scan_id).assessed_findings,0);
  assert.equal(quality(unresolved).preferred,1);
  assert.equal(quality(unresolved).measurement_recommended,1);
  assert.equal(quality(lost).preferred,0);
  assert.equal(quality(lost).measurement_recommended,0);
});

test('follow-up review cannot replace a completed benchmark assessment or change its costs', t => {
  const f=fixture(t); f.profile('base');
  f.run(['perf','benchmark','start','--profile','base','--commit',f.git('rev-parse','HEAD')]);
  const report=()=>JSON.parse(f.run(['perf','benchmark','report','--json']));
  const before=report();assert.equal(before.complete,true);
  const trial=before.trials[0];
  assert.ok(trial.confirmed.length);
  f.run(['advance','--scan',trial.scan,'--all-ready','--to','review','--json'],null,{FAKE_PERF_REJECT:'1'});
  assert.equal(f.sql('SELECT confirmation FROM perf_details WHERE scan_id=?',trial.scan)[0].confirmation,'rejected');
  const after=report();
  assert.equal(after.complete,true);
  assert.deepEqual(after.trials[0],trial);
});

test('an excluded target cannot schedule a perspective on another target in its file',()=>{
  const items=[{path:'src/a.js'}], components=P.STRATEGIES.map(strategy=>({strategy}));
  const targets=components.map((origin,i)=>({...items[0],selected:i===0,origins:[origin]}));
  assert.deepEqual(P.reviewComponents(components,{targets},items),[components[0]]);
});

test('prepared repeats keep the original area selection and chunks',t=>{
  const f=fixture(t); f.profile(); const id=f.start(), p=plan();
  p.targets.push({id:'bg',path:'src/b.js',function:'background',start:1,end:1,hotness:'daily',confidence:.5});
  p.paths.push({id:'bg',operation:'refresh',frequency:'daily',kind:'background',nodes:['bg'],edges:[]});
  p.areas.push({id:'bg',name:'Refresh',description:'Refresh context',component:'proxy',paths:['bg'],related_paths:[]});
  f.apply(id,p); f.run(['run',id]);
  const replay=Number(f.run(['repeat',id]).match(/^scan (\d+)/m)[1]);
  const chunks=()=>f.sql('SELECT id,state,items_json FROM chunks WHERE scan_id=?',replay);
  const before=chunks();
  const result=f.cmd(['resume','--scan',replay,'--hot-paths','request','--json']);
  assert.match(JSON.parse(result.stdout).error.message,/frozen/);
  assert.deepEqual(chunks(),before);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?',replay)[0].plan_json,f.sql('SELECT plan_json FROM scans WHERE id=?',id)[0].plan_json);
});

test('ordinary performance scans skip prepared benchmark trials',t=>{
  const f=fixture(t);f.profile();const trial=f.start();f.trial(trial);
  const ordinary=f.start();
  assert.notEqual(ordinary,trial);
  assert.equal(f.start(),ordinary);
});

test('a late assessment cannot reopen pending legacy work after stop',t=>{
  const f=fixture(t);f.profile();const id=f.start();f.apply(id);
  f.submit(id,f.claim(id),[candidate,{...candidate,category:'allocation',title:'Repeated allocation per item'}]);
  const claim=()=>f.run(['perf','assessment-claim',id,'--owner','external']).trim();
  const finding=Number(claim().match(/ASSESSMENT (\d+)/)[1]);
  f.run(['stop','--scan',id]);
  f.run(['perf','assessment-submit',id,finding,'--owner','external'],assessment());
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',id)[0].status,'stopped');
  assert.equal(claim(),'NONE');
  f.run(['continue','--scan',id]);
  assert.match(claim(),/^ASSESSMENT/);
});

test('archived trial assessments stay complete through an inconclusive follow-up',t=>{
  const f=fixture(t);f.profile();const id=f.start();f.trial(id);f.apply(id);
  f.submit(id,f.claim(id),[candidate,{...candidate,category:'allocation',title:'Repeated allocation per item'}]);
  const claim=()=>Number(f.run(['perf','assessment-claim',id,'--owner','external']).match(/ASSESSMENT (\d+)/)[1]);
  const submit=finding=>f.run(['perf','assessment-submit',id,finding,'--owner','external'],assessment());
  const first=claim();submit(first);
  f.run(['advance','--scan',id,'--ids',first,'--to','review','--json'],null,{FAKE_PERF_INCONCLUSIVE:'1'});
  assert.deepEqual(JSON.parse(f.run(['perf','findings','--scan',id,'--confirmation','inconclusive','--json'])).map(r=>r.id),[first]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',id)[0].status,'active');
  submit(claim());
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',id)[0].status,'done');
});

test('queued ensemble passes lose admission when the chunk is reclaimed',async t=>{
  const f=fixture(t), x=ensembleFixture(f), id=f.start('ensemble');
  f.run(['run',id,'--discovery-only'],null,x.env);
  const chunk=f.claim(id), d=new DatabaseSync(path.join(f.env.BUGSCAN_HOME,'codescan.db'));
  t.after(()=>d.close());
  const scan=d.prepare('SELECT * FROM scans WHERE id=?').get(id);
  const items=JSON.parse(d.prepare('SELECT items_json FROM chunks WHERE id=?').get(chunk).items_json);
  const checks=[];
  let unblock;
  const gate=new Promise(resolve=>{unblock=resolve;});
  const p=P.create({db:()=>d,stateDir:()=>f.dir,specHash:()=> 'fixture',recoverSubmission:()=>null,
    scanSpec:()=>JSON.parse(d.prepare('SELECT spec_json FROM review_profiles WHERE id=?').get(scan.profile_id).spec_json),
    lsTree:()=>items,catBlob:()=>source,
    agentCall:async({ctx,submission})=>{
      const before=ctx.ownsWork?.();
      await gate;
      checks.push([before,ctx.ownsWork?.(),submission.tasks[0].owns()]);
      return {ok:false,error:'lost ownership'};
    }});
  const running=p.reviewChunk(scan,chunk,{},p.reviewContext(scan,items),items.map(it=>it.path));
  f.run(['continue','--scan',id,'--reclaim']);
  unblock();await running;
  assert.deepEqual(checks,Array(4).fill([true,false,false]));
});

test('validateCoverage normalizes check casing, defaults omitted evidence.path, and reports missing IDs/checks',()=>{
  const units=[{id:'w1',path:'src/a.js',start:1,end:2},{id:'w2',path:'src/b.js',start:1,end:1}];
  const checks=['copies','io'];
  const read=(p)=>p==='src/a.js'?['const a = 1;','const b = 2;']:['const c = 3;'];
  const reply={
    findings:{'src/a.js':[],'src/b.js':[]},
    coverage:[
      {id:'w1',checked:[' Copies ','IO'],note:'Checked w1',evidence:{line:1,end_line:1,quote:'const a = 1;'}},
      {id:'w2',checked:['copies','io'],note:'Checked w2',evidence:{path:'src/b.js',line:1,end_line:1,quote:'const c = 3;'}},
    ],
  };
  assert.deepEqual(P.validateCoverage(reply,units,checks,read,['src/a.js','src/b.js']),{'src/a.js':[],'src/b.js':[]});
  assert.deepEqual(reply.coverage[0].checked,['copies','io']);
  assert.equal(reply.coverage[0].evidence.path,'src/a.js');
  assert.throws(()=>P.validateCoverage({findings:{'src/a.js':[],'src/b.js':[]},coverage:[reply.coverage[0]]},units,checks,read,['src/a.js','src/b.js']),/missing: w2/);
  assert.throws(()=>P.validateCoverage({findings:{'src/a.js':[],'src/b.js':[]},coverage:[{...reply.coverage[0],checked:['copies']},reply.coverage[1]]},units,checks,read,['src/a.js','src/b.js']),/missing: io/);
});
