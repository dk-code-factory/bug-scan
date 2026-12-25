'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const RN = require('../bin/lib/runners');
const P = require('../bin/lib/performance');
const VIEW = require('../bin/lib/performance-findings');

const CLI = path.resolve(__dirname, '../bin/bug-scan.js');
const sourceA = 'function request(items) { return items.map(cost); }\nfunction cost(value) { return JSON.parse(JSON.stringify(value)); }\n';
const sourceB = 'function helper(v) { return v + 1; }\nfunction other(v) { return helper(v); }\n';
const candidate = {
  line: 2,
  severity: 'high',
  type: 'performance',
  category: 'serialization',
  title: 'Serialization round trip per item',
  detail: 'per request at commit A',
  evidence: 'JSON.parse(JSON.stringify(value))',
  provisional: ['skip serialization'],
};
const fake = require('./fake-runners/performance');
const defaultPlan = () => JSON.parse(fake('PERFORMANCE DISCOVERY'));
const defaultAssessment = () => P.extractAssessment(fake('PERFORMANCE ASSESSMENT'));

function fixture(t, runner = 'codex') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-perf-fix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), store = path.join(dir, 'store'), bin = path.join(dir, 'agent');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/a.js'), sourceA);
  fs.writeFileSync(path.join(repo, 'src/b.js'), sourceB);
  fs.writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${path.resolve(__dirname, 'fake-runners/fake-agent.js')}' '${runner}' "$@"\n`, { mode: 0o755 });
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    BUGSCAN_HOME: store,
    BUGSCAN_RUNNER: runner,
    BUGSCAN_DETECT: 'env',
    [`BUGSCAN_${runner.toUpperCase()}_BIN`]: bin,
    NODE_NO_WARNINGS: '1',
    CODEX_HOME: path.join(dir, 'codex'),
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
  };
  for (const k of Object.keys(env)) if (k.startsWith('CODESCAN_') || k.startsWith('FAKE_')) delete env[k];
  for (const k of ['CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED']) delete env[k];
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  commit();
  const cmd = (args, input = null, extra = {}) => RN.spawnSyncIn(
    process.execPath,
    [CLI, ...args.map(String)],
    { cwd: repo, env: { ...env, ...extra }, input: input == null ? '' : JSON.stringify(input), encoding: 'utf8', maxBuffer: 8 << 20, timeout: 30000, killSignal: 'SIGKILL' }
  );
  const run = (args, input = null, extra = {}) => {
    const r = cmd(args, input, extra);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return r.stdout;
  };
  const sql = (q, ...args) => {
    const d = new DatabaseSync(path.join(store, 'codescan.db'));
    try { d.exec('PRAGMA busy_timeout=5000'); return d.prepare(q).all(...args); } finally { d.close(); }
  };
  const exec = (q) => {
    const d = new DatabaseSync(path.join(store, 'codescan.db'));
    try { d.exec(q); } finally { d.close(); }
  };
  const profile = (name = 'perf', strategy = 'bidirectional', extra = []) =>
    run(['profile', 'register', name, '--prompt', 'performance', '--model', runner === 'claude' ? 'opus' : `${runner}:m1`, '--chunk-kb', '40', '--strategy', strategy, ...extra]);
  const start = (name = 'perf', extra = []) =>
    Number(run(['perf', 'scan', '--profile', name, '--prepare', '--hot-paths', 'all', ...extra]).match(/(?:starting|resuming) performance scan (\d+)/)[1]);
  const apply = (id, p = defaultPlan()) => run(['perf', 'discovery-submit', id], p);
  const claim = (id, owner = 'reviewer') => Number(run(['claim', id, '--inline', '--reply', '--owner', owner]).match(/^CHUNK (\d+)/m)?.[1]);
  const submit = (id, chunk, findings = [candidate], owner = 'reviewer') => run(['submit', id, chunk, '--owner', owner], { 'src/a.js': findings });
  return { dir, repo, store, env, git, commit, cmd, run, sql, exec, profile, start, apply, claim, submit };
}

