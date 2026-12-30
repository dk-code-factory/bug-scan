'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const CLI = path.resolve(__dirname, '../bin/bug-scan.js');
const RN = require('../bin/lib/runners');
const { splitShellArgs } = RN;

function extractBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-db-prof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const store = path.join(dir, 'store');
  const cfg = path.join(dir, 'config');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/app.js'), 'export function add(a, b) { return a + b; }\n');
  const env = { ...process.env, XDG_CONFIG_HOME: cfg, BUGSCAN_HOME: store, NODE_NO_WARNINGS: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('CODESCAN_') || k.startsWith('FAKE_') || k.startsWith('BUGSCAN_') && k !== 'BUGSCAN_HOME') delete env[k];
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.error || r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-qm', 'init');
  const cmd = (args, extraEnv = {}) => spawnSync(process.execPath, [CLI, ...args.map(String)], {
    cwd: repo,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    maxBuffer: 8 << 20,
  });
  const run = (args, extraEnv = {}) => {
    const r = cmd(args, extraEnv);
    assert.equal(r.status, 0, r.error || r.stderr || r.stdout);
    return r.stdout;
  };
  const sql = (q, ...args) => {
    const d = new DatabaseSync(path.join(store, 'codescan.db'));
    try { return d.prepare(q).all(...args); } finally { d.close(); }
  };
  const exec = (q) => {
    const d = new DatabaseSync(path.join(store, 'codescan.db'));
    try { d.exec(q); } finally { d.close(); }
  };
  return { dir, repo, store, cfg, env, git, cmd, run, sql, exec };
}

test('#492 #493 #494 db() closes and clears DB on PRAGMA/migration errors and guards rollback in untyped backfill', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  const fnSrc = extractBlock(source, 'let DB = null;', 'let txDepth = 0;');

  // 1. PRAGMA failure closes handle and resets DB = null (#493)
  let closedPragma = 0;
  class PragmaFailDB {
    constructor() { this.closed = false; }
    exec(sql) { if (sql.includes('busy_timeout')) throw new Error('pragma-boom'); }
    close() { closedPragma++; this.closed = true; }
  }
  const ctx1 = {
    path, process: { env: {} }, stateDir: () => '/tmp', DatabaseSync: PragmaFailDB,
    die: (m) => { throw new Error(`die:${m}`); },
  };
  assert.throws(() => vm.runInNewContext(`${fnSrc}\ndb();`, ctx1), /pragma-boom/);
  assert.equal(closedPragma, 1, 'handle must be closed when PRAGMA fails');
  assert.equal(vm.runInNewContext('DB', ctx1), null, 'DB cache must be reset to null');

  // 2. Migration failure closes handle and resets DB = null (#492)
  let closedMig = 0;
  class MigFailDB {
    exec() {}
    close() { closedMig++; }
  }
  const ctx2 = {
    path, process: { env: {} }, stateDir: () => '/tmp', DatabaseSync: MigFailDB,
    SUBMISSIONS: { migrate() { throw new Error('migration-boom'); } },
    die: (m) => { throw new Error(`die:${m}`); },
  };
  assert.throws(() => vm.runInNewContext(`${fnSrc}\ndb();`, ctx2), /migration-boom/);
  assert.equal(closedMig, 1, 'handle must be closed when migration throws');
  assert.equal(vm.runInNewContext('DB', ctx2), null, 'DB cache must be reset to null after migration error');

  // 3. Untyped backfill catch guards ROLLBACK so original error is not masked (#494)
  let closedBackfill = 0;
  class BackfillFailDB {
    exec(sql) {
      if (sql === 'ROLLBACK') throw new Error('cannot rollback - no transaction is active');
    }
    prepare(sql) {
      if (sql.includes('FROM findings WHERE type IS NULL')) return { all: () => [{ id: 1, category: 'bug', title: 't' }] };
      if (sql.startsWith('UPDATE findings SET type=?')) return { run: () => { throw new Error('original-update-boom'); } };
      return { all: () => [], get: () => null, run: () => ({}) };
    }
    close() { closedBackfill++; }
  }
  const noopMigrate = { migrate() {}, hasLegacyTables() { return false; } };
  const ctx3 = {
    path, process: { env: {} }, stateDir: () => '/tmp', DatabaseSync: BackfillFailDB,
    SCHEMA: '', SUBMISSIONS: noopMigrate, COST: noopMigrate, PERF: noopMigrate,
    STAGES: noopMigrate, LEGACY_TRIAGE: noopMigrate, DISCOVERY: noopMigrate, DIAGNOSTICS: noopMigrate, INGESTION: noopMigrate,
    typeFromCategory: () => 'logic',
    die: (m) => { throw new Error(`die:${m}`); },
  };
  assert.throws(() => vm.runInNewContext(`${fnSrc}\ndb();`, ctx3), /original-update-boom/);
  assert.equal(closedBackfill, 1);
  assert.equal(vm.runInNewContext('DB', ctx3), null);

  // 4. Re-entrant db() inside migrateLegacyScans does not recurse or reopen (#492)
  let openCount = 0;
  let reentrantSameHandle = false;
  class ReentrantDB {
    constructor() { openCount++; }
    exec() {}
    prepare(sql) {
      if (sql.includes("WHERE kind='scan' AND profile_id IS NULL")) return { get: () => ({ 1: 1 }) };
      return { all: () => [], get: () => null, run: () => ({}) };
    }
    close() {}
  }
  const ctx4 = {
    path, process: { env: {} }, stateDir: () => '/tmp', DatabaseSync: ReentrantDB,
    SCHEMA: '', SUBMISSIONS: noopMigrate, COST: noopMigrate, PERF: noopMigrate,
    STAGES: noopMigrate, LEGACY_TRIAGE: noopMigrate, DISCOVERY: noopMigrate, DIAGNOSTICS: noopMigrate, INGESTION: noopMigrate,
    migrateLegacyScans: (handle) => { reentrantSameHandle = (ctx4.db() === handle); },
    die: (m) => { throw new Error(`die:${m}`); },
  };
  const h4 = vm.runInNewContext(`${fnSrc}\ndb();`, ctx4);
  assert.equal(openCount, 1, 'db() must not reopen during legacy migration');
  assert.equal(reentrantSameHandle, true, 're-entrant db() must return the in-progress handle');
  assert.ok(h4 instanceof ReentrantDB);
});

