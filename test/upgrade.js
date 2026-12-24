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