test('#404: selecting all on a legacy pre-area discovery populates synthesized selected_area_ids and allows confirmed review', (t) => {
  const f = fixture(t);
  f.profile('legacy');
  // Strip areaVersion from the profile spec to simulate a frozen pre-area profile.
  const specRow = f.sql("SELECT id, spec_json FROM review_profiles WHERE name='legacy'")[0];
  const spec = JSON.parse(specRow.spec_json);
  delete spec.performance.areaVersion;
  f.exec(`UPDATE review_profiles SET spec_json='${JSON.stringify(spec).replace(/'/g, "''")}' WHERE id=${specRow.id}`);

  const legacyPlan = defaultPlan();
  delete legacyPlan.areas;
  const planFile = path.join(f.dir, 'legacy-discovery.json');
  fs.writeFileSync(planFile, JSON.stringify(legacyPlan));

  const scanId = Number(f.run(['perf', 'scan', '--profile', 'legacy', '--prepare']).match(/starting performance scan (\d+)/)[1]);
  f.run(['run', scanId, '--discovery-only'], null, { FAKE_PERF_DISCOVERY: planFile });

  // perf areas should also reflect the synthesized catalog from catalog_json.
  const areasBefore = JSON.parse(f.run(['perf', 'areas', '--scan', scanId]));
  assert.deepEqual(areasBefore.areas.map((a) => a.id), ['request']);

  // Resuming with --hot-paths all must synthesize selected_area_ids=['request'], not [].
  f.run(['resume', '--scan', scanId, '--hot-paths', 'all', '--json']);
  const savedPlan = JSON.parse(f.sql('SELECT plan_json FROM scans WHERE id=?', scanId)[0].plan_json);
  assert.deepEqual(savedPlan.selected_area_ids, ['request']);
  assert.deepEqual(savedPlan.areas.map((a) => a.id), ['request']);

  // A confirmed review using synthesized area_id 'request' must now pass SCORE.validateContext.
  const reviewFile = path.join(f.dir, 'review.json');
  fs.writeFileSync(reviewFile, JSON.stringify({
    confirmation: 'confirmed',
    rationale: 'Serialization runs on every item in request.',
    evidence: [{ path: 'src/a.js', line: 2, end_line: 2, quote: 'JSON.parse(JSON.stringify(value))' }],
    impact: 'high',
    impact_description: 'Deep clone runs per item in hot request loop.',
    context: {
      area_ids: ['request'],
      scoring_type: 'Hot',
      trigger: 'Each request calls cost() per item',
      relationship: 'directly on hot path',
    },
  }));
  const advanced = JSON.parse(f.run(['advance', '--scan', scanId, '--all-ready', '--to', 'review', '--json'], null, { FAKE_PERF_REVIEW: reviewFile }));
  assert.equal(advanced.jobs[0].status, 'completed');
  assert.equal(f.sql('SELECT confirmation FROM perf_details WHERE scan_id=?', scanId)[0].confirmation, 'confirmed');
});