test('#495 tx() uses SQLite SAVEPOINTs so caught nested errors roll back inner writes cleanly', (t) => {
  const source = fs.readFileSync(CLI, 'utf8');
  const txSrc = extractBlock(source, 'let txDepth = 0;', 'function cfgGet(');
  const d = new DatabaseSync(':memory:');
  t.after(() => d.close());
  d.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT NOT NULL);');
  const ctx = { db: () => d };
  vm.runInNewContext(txSrc, ctx);

  // Outer tx commits outer write while inner tx error is caught and rolled back via savepoint
  ctx.tx((conn) => {
    conn.prepare('INSERT INTO items(id, v) VALUES(?, ?)').run(1, 'outer');
    assert.throws(() => ctx.tx((inner) => {
      inner.prepare('INSERT INTO items(id, v) VALUES(?, ?)').run(2, 'inner-failed');
      throw new Error('inner-boom');
    }), /inner-boom/);
    conn.prepare('INSERT INTO items(id, v) VALUES(?, ?)').run(3, 'outer-after');
  });
  const rows = () => d.prepare('SELECT id, v FROM items ORDER BY id').all().map(({ id, v }) => ({ id, v }));
  assert.deepEqual(rows(), [{ id: 1, v: 'outer' }, { id: 3, v: 'outer-after' }]);

  // Uncaught nested error rolls back both inner and outer writes
  assert.throws(() => ctx.tx((conn) => {
    conn.prepare('INSERT INTO items(id, v) VALUES(?, ?)').run(4, 'outer-aborted');
    ctx.tx((inner) => {
      inner.prepare('INSERT INTO items(id, v) VALUES(?, ?)').run(5, 'inner-aborted');
      throw new Error('abort-all');
    });
  }), /abort-all/);
  assert.deepEqual(rows(), [{ id: 1, v: 'outer' }, { id: 3, v: 'outer-after' }]);

  // Verify subsequent top-level tx works cleanly (txDepth properly reset)
  ctx.tx((conn) => conn.prepare('INSERT INTO items(id, v) VALUES(?, ?)').run(6, 'after-reset'));
  assert.equal(d.prepare('SELECT COUNT(*) n FROM items').get().n, 3);
});

