'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { upgradeCache } = require('../bin/lib/upgrade');

function fixture(t) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-upgrade-'));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const source = path.join(cache, 'code-scan'), dest = path.join(cache, 'bug-scan');
  fs.mkdirSync(source);
  const env = { XDG_CACHE_HOME: cache };
  const store = (name, root = source, value = 'saved') => {
    const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, 'codescan.db'));
    try {
      db.exec('CREATE TABLE data(value TEXT)'); db.prepare('INSERT INTO data VALUES(?)').run(value);
    } finally { db.close(); }
    fs.mkdirSync(path.join(dir, 'logs')); fs.writeFileSync(path.join(dir, 'logs/agent.txt'), value);
    return dir;
  };
  const rows = (dir) => {
    const db = new DatabaseSync(path.join(dir, 'codescan.db'), { readOnly: true });
    try { return db.prepare('SELECT value FROM data').all().map((r) => r.value); } finally { db.close(); }
  };
  return { cache, source, dest, env, store, rows, upgrade: (opts) => upgradeCache({ env, ...opts }) };
}

for (const direction of ['destination-inside-source', 'source-inside-destination']) test(`upgrade rejects overlapping real cache roots: ${direction}`, (t) => {
  const f = fixture(t);
  if (direction === 'destination-inside-source') {
    const store = f.store('nested'); fs.symlinkSync(store, f.dest);
  } else {
    fs.rmSync(f.source, { recursive: true }); fs.mkdirSync(f.dest);
    const inside = f.store('nested', f.dest); fs.symlinkSync(inside, f.source);
  }
  assert.throws(() => f.upgrade(), /cache roots overlap/);
  assert.ok(!fs.existsSync(path.join(f.dest, '.code-scan-upgrade-lock.db')));
});

for (const direction of ['same', 'destination-inside-source', 'source-inside-destination']) {
  for (const name of ['linked', 'group/linked']) test(`upgrade rejects ${name} resolving to overlapping storage: ${direction}`, (t) => {
    const f = fixture(t);
    let linked;
    if (direction === 'same') linked = f.store('bug-scan', f.cache, 'current');
    else if (direction === 'destination-inside-source') {
      linked = f.store('external', f.cache);
      fs.symlinkSync(f.store('nested', linked, 'current'), f.dest);
    } else {
      f.store('bug-scan', f.cache, 'current');
      linked = f.store('nested', f.dest);
    }
    const alias = path.join(f.source, name);
    fs.mkdirSync(path.dirname(alias), { recursive: true }); fs.symlinkSync(linked, alias);
    // Fail safely if the overlap check regresses, before any recursive snapshot can start.
    const mkdtemp = fs.mkdtempSync;
    fs.mkdtempSync = () => { throw new Error('unexpected staging before overlap check'); };
    try { assert.throws(() => f.upgrade(), /cache roots overlap/); }
    finally { fs.mkdtempSync = mkdtemp; }
    assert.deepEqual(f.rows(f.dest), ['current']);
    assert.deepEqual(f.rows(linked), direction === 'same' ? ['current'] : ['saved']);
    assert.equal(fs.readdirSync(f.dest).some((entry) => entry.startsWith('.code-scan-upgrade-stage-')), false);
    fs.rmSync(path.join(f.source, name.split('/')[0]), { recursive: true });
    f.store('valid');
    const resumed = f.upgrade({ automatic: true });
    assert.equal(resumed.imported.length, 1); assert.deepEqual(f.rows(path.join(f.dest, 'valid')), ['saved']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dest, '.code-scan-upgrade.json'))).complete, true);
  });
}

test('upgrade imports every store, logs, artifacts, root files and symlinks; repeats safely', (t) => {
  const f = fixture(t); f.store('one'); f.store('two');
  fs.writeFileSync(path.join(f.source, 'rate-limits-test.json'), '{"limit":5}');
  fs.symlinkSync('one/logs/agent.txt', path.join(f.source, 'latest'));
  const first = f.upgrade(); assert.equal(first.imported.length, 4);
  for (const name of ['one', 'two']) {
    assert.deepEqual(f.rows(path.join(f.dest, name)), ['saved']);
    assert.equal(fs.readFileSync(path.join(f.dest, name, 'logs/agent.txt'), 'utf8'), 'saved');
    assert.deepEqual(f.rows(path.join(f.source, name)), ['saved']);
  }
  assert.equal(fs.readFileSync(path.join(f.dest, 'rate-limits-test.json'), 'utf8'), '{"limit":5}');
  assert.equal(fs.readlinkSync(path.join(f.dest, 'latest')), 'one/logs/agent.txt');
  const again = f.upgrade(); assert.equal(again.imported.length, 0); assert.equal(again.skipped, 4);
});

test('upgrade snapshots committed WAL data without copying SQLite sidecars', (t) => {
  const f = fixture(t), dir = f.store('live');
  const db = new DatabaseSync(path.join(dir, 'codescan.db'));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO data VALUES('wal')");
    f.upgrade();
    assert.deepEqual(f.rows(path.join(f.dest, 'live')), ['saved', 'wal']);
    assert.equal(fs.existsSync(path.join(f.dest, 'live/codescan.db-wal')), false);
    assert.equal(fs.existsSync(path.join(f.dest, 'live/codescan.db-shm')), false);
    assert.equal(f.upgrade().imported.length, 0);
  } finally { db.close(); }
});

test('upgrade ignores empty SQLite sidecars created while reading a closed WAL store', (t) => {
  const f = fixture(t), dir = f.store('closed');
  const db = new DatabaseSync(path.join(dir, 'codescan.db')); db.exec('PRAGMA journal_mode=WAL'); db.close();
  f.upgrade(); assert.equal(f.upgrade().imported.length, 0);
});

test('upgrade preserves conflicting stores and root files, then imports changed legacy data', (t) => {
  const f = fixture(t); f.store('shared'); f.store('shared', f.dest, 'current');
  fs.writeFileSync(path.join(f.source, 'limits.json'), 'old'); fs.writeFileSync(path.join(f.dest, 'limits.json'), 'new');
  const first = f.upgrade(); assert.equal(first.imported.length, 2);
  assert.ok(first.imported.every((e) => e.archived));
  assert.deepEqual(f.rows(path.join(f.dest, 'shared')), ['current']);
  assert.deepEqual(f.rows(first.imported.find((e) => e.name === 'shared').destination), ['saved']);
  assert.equal(fs.readFileSync(path.join(f.dest, 'limits.json'), 'utf8'), 'new');
  fs.writeFileSync(path.join(f.source, 'shared/logs/agent.txt'), 'later');
  assert.equal(f.upgrade({ automatic: true }).imported.length, 0);
  const later = f.upgrade(); assert.equal(later.imported.length, 1);
  assert.equal(fs.readFileSync(path.join(later.imported[0].destination, 'logs/agent.txt'), 'utf8'), 'later');
  assert.equal(f.upgrade().imported.length, 0);
});