test('#403: ensemble area selection ignores unselected origins on context-only and shared targets', (t) => {
  const f = fixture(t);
  f.profile('ens', 'ensemble');
  const scanId = Number(f.run(['perf', 'scan', '--profile', 'ens', '--prepare']).match(/starting performance scan (\d+)/)[1]);

  // entry-points: src/a.js selected, src/b.js context-only (selected: false).
  const epPlan = {
    targets: [
      { id: 'f1', path: 'src/a.js', function: 'request', start: 1, end: 2, hotness: 'per request', confidence: 0.9, selected: true },
      { id: 'f2', path: 'src/b.js', function: 'helper', start: 1, end: 1, hotness: 'context helper', confidence: 0.4, selected: false },
    ],
    paths: [
      {
        id: 'ep1', operation: 'handle request', frequency: 'per request', kind: 'foreground',
        nodes: ['f1', 'f2'],
        edges: [{ from: 'f1', to: 'f2', kind: 'call', evidence: { path: 'src/a.js', line: 1, end_line: 1, quote: 'items.map(cost)' } }],
      },
    ],
    areas: [{ id: 'ep-area', name: 'Entry Area', description: 'Entry path', component: 'src', paths: ['ep1'], related_paths: [] }],
    reason: 'entry-points discovery',
  };
  // cost-centers: selects BOTH src/a.js (same range) AND src/b.js (same range as context helper).
  const ccPlan = {
    targets: [
      { id: 'c1', path: 'src/a.js', function: 'request', start: 1, end: 2, hotness: 'cost in request', confidence: 0.8, selected: true },
      { id: 'c2', path: 'src/b.js', function: 'helper', start: 1, end: 1, hotness: 'cost in helper', confidence: 0.8, selected: true },
    ],
    paths: [
      {
        id: 'cc1', operation: 'costly helper', frequency: 'frequent', kind: 'foreground',
        nodes: ['c2'],
        edges: [],
      },
      {
        id: 'cc2', operation: 'costly request', frequency: 'frequent', kind: 'foreground',
        nodes: ['c1'],
        edges: [],
      },
    ],
    areas: [{ id: 'cc-area', name: 'Cost Area', description: 'Cost paths', component: 'src', paths: ['cc1', 'cc2'], related_paths: [] }],
    reason: 'cost-centers discovery',
  };
  // bidirectional: minimal valid component on src/a.js.
  const biPlan = {
    targets: [{ id: 'b1', path: 'src/a.js', function: 'request', start: 1, end: 2, hotness: 'bi', confidence: 0.7, selected: true }],
    paths: [{ id: 'bi1', operation: 'bi op', frequency: 'frequent', kind: 'foreground', nodes: ['b1'], edges: [] }],
    areas: [{ id: 'bi-area', name: 'Bi Area', description: 'Bi path', component: 'src', paths: ['bi1'], related_paths: [] }],
    reason: 'bidirectional discovery',
  };

  const merged = P.mergeDiscoveries([
    { strategy: 'entry-points', plan: epPlan },
    { strategy: 'cost-centers', plan: ccPlan },
    { strategy: 'bidirectional', plan: biPlan },
  ]);
  f.apply(scanId, merged);

  // Select ONLY entry-points:ep-area.
  f.run(['continue', '--scan', scanId, '--hot-paths', 'entry-points:ep-area']);
  const fileStates = Object.fromEntries(f.sql('SELECT path, state, reason FROM files WHERE scan_id=?', scanId).map((r) => [r.path, r]));
  assert.equal(fileStates['src/a.js'].state, 'pending');
  assert.equal(fileStates['src/b.js'].state, 'excluded');
  assert.equal(fileStates['src/b.js'].reason, 'performance: not selected');

  const selectedPlan = JSON.parse(f.sql('SELECT plan_json FROM scans WHERE id=?', scanId)[0].plan_json);
  const helperTarget = selectedPlan.targets.find((target) => target.path === 'src/b.js');
  assert.equal(helperTarget.selected, false);
  assert.ok(helperTarget.origins.every((o) => o.selected === false));

  // On src/a.js, ONLY entry-points should run, NOT cost-centers or bidirectional.
  const comps = P.STRATEGIES.map((strategy) => ({ strategy }));
  assert.deepEqual(
    P.reviewComponents(comps, selectedPlan, [{ path: 'src/a.js' }]).map((c) => c.strategy),
    ['entry-points']
  );
  assert.deepEqual(P.reviewComponents(comps, selectedPlan, [{ path: 'src/b.js' }]), []);
});

