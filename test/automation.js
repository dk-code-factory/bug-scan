'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const automation = require('../bin/lib/automation');
const RN = require('../bin/lib/runners');

const CLI = path.resolve(__dirname, '../bin/bug-scan.js');
const SOURCE = 'function request(items) { return items.map(cost); }\nfunction cost(value) { return JSON.parse(JSON.stringify(value)); }\n';

function createFakeGh(dir, { searchItems = [], issueUrl = 'https://github.com/acme/toy/issues/42', infraUrl = 'https://github.com/dk-code-factory/bug-scan/issues/999' } = {}) {
  const binDir = path.join(dir, 'gh-bin');
  const logFile = path.join(dir, 'gh.log');
  fs.mkdirSync(binDir, { recursive: true });
  const script = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'api') {
  const url = args[1] === '--method' ? args[3] : args[1];
  if (url === 'search/issues') {
    process.stdout.write(JSON.stringify([{ incomplete_results: false, items: ${JSON.stringify(searchItems)} }]));
    process.exit(0);
  }
  if (/^repos\\/dk-code-factory\\/bug-scan\\/issues$/.test(url)) {
    const idx = args.indexOf('--input');
    const body = idx >= 0 ? JSON.parse(fs.readFileSync(args[idx + 1], 'utf8')) : { title: '', body: '' };
    process.stdout.write(JSON.stringify({ html_url: ${JSON.stringify(infraUrl)}, title: body.title, body: body.body, state: 'open' }));
    process.exit(0);
  }
  if (/^repos\\/dk-code-factory\\/bug-scan\\/issues\\/\\d+$/.test(url)) {
    process.stdout.write(JSON.stringify({ html_url: ${JSON.stringify(infraUrl)}, title: 't', body: 'b', state: 'open' }));
    process.exit(0);
  }
  process.stdout.write('[]');
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'create') {
  process.stdout.write(${JSON.stringify(issueUrl)} + '\\n');
  process.exit(0);
}
process.stderr.write('unexpected gh args: ' + JSON.stringify(args) + '\\n');
process.exit(1);
`;
  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(ghPath, script, { mode: 0o755 });
  return { binDir, logFile, calls: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

function fixture(t, { ghOpts, largeFile = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-auto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const store = path.join(dir, 'store');
  const bin = path.join(dir, 'agent');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  if (largeFile) {
    const lines = [];
    for (let i = 0; i < 650; i++) lines.push(`function fn${i}(x) { return x + ${i}; } // ${'a'.repeat(50)}`);
    fs.writeFileSync(path.join(repo, 'src/a.js'), lines.join('\n') + '\n');
  } else {
    fs.writeFileSync(path.join(repo, 'src/a.js'), SOURCE);
  }
  fs.writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${path.resolve(__dirname, 'fake-runners/fake-agent.js')}' 'codex' "$@"\n`, { mode: 0o755 });
  const gh = createFakeGh(dir, ghOpts);
  const env = {
    ...process.env,
    PATH: `${gh.binDir}${path.delimiter}${process.env.PATH || ''}`,
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    BUGSCAN_HOME: store,
    BUGSCAN_RUNNER: 'codex',
    BUGSCAN_DETECT: 'env',
    BUGSCAN_CODEX_BIN: bin,
    BUGSCAN_DISABLE_BUILTIN_INGESTION: '1',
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
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const cmd = (args, extra = {}) => RN.spawnSyncIn(process.execPath, [CLI, ...args.map(String)], {
    cwd: repo,
    env: { ...env, ...extra },
    encoding: 'utf8',
    maxBuffer: 8 << 20,
  });
  const run = (args, extra = {}) => {
    const r = cmd(args, extra);
    assert.equal(r.status, 0, r.error || r.stderr || r.stdout);
    return r.stdout;
  };
  const api = (args, extra = {}) => JSON.parse(run([...args, '--json'], extra));
  const sql = (q, ...args) => {
    const d = new DatabaseSync(path.join(store, 'codescan.db'));
    try { return d.prepare(q).all(...args); } finally { d.close(); }
  };
  return { dir, repo, store, env, gh, cmd, run, api, sql };
}