test('#497 #498 defaultProfileRef falls back to latest runner-matching version for unpinned bare name and default updates are atomic', (t) => {
  const f = fixture(t);
  // Register v1 for claude and explicitly set unpinned `profile default shared`
  f.run(['profile', 'register', 'shared', '--prompt', 'default', '--model', 'claude:opus', '--no-plan']);
  f.run(['profile', 'default', 'shared'], { BUGSCAN_RUNNER: 'claude' });
  // Register v2 under the SAME name for codex
  f.run(['profile', 'register', 'shared', '--prompt', 'default', '--model', 'codex:gpt-5', '--no-plan']);

  // On a claude host, defaultProfileRef must NOT drop to null — it must resolve shared@1
  const outClaude = f.run(['profile', 'default'], { BUGSCAN_RUNNER: 'claude' });
  assert.match(outClaude, /shared@1/, `expected shared@1 for claude host, got: ${outClaude}`);

  // On a codex host, defaultProfileRef resolves shared@2
  const outCodex = f.run(['profile', 'default'], { BUGSCAN_RUNNER: 'codex' });
  assert.match(outCodex, /shared@2/, `expected shared@2 for codex host, got: ${outCodex}`);

  // Register v3 for claude; unpinned default_profile:claude="shared" now tracks shared@3
  f.run(['profile', 'register', 'shared', '--prompt', 'security', '--model', 'claude:opus', '--no-plan']);
  assert.match(f.run(['profile', 'default'], { BUGSCAN_RUNNER: 'claude' }), /shared@3/);

  // Explicit pinned ref for another runner must still fail closed (not silently swap versions)
  f.exec("UPDATE config SET value='shared@2' WHERE key='default_profile:claude'");
  f.exec("UPDATE config SET value='shared@2' WHERE key='default_profile'");
  assert.match(f.run(['profile', 'default'], { BUGSCAN_RUNNER: 'claude' }), /no default profile/);

  // Verify preserveLegacyDefaults & setDefaultProfile roll back all cfgSet writes atomically on error (#497)
  const source = fs.readFileSync(CLI, 'utf8');
  const txSrc = extractBlock(source, 'let txDepth = 0;', 'function cfgGet(');
  const helpersSrc = extractBlock(source, 'function preserveLegacyDefaults()', 'function getScan(');
  const d = new DatabaseSync(':memory:');
  t.after(() => d.close());
  d.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  d.prepare('INSERT INTO config(key, value) VALUES(?, ?)').run('default_model', 'claude:opus');
  d.prepare('INSERT INTO config(key, value) VALUES(?, ?)').run('default_effort', 'high');
  let failOnKey = 'default_effort:claude';
  const cfgCtx = {
    db: () => d,
    RN,
    findProfile: () => null,
    profileLabel: (p) => `${p.name}@${p.version}`,
    cfgGet: (k) => d.prepare('SELECT value FROM config WHERE key=?').get(k)?.value ?? null,
    cfgSet: (k, v) => {
      if (k === failOnKey) throw new Error('mid-update-boom');
      d.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
    },
  };
  vm.runInNewContext(`${txSrc}\n${helpersSrc}`, cfgCtx);
  assert.throws(() => cfgCtx.preserveLegacyDefaults(), /mid-update-boom/);
  assert.equal(cfgCtx.cfgGet('default_model:claude'), null, 'partial write in preserveLegacyDefaults must roll back');
  failOnKey = 'default_profile:codex';
  assert.throws(() => cfgCtx.setDefaultProfile({ name: 'p', version: 1, spec: { runner: 'codex' } }, 'p'), /mid-update-boom/);
  assert.equal(cfgCtx.cfgGet('default_profile'), null, 'partial write in setDefaultProfile must roll back');
});