test('upgrade recovers publication before journal update and cleans interrupted staging', (t) => {
  const f = fixture(t); f.store('one'); fs.writeFileSync(path.join(f.source, 'limits.json'), 'old');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { rename(from, to); if (to === path.join(f.dest, 'one')) throw new Error('interrupted after publication'); };
  try { assert.throws(() => f.upgrade(), /interrupted after publication/); } finally { fs.renameSync = rename; }
  const journal = path.join(f.dest, '.code-scan-upgrade.json'), saved = JSON.parse(fs.readFileSync(journal));
  saved.stage = '.code-scan-upgrade-stage-abandoned'; fs.writeFileSync(journal, JSON.stringify(saved));
  fs.mkdirSync(path.join(f.dest, '.code-scan-upgrade-stage-abandoned'));
  const resumed = f.upgrade(); assert.equal(resumed.imported.length, 0); assert.equal(resumed.skipped, 2);
  assert.equal(fs.existsSync(path.join(f.dest, '.code-scan-upgrade-stage-abandoned')), false);
});

test('upgrade preserves legacy files and directories named like old import markers', (t) => {
  const f = fixture(t); f.store('one'); f.store('two');
  fs.writeFileSync(path.join(f.source, 'one/.code-scan-import.json'), 'original data');
  fs.mkdirSync(path.join(f.source, 'two/.code-scan-import.json'));
  fs.writeFileSync(path.join(f.source, 'two/.code-scan-import.json/keep'), 'original directory');
  f.upgrade();
  assert.equal(fs.readFileSync(path.join(f.dest, 'one/.code-scan-import.json'), 'utf8'), 'original data');
  assert.equal(fs.readFileSync(path.join(f.dest, 'two/.code-scan-import.json/keep'), 'utf8'), 'original directory');
});

