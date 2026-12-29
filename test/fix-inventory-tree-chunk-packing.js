'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const CLI = path.resolve(__dirname, '../bin/bug-scan.js');

function extractBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function fixture(t, files = { 'src/a.js': 'export const a = 1;\n', 'src/b.js': 'export const b = 2;\n' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-inv-pack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const store = path.join(dir, 'store');
  const cfg = path.join(dir, 'config');
  fs.mkdirSync(repo, { recursive: true });
  for (const [rel, val] of Object.entries(files)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (typeof val === 'object' && val !== null && 'content' in val) {
      fs.writeFileSync(full, val.content, val.mode ? { mode: val.mode } : undefined);
    } else {
      fs.writeFileSync(full, val);
    }
  }
  const env = { ...process.env, XDG_CONFIG_HOME: cfg, BUGSCAN_HOME: store, NODE_NO_WARNINGS: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('CODESCAN_') || k.startsWith('FAKE_') || (k.startsWith('BUGSCAN_') && k !== 'BUGSCAN_HOME')) delete env[k];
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

test('#506 shebang() inspects bounded prefix via maxBuffer and handles small, oversized, non-shebang, and missing blobs', (t) => {
  const f = fixture(t, {
    'bin/small-script': { content: '#!/bin/sh\necho ok\n', mode: 0o755 },
    'bin/big-script': { content: '#!/usr/bin/env python3\n' + '# pad\n'.repeat(20000), mode: 0o755 },
    'bin/big-nonscript': { content: 'NOT_A_SHEBANG\n' + 'x'.repeat(120000), mode: 0o755 },
    'bin/tiny': { content: '#!', mode: 0o755 },
  });
  const source = fs.readFileSync(CLI, 'utf8');
  const fnSrc = extractBlock(source, 'function shebang(', '/** Latest actual review per path');
  const ctx = { spawnSync, Buffer, repoRoot: () => f.repo };
  vm.runInNewContext(fnSrc, ctx);

  const sha = (p) => f.git('rev-parse', `HEAD:${p}`);
  assert.equal(ctx.shebang(sha('bin/small-script')), true);
  assert.equal(ctx.shebang(sha('bin/big-script')), true, 'oversized #! script must still detect shebang despite 4 KiB maxBuffer');
  assert.equal(ctx.shebang(sha('bin/big-nonscript')), false, 'oversized non-shebang blob must return false');
  assert.equal(ctx.shebang(sha('bin/tiny')), false, '2-byte "#!" has length <= 2');
  assert.equal(ctx.shebang('0000000000000000000000000000000000000000'), false, 'missing blob must return false');
});

test('#507 inventory() skips linguistFlags and shebang for --exclude and --only excluded paths while keeping out-of-scope precedence', (t) => {
  const f = fixture(t, {
    'src/in.js': 'export const x = 1;\n',
    'src/drop.js': 'export const y = 2;\n',
    'vendor/tool': { content: '#!/bin/sh\necho hi\n', mode: 0o755 },
    'other/tool': { content: '#!/bin/sh\necho hi\n', mode: 0o755 },
    'src/exec-ok': { content: '#!/bin/sh\necho ok\n', mode: 0o755 },
  });
  // End-to-end check: out-of-scope takes precedence over user-exclude, --include cannot override --exclude/--only, and included scripts still work
  f.run(['profile', 'register', 'scoped', '--prompt', 'default', '--model', 'codex:m1',
    '--only', 'src/**', '--exclude', 'src/drop.js,vendor/**', '--include', 'src/drop.js,vendor/tool,other/tool', '--no-plan']);
  const s = JSON.parse(f.run(['scan', '--type', 'bugs', '--profile', 'scoped', '--prepare', '--json'])).scanId;
  const byPath = Object.fromEntries(f.sql('SELECT path, state, reason FROM files WHERE scan_id=?', s).map((r) => [r.path, r]));
  assert.equal(byPath['src/in.js'].state, 'pending');
  assert.equal(byPath['src/exec-ok'].state, 'pending');
  assert.equal(byPath['src/drop.js'].reason, 'user-exclude');
  assert.equal(byPath['vendor/tool'].reason, 'out-of-scope');
  assert.equal(byPath['other/tool'].reason, 'out-of-scope');

  // Behavioral check: linguistFlags and shebang must NOT be invoked for excluded/out-of-scope paths
  const source = fs.readFileSync(CLI, 'utf8');
  const invSrc = extractBlock(source, 'function inventory(', 'function defaultUnit(');
  let lingCalledWith = null;
  const shebangCalledWith = [];
  const d = new DatabaseSync(':memory:');
  t.after(() => d.close());
  d.exec(`CREATE TABLE files (scan_id INTEGER, path TEXT, blob_sha TEXT, mode TEXT, bytes INTEGER,
    lang TEXT, unit TEXT, state TEXT, reason TEXT, reuse_scan_id INTEGER);`);
  const fakeTree = [
    { path: 'src/in.js', mode: '100644', sha: 's1', size: 20 },
    { path: 'src/drop.js', mode: '100644', sha: 's2', size: 20 },
    { path: 'src/exec-ok', mode: '100755', sha: 's3', size: 20 },
    { path: 'vendor/tool', mode: '100755', sha: 's4', size: 20 },
    { path: 'other/tool', mode: '100755', sha: 's5', size: 20 },
  ];
  const ctx = {
    db: () => d,
    lsTree: () => fakeTree,
    pathMatcher: (arr) => (!arr || !arr.length ? null : (p) => arr.some((g) => p.startsWith(g))),
    classifyPath: (p) => ({ code: true, lang: p.endsWith('.js') ? 'javascript' : 'script', reason: '' }),
    linguistFlags: (_c, paths) => { lingCalledWith = paths; return new Map(); },
    reviewedLookup: () => () => null,
    isPerf: () => false,
    extOf: (p) => (p.includes('.') ? p.slice(p.lastIndexOf('.')) : ''),
    shebang: (sha) => { shebangCalledWith.push(sha); return true; },
    LANG: {},
    defaultUnit: () => 'src',
  };
  vm.runInNewContext(invSrc, ctx);
  ctx.inventory({ id: 1, commit_sha: 'abc' }, { only: ['src/'], exclude: ['src/drop.js', 'vendor/'] }, 'h1');
  assert.deepEqual(lingCalledWith, ['src/in.js', 'src/exec-ok']);
  assert.deepEqual(shebangCalledWith, ['s3']);
});

test('#512 writeTree() does not emit trailing slash after /** when depth-collapsing > 400 directories', (t) => {
  const source = fs.readFileSync(CLI, 'utf8');
  const wtSrc = extractBlock(source, 'function writeTree(', 'function scanDir(');
  const d = new DatabaseSync(':memory:');
  t.after(() => d.close());
  d.exec('CREATE TABLE files (scan_id INTEGER, path TEXT, bytes INTEGER, state TEXT, reason TEXT, lang TEXT);');
  const ins = d.prepare('INSERT INTO files(scan_id,path,bytes,state,reason,lang) VALUES(1,?,100,?,NULL,?)');
  for (let i = 0; i < 405; i++) {
    ins.run(`top${i % 5}/sub${i}/file.js`, 'pending', 'javascript');
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-tree-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const ctx = { db: () => d, scanDir: () => tmpDir, path, fs };
  vm.runInNewContext(wtSrc, ctx);
  const outPath = ctx.writeTree({ id: 1 });
  const text = fs.readFileSync(outPath, 'utf8');
  assert.ok(!text.includes('/**/'), `tree.txt must not contain '/**/':\n${text}`);
  assert.match(text, /^top0\/\*\*\s+files=/m);
});

test('#533 replay requeueClaims does not revive void whole-file chunk when sliced chunks are active', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const first = Number(f.run(['start', '--profile', 'p']).match(/^scan (\d+)/m)[1]);
  f.run(['stop', '--scan', first]);
  const replay = Number(f.run(['repeat', first]).match(/^scan (\d+)/m)[1]);

  // Simulate sliced active chunks alongside a void whole-file chunk for src/a.js
  const slices = [{ start: 1, end: 1, bytes: 10 }, { start: 2, end: 2, bytes: 10 }];
  f.exec(`
    UPDATE files SET slices_json='${JSON.stringify(slices)}', slices_done='[]', state='pending' WHERE scan_id=${replay} AND path='src/a.js';
    UPDATE files SET state='reviewed' WHERE scan_id=${replay} AND path='src/b.js';
    DELETE FROM chunks WHERE scan_id=${replay};
    INSERT INTO chunks(scan_id,ord,unit,items_json,bytes,state) VALUES
      (${replay},0,'src','[{"path":"src/a.js","bytes":20}]',20,'void'),
      (${replay},1,'src','[{"path":"src/a.js","slice":0,"start":1,"end":1,"bytes":10}]',10,'pending'),
      (${replay},2,'src','[{"path":"src/a.js","slice":1,"start":2,"end":2,"bytes":10}]',10,'pending');
  `);

  f.run(['continue', '--scan', replay]);
  const pending = f.sql("SELECT items_json FROM chunks WHERE scan_id=? AND state='pending' ORDER BY id", replay)
    .flatMap((r) => JSON.parse(r.items_json));
  assert.ok(pending.every((it) => it.slice !== undefined), `void whole-file chunk must not revive alongside slices: ${JSON.stringify(pending)}`);
  assert.deepEqual(pending.map((it) => it.slice).sort((a, b) => a - b), [0, 1]);

  // Defense-in-depth (#533/#534): cmdSubmit ignores out-of-bounds/undefined item.slice against a sliced file
  // instead of polluting slices_done with null/99 and marking the file reviewed early.
  f.exec(`
    INSERT INTO chunks(id,scan_id,ord,unit,items_json,bytes,state,claimed_at,owner) VALUES
      (301,${replay},9,'src','[{"path":"src/a.js","slice":99,"start":1,"end":1,"bytes":10}]',10,'claimed','${new Date().toISOString()}',NULL);
  `);
  const submitOut = spawnSync(process.execPath, [CLI, 'submit', String(replay), '301', '--file', 'src/a.js', '--slice', '99'], {
    cwd: f.repo, env: f.env, input: '[]', encoding: 'utf8',
  });
  assert.equal(submitOut.status, 0, submitOut.stderr || submitOut.stdout);
  const fileRow = f.sql("SELECT state, slices_done FROM files WHERE scan_id=? AND path='src/a.js'", replay)[0];
  assert.equal(fileRow.state, 'partial', 'out-of-bounds slice must not mark sliced file reviewed');
  assert.deepEqual(JSON.parse(fileRow.slices_done), [], 'out-of-bounds slice must not be appended to slices_done');
});

test('#534 #536 non-replay void slice recovery rejects stale/out-of-bounds slices and allocates fresh chunk IDs', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const scan = Number(f.run(['start', '--profile', 'p']).match(/^scan (\d+)/m)[1]);
  const recent = new Date().toISOString();
  const currentSlices = [{ start: 1, end: 10, bytes: 100 }, { start: 11, end: 20, bytes: 100 }];

  // Chunk 1: live kept claim for slice 0 of src/a.js
  // Chunk 2 (void): out-of-bounds slice 2 (stale) -> must NOT revive
  // Chunk 3 (void): wrong start/end for slice 1 (stale layout) -> must NOT revive
  // Chunk 4 (void): valid unfinished slice 1 matching currentSlices[1] -> MUST revive with a NEW chunk id
  f.exec(`
    UPDATE files SET slices_json='${JSON.stringify(currentSlices)}', slices_done='[]', state='in_progress' WHERE scan_id=${scan} AND path='src/a.js';
    UPDATE files SET state='reviewed' WHERE scan_id=${scan} AND path='src/b.js';
    DELETE FROM chunks WHERE scan_id=${scan};
    INSERT INTO chunks(id,scan_id,ord,unit,items_json,bytes,state,claimed_at,owner) VALUES
      (101,${scan},0,'src','[{"path":"src/a.js","slice":0,"start":1,"end":10,"bytes":100}]',100,'claimed','${recent}','live-worker'),
      (102,${scan},1,'src','[{"path":"src/a.js","slice":2,"start":21,"end":30,"bytes":100}]',100,'void',NULL,NULL),
      (103,${scan},2,'src','[{"path":"src/a.js","slice":1,"start":11,"end":18,"bytes":80}]',80,'void',NULL,NULL),
      (104,${scan},3,'src','[{"path":"src/a.js","slice":1,"start":11,"end":20,"bytes":100}]',100,'void',NULL,NULL);
  `);

  f.run(['continue', '--scan', scan]);
  const rows = f.sql('SELECT id, state, items_json FROM chunks WHERE scan_id=? ORDER BY id', scan);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

  // Live claim stays claimed; old void rows 102/103/104 MUST stay void (never mutated back to pending in place)
  assert.equal(byId[101].state, 'claimed');
  assert.equal(byId[102].state, 'void');
  assert.equal(byId[103].state, 'void');
  assert.equal(byId[104].state, 'void', 'old void chunk ID must stay permanently void (#536)');

  // Exactly one fresh pending chunk exists with a brand-new ID > 104 containing only valid slice 1
  const pending = rows.filter((r) => r.state === 'pending');
  assert.equal(pending.length, 1);
  assert.ok(pending[0].id > 104, `expected fresh chunk ID > 104, got ${pending[0].id}`);
  assert.deepEqual(JSON.parse(pending[0].items_json), [{ path: 'src/a.js', slice: 1, start: 11, end: 20, bytes: 100 }]);

  // Expired claimed sibling connected to a live kept claim is also voided and replaced with a fresh pending ID (#536)
  const expiredTs = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
  const expiredId = pending[0].id;
  f.exec(`UPDATE chunks SET state='claimed', claimed_at='${expiredTs}', owner='stale-worker' WHERE id=${expiredId}`);
  f.run(['continue', '--scan', scan]);
  const afterExpired = f.sql('SELECT id, state, items_json FROM chunks WHERE scan_id=? ORDER BY id', scan);
  const byId2 = Object.fromEntries(afterExpired.map((r) => [r.id, r]));
  assert.equal(byId2[101].state, 'claimed');
  assert.equal(byId2[expiredId].state, 'void', 'expired claimed sibling must be voided, never reused in place');
  const freshPending = afterExpired.filter((r) => r.state === 'pending');
  assert.equal(freshPending.length, 1);
  assert.ok(freshPending[0].id > expiredId, `expected fresh chunk ID > ${expiredId}, got ${freshPending[0].id}`);
});

test('#535 requeueClaims prunes keptPaths when reserved chunks are emptied so surviving work is not stranded', (t) => {
  const f = fixture(t, {
    'src/a.js': 'export const a = 1;\n',
    'src/b.js': 'export const b = 2;\n',
    'src/c.js': 'export const c = 3;\n',
  });
  f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const scan = Number(f.run(['start', '--profile', 'p']).match(/^scan (\d+)/m)[1]);
  const recent = new Date().toISOString();

  // Chunk 201 (kept live claim): holds src/a.js slice 0
  // Chunk 202 (pending, connected to 201 via src/a.js): holds ALREADY-DONE src/a.js slice 1 + ALREADY-DONE src/b.js slice 0
  //   -> BFS adds src/b.js to keptPaths, then filtering empties chunk 202 and discards it!
  //   -> src/b.js is still state='in_progress' with slice 1 unfinished and no other chunk!
  // Without pruning keptPaths, src/b.js stays in keptPaths, never resets from in_progress, and pack() skips it!
  const slicesA = [{ start: 1, end: 5, bytes: 50 }, { start: 6, end: 10, bytes: 50 }];
  const slicesB = [{ start: 1, end: 5, bytes: 50 }, { start: 6, end: 10, bytes: 50 }];
  f.exec(`
    UPDATE files SET slices_json='${JSON.stringify(slicesA)}', slices_done='[1]', state='in_progress' WHERE scan_id=${scan} AND path='src/a.js';
    UPDATE files SET slices_json='${JSON.stringify(slicesB)}', slices_done='[0]', state='in_progress' WHERE scan_id=${scan} AND path='src/b.js';
    UPDATE files SET state='reviewed' WHERE scan_id=${scan} AND path='src/c.js';
    DELETE FROM chunks WHERE scan_id=${scan};
    INSERT INTO chunks(id,scan_id,ord,unit,items_json,bytes,state,claimed_at,owner) VALUES
      (201,${scan},0,'src','[{"path":"src/a.js","slice":0,"start":1,"end":5,"bytes":50}]',50,'claimed','${recent}','live-worker'),
      (202,${scan},1,'src','[{"path":"src/a.js","slice":1,"start":6,"end":10,"bytes":50},{"path":"src/b.js","slice":0,"start":1,"end":5,"bytes":50}]',100,'pending',NULL,NULL);
  `);

  f.run(['continue', '--scan', scan]);
  const stateB = f.sql("SELECT state FROM files WHERE scan_id=? AND path='src/b.js'", scan)[0].state;
  assert.notEqual(stateB, 'in_progress', 'src/b.js must be reset out of in_progress when its reserved chunk was emptied');
  const pendingItems = f.sql("SELECT items_json FROM chunks WHERE scan_id=? AND state='pending'", scan)
    .flatMap((r) => JSON.parse(r.items_json));
  assert.ok(pendingItems.some((it) => it.path === 'src/b.js'), `src/b.js must be repacked into pending chunks: ${JSON.stringify(pendingItems)}`);
});

test('#539 #540 packPlan enforces MAX_FILES_PER_CHUNK on large small-file groups and preserves per-file dirs when splitting cross-dir planner groups', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  const helperSrc = [
    extractBlock(source, 'const MAX_FILES_PER_CHUNK =', 'const INLINE_MAX_CHARS ='),
    extractBlock(source, 'function findMatchingBrace(', '// ------------------------------------------------------------------ arg parse'),
    extractBlock(source, 'function stemKey(', 'function sliceMatches('),
    extractBlock(source, 'function packPlan(', 'function hasClaimedChunks('),
  ].join('\n');
  const ctx = {};
  vm.runInNewContext(helperSrc, ctx);

  // #539: 45 tiny files in one planner group (total 450 bytes << 24 KB budget) must NOT form a 45-file chunk
  const groupFiles = Array.from({ length: 45 }, (_, i) => ({
    path: `src/g/f${String(i).padStart(2, '0')}.js`,
    bytes: 10,
    unit: 'src',
  }));
  const groupChunks = ctx.packPlan(groupFiles, 24 * 1024, { groups: [['src/g/**']] });
  assert.ok(groupChunks.length >= 2, `expected >= 2 chunks for 45 files, got ${groupChunks.length}`);
  for (const c of groupChunks) {
    assert.ok(c.items.length <= 30, `chunk exceeded MAX_FILES_PER_CHUNK (30): got ${c.items.length}`);
  }
  assert.equal(groupChunks.reduce((n, c) => n + c.items.length, 0), 45);

  // #539: 35 tiny same-stem files in one dir must also split to <= 30 per chunk
  const stemFiles = Array.from({ length: 35 }, (_, i) => ({
    path: `src/s/item.ext${i}`,
    bytes: 10,
    unit: 'src',
  }));
  const stemChunks = ctx.packPlan(stemFiles, 24 * 1024, null);
  assert.ok(stemChunks.length >= 2);
  for (const c of stemChunks) assert.ok(c.items.length <= 30);
  assert.equal(stemChunks.reduce((n, c) => n + c.items.length, 0), 35);

  // #540: oversized cross-directory planner group splits into per-file atoms with each file's OWN dir
  // Budget = 1000 bytes; group has alpha/a1 (400), alpha/a2 (400), zeta/z1 (400), zeta/z2 (400) -> total 1600 > 1000 -> splits!
  // With per-file dirs preserved, alpha/a1+alpha/a2 (800 <= 1000) pack together and zeta/z1+zeta/z2 (800 <= 1000) pack together.
  const crossDirFiles = [
    { path: 'alpha/sub/a1.js', bytes: 400, unit: 'core' },
    { path: 'zeta/sub/z1.js', bytes: 400, unit: 'core' },
    { path: 'alpha/sub/a2.js', bytes: 400, unit: 'core' },
    { path: 'zeta/sub/z2.js', bytes: 400, unit: 'core' },
  ];
  const splitChunks = ctx.packPlan(crossDirFiles, 1000, { groups: [['alpha/**', 'zeta/**']] });
  const groupedPaths = Array.from(splitChunks, (c) => Array.from(c.items, (i) => i.path).sort()).sort();
  assert.deepEqual(groupedPaths, [
    ['alpha/sub/a1.js', 'alpha/sub/a2.js'],
    ['zeta/sub/z1.js', 'zeta/sub/z2.js'],
  ]);

  // #539: bin/site-export.js aLayout mirrors MAX_FILES_PER_CHUNK splitting for > 30 same-stem files
  const siteSrc = fs.readFileSync(path.resolve(__dirname, '../bin/site-export.js'), 'utf8');
  const layoutSrc = [
    siteSrc.match(/^const MIN_CHUNK_KB\s*=\s*\d+;/m)[0],
    siteSrc.match(/^const MAX_FILES_PER_CHUNK\s*=\s*\d+;/m)[0],
    extractBlock(siteSrc, 'function defaultUnit(', 'function initWeights('),
  ].join('\n');
  const siteCtx = {};
  vm.runInNewContext(layoutSrc, siteCtx);
  const layout = siteCtx.aLayout(stemFiles.map((f) => ({ path: f.path, size: f.bytes })), 24);
  const chunkParts = layout.split('|').map((c) => c.split('+'));
  assert.ok(chunkParts.length >= 2, `expected aLayout to split 35 same-stem files into >= 2 chunks, got: ${layout}`);
  for (const part of chunkParts) assert.ok(part.length <= 30, `aLayout chunk exceeded 30 files: ${part.length}`);
});