test('#499 resolvePrompt does not persist builtins into profiles table on lookup', (t) => {
  const f = fixture(t);
  // Read-only `prompt show default` must not insert into profiles table
  const shown = f.run(['prompt', 'show', 'default']);
  assert.ok(shown.trim().length > 0);
  assert.deepEqual(f.sql('SELECT * FROM profiles'), []);
  assert.match(f.run(['prompt', 'list']), /default\t\(builtin\)/);

  // `profile register --prompt default` also must not insert into profiles table
  f.run(['profile', 'register', 'p1', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  assert.deepEqual(f.sql('SELECT * FROM profiles'), []);

  // Calibration round (`kind='cal'`, `profile_id=NULL`) still gets builtin prompt via scanPromptText()
  f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  assert.deepEqual(f.sql('SELECT * FROM profiles'), []);
  const calScan = f.sql("SELECT id FROM scans WHERE kind='cal' LIMIT 1")[0].id;
  const claim = f.run(['claim', calScan]);
  assert.ok(!claim.includes('\n(default)\n'), 'calibration claim must include builtin prompt text, not fallback (default)');
});

test('#503 profile register --prompt performance --stage triage/scan sets consistent type, stage, and reviewer snapshot', (t) => {
  const f = fixture(t);
  // Must reject --strategy because stage is triage (bugs), not perf scan
  const badStrategy = f.cmd(['profile', 'register', 'tri-bad', '--prompt', 'performance', '--stage', 'triage', '--model', 'codex:m1', '--strategy', 'ensemble']);
  assert.notEqual(badStrategy.status, 0);
  assert.match(badStrategy.stderr + badStrategy.stdout, /--strategy requires a performance scan profile/);

  // Without --strategy, succeeds as a bugs/triage profile with no spec.performance, honors --no-plan, and uses prompts/reviewer.md
  f.run(['profile', 'register', 'tri-ok', '--prompt', 'performance', '--stage', 'triage', '--model', 'codex:m1', '--no-plan']);
  const shown = JSON.parse(f.run(['profile', 'show', 'tri-ok', '--json']));
  assert.equal(shown.spec.type, 'bugs');
  assert.equal(shown.spec.stage, 'triage');
  assert.equal(shown.spec.performance, undefined);
  assert.equal(shown.spec.planner, false);
  const bugReply = fs.readFileSync(path.resolve(__dirname, '../prompts/reviewer.md'), 'utf8').replace(/^---[\s\S]*?---\n/, '').trim();
  const perfReply = fs.readFileSync(path.resolve(__dirname, '../prompts/performance-reviewer.md'), 'utf8').replace(/^---[\s\S]*?---\n/, '').trim();
  assert.equal(shown.spec.reviewer.reply, bugReply);

  // --prompt performance --stage scan (no --type) infers type='perf' consistently (never hybrid bugs + spec.performance)
  f.run(['profile', 'register', 'perf-scan', '--prompt', 'performance', '--stage', 'scan', '--model', 'codex:m1']);
  const perfShown = JSON.parse(f.run(['profile', 'show', 'perf-scan', '--json']));
  assert.equal(perfShown.spec.type, 'perf');
  assert.equal(perfShown.spec.stage, 'scan');
  assert.ok(perfShown.spec.performance);
  assert.equal(perfShown.spec.reviewer.reply, perfReply);
});

test('#504 scanByRef enforces kind, deleted, and open filters for numeric IDs while preserving read access where intended', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'p', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  f.run(['profile', 'register', 'p2', '--type', 'bugs', '--stage', 'scan', '--prompt', 'security', '--model', 'codex:m1', '--no-plan']);
  const s1 = JSON.parse(f.run(['scan', '--type', 'bugs', '--profile', 'p', '--prepare', '--json'])).scanId;
  const s2 = JSON.parse(f.run(['scan', '--type', 'bugs', '--profile', 'p2', '--prepare', '--json'])).scanId;

  // Create a calibration round (kind='cal', status='active')
  f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  const calId = f.sql("SELECT id FROM scans WHERE kind='cal' LIMIT 1")[0].id;

  // Calibration round numeric ID must be rejected by continue, stop, repeat, compare, scans label
  for (const args of [
    ['continue', '--scan', calId],
    ['stop', '--scan', calId],
    ['repeat', calId],
    ['compare', s1, calId],
    ['scans', 'label', calId, 'badlbl'],
  ]) {
    const r = f.cmd(args);
    assert.notEqual(r.status, 0, `${args.join(' ')} must reject calibration round ${calId}`);
    assert.match(r.stderr, /calibration round/i);
  }

  // Mark s2 as deleted stub
  f.exec(`UPDATE scans SET status='deleted' WHERE id=${s2}`);

  // Deleted numeric ID must be rejected by repeat, compare, continue, stop, run, scans label, and memo JSON (not_found)
  for (const args of [
    ['repeat', s2],
    ['compare', s1, s2],
    ['continue', '--scan', s2],
    ['stop', '--scan', s2],
    ['run', s2],
    ['scans', 'label', s2, 'del-lbl'],
  ]) {
    const r = f.cmd(args);
    assert.notEqual(r.status, 0, `${args.join(' ')} must reject deleted scan ${s2}`);
    assert.match(r.stderr, /deleted/i);
  }
  const memoDel = f.cmd(['memo', 'regenerate', '--scan', s2, '--json']);
  assert.notEqual(memoDel.status, 0);
  assert.equal(JSON.parse(memoDel.stdout).error.code, 'not_found');

  // Read-only `scans show` and `query --scan` still allow inspecting deleted stubs
  assert.match(f.run(['scans', 'show', s2]), new RegExp(`scan ${s2}`));
  assert.equal(f.cmd(['query', '--scan', s2]).status, 0);
  // Canonical API `findings list --scan <deleted>` rejects deleted scan with not_found
  const fDel = f.cmd(['findings', 'list', '--scan', s2, '--json']);
  assert.notEqual(fDel.status, 0);
  assert.equal(JSON.parse(fDel.stdout).error.code, 'not_found');
  // Calibration rounds are still rejected by `query --scan`
  assert.notEqual(f.cmd(['query', '--scan', calId]).status, 0);

  // scanByRef(id, { open: true }) rejects non-open numeric IDs
  const source = fs.readFileSync(CLI, 'utf8');
  const refSrc = extractBlock(source, 'function scanByRef(', '/** The scan a command acts on');
  const d = new DatabaseSync(path.join(f.store, 'codescan.db'));
  t.after(() => d.close());
  d.exec(`UPDATE scans SET status='done' WHERE id=${s1}`);
  const refCtx = {
    db: () => d, API_ACTIVE: false, SERVICE_ACTIVE: false,
    findProfile: () => null,
    die: (m) => { throw new Error(m); },
  };
  vm.runInNewContext(refSrc, refCtx);
  assert.throws(() => refCtx.scanByRef(String(s1), { open: true }), new RegExp(`scan ${s1} is done`));
});

test('#508 scanPromptText does not return mismatched prompt for legacy scan with unknown prompt', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const s = JSON.parse(f.run(['scan', '--type', 'bugs', '--profile', 'p', '--prepare', '--json'])).scanId;

  // Turn the scan's profile into a legacy profile with prompt=null and an unmatched promptHash
  const pid = f.sql('SELECT profile_id FROM scans WHERE id=?', s)[0].profile_id;
  const spec = JSON.parse(f.sql('SELECT spec_json FROM review_profiles WHERE id=?', pid)[0].spec_json);
  spec.legacy = true;
  spec.prompt = null;
  spec.promptHash = 'deadbeef0000';
  f.exec(`UPDATE review_profiles SET name='legacy-custom', spec_json='${JSON.stringify(spec).replace(/'/g, "''")}' WHERE id=${pid}`);
  f.exec(`UPDATE scans SET profile_name='legacy-custom' WHERE id=${s}`);
  // Insert a DIFFERENT prompt under 'custom' in profiles table
  const pFile = path.join(f.dir, 'other.md');
  fs.writeFileSync(pFile, 'MISMATCHED PROMPT SHOULD NOT BE USED\n');
  f.run(['prompt', 'add', 'custom', '--file', pFile]);

  const claim = f.run(['claim', s]);
  assert.ok(!claim.includes('MISMATCHED PROMPT SHOULD NOT BE USED'), 'must not return prompt whose hash does not match legacy promptHash');
  assert.ok(claim.includes('(default)'), 'should fall back to empty/(default) when legacy prompt hash mismatches');

  // When promptHash DOES match the stored prompt, scanPromptText returns it
  const matchingHash = crypto.createHash('sha1').update('MISMATCHED PROMPT SHOULD NOT BE USED').digest('hex').slice(0, 12);
  spec.promptHash = matchingHash;
  f.exec(`UPDATE review_profiles SET spec_json='${JSON.stringify(spec).replace(/'/g, "''")}' WHERE id=${pid}`);
  // Reset chunk so we can claim again
  f.exec(`UPDATE chunks SET state='pending', owner=NULL, claimed_at=NULL WHERE scan_id=${s}`);
  f.exec(`UPDATE files SET state='pending' WHERE scan_id=${s}`);
  const claim2 = f.run(['claim', s]);
  assert.ok(claim2.includes('MISMATCHED PROMPT SHOULD NOT BE USED'));

  // When a user shadows a builtin in profiles with different content, a legacy scan matching the builtin's hash still resolves the builtin
  const builtinText = fs.readFileSync(path.resolve(__dirname, '../profiles/default.md'), 'utf8').trim();
  const builtinHash = crypto.createHash('sha1').update(builtinText).digest('hex').slice(0, 12);
  spec.promptHash = builtinHash;
  f.exec(`UPDATE review_profiles SET name='legacy-default', spec_json='${JSON.stringify(spec).replace(/'/g, "''")}' WHERE id=${pid}`);
  f.exec(`UPDATE scans SET profile_name='legacy-default' WHERE id=${s}`);
  f.run(['prompt', 'add', 'default', '--file', pFile]);
  f.exec(`UPDATE chunks SET state='pending', owner=NULL, claimed_at=NULL WHERE scan_id=${s}`);
  f.exec(`UPDATE files SET state='pending' WHERE scan_id=${s}`);
  const claim3 = f.run(['claim', s]);
  assert.ok(!claim3.includes('MISMATCHED PROMPT SHOULD NOT BE USED'));
  assert.ok(claim3.includes(builtinText.split('\n')[0]), 'must still resolve matching builtin prompt even when shadowed in profiles table');
});

