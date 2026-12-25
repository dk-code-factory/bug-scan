'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const RN = require('../bin/lib/runners');
const D = require('../bin/lib/diagnostics');
const STAGES = require('../bin/lib/stages');
const CLI = path.resolve(__dirname, '../bin/bug-scan.js');
const fake = require('./fake-runners/performance');

const source = 'function request(items) { return items.map(cost); }\nfunction cost(value) { return JSON.parse(JSON.stringify(value)); }\n';
const fixtureWording = {
  severity_justification: 'Limited to isolated invalid input.',
  revised_title: 'Copy skips a value',
  revised_detail: 'Copying an unsupported input omits that value.',
};
const candidate = { line: 2, severity: 'high', type: 'performance', category: 'serialization', title: 'Serialization round trip per item', detail: 'per request', provisional: ['skip serialization'] };
const plan = () => JSON.parse(fake('PERFORMANCE DISCOVERY'));
const affirm = (reply) => reply.checklist.map((question) => ({ question, answer: 'yes', explanation: 'Verified against fixture source.' }));
const triageVerdict = (overrides = {}) => ({
  verdict: 'real',
  severity: 'low',
  ...fixtureWording,
  type: 'logic',
  fix_loc: 2,
  note: 'verified in pinned source',
  evidence: [{ path: 'src/a.js', line: 2, quote: 'JSON.parse(JSON.stringify(value))' }],
  issue_search: {},
  issues: [],
  ...overrides,
});

async function waitFor(predicate, message, ms = 10000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function fixture(t, runner = 'codex') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-fix-stages-api-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), store = path.join(dir, 'store'), bin = path.join(dir, 'agent');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/a.js'), source);
  fs.writeFileSync(path.join(repo, 'src/b.js'), 'function background() { return 1; }\n');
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
    assert.equal(r.status, 0, r.error || r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  commit();
  const cmd = (args, input, extra = {}) => RN.spawnSyncIn(
    process.execPath,
    [CLI, ...args.map(String), ...((args[0] === 'scan' && args.includes('perf') || args[0] === 'perf' && args[1] === 'scan') && !args.includes('--hot-paths') ? ['--hot-paths', 'all'] : [])],
    { cwd: repo, env: { ...env, ...extra }, input: input == null ? '' : JSON.stringify(input), encoding: 'utf8', maxBuffer: 8 << 20 },
  );
  const run = (args, input, extra) => {
    const r = cmd(args, input, extra);
    assert.equal(r.status, 0, r.error || r.stderr || r.stdout);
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
  const apply = (id, p = plan()) => run(['perf', 'discovery-submit', id], p);
  const claim = (id, owner = 'reviewer') => Number(run(['claim', id, '--inline', '--reply', '--owner', owner]).match(/^CHUNK (\d+)/m)?.[1]);
  return { dir, repo, store, env, run, cmd, sql, exec, git, commit, apply, claim };
}

const api = (f, args, input, env) => JSON.parse(f.run([...args, '--json'], input, env));

function candidateReports(type) {
  return ['Serialization round trip per item', 'Repeated work while copying the request', 'Buffer ownership validation is missing']
    .map((title, i) => ({ ...candidate, title, category: `separate-${i}`, type: type === 'perf' ? 'performance' : 'logic' }));
}

function candidates(t, type = 'perf', runner = 'codex') {
  const f = fixture(t, runner);
  f.run(['profile', 'register', 'chosen', '--type', type, '--stage', 'scan', '--prompt', type === 'perf' ? 'performance' : 'default', '--model', runner === 'claude' ? 'opus' : `${runner}:m1`, '--no-plan']);
  const id = api(f, ['scan', '--type', type, '--profile', 'chosen', '--prepare']).scanId;
  if (type === 'perf') f.apply(id);
  const c = f.claim(id);
  const rows = candidateReports(type);
  f.run(['submit', id, c, '--owner', 'reviewer'], type === 'perf' ? { 'src/a.js': rows } : { 'src/a.js': rows, 'src/b.js': [] });
  const ids = f.sql('SELECT finding_id FROM seen WHERE scan_id=? ORDER BY finding_id', id).map((r) => r.finding_id);
  assert.equal(ids.length, 3);
  return { f, id, ids };
}

function finishTriage(f, scan, findingId, result = triageVerdict()) {
  const job = api(f, ['advance', '--scan', scan, '--ids', findingId, '--prepare']).jobs[0];
  const task = api(f, ['job', 'claim', job.jobId, '--owner', 'reviewer']).task;
  const args = ['job', 'submit', job.jobId, task.taskId, '--owner', 'reviewer'];
  const reply = api(f, args, result).result;
  if (reply.status === 'reassessment_required') api(f, args, { ...result, reassessment: affirm(reply) });
  return job;
}

// Finding #463: Canonical scan creation, restart, and repeat reject numeric labels
test('#463 canonical scan, restart, and repeat reject numeric labels', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'bugs', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);

  for (const label of ['1', '12', ' 42 ', 'foo,12']) {
    const r = f.cmd(['scan', '--type', 'bugs', '--profile', 'bugs', '--prepare', '--label', label, '--json']);
    assert.notEqual(r.status, 0);
    assert.equal(JSON.parse(r.stdout).error.code, 'invalid_label');
    const dry = f.cmd(['scan', '--type', 'bugs', '--profile', 'bugs', '--dry-run', '--label', label, '--json']);
    assert.notEqual(dry.status, 0);
    assert.equal(JSON.parse(dry.stdout).error.code, 'invalid_label');
  }
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, 0);

  const first = api(f, ['scan', '--type', 'bugs', '--profile', 'bugs', '--prepare', '--label', 'release-1']);
  assert.equal(api(f, ['status', '--scan', 'release-1']).scanId, first.scanId);

  const badRestart = f.cmd(['restart', '--scan', first.scanId, '--prepare', '--label', String(first.scanId), '--json']);
  assert.notEqual(badRestart.status, 0);
  assert.equal(JSON.parse(badRestart.stdout).error.code, 'invalid_label');
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, 1);

  // Finish scan so repeat can run, then verify repeat also rejects numeric labels
  const chunk = f.claim(first.scanId);
  f.run(['submit', first.scanId, chunk, '--owner', 'reviewer'], { 'src/a.js': [], 'src/b.js': [] });
  const badRepeat = f.cmd(['repeat', '--scan', first.scanId, '--prepare', '--label', '99', '--json']);
  assert.notEqual(badRepeat.status, 0);
  assert.equal(JSON.parse(badRepeat.stdout).error.code, 'invalid_label');
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, 1);
});