test('#405: ordinary continue and resume --prepare preserve live external assessment claims while recovering failed and stale rows', (t) => {
  const f = fixture(t);
  f.profile();
  const scanId = f.start();
  // Select both src/a.js and src/b.js so leaving src/b.js unreviewed keeps the scan active.
  const p = defaultPlan();
  p.targets.push({ id: 'f2', path: 'src/b.js', function: 'helper', start: 1, end: 1, hotness: 'frequent', confidence: 0.7, selected: true });
  p.paths.push({ id: 'p2', operation: 'helper op', frequency: 'frequent', kind: 'foreground', nodes: ['f2'], edges: [] });
  p.areas.push({ id: 'b-area', name: 'Helper', description: 'Helper path', component: 'src', paths: ['p2'], related_paths: [] });
  f.apply(scanId, p);

  // Force one chunk per file so claiming/submitting src/a.js keeps src/b.js pending and scan active.
  f.exec(`UPDATE chunks SET state='void' WHERE scan_id=${scanId}`);
  f.exec(`INSERT INTO chunks(scan_id, ord, items_json, bytes, state) VALUES(${scanId}, 1, '[{"path":"src/a.js"}]', 100, 'pending')`);
  f.exec(`INSERT INTO chunks(scan_id, ord, items_json, bytes, state) VALUES(${scanId}, 2, '[{"path":"src/b.js"}]', 100, 'pending')`);

  const chunkA = f.claim(scanId, 'reviewer-a');
  f.submit(scanId, chunkA, [
    candidate,
    { ...candidate, line: 1, category: 'allocation', title: 'Repeated allocation in request' },
    { ...candidate, line: 1, category: 'io', title: 'Stale external assessment candidate' },
  ], 'reviewer-a');

  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scanId)[0].status, 'active');

  const claim1 = f.run(['perf', 'assessment-claim', scanId, '--owner', 'ext-worker-1']);
  const liveFindingId = Number(claim1.match(/ASSESSMENT (\d+)/)[1]);
  const claim2 = f.run(['perf', 'assessment-claim', scanId, '--owner', 'ext-worker-stale']);
  const staleFindingId = Number(claim2.match(/ASSESSMENT (\d+)/)[1]);
  const failedFindingId = f.sql("SELECT finding_id FROM perf_details WHERE scan_id=? AND state='pending'", scanId)[0].finding_id;

  // Mark one failed and one stale (> 2 hours old).
  const oldTs = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  f.exec(`UPDATE perf_details SET state='failed', error='boom', owner=NULL WHERE scan_id=${scanId} AND finding_id=${failedFindingId}`);
  f.exec(`UPDATE perf_details SET updated='${oldTs}' WHERE scan_id=${scanId} AND finding_id=${staleFindingId}`);

  // Ordinary continue (no --reclaim) and resume --prepare must preserve ext-worker-1's live claim.
  f.run(['continue', '--scan', scanId]);
  const afterContinue = Object.fromEntries(f.sql('SELECT finding_id, state, owner FROM perf_details WHERE scan_id=?', scanId).map((r) => [r.finding_id, r]));
  assert.equal(afterContinue[liveFindingId].state, 'confirming');
  assert.equal(afterContinue[liveFindingId].owner, 'ext-worker-1');
  assert.equal(afterContinue[failedFindingId].state, 'pending');
  assert.equal(afterContinue[failedFindingId].owner, null);
  assert.equal(afterContinue[staleFindingId].state, 'pending');
  assert.equal(afterContinue[staleFindingId].owner, null);

  // resume --prepare (without --reclaim) must also keep ext-worker-1's live claim.
  f.run(['resume', '--scan', scanId, '--prepare', '--json']);
  const afterResumePrepare = f.sql('SELECT state, owner FROM perf_details WHERE scan_id=? AND finding_id=?', scanId, liveFindingId)[0];
  assert.equal(afterResumePrepare.state, 'confirming');
  assert.equal(afterResumePrepare.owner, 'ext-worker-1');

  // Full run / resume on an ordinary active scan to review remaining file src/b.js must also preserve live external claims.
  f.run(['run', scanId]);
  const afterRun = f.sql('SELECT state, owner FROM perf_details WHERE scan_id=? AND finding_id=?', scanId, liveFindingId)[0];
  assert.equal(afterRun.state, 'confirming');
  assert.equal(afterRun.owner, 'ext-worker-1');

  // Original worker's submission must still succeed!
  f.run(['perf', 'assessment-submit', scanId, liveFindingId, '--owner', 'ext-worker-1'], defaultAssessment());
  assert.equal(f.sql('SELECT state FROM perf_details WHERE scan_id=? AND finding_id=?', scanId, liveFindingId)[0].state, 'done');

  // Verify explicit recover(id, { keepClaimedSince: null }) forcibly reclaims a live external claim.
  const claim3 = f.run(['perf', 'assessment-claim', scanId, '--owner', 'ext-worker-2']);
  const forcedId = Number(claim3.match(/ASSESSMENT (\d+)/)[1]);
  const d = new DatabaseSync(path.join(f.store, 'codescan.db'));
  t.after(() => d.close());
  const pMod = P.create({ db: () => d, getScan: (id) => d.prepare('SELECT * FROM scans WHERE id=?').get(id) });
  pMod.recover(scanId, { keepClaimedSince: null });
  const afterForce = d.prepare('SELECT state, owner FROM perf_details WHERE scan_id=? AND finding_id=?').get(scanId, forcedId);
  assert.equal(afterForce.state, 'pending');
  assert.equal(afterForce.owner, null);
});