test('#509 profile register rejects non-finite --chunk-kb values such as Infinity', (t) => {
  const f = fixture(t);
  for (const bad of ['Infinity', '-Infinity', 'NaN', '0', '-5']) {
    const r = f.cmd(['profile', 'register', 'badkb', '--prompt', 'default', '--model', 'codex:m1', '--chunk-kb', bad]);
    assert.notEqual(r.status, 0, `--chunk-kb ${bad} must be rejected`);
    assert.match(r.stderr, /--chunk-kb must be a positive finite number/);
  }
});

test('#510 splitShellArgs, --runner-args, and BUGSCAN_<RUNNER>_ARGS honor quotes and backslash escapes', (t) => {
  assert.deepEqual(splitShellArgs(''), []);
  assert.deepEqual(splitShellArgs('   \t\n  '), []);
  assert.deepEqual(splitShellArgs('--foo "bar baz" --qux=\'a b\''), ['--foo', 'bar baz', '--qux=a b']);
  assert.deepEqual(splitShellArgs('--path foo\\ bar --re "\\d+" --q "say \\"hi\\""'), ['--path', 'foo bar', '--re', '\\d+', '--q', 'say "hi"']);
  assert.deepEqual(splitShellArgs('--empty "" --empty2 \'\''), ['--empty', '', '--empty2', '']);
  assert.throws(() => splitShellArgs('--foo "unterminated'), /unterminated double quote/);
  assert.throws(() => splitShellArgs("--foo 'unterminated"), /unterminated single quote/);
  assert.throws(() => splitShellArgs('--foo trailing\\'), /unterminated escape/);

  // Verify RN.extraArgs uses splitShellArgs
  const prev = process.env.BUGSCAN_CODEX_ARGS;
  t.after(() => {
    if (prev === undefined) delete process.env.BUGSCAN_CODEX_ARGS;
    else process.env.BUGSCAN_CODEX_ARGS = prev;
  });
  process.env.BUGSCAN_CODEX_ARGS = '--config "model_reasoning_effort=\\"high\\"" --label \'two words\'';
  assert.deepEqual(RN.extraArgs('codex'), ['--config', 'model_reasoning_effort="high"', '--label', 'two words']);

  // Verify CLI profile register --runner-args preserves quoted args & rejects unterminated quotes
  const f = fixture(t);
  f.run(['profile', 'register', 'quoted', '--prompt', 'default', '--model', 'codex:m1', '--runner-args', '--flag "hello world" --k=\'v 1\'', '--no-plan']);
  const shown = JSON.parse(f.run(['profile', 'show', 'quoted', '--json']));
  assert.deepEqual(shown.spec.runnerArgs, ['--flag', 'hello world', '--k=v 1']);

  const badQuote = f.cmd(['profile', 'register', 'badq', '--prompt', 'default', '--model', 'codex:m1', '--runner-args', '--flag "unclosed']);
  assert.notEqual(badQuote.status, 0);
  assert.match(badQuote.stderr, /unterminated double quote/);
});