// Finding #464: Detached scan resume continues past a job awaiting approval to launch independent jobs
test('#464 detached scan resume launches independent jobs past a job awaiting approval and surfaces pending approvals', async (t) => {
  const { f, id, ids } = candidates(t, 'bugs');
  const blocked = api(f, ['advance', '--scan', id, '--ids', ids[0], '--prepare', '--approval-threshold-usd', '0']).jobs[0];
  const allowed = api(f, ['advance', '--scan', id, '--ids', ids[1], '--prepare', '--approval-threshold-usd', 'off']).jobs[0];
  assert.ok(Number(blocked.jobId.slice(4)) < Number(allowed.jobId.slice(4)));

  const resumed = api(f, ['resume', '--scan', id, '--detach']);
  await waitFor(
    () => f.sql('SELECT status FROM stage_jobs WHERE id=?', Number(allowed.jobId.slice(4)))[0].status === 'completed',
    'independent job did not complete after detached scan resume',
  );
  // Ensure detached child exits cleanly before temp dir cleanup
  await waitFor(
    () => f.sql('SELECT runner_task FROM stage_jobs WHERE id=?', Number(allowed.jobId.slice(4)))[0].runner_task === null,
    'detached child did not clear runner_task',
  );

  const blockedRow = resumed.jobs.find((j) => j.jobId === blocked.jobId);
  assert.equal(blockedRow.status, 'awaiting_approval');
  assert.ok(
    resumed.nextActions.some((a) => a.command === 'cost' && a.args[0] === 'approve' && a.args[1] === blocked.jobId),
    'top-level nextActions must surface pending job approval',
  );

  // If ALL remaining jobs require approval under --detach, return approval_required with every blocked job's approval action
  const alsoBlocked = api(f, ['advance', '--scan', id, '--ids', ids[2], '--prepare', '--approval-threshold-usd', '0']).jobs[0];
  const allBlocked = f.cmd(['resume', '--scan', id, '--detach', '--json']);
  assert.equal(allBlocked.status, 2);
  const body = JSON.parse(allBlocked.stdout);
  assert.equal(body.error.code, 'approval_required');
  const approveTargets = body.nextActions.filter((a) => a.command === 'cost' && a.args[0] === 'approve').map((a) => a.args[1]);
  assert.deepEqual(approveTargets, [blocked.jobId, alsoBlocked.jobId]);
});

