'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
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
    db.exec('CREATE TABLE data(value TEXT)'); db.prepare('INSERT INTO data VALUES(?)').run(value); db.close();
    fs.mkdirSync(path.join(dir, 'logs')); fs.writeFileSync(path.join(dir, 'logs/agent.txt'), value);
    return dir;
  };
  const rows = (dir) => {
    const db = new DatabaseSync(path.join(dir, 'codescan.db'), { readOnly: true });
    try { return db.prepare('SELECT value FROM data').all().map((r) => r.value); } finally { db.close(); }
  };
  return { cache, source, dest, env, store, rows, upgrade: (opts) => upgradeCache({ env, ...opts }) };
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
  const f = fixture(t); f.store('one'); fs.writeFileSync(path.join(f.source, 'limits.json'), 'old'); f.upgrade();
  fs.writeFileSync(path.join(f.dest, '.code-scan-upgrade.json'), JSON.stringify({ version: 1, complete: false, entries: [], stage: '.code-scan-upgrade-stage-abandoned' }));
  fs.mkdirSync(path.join(f.dest, '.code-scan-upgrade-stage-abandoned'));
  const resumed = f.upgrade(); assert.equal(resumed.imported.length, 0); assert.equal(resumed.skipped, 2);
  assert.equal(fs.existsSync(path.join(f.dest, '.code-scan-upgrade-stage-abandoned')), false);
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