test('#511 pluginInfo returns null for sha/dirty when git rev-parse HEAD or git status fails', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  const fnSrc = extractBlock(source, 'function pluginInfo()', '/** How a scan is being run');
  const PLUGIN_ROOT = '/fake/plugin';

  const makeCtx = (responses) => ({
    path, PLUGIN_ROOT, packageVersion: () => '2.12.0',
    spawnSync: (_cmd, args) => {
      const sub = args[2]; // '-C', PLUGIN_ROOT, <subcmd>
      return responses[sub];
    },
  });

  // git status fails with empty stdout -> dirty must be null, NOT false
  const r1 = vm.runInNewContext(`${fnSrc}\npluginInfo();`, makeCtx({
    'rev-parse': { status: 0, stdout: `${PLUGIN_ROOT}\n` },
    status: { status: 128, stdout: '' },
  }));
  assert.equal(r1.dirty, null);

  // git rev-parse HEAD fails -> sha must be null
  let revCalls = 0;
  const r2 = vm.runInNewContext(`${fnSrc}\npluginInfo();`, {
    path, PLUGIN_ROOT, packageVersion: () => '2.12.0',
    spawnSync: (_cmd, args) => {
      if (args[2] === 'rev-parse') return revCalls++ === 0 ? { status: 0, stdout: `${PLUGIN_ROOT}\n` } : { status: 128, stdout: 'not-a-sha\n' };
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(r2.sha, null);
  assert.equal(r2.dirty, false);

  // Both succeed with dirty output -> dirty is true
  let revCalls3 = 0;
  const r3 = vm.runInNewContext(`${fnSrc}\npluginInfo();`, {
    path, PLUGIN_ROOT, packageVersion: () => '2.12.0',
    spawnSync: (_cmd, args) => {
      if (args[2] === 'rev-parse') return revCalls3++ === 0 ? { status: 0, stdout: `${PLUGIN_ROOT}\n` } : { status: 0, stdout: 'abcdef123456\n' };
      return { status: 0, stdout: ' M bin/bug-scan.js\n' };
    },
  });
  assert.equal(r3.sha, 'abcdef123456');
  assert.equal(r3.dirty, true);
});