// Finding #440: Performance-only filters cannot select bug findings
test('#440 bug scan rejects --component, --area, and --scoring-type filters', (t) => {
  const { f, id } = candidates(t, 'bugs');
  for (const flag of [['--component', 'driver'], ['--area', 'request'], ['--scoring-type', 'Hot'], ['--component', '']]) {
    const adv = f.cmd(['advance', '--scan', id, ...flag, '--prepare', '--json']);
    assert.notEqual(adv.status, 0);
    assert.equal(JSON.parse(adv.stdout).error.code, 'invalid_filter');

    const list = f.cmd(['findings', 'list', '--scan', id, ...flag, '--json']);
    assert.notEqual(list.status, 0);
    assert.equal(JSON.parse(list.stdout).error.code, 'invalid_filter');
  }
  assert.equal(f.sql('SELECT COUNT(*) n FROM stage_jobs')[0].n, 0);
});

// Finding #441: Ready performance stage does not bind a superseded completed review from another config
test('#441 ready performance review after failed custom rerun creates a fresh task instead of binding superseded default review', (t) => {
  const { f, id, ids: [finding] } = candidates(t, 'perf');
  // 1. Complete default review (confirmed)
  const initial = api(f, ['advance', '--scan', id, '--ids', finding, '--to', 'review']).jobs[0];
  assert.equal(initial.status, 'completed');
  const initialReviewId = initial.results[0].taskId;

  // 2. Register custom review profile and fail a rerun with it
  f.run(['profile', 'register', 'custom-review', '--type', 'perf', '--stage', 'review', '--prompt', 'performance', '--model', 'codex:m2']);
  const failedRerun = api(f, ['advance', '--scan', id, '--ids', finding, '--to', 'review', '--rerun', '--profile', 'custom-review'], null, { FAKE_FAIL: 'simulated review failure' }).jobs[0];
  assert.equal(failedRerun.status, 'failed');
  const failedReviewId = failedRerun.results[0].taskId;
  assert.ok(failedReviewId > initialReviewId);

  // Finding is ready for review
  assert.equal(api(f, ['findings', 'show', finding, '--scan', id]).results[0].stages.next, 'review');

  // Dry-run with default config must include review (and alternatives with --to end)
  const preview = api(f, ['advance', '--scan', id, '--ids', finding, '--to', 'end', '--dry-run']);
  assert.deepEqual(preview.selection[0].remaining, ['review', 'alternatives']);
  assert.deepEqual(preview.estimates.map((e) => [e.stage, e.units]), [['review', 1], ['alternatives', 1]]);

  // Ordinary advance with scan defaults must create a NEW review task, NOT bind initialReviewId
  const recovered = api(f, ['advance', '--scan', id, '--ids', finding, '--to', 'end']).jobs[0];
  assert.equal(recovered.status, 'completed');
  const newReview = recovered.results.find((r) => r.stage === 'review');
  const newAlts = recovered.results.find((r) => r.stage === 'alternatives');
  assert.ok(newReview.taskId > failedReviewId, 'must create a fresh review task newer than the failed rerun');
  assert.equal(newAlts.parentTaskId, newReview.taskId, 'alternatives must attach to the new current review');

  const shown = api(f, ['findings', 'show', finding, '--scan', id]).results[0];
  assert.equal(shown.stages.next, null);
  assert.equal(shown.stages.review.taskId, newReview.taskId);
  assert.equal(shown.stages.alternatives.taskId, newAlts.taskId);
});