test('upgrade publishes readable non-writable source directories as a non-root user', { skip: process.platform === 'win32' }, (t) => {
  const f = fixture(t), old = f.store('readonly'), target = path.join(f.dest, 'readonly');
  fs.chmodSync(old, 0o555);
  const helper = path.join(f.cache, 'helper'); fs.mkdirSync(helper);
  for (const name of ['upgrade.js', 'identity.js']) fs.copyFileSync(path.join(__dirname, '../bin/lib', name), path.join(helper, name));
  const root = process.getuid() === 0;
  if (root) fs.chmodSync(f.cache, 0o777);
  try {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(helper, 'upgrade.js'))}).upgradeCache({env:${JSON.stringify(f.env)}})`],
      { encoding: 'utf8', timeout: 15000, ...(root ? { uid: 65534, gid: 65534 } : {}) });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.rows(target), ['saved']); assert.equal(fs.statSync(target).mode & 0o777, 0o755);
    assert.equal(fs.statSync(old).mode & 0o777, 0o555);
  } finally {
    fs.chmodSync(old, 0o755); if (fs.existsSync(target)) fs.chmodSync(target, 0o755);
  }
});

test('upgrade keeps originals and prior imports when a corrupt database interrupts migration', (t) => {
  const f = fixture(t); f.store('a-good');
  const broken = path.join(f.source, 'z-broken'); fs.mkdirSync(broken); fs.writeFileSync(path.join(broken, 'codescan.db'), 'broken');
  assert.throws(() => f.upgrade(), /not a database/);
  assert.deepEqual(f.rows(path.join(f.dest, 'a-good')), ['saved']);
  assert.equal(fs.existsSync(path.join(f.dest, 'z-broken')), false);
  assert.equal(fs.readFileSync(path.join(broken, 'codescan.db'), 'utf8'), 'broken');
  fs.rmSync(broken, { recursive: true }); f.store('z-broken');
  const resumed = f.upgrade({ automatic: true }); assert.equal(resumed.imported.length, 1); assert.equal(resumed.skipped, 1);
});

test('upgrade handles aliases of the same cache directory without self-importing', (t) => {
  const f = fixture(t); f.store('one'); fs.symlinkSync(f.source, f.dest);
  assert.equal(f.upgrade().imported.length, 0);
  assert.deepEqual(fs.readdirSync(f.source), ['one']);
});

test('upgrade preserves existing and imported stores whose names resemble staging directories', (t) => {
  const f = fixture(t), name = '.code-scan-upgrade-stage-custom';
  f.store(name, f.dest, 'current'); f.store(name); f.store('other');
  const imported = f.upgrade().imported.find((e) => e.name === name);
  assert.ok(imported.archived); assert.deepEqual(f.rows(path.join(f.dest, name)), ['current']);
  assert.deepEqual(f.rows(imported.destination), ['saved']);
  f.upgrade(); assert.deepEqual(f.rows(path.join(f.dest, name)), ['current']);
  assert.deepEqual(f.rows(imported.destination), ['saved']);
});

test('upgrade distinguishes artifacts and directories from real SQLite files and sidecars', (t) => {
  const f = fixture(t), dir = f.store('one'); f.store('codescan.db'); f.store('codescan.db-wal');
  for (const name of ['codescan.db', 'codescan.db-wal', 'codescan.db-shm', 'codescan.db-journal']) {
    const folder = path.join(dir, 'chunks/1', name); fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'source.js'), 'source artifact');
    const file = path.join(dir, 'chunks/2', name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'text artifact');
  }
  f.upgrade();
  for (const name of ['codescan.db', 'codescan.db-wal', 'codescan.db-shm', 'codescan.db-journal']) {
    assert.equal(fs.readFileSync(path.join(f.dest, 'one/chunks/1', name, 'source.js'), 'utf8'), 'source artifact');
    assert.equal(fs.readFileSync(path.join(f.dest, 'one/chunks/2', name), 'utf8'), 'text artifact');
  }
  assert.deepEqual(f.rows(path.join(f.dest, 'codescan.db')), ['saved']);
  assert.deepEqual(f.rows(path.join(f.dest, 'codescan.db-wal')), ['saved']);
});

test('upgrade archives legal long ASCII and Unicode names within filesystem limits', (t) => {
  const f = fixture(t);
  for (const name of ['a'.repeat(240), '界'.repeat(80)]) { f.store(name); f.store(name, f.dest, 'current'); }
  const result = f.upgrade(); assert.equal(result.imported.length, 2);
  for (const entry of result.imported) {
    assert.ok(Buffer.byteLength(path.basename(entry.destination)) <= 255);
    assert.deepEqual(f.rows(entry.destination), ['saved']);
    assert.deepEqual(f.rows(path.join(f.dest, entry.name)), ['current']);
  }
  assert.equal(f.upgrade().imported.length, 0);
});

for (const name of ['linked', 'group/linked', 'db-link']) test(`upgrade snapshots ${name} independently of its original`, (t) => {
  const f = fixture(t), external = f.store('external', f.cache);
  const old = path.join(f.source, name); fs.mkdirSync(path.dirname(old), { recursive: true });
  if (name === 'db-link') { fs.mkdirSync(old); fs.symlinkSync(path.join(external, 'codescan.db'), path.join(old, 'codescan.db')); }
  else fs.symlinkSync(external, old);
  f.upgrade(); const imported = path.join(f.dest, name);
  assert.ok(fs.lstatSync(imported).isDirectory()); assert.ok(fs.lstatSync(path.join(imported, 'codescan.db')).isFile());
  assert.deepEqual(f.rows(imported), ['saved']);
  const db = new DatabaseSync(path.join(external, 'codescan.db')); db.exec("INSERT INTO data VALUES('later')"); db.close();
  assert.deepEqual(f.rows(imported), ['saved']);
});

test('explicit upgrade detects changed contents with identical sizes and timestamps', (t) => {
  const f = fixture(t), file = path.join(f.source, 'limits.json');
  fs.writeFileSync(file, 'old'); fs.utimesSync(file, 1000000000, 1000000000); f.upgrade();
  fs.writeFileSync(file, 'new'); fs.utimesSync(file, 1000000000, 1000000000);
  const result = f.upgrade(); assert.equal(result.imported.length, 1); assert.ok(result.imported[0].archived);
  assert.equal(fs.readFileSync(result.imported[0].destination, 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(f.dest, 'limits.json'), 'utf8'), 'old');
});

test('upgrade detects later committed WAL data behind a database-file symlink', (t) => {
  const f = fixture(t), external = f.store('external', f.cache), old = path.join(f.source, 'linked'); fs.mkdirSync(old);
  fs.symlinkSync(path.join(external, 'codescan.db'), path.join(old, 'codescan.db'));
  const db = new DatabaseSync(path.join(external, 'codescan.db'));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO data VALUES('first')");
    f.upgrade(); db.exec("INSERT INTO data VALUES('later')");
    const result = f.upgrade(); assert.equal(result.imported.length, 1);
    assert.deepEqual(f.rows(result.imported[0].destination), ['saved', 'first', 'later']);
    assert.deepEqual(f.rows(path.join(f.dest, 'linked')), ['saved', 'first']);
  } finally { db.close(); }
});

for (const method of ['statSync', 'lstatSync']) test(`upgrade retries WAL removal during ${method}`, (t) => {
  const f = fixture(t), dir = f.store('live'), wal = path.join(dir, 'codescan.db-wal');
  let db = new DatabaseSync(path.join(dir, 'codescan.db'));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO data VALUES('committed')");
  const original = fs[method]; let interrupted = false;
  fs[method] = (file, ...args) => {
    if (!interrupted && String(file) === wal) { interrupted = true; db.close(); db = null; }
    return original(file, ...args);
  };
  try {
    const result = f.upgrade(); assert.equal(result.imported.length, 1); assert.ok(interrupted);
    assert.deepEqual(f.rows(path.join(f.dest, 'live')), ['saved', 'committed']);
  } finally { fs[method] = original; if (db) db.close(); }
});

test('concurrent upgrades publish each entry once', async (t) => {
  const f = fixture(t); for (let i = 0; i < 8; i++) f.store(`store-${i}`);
  const modulePath = require.resolve('../bin/lib/upgrade');
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(modulePath)}).upgradeCache({env:${JSON.stringify(f.env)}})))`], { timeout: 15000, killSignal: 'SIGKILL' });
    let out = '', err = ''; child.stdout.on('data', (s) => { out += s; }); child.stderr.on('data', (s) => { err += s; });
    child.on('error', reject); child.on('close', (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
  });
  const settled = await Promise.allSettled([run(), run(), run()]);
  const results = settled.map((r) => { assert.equal(r.status, 'fulfilled', r.reason?.message); return r.value; });
  assert.equal(results.reduce((n, r) => n + r.imported.length, 0), 8);
  for (let i = 0; i < 8; i++) assert.deepEqual(f.rows(path.join(f.dest, `store-${i}`)), ['saved']);
  assert.equal(fs.readdirSync(f.dest).some((n) => n.startsWith('legacy-')), false);
});