test('automation module parses, validates, persists, and resolves precedence', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-auto-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: path.join(dir, 'cfg') };
  const d = new DatabaseSync(':memory:');
  t.after(() => d.close());
  d.exec('CREATE TABLE config(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const db = () => d;

  assert.equal(automation.parse('report-infra-issues', 'on'), true);
  assert.equal(automation.parse('report-infra-issues', 'false'), false);
  assert.equal(automation.parse('report-infra-issues', 'inherit'), undefined);
  assert.equal(automation.parse('publish-findings', 'true'), true);
  assert.equal(automation.parse('advance', 'on'), 'end');
  assert.equal(automation.parse('advance', 'next'), 'next');
  assert.equal(automation.parse('advance', 'false'), 'off');
  assert.throws(() => automation.parse('advance', 'bogus'), (e) => e.code === 'invalid_configuration');
  assert.throws(() => automation.parse('publish-findings', 'yes'), (e) => e.code === 'invalid_configuration');

  // Defaults
  let r = automation.resolve(db, {}, env);
  assert.deepEqual(r['report-infra-issues'], { value: false, source: 'default', user: 'inherit', repo: 'inherit' });
  assert.deepEqual(r['publish-findings'], { value: false, source: 'default', user: 'inherit', repo: 'inherit' });
  assert.deepEqual(r.advance, { value: 'off', source: 'default', user: 'inherit', repo: 'inherit' });

  // User scope
  automation.set(db, 'advance', 'end', true, env);
  automation.set(db, 'report-infra-issues', 'on', true, env);
  r = automation.resolve(db, {}, env);
  assert.deepEqual(r.advance, { value: 'end', source: 'user', user: 'end', repo: 'inherit' });
  assert.deepEqual(r['report-infra-issues'], { value: true, source: 'user', user: true, repo: 'inherit' });

  // Repo overrides user
  automation.set(db, 'advance', 'next', false, env);
  r = automation.resolve(db, {}, env);
  assert.deepEqual(r.advance, { value: 'next', source: 'repo', user: 'end', repo: 'next' });

  // CLI flag overrides repo
  r = automation.resolve(db, { 'auto-advance': 'off' }, env);
  assert.equal(r.advance.value, 'off');
  assert.equal(r.advance.source, 'run');

  // Unset repo falls back to user; unset user falls back to default
  automation.set(db, 'advance', 'inherit', false, env);
  assert.equal(automation.resolve(db, {}, env).advance.source, 'user');
  automation.set(db, 'advance', 'inherit', true, env);
  assert.equal(automation.resolve(db, {}, env).advance.source, 'default');
  assert.deepEqual(automation.args({ 'auto-advance': 'end', 'auto-publish-findings': 'on' }), ['--auto-publish-findings', 'on', '--auto-advance', 'end']);
});