// Finding #442: Rejected resume cannot mutate spending limits or approval thresholds of an active job
test('#442 rejected resume preserves budget and approval threshold overrides on active jobs', (t) => {
  const { f, id, ids: [finding] } = candidates(t, 'bugs');
  const job = api(f, ['advance', '--scan', id, '--ids', finding, '--prepare', '--max-usd', '1.5', '--approval-threshold-usd', '10']).jobs[0];
  const jobNum = Number(job.jobId.slice(4));

  // Simulate a live runner owning the job (current process PID + hashed identity)
  const idHash = crypto.createHash('sha1').update(RN.processIdentity(process.pid)).digest('hex').slice(0, 20);
  const liveRunner = `pid:${process.pid}:${idHash}`;
  f.exec(`UPDATE stage_jobs SET status='running', runner_task='${liveRunner}' WHERE id=${jobNum}`);

  for (const extra of [[], ['--detach'], ['--prepare']]) {
    const denied = f.cmd(['resume', '--job', job.jobId, ...extra, '--max-usd', 'off', '--approval-threshold-usd', 'off', '--json']);
    assert.notEqual(denied.status, 0);
    assert.equal(JSON.parse(denied.stdout).error.code, 'already_running');
    assert.equal(f.sql('SELECT COUNT(*) n FROM stage_budget_overrides WHERE job_id=?', jobNum)[0].n, 0);
    assert.equal(JSON.parse(f.sql('SELECT value FROM config WHERE key=?', `cost_threshold:${job.jobId}`)[0].value), 10);
  }

  // Also verify native claim rejection does not mutate overrides
  f.exec(`UPDATE stage_jobs SET status='prepared', runner_task=NULL WHERE id=${jobNum}`);
  api(f, ['job', 'claim', job.jobId, '--owner', 'native-worker']);
  for (const extra of [[], ['--detach'], ['--prepare']]) {
    const denied = f.cmd(['resume', '--job', job.jobId, ...extra, '--max-usd', '99', '--approval-threshold-usd', 'off', '--json']);
    assert.notEqual(denied.status, 0);
    assert.equal(JSON.parse(denied.stdout).error.code, 'already_running');
    assert.equal(f.sql('SELECT COUNT(*) n FROM stage_budget_overrides WHERE job_id=?', jobNum)[0].n, 0);
    assert.equal(JSON.parse(f.sql('SELECT value FROM config WHERE key=?', `cost_threshold:${job.jobId}`)[0].value), 10);
  }

  // Invalid config fails cleanly without touching DB
  const badCfg = f.cmd(['resume', '--job', job.jobId, '--max-usd', '-1', '--json']);
  assert.notEqual(badCfg.status, 0);
  assert.equal(JSON.parse(badCfg.stdout).error.code, 'invalid_configuration');
});

// Finding #465: Bug findings requested as --format table --out FILE write table rows, not JSON
test('#465 bug findings --format table --out writes tabular output while bare --out writes JSON', (t) => {
  const { f, id } = candidates(t, 'bugs');
  const stdoutTable = f.run(['findings', 'list', '--scan', id, '--format', 'table']);
  const tableFile = path.join(f.dir, 'bugs.tsv');
  f.run(['findings', 'list', '--scan', id, '--format', 'table', '--out', tableFile]);
  assert.equal(fs.readFileSync(tableFile, 'utf8'), stdoutTable);
  assert.throws(() => JSON.parse(fs.readFileSync(tableFile, 'utf8')), 'table output must not be JSON');

  const jsonFile = path.join(f.dir, 'bugs.json');
  f.run(['findings', 'list', '--scan', id, '--out', jsonFile]);
  const parsed = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  assert.equal(parsed.scanId, id);
  assert.equal(parsed.count, 3);
});