test('#406: benchmark continuation recovers unarchived standalone-reviewed trial assessments and completes the round', (t) => {
  const f = fixture(t);
  f.profile('base');
  const commit = f.git('rev-parse', 'HEAD');
  // Prepare round 1 without executing yet, then execute discovery + candidate review on the highest-ID trial
  // so latest === scan.id in submitAssessment (exercising findings.confirmation preservation).
  f.run(['perf', 'benchmark', 'start', '--profile', 'base', '--commit', commit, '--prepare']);
  const trials = f.sql('SELECT scan_id FROM perf_trials ORDER BY scan_id').map((r) => r.scan_id);
  const trialId = trials.at(-1);

  // Submit an exclusive candidate on the highest-ID trial, then simulate a failed combined assessment.
  f.apply(trialId);
  f.submit(trialId, f.claim(trialId), [{ ...candidate, line: 1, category: 'allocation', title: 'Exclusive trial finding for #406' }]);
  const findingId = f.sql('SELECT finding_id FROM perf_details WHERE scan_id=?', trialId)[0].finding_id;
  f.exec(`UPDATE perf_details SET state='failed', error='combined failure' WHERE scan_id=${trialId} AND finding_id=${findingId}`);

  // Advance that candidate to standalone review (rejected) — leaves perf_details.state='reviewed' with NO perf_trial_assessments row.
  f.run(['advance', '--scan', trialId, '--ids', findingId, '--to', 'review', '--json'], null, { FAKE_PERF_REJECT: '1' });
  assert.equal(f.sql('SELECT state, confirmation FROM perf_details WHERE scan_id=? AND finding_id=?', trialId, findingId)[0].state, 'reviewed');
  assert.equal(f.sql('SELECT confirmation FROM findings WHERE id=?', findingId)[0].confirmation, 'not_confirmed');
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_trial_assessments WHERE scan_id=?', trialId)[0].n, 0);

  // Continuing the benchmark must recover the unarchived reviewed trial row, complete the combined assessment, audit paths, and complete the round.
  f.run(['perf', 'benchmark', 'continue', 1]);
  const report = JSON.parse(f.run(['perf', 'benchmark', 'report', 1, '--json']));
  assert.equal(report.complete, true);
  const trialReport = report.trials.find((tr) => tr.scan === trialId);
  assert.equal(trialReport.status, 'done');
  assert.equal(trialReport.pending_assessments, 0);
  assert.ok(trialReport.path_audit);
  // Trial assessment was archived with its combined verdict without clobbering the standalone review state.
  const archived = f.sql('SELECT assessment_json FROM perf_trial_assessments WHERE scan_id=? AND finding_id=?', trialId, findingId);
  assert.equal(archived.length, 1);
  assert.equal(JSON.parse(archived[0].assessment_json).confirmation, 'confirmed');
  const detailAfter = f.sql('SELECT state, confirmation, assessment_json FROM perf_details WHERE scan_id=? AND finding_id=?', trialId, findingId)[0];
  assert.equal(detailAfter.state, 'reviewed');
  assert.equal(detailAfter.confirmation, 'rejected');
  assert.equal(detailAfter.assessment_json, null);
  assert.equal(f.sql('SELECT COUNT(*) n FROM perf_alternatives WHERE scan_id=? AND finding_id=?', trialId, findingId)[0].n, 0);
  assert.equal(f.sql('SELECT confirmation FROM findings WHERE id=?', findingId)[0].confirmation, 'not_confirmed');
  // Standalone review verdict remains consistent through findings show and perf findings.
  const view = JSON.parse(f.run(['perf', 'findings', '--scan', trialId, '--json'])).find((r) => r.id === findingId);
  assert.equal(view.confirmation, 'rejected');
  const showJson = JSON.parse(f.run(['findings', 'show', findingId, '--scan', trialId, '--json'])).results[0];
  assert.equal(showJson.confirmation, 'rejected');
  assert.equal(showJson.annotations.confirmation, 'not_confirmed');
});