function checkout(t) {
  const f = fixture(t), cwd = path.join(f.cache, 'checkout');
  fs.mkdirSync(cwd);
  const env = { ...process.env, ...f.env, BUGSCAN_HOME: '', BUGSCAN_READONLY_REPO: '',
    GIT_AUTHOR_NAME: 'fixture', GIT_COMMITTER_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'test@example.org', GIT_COMMITTER_EMAIL: 'test@example.org' };
  const command = (exe, args) => spawnSync(exe, args, { cwd, env, encoding: 'utf8', timeout: 10000 });
  const git = (...args) => {
    const r = command('git', args); assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  git('init', '-q');
  const cli = (...args) => command(process.execPath, [require.resolve('../bin/bug-scan.js'), ...args]);
  return { ...f, cwd, git, cli };
}

test('a profile registered on an unborn branch survives the first commit', (t) => {
  const f = checkout(t);
  const result = f.cli('profile', 'register', 'before-commit', '--prompt', 'default', '--model', 'opus');
  assert.equal(result.status, 0, result.stderr);
  f.git('commit', '--allow-empty', '-m', 'initial');
  const profiles = f.cli('profile', 'list');
  assert.equal(profiles.status, 0, profiles.stderr);
  assert.match(profiles.stdout, /before-commit@1/);
});

test('merging an earlier-sorting unrelated root preserves the checkout store', (t) => {
  const f = checkout(t), { repositoryKey } = require('../bin/lib/repository');
  const tree = f.git('write-tree');
  const [other, first] = ['one', 'two'].map(msg => f.git('commit-tree', tree, '-m', msg)).sort();
  f.git('update-ref', 'HEAD', first);
  const key = repositoryKey(f.cwd, false);
  assert.ok(!fs.existsSync(path.join(f.cwd, '.git/bug-scan-store-key')));
  assert.equal(repositoryKey(f.cwd), key);
  f.git('merge', '--allow-unrelated-histories', '-m', 'join', other);
  assert.deepEqual(f.git('rev-list', '--max-parents=0', 'HEAD').split('\n').sort(), [other, first]);
  assert.equal(repositoryKey(f.cwd, false), key);
});

test('automatic and explicit import failures leave unimported diagnostic stores untouched', (t) => {
  const f = checkout(t);
  f.git('commit', '--allow-empty', '-m', 'first');
  const key = require('../bin/lib/repository').repositoryKey(f.cwd, false);
  const legacy = path.join(f.store(key), 'codescan.db'), before = fs.readFileSync(legacy);
  fs.mkdirSync(path.join(f.source, '!broken'));
  fs.writeFileSync(path.join(f.source, '!broken/codescan.db'), 'not a database');
  for (const args of [['profile', 'list'], ['upgrade']]) {
    const result = f.cli(...args);
    assert.notEqual(result.status, 0); assert.match(result.stderr, /not a database/);
    assert.deepEqual(fs.readFileSync(legacy), before);
  }
});

for (const edited of [false, true]) test(`recover an interrupted archive receipt (edited=${edited})`, (t) => {
  const f = fixture(t);
  f.store('z'); f.store('z', f.dest, 'current');
  const rename = fs.renameSync;
  let archive;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (path.basename(to).startsWith('legacy-z-')) { archive = to; throw new Error('publication interrupted'); }
  };
  try { assert.throws(() => f.upgrade(), /publication interrupted/); } finally { fs.renameSync = rename; }
  f.store('a');
  const log = path.join(archive, 'logs/agent.txt');
  if (edited) fs.writeFileSync(log, 'edited');
  const result = f.upgrade({ automatic: true });
  assert.deepEqual(result.imported.map(e => e.name), edited ? ['a', 'z'] : ['a']);
  assert.equal(result.skipped, edited ? 0 : 1);
  if (edited) {
    assert.equal(fs.readFileSync(log, 'utf8'), 'edited');
    assert.deepEqual(f.rows(result.imported[1].destination), ['saved']);
  }
  assert.deepEqual(f.rows(archive), ['saved']);
  assert.deepEqual(f.rows(path.join(f.dest, 'z')), ['current']);
  assert.equal(f.upgrade().imported.length, 0);
});

test('restoring a previous legacy archive reuses its receipt and imports later entries', (t) => {
  const f = fixture(t), original = f.store('a'), backup = path.join(f.cache, 'backup');
  f.store('a', f.dest, 'current');
  const first = f.upgrade().imported[0];
  fs.renameSync(original, backup);
  f.store('a', f.source, 'updated');
  const second = f.upgrade().imported[0];
  fs.renameSync(original, path.join(f.cache, 'updated'));
  fs.renameSync(backup, original);
  f.store('z');
  assert.deepEqual(f.upgrade().imported.map(e => e.name), ['z']);
  assert.deepEqual(f.rows(first.destination), ['saved']);
  assert.deepEqual(f.rows(second.destination), ['updated']);
});

test('first lookup after a multi-root merge pins the store before later merges', (t) => {
  const f = checkout(t), { repositoryKey } = require('../bin/lib/repository');
  const tree = f.git('write-tree');
  const [later, first, other] = ['one', 'two', 'three'].map(msg => f.git('commit-tree', tree, '-m', msg)).sort();
  f.git('update-ref', 'HEAD', first);
  f.git('merge', '--allow-unrelated-histories', '-m', 'join', other);
  const key = repositoryKey(f.cwd);
  f.git('merge', '--allow-unrelated-histories', '-m', 'join again', later);
  assert.equal(repositoryKey(f.cwd, false), key);
});

test('checkpointing committed WAL frames does not publish a duplicate archive', (t) => {
  const f = fixture(t), dir = f.store('live'), file = path.join(dir, 'codescan.db');
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO data VALUES('wal')");
    assert.ok(fs.statSync(file + '-wal').size);
    f.upgrade();
  } finally { db.close(); }
  assert.ok(!fs.existsSync(file + '-wal'));
  assert.equal(f.upgrade().imported.length, 0);
  assert.deepEqual(f.rows(path.join(f.dest, 'live')), ['saved', 'wal']);
  const changed = new DatabaseSync(file);
  try { changed.exec("INSERT INTO data VALUES('changed')"); } finally { changed.close(); }
  const result = f.upgrade();
  assert.equal(result.imported.length, 1);
  assert.deepEqual(f.rows(result.imported[0].destination), ['saved', 'wal', 'changed']);
});

for (const conflict of [false, true]) test(`a missing nested store triggers a fresh snapshot (conflict=${conflict})`, (t) => {
  const f = fixture(t);
  f.store('group/a'); f.store('group/b');
  if (conflict) f.store('group/b', f.dest, 'current');
  const original = f.upgrade().imported[0].destination;
  fs.rmSync(path.join(original, 'a'), { recursive: true });
  const result = f.upgrade();
  assert.equal(result.imported.length, 1);
  assert.deepEqual(f.rows(path.join(result.imported[0].destination, 'a')), ['saved']);
  assert.deepEqual(f.rows(path.join(original, 'b')), ['saved']);
  if (conflict) assert.deepEqual(f.rows(path.join(f.dest, 'group/b')), ['current']);
  assert.equal(f.upgrade().imported.length, 0);
});

test('matching store links still require an independent snapshot', (t) => {
  const f = fixture(t), external = f.store('external', f.cache);
  fs.mkdirSync(f.dest);
  for (const root of [f.source, f.dest]) fs.symlinkSync(external, path.join(root, 'linked'));
  const result = f.upgrade();
  assert.equal(result.imported.length, 1);
  assert.ok(result.imported[0].archived);
  assert.equal(f.upgrade().imported.length, 0);
  fs.rmSync(external, { recursive: true });
  assert.deepEqual(f.rows(result.imported[0].destination), ['saved']);
});