// Finding #434: Multiple matching report markers can be reconciled by explicit reviewed selection
test('#434 diagnostics resolve allows linking a reviewed match when multiple issues carry the same marker', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  D.migrate(db);
  const created = [];
  let markerStr = null;
  const issue1 = () => ({ url: 'https://github.com/dk-code-factory/bug-scan/issues/201', state: 'OPEN', title: 'Store A report', body: `Report A\n\n<!-- ${markerStr} -->`, kind: 'issue' });
  const issue2 = () => ({ url: 'https://github.com/dk-code-factory/bug-scan/issues/202', state: 'CLOSED', title: 'Store B report', body: `Report B\n\n<!-- ${markerStr} -->`, kind: 'issue' });
  const provider = {
    search: async ({ marker }) => { markerStr = marker; return [issue1(), issue2()]; },
    create: async (draft) => { created.push(draft); return issue1(); },
    get: async (u) => [issue1(), issue2()].find((x) => x.url === u),
    pull: async () => ({ url: 'https://github.com/dk-code-factory/bug-scan/pull/205', mergedAt: '2026-12-01', mergeCommit: 'abc' }),
    releases: async () => [{ tag: 'v2.7.4', url: 'https://github.com/dk-code-factory/bug-scan/releases/tag/v2.7.4', publishedAt: '2026-12-02T00:00:00Z', draft: false, prerelease: false }],
    contains: async () => true,
  };
  const service = D.create({ db: () => db, installedVersion: '2.7.3', provider });
  const id = service.record({ key: 'dup-marker-1', phase: 'triage', code: 'internal_error', message: 'duplicate marker crash' });
  service.assess(id, {
    classification: 'plugin_defect',
    rationale: 'Reproduced across two independent stores.',
    cause: 'multi-store-same-cause',
    sanitized: true,
    report: { title: 'Duplicate cause', body: 'Two independent stores filed the same marker.' },
  });

  // First resolve without selection returns needs_assessment WITH searchId and exact candidates
  const needs = await service.resolve(id);
  assert.equal(needs.status, 'needs_assessment');
  assert.ok(needs.searchId, 'needs_assessment must return searchId for reconciliation');
  assert.equal(needs.candidates.length, 2);

  // Attempting match: 'none' must NOT create a third duplicate issue
  const refusedNew = await service.resolve(id, { searchId: needs.searchId, match: 'none', authorized: true, rationale: 'Try creating another' });
  assert.equal(refusedNew.status, 'needs_assessment');
  assert.equal(created.length, 0);

  // Unknown URL must fail
  await assert.rejects(
    service.resolve(id, { searchId: needs.searchId, match: 'https://github.com/dk-code-factory/bug-scan/issues/999', rationale: 'Bad URL' }),
    /not in the current search results/,
  );

  // Selecting issue2 with the current searchId and rationale links it and checks release status
  const resolved = await service.resolve(id, {
    searchId: needs.searchId,
    match: 'https://github.com/dk-code-factory/bug-scan/issues/202',
    fix: 205,
    rationale: 'Issue 202 already has the merged fix PR 205.',
  });
  assert.equal(resolved.status, 'fixed_in_release');
  assert.equal(resolved.issue, 'https://github.com/dk-code-factory/bug-scan/issues/202');
  assert.equal(resolved.fixedVersion, '2.7.4');
  assert.equal(created.length, 0);
  assert.equal(service.list()[0].issue.url, 'https://github.com/dk-code-factory/bug-scan/issues/202');
});

// Finding #439: Sorting by triage uses scan verdict rather than manual annotation
test('#439 sorting by triage orders by scan verdict while preserving manual annotations', (t) => {
  const { f, id, ids: [first, second] } = candidates(t, 'bugs');
  finishTriage(f, id, first, triageVerdict());
  // Manually mark the triaged finding wontfix; scan verdict remains confirmed
  api(f, ['findings', 'update', first, '--triage', 'wontfix']);

  const listed = api(f, ['findings', 'list', '--scan', id, '--sort', 'triage', '--limit', '1']).results;
  assert.equal(listed[0].id, first, 'confirmed verdict must sort ahead of open despite manual wontfix annotation');
  assert.equal(listed[0].triage, 'confirmed');
  assert.equal(listed[0].annotations.triage, 'wontfix');

  // Verify descending order puts open ahead of confirmed
  const desc = api(f, ['findings', 'list', '--scan', id, '--sort', 'triage:desc', '--limit', '1']).results;
  assert.notEqual(desc[0].id, first);
  assert.equal(desc[0].triage, 'open');

  // Limited advance selection must follow the same verdict-based sort order
  const preview = api(f, ['advance', '--scan', id, '--severity', 'low+', '--sort', 'triage', '--limit', '1', '--dry-run']);
  assert.equal(preview.selection[0].findingId, first);
  assert.ok(second > first);
});