test('#407: legacy assessment prompt prefers scan observation and suppresses cross-commit mutable fields', (t) => {
  const f = fixture(t);
  f.profile();
  const scan1 = f.start();
  f.apply(scan1);
  f.submit(scan1, f.claim(scan1), [{ ...candidate, detail: 'commit A detail', evidence: 'commit A evidence' }]);

  // Simulate a later scan on commit B that matches the same finding and overwrites findings.detail/evidence/commit_sha.
  fs.appendFileSync(path.join(f.repo, 'src/a.js'), '// commit B change\n');
  f.commit();
  const scan2 = f.start();
  f.apply(scan2);
  f.submit(scan2, f.claim(scan2), [{ ...candidate, detail: 'commit B detail', evidence: 'commit B evidence' }]);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 1);
  const findingId = f.sql('SELECT id FROM findings')[0].id;

  // Simulate legacy perf_details row on scan1 with NULL candidate_json.
  f.exec(`UPDATE perf_details SET candidate_json=NULL WHERE scan_id=${scan1} AND finding_id=${findingId}`);

  // Case A: finding_observations exists for scan1 -> prompt must use scan1's observed detail/evidence, NOT commit B's.
  const promptWithObs = f.run(['perf', 'assessment-claim', scan1, '--owner', 'w1']);
  const candWithObs = JSON.parse(promptWithObs.match(/^Candidate: (.+)$/m)[1]);
  assert.equal(candWithObs.detail, 'commit A detail');
  assert.equal(candWithObs.evidence, 'commit A evidence');
  assert.doesNotMatch(promptWithObs, /commit B detail/);
  assert.doesNotMatch(promptWithObs, /commit B evidence/);

  // Case B: finding_observations does NOT exist for scan1 -> cross-commit mutable fields must be null, NOT commit B's.
  f.exec(`DELETE FROM finding_observations WHERE scan_id=${scan1} AND finding_id=${findingId}`);
  f.exec(`UPDATE perf_details SET state='pending', owner=NULL WHERE scan_id=${scan1} AND finding_id=${findingId}`);
  const promptNoObs = f.run(['perf', 'assessment-claim', scan1, '--owner', 'w2']);
  const candNoObs = JSON.parse(promptNoObs.match(/^Candidate: (.+)$/m)[1]);
  assert.equal(candNoObs.detail, null);
  assert.equal(candNoObs.evidence, null);
  assert.doesNotMatch(promptNoObs, /commit B detail/);
  assert.doesNotMatch(promptNoObs, /commit B evidence/);
});

test('#386: default findings show and perf show report failed review and alternatives tasks with stage errors', (t) => {
  const f = fixture(t);
  f.profile();
  const scanId = f.start();
  f.apply(scanId);
  f.submit(scanId, f.claim(scanId));
  const findingId = f.sql('SELECT id FROM findings')[0].id;

  // 1) Fail the review stage task via a failing runner so stages.release marks it failed with error.
  const revFail = f.cmd(['advance', '--scan', scanId, '--ids', findingId, '--to', 'review', '--json'], null, { FAKE_FAIL: 'review runner timed out' });
  assert.equal(revFail.status, 0, revFail.stderr || revFail.stdout);
  assert.equal(f.sql("SELECT state, error FROM stage_tasks WHERE scan_id=? AND stage='review' ORDER BY id DESC LIMIT 1", scanId)[0].state, 'failed');

  const showRevFail = f.run(['findings', 'show', findingId, '--scan', scanId]);
  assert.match(showRevFail, /Review failed; confirmation pending/);
  assert.match(showRevFail, /Review failure:.*review runner timed out/);
  assert.doesNotMatch(showRevFail, /^Assessment pending$/m);

  const perfShowRevFail = f.run(['perf', 'show', findingId, '--scan', scanId]);
  assert.match(perfShowRevFail, /Assessment failed; confirmation pending/);
  assert.match(perfShowRevFail, /Assessment failure:.*review runner timed out/);

  // 2) Complete review as confirmed, then fail the alternatives task via a failing runner.
  f.run(['advance', '--scan', scanId, '--ids', findingId, '--to', 'review', '--rerun', '--json']);
  const altFail = f.cmd(['advance', '--scan', scanId, '--ids', findingId, '--to', 'alternatives', '--json'], null, { FAKE_FAIL: 'alternatives LOC scope invalid' });
  assert.equal(altFail.status, 0, altFail.stderr || altFail.stdout);
  assert.equal(f.sql("SELECT state, error FROM stage_tasks WHERE scan_id=? AND stage='alternatives' ORDER BY id DESC LIMIT 1", scanId)[0].state, 'failed');

  const showAltFail = f.run(['findings', 'show', findingId, '--scan', scanId]);
  assert.match(showAltFail, /Source-confirmed; alternatives assessment failed/);
  assert.match(showAltFail, /Alternatives failure:.*alternatives LOC scope invalid/);
  assert.doesNotMatch(showAltFail, /further investigation needed/);

  const perfShowAltFail = f.run(['perf', 'show', findingId, '--scan', scanId]);
  assert.match(perfShowAltFail, /Source-confirmed; alternatives assessment failed/);
  assert.match(perfShowAltFail, /Alternatives failure:.*alternatives LOC scope invalid/);
  assert.doesNotMatch(perfShowAltFail, /further investigation needed/);
});