test('an unreadable store marker in a shared checkout falls back to the root key', (t) => {
  const f = checkout(t), { repositoryKey } = require('../bin/lib/repository');
  f.git('commit', '--allow-empty', '-m', 'first');
  const key = repositoryKey(f.cwd);
  const marker = path.join(f.cwd, '.git/bug-scan-store-key');
  const read = fs.readFileSync;
  fs.readFileSync = (file, ...args) => {
    if (file === marker) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return read(file, ...args);
  };
  try {
    assert.equal(repositoryKey(f.cwd), key);
    assert.equal(repositoryKey(f.cwd, false), key);
  } finally { fs.readFileSync = read; }
});

test('an unborn orphan branch cannot pin the path key over existing history', (t) => {
  const f = checkout(t), { repositoryKey } = require('../bin/lib/repository');
  f.git('commit', '--allow-empty', '-m', 'first');
  const established = repositoryKey(f.cwd, false), branch = f.git('branch', '--show-current');
  f.git('switch', '--orphan', 'new-history');
  repositoryKey(f.cwd);
  assert.ok(!fs.existsSync(path.join(f.cwd, '.git/bug-scan-store-key')));
  f.git('switch', branch);
  assert.equal(repositoryKey(f.cwd), established);
});

for (const shallow of [false, true]) test(`a committed orphan cannot pin its store for unrelated existing branches (shallow=${shallow})`, (t) => {
  const f = checkout(t), { repositoryKey } = require('../bin/lib/repository');
  f.git('commit', '--allow-empty', '-m', 'first');
  if (shallow) fs.writeFileSync(path.join(f.cwd, '.git/shallow'), f.git('rev-parse', 'HEAD') + '\n');
  const established = repositoryKey(f.cwd, false), branch = f.git('branch', '--show-current');
  f.git('switch', '--orphan', 'new-history');
  f.git('commit', '--allow-empty', '-m', 'independent');
  assert.notEqual(repositoryKey(f.cwd), established);
  assert.ok(!fs.existsSync(path.join(f.cwd, '.git/bug-scan-store-key')));
  f.git('switch', branch);
  assert.equal(repositoryKey(f.cwd), established);
});

test('an unrelated remote-tracking root does not prevent pinning the current local branch', (t) => {
  const f = checkout(t), { repositoryKey } = require('../bin/lib/repository');
  const tree = f.git('write-tree');
  const [other, first] = ['one', 'two'].map(msg => f.git('commit-tree', tree, '-m', msg)).sort();
  f.git('update-ref', 'HEAD', first);
  f.git('update-ref', 'refs/remotes/origin/other', other);
  const key = repositoryKey(f.cwd);
  assert.equal(fs.readFileSync(path.join(f.cwd, '.git/bug-scan-store-key'), 'utf8').trim(), key);
  f.git('merge', '--allow-unrelated-histories', '-m', 'join', 'refs/remotes/origin/other');
  assert.equal(repositoryKey(f.cwd), key);
});