// Finding #469: resolve() does not persist an unvalidated fix_ref before checking the PR
test('#469 diagnostics resolve does not overwrite valid fix_ref or pull fallback with unvalidated fix', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  D.migrate(db);
  const existing = { url: 'https://github.com/dk-code-factory/bug-scan/issues/301', state: 'CLOSED', title: 'Bug', body: 'Details', kind: 'issue' };
  const prUrl = 'https://github.com/dk-code-factory/bug-scan/pull/302';
  const provider = {
    search: async () => [existing],
    get: async () => existing,
    pull: async (ref) => {
      if (String(ref) === '302' || ref === prUrl) return { url: prUrl, mergedAt: '2026-12-01', mergeCommit: 'abc' };
      throw Error('fix must be a pull request in dk-code-factory/bug-scan');
    },
    releases: async () => [{ tag: 'v2.7.4', url: 'https://github.com/dk-code-factory/bug-scan/releases/tag/v2.7.4', publishedAt: '2026-12-02T00:00:00Z', draft: false, prerelease: false }],
    contains: async () => true,
  };
  const service = D.create({ db: () => db, installedVersion: '2.7.3', provider });
  const id = service.record({ key: 'fix-ref-1', phase: 'triage', code: 'internal_error', message: 'bad fix ref test' });
  service.assess(id, {
    classification: 'plugin_defect',
    rationale: 'Confirmed defect.',
    cause: 'fix-ref-validation-test',
    sanitized: true,
    report: { title: 'Fix ref test', body: 'Test body' },
  });
  const searched = await service.search(id);
  const ok = await service.resolve(id, { searchId: searched.searchId, match: existing.url, fix: 302, rationale: 'Matches issue 301' });
  assert.equal(ok.status, 'fixed_in_release');
  assert.equal(db.prepare('SELECT fix_ref FROM diagnostic_reports').get().fix_ref, '302');

  // Supplying an invalid fix returns release_status_unknown and preserves the previous valid fix_ref
  const bad = await service.resolve(id, { fix: 'https://github.com/other/repo/pull/9' });
  assert.equal(bad.status, 'release_status_unknown');
  assert.equal(db.prepare('SELECT fix_ref FROM diagnostic_reports').get().fix_ref, '302');

  // Subsequent resolve without --fix recovers fixed_in_release using preserved fix_ref
  const recovered = await service.resolve(id);
  assert.equal(recovered.status, 'fixed_in_release');

  // Also test pull-request issue fallback when fix_ref is null
  const prIssue = { url: prUrl, state: 'CLOSED', title: 'Fix PR', body: 'PR body', kind: 'pull' };
  const db2 = new DatabaseSync(':memory:');
  t.after(() => db2.close());
  D.migrate(db2);
  const service2 = D.create({ db: () => db2, installedVersion: '2.7.3', provider: { ...provider, search: async () => [prIssue], get: async () => prIssue } });
  const id2 = service2.record({ key: 'fix-ref-2', phase: 'triage', code: 'internal_error', message: 'pr fallback test' });
  service2.assess(id2, {
    classification: 'plugin_defect',
    rationale: 'Confirmed defect.',
    cause: 'fix-ref-pr-fallback',
    sanitized: true,
    report: { title: 'PR fallback', body: 'Test body' },
  });
  const s2 = await service2.search(id2);
  const bad2 = await service2.resolve(id2, { searchId: s2.searchId, match: prIssue.url, fix: 'not-a-pr', rationale: 'Linked PR' });
  assert.equal(bad2.status, 'release_status_unknown');
  assert.equal(db2.prepare('SELECT fix_ref FROM diagnostic_reports').get().fix_ref, null);
  assert.equal((await service2.resolve(id2)).status, 'fixed_in_release');
});