test('#387: LOC table labels current and proposed counting bases separately when they differ', () => {
  const mkRow = (currentBasis, fixBasis) => ({
    id: 1,
    title: 'Avoid extra copy',
    path: 'src/a.js',
    line: 2,
    confirmation: 'confirmed',
    recommendation: { status: 'assessed', action: 'reuse buffer', alternative_id: 'a1' },
    score: 12.34,
    score_status: 'evaluated',
    scoring_type: 'Hot',
    areas: [{ component: 'src', name: 'Request' }],
    trigger: 'per request',
    hot_path_relationship: 'directly on hot path',
    production_loc: { current: 120, proposed: 95, changed: 30, basis: fixBasis },
    performance: { assessment: { current: { production_loc: 120, basis: currentBasis } } },
  });

  // estimated current -> counted fix
  const estToCounted = mkRow('estimated', 'counted');
  assert.match(VIEW.list([estToCounted], 'table'), /120 \(estimated\)→95 \(counted\)/);
  assert.match(VIEW.list([estToCounted], 'md'), /120 \(estimated\)→95 \(counted\)/);

  // counted current -> estimated fix
  const countedToEst = mkRow('counted', 'estimated');
  assert.match(VIEW.list([countedToEst], 'table'), /120 \(counted\)→95 \(estimated\)/);
  assert.match(VIEW.list([countedToEst], 'md'), /120 \(counted\)→95 \(estimated\)/);

  // identical basis stays concise
  const bothCounted = mkRow('counted', 'counted');
  assert.match(VIEW.list([bothCounted], 'table'), /120→95 \(counted\)/);
});

test('#409: perf paths exposes saved catalog while discovery is awaiting_selection', (t) => {
  const f = fixture(t);
  f.profile();
  const scanId = Number(f.run(['perf', 'scan', '--profile', 'perf', '--prepare']).match(/starting performance scan (\d+)/)[1]);

  // Before discovery runs, perf paths still reports no successful discovery.
  assert.match(f.run(['perf', 'paths', '--scan', scanId]), /discovery pending; no successful discovery/);

  // Submit discovery without hot-paths selection -> awaiting_selection with plan_json=NULL.
  f.apply(scanId);
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', scanId)[0].discovery_state, 'awaiting_selection');
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', scanId)[0].plan_json, null);

  const output = JSON.parse(f.run(['perf', 'paths', '--scan', scanId]));
  assert.equal(output.scan, scanId);
  assert.equal(output.discovery_state, 'awaiting_selection');
  assert.equal(output.selection_required, true);
  assert.ok(Array.isArray(output.targets) && output.targets.length > 0);
  assert.ok(Array.isArray(output.paths) && output.paths.length > 0);
  assert.ok(Array.isArray(output.areas) && output.areas.length > 0);

  // Select the first plan (populating scans.plan_json), then replace discovery with a new catalog whose area ID differs.
  f.run(['continue', '--scan', scanId, '--hot-paths', 'request']);
  assert.ok(f.sql('SELECT plan_json FROM scans WHERE id=?', scanId)[0].plan_json);
  const replaced = {
    targets: [{ id: 'b1', path: 'src/b.js', function: 'helper', start: 1, end: 1, hotness: 'frequent', confidence: 0.8, selected: true }],
    paths: [{ id: 'helper_path', operation: 'run helper', frequency: 'frequent', kind: 'foreground', nodes: ['b1'], edges: [] }],
    areas: [{ id: 'helper_area', name: 'Helper Area', description: 'Replaced catalog area', component: 'src', paths: ['helper_path'], related_paths: [] }],
    reason: 'replaced discovery plan',
  };
  f.apply(scanId, replaced);
  assert.equal(f.sql('SELECT discovery_state FROM perf_scans WHERE scan_id=?', scanId)[0].discovery_state, 'awaiting_selection');

  const replacedOutput = JSON.parse(f.run(['perf', 'paths', '--scan', scanId]));
  assert.equal(replacedOutput.discovery_state, 'awaiting_selection');
  assert.equal(replacedOutput.selection_required, true);
  assert.deepEqual(replacedOutput.areas.map((a) => a.id), ['helper_area']);
  assert.deepEqual(replacedOutput.paths.map((p) => p.id), ['helper_path']);
});