test('default store selection never writes to legacy store after a cache directory conflict (#388)', (t) => {
  const f = checkout(t);
  const { repositoryKey } = require('../bin/lib/repository');
  const { storeDirectory } = require('../bin/lib/identity');
  f.git('commit', '--allow-empty', '-m', 'first');
  const key = repositoryKey(f.cwd, false);
  const legacyDir = path.join(f.source, key);
  const reg = spawnSync(process.execPath, [require.resolve('../bin/bug-scan.js'), 'profile', 'register', 'legacy-prof', '--prompt', 'default', '--model', 'opus'],
    { cwd: f.cwd, env: { ...process.env, ...f.env, BUGSCAN_HOME: legacyDir }, encoding: 'utf8', timeout: 10000 });
  assert.equal(reg.status, 0, reg.stderr);
  const legacyDb = path.join(legacyDir, 'codescan.db'), legacyBefore = fs.readFileSync(legacyDb);
  // Before conflict or upgrade, storeDirectory falls back to legacy store.
  assert.equal(storeDirectory(key, f.env), legacyDir);
  // Conflicting destination directory without codescan.db.
  const currentDir = path.join(f.dest, key);
  fs.mkdirSync(currentDir, { recursive: true });
  fs.writeFileSync(path.join(currentDir, 'keep'), 'current');
  assert.equal(storeDirectory(key, f.env), currentDir);
  // Default CLI write runs automatic upgrade, archives legacy store, and writes only to bug-scan/<key>.
  const created = f.cli('profile', 'register', 'fresh-prof', '--prompt', 'default', '--model', 'opus');
  assert.equal(created.status, 0, created.stderr);
  assert.deepEqual(fs.readFileSync(legacyDb), legacyBefore);
  assert.equal(fs.readFileSync(path.join(currentDir, 'keep'), 'utf8'), 'current');
  assert.ok(fs.existsSync(path.join(currentDir, 'codescan.db')));
  const listed = f.cli('profile', 'list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /fresh-prof@1/);
  assert.doesNotMatch(listed.stdout, /legacy-prof@1/);
  const archiveName = fs.readdirSync(f.dest).find((n) => n.startsWith(`legacy-${key}-`));
  assert.ok(archiveName, 'expected archived legacy store');
  const archivedList = spawnSync(process.execPath, [require.resolve('../bin/bug-scan.js'), 'profile', 'list'],
    { cwd: f.cwd, env: { ...process.env, ...f.env, BUGSCAN_HOME: path.join(f.dest, archiveName) }, encoding: 'utf8', timeout: 10000 });
  assert.equal(archivedList.status, 0, archivedList.stderr);
  assert.match(archivedList.stdout, /legacy-prof@1/);
  // Even if bug-scan/<key> is later removed, completed upgrade prevents falling back to code-scan/<key>.
  fs.rmSync(currentDir, { recursive: true, force: true });
  assert.equal(storeDirectory(key, f.env), currentDir);
});

test('two shallow branch tips still pin the initial store key across unshallow (#389)', (t) => {
  const f = checkout(t), { repositoryKey } = require('../bin/lib/repository');
  const gitEnv = { ...process.env, ...f.env, BUGSCAN_HOME: '', BUGSCAN_READONLY_REPO: '',
    GIT_AUTHOR_NAME: 'fixture', GIT_COMMITTER_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'test@example.org', GIT_COMMITTER_EMAIL: 'test@example.org' };
  const gitAt = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  const cliAt = (cwd, ...args) => spawnSync(process.execPath, [require.resolve('../bin/bug-scan.js'), ...args],
    { cwd, env: gitEnv, encoding: 'utf8', timeout: 10000 });
  // Build upstream with shared root and two branches at different tips.
  gitAt(f.cwd, 'commit', '--allow-empty', '-m', 'root');
  const mainBranch = gitAt(f.cwd, 'branch', '--show-current');
  gitAt(f.cwd, 'commit', '--allow-empty', '-m', 'main-tip');
  gitAt(f.cwd, 'checkout', '-q', '-b', 'feature', 'HEAD~1');
  gitAt(f.cwd, 'commit', '--allow-empty', '-m', 'feature-tip');
  gitAt(f.cwd, 'checkout', '-q', mainBranch);
  // Clone depth 1 with both branches as local shallow tips.
  const shallow = path.join(f.cache, 'shallow');
  gitAt(f.cache, 'clone', '-q', '--depth', '1', '--no-single-branch', `file://${f.cwd}`, shallow);
  gitAt(shallow, 'checkout', '-q', '-b', 'feature', 'origin/feature');
  gitAt(shallow, 'checkout', '-q', mainBranch);
  assert.equal(gitAt(shallow, 'rev-list', '--max-parents=0', '--branches', 'HEAD').split('\n').length, 2);
  // Register a profile before unshallowing; key must be pinned and survive unshallow.
  const reg = cliAt(shallow, 'profile', 'register', 'shallow-saved', '--prompt', 'default', '--model', 'opus');
  assert.equal(reg.status, 0, reg.stderr);
  const pinned = fs.readFileSync(path.join(shallow, '.git/bug-scan-store-key'), 'utf8').trim();
  assert.match(pinned, /^[0-9a-f]{12}$/);
  gitAt(shallow, 'fetch', '-q', '--unshallow');
  assert.equal(repositoryKey(shallow, false), pinned);
  const listed = cliAt(shallow, 'profile', 'list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /shallow-saved@1/);
  // Genuine orphan histories remain unpinned even in a shallow clone.
  gitAt(f.cwd, 'switch', '--orphan', 'docs');
  gitAt(f.cwd, 'commit', '--allow-empty', '-m', 'orphan-root');
  gitAt(f.cwd, 'switch', mainBranch);
  const shallowOrphan = path.join(f.cache, 'shallow-orphan');
  gitAt(f.cache, 'clone', '-q', '--depth', '1', '--no-single-branch', `file://${f.cwd}`, shallowOrphan);
  gitAt(shallowOrphan, 'checkout', '-q', '-b', 'docs', 'origin/docs');
  repositoryKey(shallowOrphan);
  assert.equal(fs.existsSync(path.join(shallowOrphan, '.git/bug-scan-store-key')), false);
  // Even from the truncated shallow main branch, a rootless orphan in .git/shallow blocks pinning.
  gitAt(shallowOrphan, 'checkout', '-q', mainBranch);
  repositoryKey(shallowOrphan);
  assert.equal(fs.existsSync(path.join(shallowOrphan, '.git/bug-scan-store-key')), false);
  // A local unshallow orphan branch also blocks pinning from the shallow main branch.
  gitAt(shallowOrphan, 'switch', '--orphan', 'local-orphan');
  gitAt(shallowOrphan, 'commit', '--allow-empty', '-m', 'local-orphan-commit');
  gitAt(shallowOrphan, 'checkout', '-q', mainBranch);
  repositoryKey(shallowOrphan);
  assert.equal(fs.existsSync(path.join(shallowOrphan, '.git/bug-scan-store-key')), false);
});

for (const name of ['group', 'outer/group']) test(`upgrade snapshots symlinked group of nested stores independently (${name}) (#390)`, (t) => {
  const f = fixture(t);
  const extGroup = path.join(f.cache, 'ext-group');
  f.store('a', extGroup, 'alpha');
  f.store('b', extGroup, 'beta');
  const alias = path.join(f.source, name);
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(extGroup, alias);
  const first = f.upgrade();
  assert.equal(first.imported.length, 1);
  const imported = path.join(f.dest, name);
  assert.ok(fs.lstatSync(imported).isDirectory());
  for (const [sub, expected] of [['a', 'alpha'], ['b', 'beta']]) {
    assert.ok(fs.lstatSync(path.join(imported, sub, 'codescan.db')).isFile());
    assert.deepEqual(f.rows(path.join(imported, sub)), [expected]);
  }
  // Mutating original nested DB does not affect snapshot and is detected on next upgrade.
  const db = new DatabaseSync(path.join(extGroup, 'a/codescan.db'));
  try { db.exec("INSERT INTO data VALUES('updated')"); } finally { db.close(); }
  assert.deepEqual(f.rows(path.join(imported, 'a')), ['alpha']);
  const second = f.upgrade();
  assert.equal(second.imported.length, 1);
  assert.ok(second.imported[0].archived);
  const updatedBase = name === 'group' ? second.imported[0].destination : path.join(second.imported[0].destination, 'group');
  assert.deepEqual(f.rows(path.join(updatedBase, 'a')), ['alpha', 'updated']);
  // Removing the external original leaves imported snapshots readable.
  fs.rmSync(extGroup, { recursive: true, force: true });
  assert.deepEqual(f.rows(path.join(imported, 'a')), ['alpha']);
  assert.deepEqual(f.rows(path.join(imported, 'b')), ['beta']);
});

test('upgrade rejects symlinked group of nested stores overlapping destination (#390)', (t) => {
  const f = fixture(t);
  f.store('nested', f.dest, 'current');
  fs.symlinkSync(f.dest, path.join(f.source, 'group'));
  assert.throws(() => f.upgrade(), /cache roots overlap/);
});

test('upgrade ignores unreadable subdirs inside unrelated directory symlinks (#390)', { skip: process.platform === 'win32' }, (t) => {
  const f = fixture(t);
  const misc = path.join(f.cache, 'misc'), secret = path.join(misc, 'secret');
  fs.mkdirSync(secret, { recursive: true });
  fs.writeFileSync(path.join(secret, 'data.txt'), 'private');
  fs.symlinkSync(misc, path.join(f.source, 'misc-link'));
  f.store('good');
  fs.chmodSync(secret, 0o000);
  const helper = path.join(f.cache, 'helper'); fs.mkdirSync(helper);
  for (const name of ['upgrade.js', 'identity.js']) fs.copyFileSync(path.join(__dirname, '../bin/lib', name), path.join(helper, name));
  const root = process.getuid() === 0;
  if (root) fs.chmodSync(f.cache, 0o777);
  try {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(helper, 'upgrade.js'))}).upgradeCache({env:${JSON.stringify(f.env)}})`],
      { encoding: 'utf8', timeout: 15000, ...(root ? { uid: 65534, gid: 65534 } : {}) });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.rows(path.join(f.dest, 'good')), ['saved']);
    assert.ok(fs.lstatSync(path.join(f.dest, 'misc-link')).isSymbolicLink());
    assert.equal(fs.readlinkSync(path.join(f.dest, 'misc-link')), misc);
  } finally {
    fs.chmodSync(secret, 0o755);
  }
});

test('upgrade produces a writable database from a read-only backup as a non-root user (#391)', { skip: process.platform === 'win32' }, (t) => {
  const f = fixture(t), old = f.store('ro-db'), oldDb = path.join(old, 'codescan.db'), target = path.join(f.dest, 'ro-db');
  fs.chmodSync(oldDb, 0o444);
  const helper = path.join(f.cache, 'helper'); fs.mkdirSync(helper);
  for (const name of ['upgrade.js', 'identity.js']) fs.copyFileSync(path.join(__dirname, '../bin/lib', name), path.join(helper, name));
  const root = process.getuid() === 0;
  if (root) fs.chmodSync(f.cache, 0o777);
  try {
    const script = [
      `const { upgradeCache } = require(${JSON.stringify(path.join(helper, 'upgrade.js'))});`,
      `const { DatabaseSync } = require('node:sqlite');`,
      `upgradeCache({ env: ${JSON.stringify(f.env)} });`,
      `const db = new DatabaseSync(${JSON.stringify(path.join(target, 'codescan.db'))});`,
      `try { db.exec("INSERT INTO data VALUES('writable')"); } finally { db.close(); }`,
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', script],
      { encoding: 'utf8', timeout: 15000, ...(root ? { uid: 65534, gid: 65534 } : {}) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.statSync(path.join(target, 'codescan.db')).mode & 0o777, 0o644);
    assert.equal(fs.statSync(oldDb).mode & 0o777, 0o444);
    assert.deepEqual(f.rows(target), ['saved', 'writable']);
  } finally {
    fs.chmodSync(oldDb, 0o644);
    if (fs.existsSync(path.join(target, 'codescan.db'))) fs.chmodSync(path.join(target, 'codescan.db'), 0o644);
  }
});

test('upgrade rewrites relative log links when conflicting stores are archived (#392)', (t) => {
  const f = fixture(t);
  f.store('one', f.source, 'old-log');
  f.store('one', f.dest, 'current-log');
  fs.symlinkSync('one/logs/agent.txt', path.join(f.source, 'latest'));
  fs.symlinkSync('latest', path.join(f.source, 'alias'));
  fs.symlinkSync('../outside.txt', path.join(f.source, 'external-rel'));
  const first = f.upgrade();
  const archivedOne = first.imported.find((e) => e.name === 'one');
  assert.ok(archivedOne.archived);
  const expectedTarget = path.join(path.basename(archivedOne.destination), 'logs/agent.txt');
  assert.equal(fs.readlinkSync(path.join(f.dest, 'latest')), expectedTarget);
  assert.equal(fs.readFileSync(path.join(f.dest, 'latest'), 'utf8'), 'old-log');
  assert.equal(fs.readlinkSync(path.join(f.dest, 'alias')), 'latest');
  assert.equal(fs.readlinkSync(path.join(f.dest, 'external-rel')), '../outside.txt');
  assert.equal(f.upgrade().imported.length, 0);
  // Updating the legacy store archives a new snapshot and archives a matching updated link.
  fs.writeFileSync(path.join(f.source, 'one/logs/agent.txt'), 'newer-log');
  const second = f.upgrade();
  const archivedOne2 = second.imported.find((e) => e.name === 'one');
  const archivedLatest = second.imported.find((e) => e.name === 'latest');
  const archivedAlias = second.imported.find((e) => e.name === 'alias');
  assert.ok(archivedOne2?.archived);
  assert.ok(archivedLatest?.archived);
  assert.ok(archivedAlias?.archived);
  assert.equal(fs.readlinkSync(archivedLatest.destination), path.join(path.basename(archivedOne2.destination), 'logs/agent.txt'));
  assert.equal(fs.readFileSync(archivedLatest.destination, 'utf8'), 'newer-log');
  assert.equal(fs.readlinkSync(archivedAlias.destination), path.basename(archivedLatest.destination));
  // Previous destination link stays intact pointing to the first archived snapshot.
  assert.equal(fs.readFileSync(path.join(f.dest, 'latest'), 'utf8'), 'old-log');
  assert.equal(f.upgrade().imported.length, 0);
});

test('upgrade preserves existing destination latest link when both store and link conflict (#392)', (t) => {
  const f = fixture(t);
  f.store('one', f.source, 'old-log');
  f.store('one', f.dest, 'current-log');
  fs.symlinkSync('one/logs/agent.txt', path.join(f.source, 'latest'));
  fs.symlinkSync('one/logs/agent.txt', path.join(f.dest, 'latest'));
  const result = f.upgrade();
  const archivedOne = result.imported.find((e) => e.name === 'one');
  const archivedLatest = result.imported.find((e) => e.name === 'latest');
  assert.ok(archivedOne.archived);
  assert.ok(archivedLatest.archived);
  assert.equal(fs.readlinkSync(path.join(f.dest, 'latest')), 'one/logs/agent.txt');
  assert.equal(fs.readFileSync(path.join(f.dest, 'latest'), 'utf8'), 'current-log');
  assert.equal(fs.readlinkSync(archivedLatest.destination), path.join(path.basename(archivedOne.destination), 'logs/agent.txt'));
  assert.equal(fs.readFileSync(archivedLatest.destination, 'utf8'), 'old-log');
  assert.equal(f.upgrade().imported.length, 0);
});

test('upgrade rewrites cross-entry nested directory symlinks and leaves external followed-link symlinks intact (#392)', (t) => {
  const f = fixture(t);
  // Directory alpha sorts before zeta; alpha/latest targets ../zeta/logs/agent.txt, and dir/ref targets archived top-level latest.
  const alpha = f.store('alpha', f.source, 'alpha-val');
  f.store('zeta', f.source, 'old-zeta');
  f.store('zeta', f.dest, 'current-zeta');
  fs.symlinkSync('../zeta/logs/agent.txt', path.join(alpha, 'latest'));
  fs.symlinkSync('zeta/logs/agent.txt', path.join(f.source, 'latest'));
  fs.symlinkSync('zeta/logs/agent.txt', path.join(f.dest, 'latest'));
  const dir = f.store('dir', f.source, 'dir-val');
  fs.symlinkSync('../latest', path.join(dir, 'ref'));
  // Followed external group symlink contains a relative symlink ../zeta/readme.txt outside legacyRoot; must NOT be rewritten.
  const extGroup = path.join(f.cache, 'ext-group');
  f.store('sub', extGroup, 'sub-val');
  fs.symlinkSync('../zeta/readme.txt', path.join(extGroup, 'note'));
  fs.symlinkSync(extGroup, path.join(f.source, 'group'));
  const result = f.upgrade();
  const archivedZeta = result.imported.find((e) => e.name === 'zeta');
  const archivedLatest = result.imported.find((e) => e.name === 'latest');
  assert.ok(archivedZeta?.archived);
  assert.ok(archivedLatest?.archived);
  assert.equal(fs.readlinkSync(path.join(f.dest, 'alpha/latest')), path.join('..', path.basename(archivedZeta.destination), 'logs/agent.txt'));
  assert.equal(fs.readFileSync(path.join(f.dest, 'alpha/latest'), 'utf8'), 'old-zeta');
  assert.equal(fs.readlinkSync(path.join(f.dest, 'dir/ref')), path.join('..', path.basename(archivedLatest.destination)));
  assert.equal(fs.readFileSync(path.join(f.dest, 'dir/ref'), 'utf8'), 'old-zeta');
  assert.equal(fs.readlinkSync(path.join(f.dest, 'group/note')), '../zeta/readme.txt');
  assert.equal(f.upgrade().imported.length, 0);
});

test('signature and upgrade tolerate dangling symlink and directory sidecar entries (#445)', (t) => {
  const f = fixture(t);
  const dangling = f.store('dangling');
  fs.symlinkSync('missing-wal', path.join(dangling, 'codescan.db-wal'));
  fs.symlinkSync('missing-journal', path.join(dangling, 'codescan.db-journal'));
  const first = f.upgrade();
  assert.equal(first.imported.length, 1);
  assert.deepEqual(f.rows(path.join(f.dest, 'dangling')), ['saved']);
  assert.equal(fs.lstatSync(path.join(f.dest, 'dangling/codescan.db-wal'), { throwIfNoEntry: false }), undefined);
  assert.equal(fs.lstatSync(path.join(f.dest, 'dangling/codescan.db-journal'), { throwIfNoEntry: false }), undefined);
  assert.equal(f.upgrade().imported.length, 0);
  // Directories at -wal / -journal must not throw EISDIR in signature(); SQLite handles the DB open.
  for (const suffix of ['-wal', '-journal']) {
    const f2 = fixture(t), dirStore = f2.store('dir-sidecar');
    fs.mkdirSync(path.join(dirStore, `codescan.db${suffix}`));
    assert.throws(() => f2.upgrade(), (e) => e.code === 'ERR_SQLITE_ERROR');
  }
});

test('snapshot does not copy symlinked sidecars into migrated store directories (#444)', (t) => {
  const f = fixture(t), ext = f.store('ext-db', f.cache);
  const db = new DatabaseSync(path.join(ext, 'codescan.db'));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO data VALUES('wal')");
    // Store with symlinked codescan.db and live symlinked -wal, -shm, and -journal sidecars.
    const linkedDb = path.join(f.source, 'linked-db-sidecars');
    fs.mkdirSync(linkedDb);
    fs.symlinkSync(path.join(ext, 'codescan.db'), path.join(linkedDb, 'codescan.db'));
    fs.symlinkSync(path.join(ext, 'codescan.db-wal'), path.join(linkedDb, 'codescan.db-wal'));
    fs.symlinkSync(path.join(ext, 'codescan.db-shm'), path.join(linkedDb, 'codescan.db-shm'));
    fs.symlinkSync(path.join(ext, 'codescan.db-wal'), path.join(linkedDb, 'codescan.db-journal'));
    // Regular store with dangling symlinked -wal, -shm, and -journal sidecars.
    const regular = f.store('regular-dangling-sidecars');
    for (const suffix of ['-wal', '-shm', '-journal']) {
      fs.symlinkSync(`missing${suffix}`, path.join(regular, `codescan.db${suffix}`));
    }
    const result = f.upgrade();
    assert.equal(result.imported.length, 2);
    assert.deepEqual(f.rows(path.join(f.dest, 'linked-db-sidecars')), ['saved', 'wal']);
    assert.deepEqual(f.rows(path.join(f.dest, 'regular-dangling-sidecars')), ['saved']);
    for (const name of ['linked-db-sidecars', 'regular-dangling-sidecars']) {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        assert.equal(fs.lstatSync(path.join(f.dest, name, `codescan.db${suffix}`), { throwIfNoEntry: false }), undefined);
      }
    }
    assert.equal(f.upgrade().imported.length, 0);
  } finally { db.close(); }
});

test('upgrade skips top-level sidecars when legacy root codescan.db is a symlink (#443)', (t) => {
  const f = fixture(t), ext = f.store('external', f.cache);
  const db = new DatabaseSync(path.join(ext, 'codescan.db'));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO data VALUES('wal')");
    fs.symlinkSync(path.join(ext, 'codescan.db'), path.join(f.source, 'codescan.db'));
    fs.writeFileSync(path.join(f.source, 'codescan.db-wal'), 'stray-wal');
    fs.writeFileSync(path.join(f.source, 'codescan.db-shm'), 'stray-shm');
    fs.symlinkSync(path.join(ext, 'codescan.db-wal'), path.join(f.source, 'codescan.db-journal'));
    const result = f.upgrade();
    assert.equal(result.imported.length, 1);
    assert.equal(result.imported[0].name, 'codescan.db');
    assert.deepEqual(f.rows(f.dest), ['saved', 'wal']);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      assert.equal(fs.lstatSync(path.join(f.dest, `codescan.db${suffix}`), { throwIfNoEntry: false }), undefined);
    }
    const journal = JSON.parse(fs.readFileSync(path.join(f.dest, '.code-scan-upgrade.json'), 'utf8'));
    assert.deepEqual(journal.entries.map((e) => e.name), ['codescan.db']);
    assert.equal(f.upgrade().imported.length, 0);
  } finally { db.close(); }
});