// Finding #450: Dry-run cost estimate includes failed performance review and alternatives tasks
test('#450 dry-run and cost estimate include failed performance review and alternatives tasks', (t) => {
  const { f, id, ids: [finding] } = candidates(t, 'perf');

  // Fail review with default config
  const failedReview = api(f, ['advance', '--scan', id, '--ids', finding, '--to', 'review'], null, { FAKE_FAIL: 'simulated review failure' }).jobs[0];
  assert.equal(failedReview.status, 'failed');

  const preview = api(f, ['advance', '--scan', id, '--ids', finding, '--to', 'end', '--dry-run']);
  assert.deepEqual(preview.selection[0].remaining, ['review', 'alternatives']);
  assert.deepEqual(preview.estimates.map((e) => [e.stage, e.units]), [['review', 1], ['alternatives', 1]]);

  const est = api(f, ['cost', 'estimate', '--scan', id, '--ids', finding]);
  assert.deepEqual(est.estimates.map((e) => [e.stage, e.units]), [['review', 1], ['alternatives', 1]]);

  // Now complete review, fail alternatives, and check dry-run still includes alternatives
  assert.equal(api(f, ['resume', '--job', failedReview.jobId]).jobs[0].status, 'completed');
  const failedAlt = api(f, ['advance', '--scan', id, '--ids', finding, '--to', 'alternatives'], null, { FAKE_FAIL: 'simulated alternatives failure' }).jobs[0];
  assert.equal(failedAlt.status, 'failed');

  const altPreview = api(f, ['advance', '--scan', id, '--ids', finding, '--to', 'end', '--dry-run']);
  assert.deepEqual(altPreview.selection[0].remaining, ['alternatives']);
  assert.deepEqual(altPreview.estimates.map((e) => [e.stage, e.units]), [['alternatives', 1]]);
});

// Finding #448: Triage validate() throws coded invalid_result on non-string note or nullish issue entry
test('#448 triage validate throws coded invalid_result for non-string note and nullish issue entries without rolling back valid siblings', (t) => {
  const { f, id, ids } = candidates(t, 'bugs');
  const job = api(f, ['advance', '--scan', id, '--ids', ids.slice(0, 2).join(','), '--group-size', '2', '--prepare']).jobs[0];
  const claimed = api(f, ['job', 'claim', job.jobId, '--owner', 'worker-1', '--group']).task;
  assert.equal(claimed.tasks.length, 2);

  // Single-task submit checks for non-string note values and nullish/non-object issue entries
  for (const badPayload of [
    triageVerdict({ note: 123 }),
    triageVerdict({ note: 0 }),
    triageVerdict({ note: false }),
    triageVerdict({ note: {} }),
    triageVerdict({ note: [] }),
    triageVerdict({ issues: [null] }),
    triageVerdict({ issues: [123] }),
    triageVerdict({ issues: [[]] }),
  ]) {
    const res = f.cmd(['job', 'submit', job.jobId, claimed.tasks[0].taskId, '--owner', 'worker-1', '--json'], badPayload);
    assert.notEqual(res.status, 0);
    assert.equal(JSON.parse(res.stdout).error.code, 'invalid_result');
  }

  // Group submit with 1 valid sibling and 1 malformed sibling (non-string note):
  // valid sibling must commit as completed while malformed sibling is marked failed (no rollback!)
  const groupRes = api(f, ['job', 'submit', job.jobId, 'group', '--owner', 'worker-1'], [
    { taskId: claimed.tasks[0].taskId, result: triageVerdict() },
    { taskId: claimed.tasks[1].taskId, result: triageVerdict({ note: 123 }) },
  ]).result;
  assert.equal(groupRes[0].status, 'completed');
  assert.equal(groupRes[1].status, 'failed');
  assert.match(groupRes[1].error, /invalid_result/);

  // Same isolation for nullish issue entry in group submit
  const job2 = api(f, ['advance', '--scan', id, '--ids', `${ids[1]},${ids[2]}`, '--group-size', '2', '--prepare', '--rerun']).jobs[0];
  const claimed2 = api(f, ['job', 'claim', job2.jobId, '--owner', 'worker-2', '--group']).task;
  const groupRes2 = api(f, ['job', 'submit', job2.jobId, 'group', '--owner', 'worker-2'], [
    { taskId: claimed2.tasks[0].taskId, result: triageVerdict() },
    { taskId: claimed2.tasks[1].taskId, result: triageVerdict({ issues: [null] }) },
  ]).result;
  assert.equal(groupRes2[0].status, 'completed');
  assert.equal(groupRes2[1].status, 'failed');
  assert.match(groupRes2[1].error, /invalid_result/);
});