test('config CLI manages all three auto.* knobs, inherits across scopes, and validates flags early', (t) => {
  const f = fixture(t);
  const cfg = (...args) => f.api(['config', ...args]).results.automation;

  assert.equal(cfg('show')['report-infra-issues'].value, false);
  assert.equal(cfg('show')['publish-findings'].value, false);
  assert.equal(cfg('show').advance.value, 'off');

  assert.deepEqual(cfg('set', 'auto.report-infra-issues', 'on', '--user')['report-infra-issues'], { value: true, source: 'user', user: true, repo: 'inherit' });
  assert.deepEqual(cfg('set', 'auto.publish-findings', 'on', '--user')['publish-findings'], { value: true, source: 'user', user: true, repo: 'inherit' });
  assert.deepEqual(cfg('set', 'auto.advance', 'on', '--user').advance, { value: 'end', source: 'user', user: 'end', repo: 'inherit' });

  assert.deepEqual(cfg('set', 'auto.advance', 'next', '--repo').advance, { value: 'next', source: 'repo', user: 'end', repo: 'next' });
  assert.equal(cfg('unset', 'auto.advance', '--repo').advance.value, 'end');
  assert.equal(cfg('unset', 'auto.advance', '--user').advance.value, 'off');

  for (const args of [
    ['config', 'set', 'auto.advance', 'invalid', '--user'],
    ['config', 'set', 'auto.publish-findings', 'maybe', '--user'],
    ['scan', '--auto-advance', 'nope'],
    ['advance', '--auto-publish-findings', '123'],
    ['scan', '--auto-report-infra-issues', '2'],
  ]) {
    const r = f.cmd([...args, '--json']);
    assert.notEqual(r.status, 0);
    assert.equal(JSON.parse(r.stdout).error.code, 'invalid_configuration');
  }
  const badDiag = f.cmd(['diagnostics', 'resolve', 'sig', '--auto-report-infra-issues', '2', '--json']);
  assert.notEqual(badDiag.status, 0);
  assert.match(badDiag.stderr, /report-infra-issues must be on, off, or inherit/);

  // Dry-run scan forwards automation CLI flags in nextActions
  f.run(['profile', 'register', 'bugs', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const dry = f.api(['scan', '--type', 'bugs', '--profile', 'bugs', '--dry-run', '--auto-advance', 'end', '--auto-publish-findings', 'on', '--auto-report-infra-issues', 'on']);
  const replayArgs = dry.nextActions[0].args;
  assert.ok(replayArgs.includes('--auto-advance'));
  assert.ok(replayArgs.includes('--auto-publish-findings'));
  assert.ok(replayArgs.includes('--auto-report-infra-issues'));
});

test('auto.report-infra-issues controls diagnostics resolve authorization and respects --authorized false', (t) => {
  const f = fixture(t);
  // Seed a diagnostic case directly via CLI failure so the ledger has a real signature
  const bad = f.cmd(['status', '--json']);
  assert.notEqual(bad.status, 0);
  const sig = JSON.parse(f.run(['diagnostics', 'list', '--all', '--json'])).results[0].signature;
  const assessFile = path.join(f.dir, 'assess.json');
  fs.writeFileSync(assessFile, JSON.stringify({
    classification: 'plugin_defect',
    cause: 'synthetic-auto-report-test',
    sanitized: true,
    rationale: 'Synthetic confirmed defect for automation test.',
    report: { title: 'Synthetic defect', body: 'Synthetic reproduction body', queries: ['synthetic defect'] },
  }));
  f.run(['diagnostics', 'assess', sig, '--file', assessFile, '--json']);
  const searchId = JSON.parse(f.run(['diagnostics', 'search', sig, '--json'])).results.searchId;

  // Default (off): resolve without --authorized returns authorization_required
  const denied = JSON.parse(f.run(['diagnostics', 'resolve', sig, '--match', 'none', '--search-id', searchId, '--rationale', 'none matched', '--json'])).results;
  assert.equal(denied.status, 'authorization_required');
  assert.equal(f.gh.calls().filter((a) => a[0] === 'api' && a.includes('repos/dk-code-factory/bug-scan/issues')).length, 0);

  // Enable at user level, but explicit --authorized false still blocks
  f.api(['config', 'set', 'auto.report-infra-issues', 'on', '--user']);
  const explicitNo = JSON.parse(f.run(['diagnostics', 'resolve', sig, '--match', 'none', '--search-id', searchId, '--authorized', 'false', '--rationale', 'none matched', '--json'])).results;
  assert.equal(explicitNo.status, 'authorization_required');

  // Without --authorized flag, user-level auto.report-infra-issues=on authorizes creation
  const created = JSON.parse(f.run(['diagnostics', 'resolve', sig, '--match', 'none', '--search-id', searchId, '--rationale', 'none matched', '--json'])).results;
  assert.equal(created.status, 'known_open_problem');
  assert.equal(created.issue, 'https://github.com/dk-code-factory/bug-scan/issues/999');
  assert.equal(f.gh.calls().filter((a) => a[0] === 'api' && a.includes('repos/dk-code-factory/bug-scan/issues')).length, 1);
});

test('auto.report-infra-issues auto-files chunk_split_mid_function when clean and skips duplicates', (t) => {
  // 1) No duplicates -> auto-filed
  const f1 = fixture(t, { largeFile: true });
  f1.api(['config', 'set', 'cost.approval-threshold-usd', 'off', '--user']);
  f1.api(['config', 'set', 'auto.report-infra-issues', 'on', '--user']);
  f1.run(['profile', 'register', 'bugs', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const r1 = f1.cmd(['scan', '--type', 'bugs', '--profile', 'bugs', '--ingestion', 'func-chunks-no-tools@24kb', '--json'], {
    FAKE_CHUNK_SPLIT_ERROR: 'end | template literal cut mid-function',
  });
  assert.notEqual(r1.status, 0);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.error.code, 'chunk_split_mid_function');
  assert.equal(out1.error.details.autoFiled, true);
  assert.equal(out1.error.details.askUserToFileBug, false);
  assert.equal(out1.error.details.resolution.issue, 'https://github.com/dk-code-factory/bug-scan/issues/999');
  assert.equal(f1.gh.calls().filter((a) => a[0] === 'api' && a.includes('repos/dk-code-factory/bug-scan/issues')).length, 1);

  // 2) Existing duplicate found -> never creates a duplicate even with auto.report-infra-issues=on
  const f2 = fixture(t, {
    largeFile: true,
    ghOpts: {
      searchItems: [{ html_url: 'https://github.com/dk-code-factory/bug-scan/issues/500', title: 'existing split bug', body: 'same', state: 'open' }],
    },
  });
  f2.api(['config', 'set', 'cost.approval-threshold-usd', 'off', '--user']);
  f2.api(['config', 'set', 'auto.report-infra-issues', 'on', '--user']);
  f2.run(['profile', 'register', 'bugs', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const r2 = f2.cmd(['scan', '--type', 'bugs', '--profile', 'bugs', '--ingestion', 'func-chunks-no-tools@24kb', '--json'], {
    FAKE_CHUNK_SPLIT_ERROR: 'end | template literal cut mid-function',
  });
  assert.notEqual(r2.status, 0);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.error.details.duplicateFound, true);
  assert.equal(out2.error.details.autoFiled, undefined);
  assert.equal(f2.gh.calls().filter((a) => a[0] === 'api' && a.includes('repos/dk-code-factory/bug-scan/issues')).length, 0);
});

test('auto.advance and auto.publish-findings chain scan -> triage -> GitHub publish end-to-end', (t) => {
  const f = fixture(t);
  f.api(['config', 'set', 'cost.approval-threshold-usd', 'off', '--user']);
  f.run(['profile', 'register', 'bugs', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  f.run(['report-config', 'set', 'target', 'gh:acme/toy']);

  const triageEnv = {
    FAKE_TRIAGE_SEVERITY: 'high',
    FAKE_TRIAGE_ISSUE_SEARCH: JSON.stringify({ 'gh:acme/toy': { status: 'done', queries: ['serialization round trip', 'cost json stringify'] } }),
  };

  // 1) Defaults (auto.advance=off): scan stops at candidates, no triage job, no gh issue create
  const s1 = f.api(['scan', '--type', 'bugs', '--profile', 'bugs', '--ingestion', 'inline-isolated'], triageEnv);
  assert.equal(s1.status, 'done');
  assert.equal(s1.jobs.length, 0);
  assert.equal(s1.autoAdvance, undefined);
  assert.equal(s1.autoPublish, undefined);
  assert.equal(f.gh.calls().filter((a) => a[0] === 'issue' && a[1] === 'create').length, 0);

  // 2) Turn on auto.advance=end and auto.publish-findings=on at user level, run a fresh scan via --force
  f.api(['config', 'set', 'auto.advance', 'end', '--user']);
  f.api(['config', 'set', 'auto.publish-findings', 'on', '--user']);

  // With --auto-advance off override, still stops at candidates
  const s2 = f.api(['scan', '--type', 'bugs', '--profile', 'bugs', '--ingestion', 'inline-isolated', '--force', '--auto-advance', 'off'], triageEnv);
  assert.equal(s2.status, 'done');
  assert.equal(s2.jobs.length, 0);

  // Without override: scan -> auto-advance triage -> auto-publish to gh:acme/toy
  const s3 = f.api(['scan', '--type', 'bugs', '--profile', 'bugs', '--ingestion', 'inline-isolated', '--force'], triageEnv);
  assert.equal(s3.status, 'done');
  assert.equal(s3.autoAdvance.status, 'completed');
  assert.equal(s3.autoAdvance.mode, 'end');
  assert.equal(s3.jobs.length, 1);
  assert.equal(s3.jobs[0].status, 'completed');
  assert.equal(s3.autoPublish.status, 'published');
  assert.equal(s3.autoPublish.target, 'gh:acme/toy');
  assert.equal(s3.autoPublish.drafts, 1);
  assert.equal(f.gh.calls().filter((a) => a[0] === 'issue' && a[1] === 'create').length, 1);
  assert.equal(f.sql("SELECT COUNT(*) n FROM filings WHERE kind='filed' AND tracker='gh:acme/toy'")[0].n, 1);

  // report prepare surfaces autoPublish: true
  const prep = f.api(['report', 'prepare']);
  assert.equal(prep.autoPublish, true);
});

test('auto.publish-findings respects HELD unsearched findings, missing target, jira targets, and CLI override', (t) => {
  const f = fixture(t);
  f.api(['config', 'set', 'cost.approval-threshold-usd', 'off', '--user']);
  f.api(['config', 'set', 'auto.publish-findings', 'on', '--user']);
  f.run(['profile', 'register', 'bugs', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);

  const s = f.api(['scan', '--type', 'bugs', '--profile', 'bugs', '--ingestion', 'inline-isolated']);
  const fid = f.api(['findings', 'list', '--scan', s.scanId]).results[0].id;

  // 1) No report target -> skipped: no_target
  const a1 = f.api(['advance', '--scan', s.scanId, '--ids', fid, '--to', 'triage'], { FAKE_TRIAGE_SEVERITY: 'high' });
  assert.equal(a1.autoPublish.status, 'skipped');
  assert.equal(a1.autoPublish.reason, 'no_target');

  // 2) gh target set, but finding has no duplicate search -> HELD -> no_eligible_drafts, gh never called
  f.run(['report-config', 'set', 'target', 'gh:acme/toy']);
  const a2 = f.api(['advance', '--scan', s.scanId, '--ids', fid, '--to', 'triage', '--rerun'], { FAKE_TRIAGE_SEVERITY: 'high' });
  assert.equal(a2.autoPublish.status, 'skipped');
  assert.equal(a2.autoPublish.reason, 'no_eligible_drafts');
  assert.equal(f.gh.calls().filter((a) => a[0] === 'issue' && a[1] === 'create').length, 0);

  // 3) jira target with completed duplicate search -> agent_required (authorized: true)
  f.run(['report-config', 'set', 'target', 'jira:PROJ']);
  const a3 = f.api(['advance', '--scan', s.scanId, '--ids', fid, '--to', 'triage', '--rerun', '--trackers', 'jira:PROJ'], {
    FAKE_TRIAGE_SEVERITY: 'high',
    FAKE_TRIAGE_ISSUE_SEARCH: JSON.stringify({ 'jira:PROJ': { status: 'done', queries: ['q1', 'q2'] } }),
  });
  assert.equal(a3.autoPublish.status, 'agent_required');
  assert.equal(a3.autoPublish.authorized, true);
  assert.equal(a3.autoPublish.target, 'jira:PROJ');
  assert.equal(a3.autoPublish.drafts, 1);

  // 4) CLI override --auto-publish-findings off suppresses autoPublish
  const a4 = f.api(['advance', '--scan', s.scanId, '--ids', fid, '--to', 'triage', '--auto-publish-findings', 'off']);
  assert.equal(a4.autoPublish, undefined);
});

test('auto.advance supports perf next vs end and resume --scan without duplicating jobs', (t) => {
  const f = fixture(t);
  f.api(['config', 'set', 'cost.approval-threshold-usd', 'off', '--user']);
  f.run(['profile', 'register', 'perf', '--prompt', 'performance', '--model', 'codex:m1', '--chunk-kb', '40', '--strategy', 'bidirectional']);

  // 1) auto.advance=next runs review only on perf scan
  const s1 = f.api(['scan', '--type', 'perf', '--profile', 'perf', '--hot-paths', 'all', '--auto-advance', 'next']);
  assert.equal(s1.status, 'done');
  assert.equal(s1.autoAdvance.status, 'completed');
  assert.equal(s1.autoAdvance.mode, 'next');
  assert.equal(s1.jobs.length, 1);
  assert.deepEqual(s1.jobs[0].results.map((r) => r.stage), ['review']);

  // 2) Prepared perf scan does NOT auto-advance; resume --scan with auto.advance=end finishes review + alternatives
  f.api(['config', 'set', 'auto.advance', 'end', '--user']);
  const s2 = f.api(['scan', '--type', 'perf', '--profile', 'perf', '--hot-paths', 'all', '--force', '--prepare']);
  assert.equal(s2.status, 'active');
  assert.equal(s2.jobs.length, 0);
  const resumed = f.api(['resume', '--scan', s2.scanId]);
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.autoAdvance.status, 'completed');
  assert.equal(resumed.autoAdvance.mode, 'end');
  assert.deepEqual(resumed.jobs[0].results.map((r) => r.stage), ['review', 'alternatives']);

  // Calling resume again does NOT create a duplicate job
  const again = f.api(['resume', '--scan', s2.scanId]);
  assert.equal(again.jobs.length, 1);
  assert.equal(again.autoAdvance, undefined);
});