test('#408: failed OpenCode mirror during assessment-claim releases the confirming claim', (t) => {
  const f = fixture(t, 'opencode');
  f.profile();
  const scanId = f.start();
  f.apply(scanId);
  f.submit(scanId, f.claim(scanId));
  // Remove the already-built mirror so assessment-claim must rebuild it.
  fs.rmSync(path.join(f.store, 'perf-sources'), { recursive: true, force: true });

  const sha = f.git('rev-parse', 'HEAD:src/b.js');
  const preload = path.join(f.dir, 'missing-blob.cjs');
  fs.writeFileSync(
    preload,
    `const cp=require('node:child_process'), spawn=cp.spawnSync;
     cp.spawnSync=(command,args,...rest)=>command==='git' && args[0]==='cat-file' && args[2]==='${sha}'
       ? {status:1} : spawn(command,args,...rest);`
  );

  const failed = f.cmd(['perf', 'assessment-claim', scanId, '--owner', 'first'], null, { NODE_OPTIONS: '--require=' + preload });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, new RegExp('cannot read pinned Git blob ' + sha));

  // Claim must be released back to pending with owner=NULL.
  const row = f.sql('SELECT state, owner FROM perf_details WHERE scan_id=?', scanId)[0];
  assert.equal(row.state, 'pending');
  assert.equal(row.owner, null);

  // Subsequent claim succeeds once the blob is readable.
  const retry = f.run(['perf', 'assessment-claim', scanId, '--owner', 'retry']);
  assert.match(retry, /^ASSESSMENT \d+/);
  assert.match(retry, /Pinned-source mirror:/);
});

test('#470: review cost approval rejection in execute does not prematurely set candidate_started', (t) => {
  const f = fixture(t);
  f.profile();
  const p = defaultPlan();
  p.targets.push({ id: 'f2', path: 'src/b.js', function: 'helper', start: 1, end: 1, hotness: 'daily', confidence: 0.6, selected: true });
  p.paths.push({ id: 'p2', operation: 'helper op', frequency: 'daily', kind: 'background', nodes: ['f2'], edges: [] });
  p.areas.push({ id: 'bg', name: 'Helper', description: 'Background helper', component: 'src', paths: ['p2'], related_paths: [] });
  const planFile = path.join(f.dir, 'two-areas.json');
  fs.writeFileSync(planFile, JSON.stringify(p));

  const scanId = f.start('perf', ['--threshold-usd', '0']);
  // Approve discovery and run discovery-only.
  let r = f.cmd(['run', scanId], null, { FAKE_PERF_DISCOVERY: planFile });
  assert.equal(r.status, 2, r.stderr);
  f.run(['cost', 'approve', `scan-${scanId}`, 'discovery']);
  f.run(['run', scanId, '--discovery-only'], null, { FAKE_PERF_DISCOVERY: planFile });

  // Running review without approval fails with exit code 2 (COST_APPROVAL).
  r = f.cmd(['run', scanId], null, { FAKE_PERF_DISCOVERY: planFile });
  assert.equal(r.status, 2, r.stderr);

  // candidate_started must remain 0 so the user can narrow --hot-paths before approving review.
  assert.equal(f.sql('SELECT candidate_started FROM perf_scans WHERE scan_id=?', scanId)[0].candidate_started, 0);
  const narrowed = f.cmd(['continue', '--scan', scanId, '--hot-paths', 'request']);
  assert.equal(narrowed.status, 0, narrowed.stderr || narrowed.stdout);
  assert.deepEqual(JSON.parse(f.sql('SELECT selected_json FROM perf_scans WHERE scan_id=?', scanId)[0].selected_json), ['request']);
});