// Finding #447: claimGroup releases already-claimed triage tasks if a subsequent claim throws
test('#447 claimGroup releases already-claimed triage tasks when a subsequent claim throws', (t) => {
  const { f, id, ids } = candidates(t, 'bugs');
  const job = api(f, ['advance', '--scan', id, '--ids', ids.join(','), '--group-size', '3', '--prepare']).jobs[0];
  const jobNum = Number(job.jobId.slice(4));

  const d = new DatabaseSync(path.join(f.store, 'codescan.db'));
  t.after(() => d.close());
  let txDepth = 0;
  const tx = (fn) => {
    if (txDepth) { txDepth++; try { return fn(d); } finally { txDepth--; } }
    d.exec('BEGIN IMMEDIATE');
    txDepth = 1;
    try { const r = fn(d); txDepth = 0; d.exec('COMMIT'); return r; }
    catch (e) { txDepth = 0; try { d.exec('ROLLBACK'); } catch {} throw e; }
  };
  // Force budget_exhausted on the 2nd claim inside claimGroup by lowering budget after task 0 is admitted
  let calls = 0;
  const stages = STAGES.create({
    db: () => d,
    tx,
    now: () => new Date().toISOString(),
    costConfig: () => ({ thresholdUsd: null, source: 'off' }),
    forecast: (e) => ({ ...e, usd: 0.01, range: [0.01, 0.01], usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 }, basis: 'test' }),
    notice: () => {},
    submissions: { inspect: () => [], revoke: () => {} },
    nativeRows: () => {
      calls++;
      // After first task claim commits, simulate spend crossing budget cap before 2nd claim
      if (calls >= 2) {
        d.prepare('INSERT OR REPLACE INTO stage_budget_overrides VALUES(?,?,?)').run(jobNum, 0.5, new Date().toISOString());
        return [{ usd: 1.0, input_tokens: 10, output_tokens: 10, started: new Date().toISOString(), ended: new Date().toISOString() }];
      }
      return [];
    },
  });

  assert.throws(() => stages.claimGroup(job.jobId, 'owner-leak-test'), (e) => e.code === 'budget_exhausted');
  const running = d.prepare("SELECT * FROM stage_tasks WHERE job_id=? AND state='running'").all(jobNum);
  assert.equal(running.length, 0, 'all already-claimed tasks must be released back to queued');
  const queued = d.prepare("SELECT * FROM stage_tasks WHERE job_id=? AND state='queued' AND owner IS NULL").all(jobNum);
  assert.equal(queued.length, 3);
});

// Finding #449: run() prepare branch reloads runner_task inside transaction to prevent TOCTOU race
test('#449 run prepare reloads runner_task inside tx and rejects concurrent live runner', async (t) => {
  const { f, id, ids: [finding] } = candidates(t, 'bugs');
  const job = api(f, ['advance', '--scan', id, '--ids', finding, '--prepare']).jobs[0];
  const jobNum = Number(job.jobId.slice(4));

  const d = new DatabaseSync(path.join(f.store, 'codescan.db'));
  t.after(() => d.close());
  let injected = false;
  let txDepth = 0;
  const tx = (fn) => {
    if (txDepth) { txDepth++; try { return fn(d); } finally { txDepth--; } }
    // Right before run()'s prepare tx begins (after initial job(ref) and status(ref)),
    // simulate another process committing runner_task before prepare acquires the lock.
    if (!injected && statusDone) {
      injected = true;
      d.prepare("UPDATE stage_jobs SET status='running', runner_task='live-other-runner' WHERE id=?").run(jobNum);
    }
    d.exec('BEGIN IMMEDIATE');
    txDepth = 1;
    try {
      const r = fn(d);
      txDepth = 0;
      d.exec('COMMIT');
      return r;
    } catch (e) {
      txDepth = 0;
      try { d.exec('ROLLBACK'); } catch {}
      throw e;
    }
  };
  let statusDone = false;
  const stages = STAGES.create({
    db: () => d,
    tx,
    now: () => new Date().toISOString(),
    pidAlive: (task) => task === 'live-other-runner',
    submissions: { inspect: () => { statusDone = true; return []; }, revoke: () => {} },
  });

  await assert.rejects(
    stages.run(job.jobId, { prepare: true }),
    (e) => e.code === 'already_running',
  );
  assert.equal(injected, true);
  const row = d.prepare('SELECT status, runner_task FROM stage_jobs WHERE id=?').get(jobNum);
  assert.equal(row.status, 'running');
  assert.equal(row.runner_task, 'live-other-runner');
});
