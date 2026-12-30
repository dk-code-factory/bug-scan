'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const TEST_PAT = require('../bin/lib/test-path');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin/bug-scan.js');

const BUG = {
  line: 1,
  severity: 'high',
  type: 'logic',
  category: 'logic',
  title: 'missing validation allows invalid state',
  detail: 'input is used without bounds check',
  evidence: 'line 1 dereferences unchecked input',
};

function fixture(t, files = { 'src/a.js': 'const x = 1;\nexport default x;\n' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-fix-'));
  const repo = path.join(dir, 'repo');
  const store = path.join(dir, 'store');
  const home = path.join(dir, 'home');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const env = {
    ...process.env,
    BUGSCAN_HOME: store,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  delete env.CODESCAN_HOME;

  const git = (args) => {
    const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(['init', '-q']);
  git(['remote', 'add', 'origin', 'https://github.com/acme/sample.git']);

  const write = (rel, content, commit = true) => {
    const p = path.join(repo, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    if (commit) {
      git(['add', rel]);
      git(['commit', '-q', '-m', `update ${rel}`]);
    }
  };

  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(repo, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  git(['add', '.']);
  git(['commit', '-q', '-m', 'init']);

  const cmd = (args, input, opts = {}) => {
    const cliArgs = opts.noC ? args.map(String) : ['-C', opts.cwd || repo, ...args.map(String)];
    return spawnSync(process.execPath, [CLI, ...cliArgs], {
      cwd: opts.spawnCwd || repo,
      env: { ...env, ...(opts.env || {}) },
      encoding: 'utf8',
      input: input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input),
    });
  };
  const run = (args, input, opts = {}) => {
    const r = cmd(args, input, opts);
    if (r.status !== 0) throw new Error(`cli ${args.join(' ')} failed (${r.status}): ${r.stderr}\n${r.stdout}`);
    return r.stdout;
  };
  const db = () => new DatabaseSync(path.join(store, 'codescan.db'));
  const sql = (query, ...params) => {
    const d = db();
    try { return d.prepare(query).all(...params); }
    finally { d.close(); }
  };
  const exec = (query) => {
    const d = db();
    try { d.exec(query); }
    finally { d.close(); }
  };
  const profile = (name = 'p', extra = []) => {
    run(['profile', 'register', name, '--prompt', 'default', '--model', 'claude:opus', '--no-plan', ...extra]);
  };
  const start = (profName = 'p', extra = []) => {
    const out = run(['start', '--profile', profName, ...extra]);
    return Number(out.match(/^scan (\d+)/m)[1]);
  };
  const drain = (scanId, payload = []) => {
    for (;;) {
      const c = run(['claim', scanId]);
      if (/^NONE/.test(c.trim())) break;
      const chunkId = Number(c.match(/^CHUNK (\d+)/m)[1]);
      const items = JSON.parse(sql('SELECT items_json FROM chunks WHERE id=?', chunkId)[0].items_json);
      for (const it of items) {
        const body = typeof payload === 'function' ? payload(it.path, chunkId) : payload;
        run(['submit', scanId, chunkId, '--file', it.path], body);
      }
    }
  };

  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, repo, store, home, env, git, write, cmd, run, db, sql, exec, profile, start, drain };
}

function makeFakeBin(dir, name, script) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const p = path.join(binDir, name);
  fs.writeFileSync(p, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
  return { binDir, p };
}

// ---------------------------------------------------------------------------
// #420: Relative BUGSCAN_HOME resolves once and directs claims to the same DB
// ---------------------------------------------------------------------------
test('#420: relative BUGSCAN_HOME from repo subdirectory keeps coordinator and claim on same DB', (t) => {
  const f = fixture(t, { 'sub/a.js': 'const a = 1;\n' });
  const subDir = path.join(f.repo, 'sub');
  const fakeCodex = makeFakeBin(f.dir, 'fake-codex', `
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('codex 0.0.1'); process.exit(0); }
    let prompt = '';
    if (!process.stdin.isTTY) prompt = require('node:fs').readFileSync(0, 'utf8');
    if (!prompt) prompt = args[args.length - 1] || '';
    const m = prompt.match(/^Reply with exactly one JSON object[^\\n]*\\n(\\{.*\\})$/m);
    const keys = m ? Object.keys(JSON.parse(m[1].replace(/\\[ \\]/g, '[]'))) : ['sub/a.js'];
    const payload = Object.fromEntries(keys.map((k) => [k, []]));
    const MCP = require(${JSON.stringify(path.join(ROOT, 'test/fake-runners/mcp-client.js'))});
    (async () => {
      const c = await MCP.client(MCP.config('codex', args));
      try { await c.request('tools/call', { name: 'submit_result', arguments: { result: payload } }); }
      finally { c.close(); }
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: JSON.stringify(payload) } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));
    })();
  `);
  const relEnv = { BUGSCAN_HOME: './rel-state', BUGSCAN_CODEX_BIN: fakeCodex.p };
  f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:gpt-5.4', '--no-plan'], undefined, { noC: true, spawnCwd: subDir, env: relEnv });
  const startOut = f.run(['start', '--profile', 'p'], undefined, { noC: true, spawnCwd: subDir, env: relEnv });
  const scanId = Number(startOut.match(/^scan (\d+)/m)[1]);
  const runOut = f.run(['run', scanId, '--concurrency', '1', '--threshold-usd=off'], undefined, { noC: true, spawnCwd: subDir, env: relEnv });
  assert.doesNotMatch(runOut, /chunks remain/, runOut);
  const subDb = new DatabaseSync(path.join(subDir, 'rel-state', 'codescan.db'));
  try {
    assert.equal(subDb.prepare('SELECT status FROM scans WHERE id=?').get(scanId).status, 'done', runOut);
  } finally {
    subDb.close();
  }
  assert.equal(fs.existsSync(path.join(f.repo, 'rel-state', 'codescan.db')), false);
});

// ---------------------------------------------------------------------------
// #421: latestScan skips deleted stub scans
// ---------------------------------------------------------------------------
test('#421: default restart, status, and files skip deleted scan stubs', (t) => {
  const f = fixture(t);
  f.profile('alpha');
  f.profile('beta', ['--prompt', 'security']);
  const s1 = f.start('alpha');
  f.drain(s1, []);
  const s2 = f.start('beta');
  f.drain(s2, [BUG]);
  const findingId = f.sql('SELECT id FROM findings')[0].id;
  // Annotate the unique finding in s2 so `scans rm` keeps s2 as a deleted stub.
  f.run(['triage', findingId, '--set', 'confirmed', '--note', 'keep stub']);
  f.run(['scans', 'rm', s2]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', s2)[0].status, 'deleted');

  // Unqualified status and files must select retained scan s1 (alpha), not deleted stub s2.
  assert.match(f.run(['status']), new RegExp(`scan ${s1}\\b.*profile=alpha`));
  assert.match(f.run(['files']), new RegExp(`scan ${s1}:`));

  // Unqualified restart must restart alpha (s1), not deleted beta (s2).
  const restartOut = f.run(['restart', '--force']);
  assert.match(restartOut, /profile=alpha@1/);
  assert.doesNotMatch(restartOut, /profile=beta@1/);
});

// ---------------------------------------------------------------------------
// #422: Reclaimed anonymous replay chunks reject stale reviewer submissions
// ---------------------------------------------------------------------------
test('#422: reclaimed anonymous replay chunk rejects late submission from previous reviewer', (t) => {
  const f = fixture(t);
  f.profile();
  const s1 = f.start();
  f.drain(s1, []);
  const repOut = f.run(['repeat', s1]);
  const rep = Number(repOut.match(/^scan (\d+)/m)[1]);

  // First anonymous reviewer claims chunk.
  const c1 = Number(f.run(['claim', rep]).match(/^CHUNK (\d+)/m)[1]);
  // Stop --now and continue; replacement anonymous reviewer claims.
  f.run(['stop', '--scan', rep, '--now']);
  f.run(['continue', '--scan', rep]);
  const c2 = Number(f.run(['claim', rep]).match(/^CHUNK (\d+)/m)[1]);
  assert.notEqual(c1, c2, 'reclaimed replay chunk must receive a distinct chunk ID');

  // Late submission from first anonymous reviewer must be rejected.
  const stale = f.cmd(['submit', rep, c1, '--file', 'src/a.js'], []);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /no longer accepts submissions/);
  assert.equal(f.sql("SELECT state FROM files WHERE scan_id=? AND path='src/a.js'", rep)[0].state, 'in_progress');

  // Replacement anonymous reviewer submits real finding and succeeds.
  f.run(['submit', rep, c2, '--file', 'src/a.js'], [BUG]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', rep)[0].status, 'done');
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 1);

  // Also test graceful stop + continue --reclaim path.
  const rep2 = Number(f.run(['repeat', s1]).match(/^scan (\d+)/m)[1]);
  const c3 = Number(f.run(['claim', rep2]).match(/^CHUNK (\d+)/m)[1]);
  f.run(['stop', '--scan', rep2]);
  f.run(['continue', '--scan', rep2, '--reclaim']);
  const c4 = Number(f.run(['claim', rep2]).match(/^CHUNK (\d+)/m)[1]);
  assert.notEqual(c3, c4);
  assert.notEqual(f.cmd(['submit', rep2, c3, '--file', 'src/a.js'], []).status, 0);
  f.run(['submit', rep2, c4, '--file', 'src/a.js'], []);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', rep2)[0].status, 'done');
});

// ---------------------------------------------------------------------------
// #423: Scan creation enforces label uniqueness and rejects numeric labels
// ---------------------------------------------------------------------------
test('#423: scan creation enforces label uniqueness and rejects numeric labels across all paths', (t) => {
  const f = fixture(t);
  f.profile('p1');
  f.profile('p2', ['--prompt', 'security']);

  // Legacy start with label 'nightly' succeeds.
  const s1 = f.start('p1', ['--label', 'nightly']);
  // Starting another profile with the same label must fail.
  const dup = f.cmd(['start', '--profile', 'p2', '--label', 'nightly']);
  assert.notEqual(dup.status, 0);
  assert.match(dup.stderr, /already scan/);

  // Multi-profile batch with duplicate labels must fail cleanly without creating any scan.
  const before = f.sql('SELECT COUNT(*) n FROM scans')[0].n;
  const dupBatch = f.cmd(['start', '--profile', 'p1,p2', '--new', '--label', 'dup,dup']);
  assert.notEqual(dupBatch.status, 0);
  assert.match(dupBatch.stderr, /duplicate label/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, before);

  // Canonical `scan` rejects numeric labels and duplicate labels.
  const numScan = f.cmd(['scan', '--profile', 'p2', '--prepare', '--label', '12345', '--json']);
  assert.notEqual(numScan.status, 0);
  assert.match(numScan.stdout + numScan.stderr, /cannot be a number/);

  const dupScan = f.cmd(['scan', '--profile', 'p2', '--prepare', '--label', 'nightly', '--json']);
  assert.notEqual(dupScan.status, 0);
  assert.match(dupScan.stdout + dupScan.stderr, /already scan/);

  // Same-commit `repeat` rejects numeric and duplicate labels.
  f.drain(s1, []);
  const numRep = f.cmd(['repeat', s1, '--label', '999']);
  assert.notEqual(numRep.status, 0);
  assert.match(numRep.stderr, /cannot be a number/);

  const dupRep = f.cmd(['repeat', s1, '--label', 'nightly']);
  assert.notEqual(dupRep.status, 0);
  assert.match(dupRep.stderr, /already scan/);
});

// ---------------------------------------------------------------------------
// #424: Incremental --replan stays active when excluded files changed
// ---------------------------------------------------------------------------
test('#424: incremental restart --replan stays active so planner can include changed unknown-ext files', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a = 1;\n', 'src/rules.custom': 'rule v1\n' });
  f.run(['profile', 'register', 'planned', '--prompt', 'default', '--model', 'claude:opus']);
  const s1 = f.start('planned');
  // First scan's planner promotes src/rules.custom.
  f.run(['apply-plan', s1], { include: [{ glob: 'src/rules.custom', reason: 'product rules' }] });
  f.drain(s1, []);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', s1)[0].status, 'done');

  // Change ONLY the unknown-extension file and restart with --replan.
  f.write('src/rules.custom', 'rule v2\n');
  const out = f.run(['restart', '--profile', 'planned', '--replan']);
  const s2 = Number(out.match(/^scan (\d+)/m)[1]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', s2)[0].status, 'active');
  const next = JSON.parse(out.match(/^NEXT (.+)$/m)[1]);
  assert.equal(next.plan, true);

  // Applying a new plan that includes src/rules.custom creates a chunk for it.
  f.run(['apply-plan', s2], { include: [{ glob: 'src/rules.custom', reason: 'product rules' }] });
  assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='pending'", s2)[0].n, 1);
  f.drain(s2, []);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', s2)[0].status, 'done');
});

// ---------------------------------------------------------------------------
// #425: Repeating a batch follower before plan adoption is refused
// ---------------------------------------------------------------------------
test('#425: repeating a batch follower before plan adoption is rejected instead of producing empty done scan', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a = 1;\n', 'src/b.js': 'const b = 2;\n' });
  f.run(['profile', 'register', 'lead', '--prompt', 'default', '--model', 'claude:opus']);
  f.run(['profile', 'register', 'foll', '--prompt', 'security', '--model', 'claude:sonnet']);
  const out = f.run(['start', '--profile', 'lead,foll']);
  const ids = [...out.matchAll(/^scan (\d+)/gm)].map((m) => Number(m[1]));
  assert.equal(ids.length, 2);
  const [leadId, followerId] = ids;

  // Before leader plans, repeating follower must fail cleanly.
  const badRep = f.cmd(['repeat', followerId]);
  assert.notEqual(badRep.status, 0);
  assert.match(badRep.stderr, /waiting to adopt the plan/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, 2);

  // Once leader applies plan, follower adopts it and can be repeated normally.
  f.run(['apply-plan', leadId], {});
  const goodRep = Number(f.run(['repeat', followerId]).match(/^scan (\d+)/m)[1]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', goodRep)[0].status, 'active');
  assert.ok(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='pending'", goodRep)[0].n > 0);

  // A stopped unplanned zero-chunk scan (e.g. #424 --replan waiting for planner) must also be refused.
  const f2 = fixture(t, { 'src/a.js': 'const a = 1;\n', 'src/rules.custom': 'v1\n' });
  f2.run(['profile', 'register', 'planned', '--prompt', 'default', '--model', 'claude:opus']);
  const first = f2.start('planned');
  f2.run(['apply-plan', first], { include: [{ glob: 'src/rules.custom', reason: 'rules' }] });
  f2.drain(first, []);
  f2.write('src/rules.custom', 'v2\n');
  const replan = Number(f2.run(['restart', '--profile', 'planned', '--replan']).match(/^scan (\d+)/m)[1]);
  f2.run(['stop', '--scan', replan]);
  const badStopped = f2.cmd(['repeat', replan]);
  assert.notEqual(badStopped.status, 0);
  assert.match(badStopped.stderr, /waiting for planning/);
});

// ---------------------------------------------------------------------------
// #426: Out-of-order older review finishing last marks finding gone
// ---------------------------------------------------------------------------
test('#426: older review finishing after newer clean review marks newly inserted finding gone', (t) => {
  const f = fixture(t, { 'src/a.js': 'const buggy = true;\n' });
  f.profile();
  const s1 = f.start();
  const c1 = Number(f.run(['claim', s1]).match(/^CHUNK (\d+)/m)[1]);

  // Fix the file in a newer commit and repeat scan s1 at the new commit.
  f.write('src/a.js', 'const fixed = true;\n');
  const s2 = Number(f.run(['repeat', s1, '--commit', 'HEAD']).match(/^scan (\d+)/m)[1]);
  // Newer scan s2 finishes cleanly first.
  f.drain(s2, []);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', s2)[0].status, 'done');

  // Older scan s1 now submits the finding on the older blob.
  f.run(['submit', s1, c1, '--file', 'src/a.js'], [BUG]);
  const rows = f.sql('SELECT id, gone_scan FROM findings');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].gone_scan, s2, 'finding must be marked gone by the newer clean review');
  // Default query must NOT report it as current.
  assert.match(f.run(['query']), /no findings match/);
  // --gone query still surfaces it historically.
  assert.match(f.run(['query', '--gone']), /missing validation/);

  // Cross-profile out-of-order: p1 inserts #1 on C1 (B1) and marks fixed; p2 holds C1 (B1),
  // p2 finishes C2 (B2) cleanly first, then p2 submits #1 on C1 -> must set gone_scan and NOT reopen fixed.
  const f2 = fixture(t, { 'src/a.js': 'const buggy = true;\n' });
  f2.profile('p1');
  f2.profile('p2', ['--prompt', 'security']);
  const p1s1 = f2.start('p1');
  f2.drain(p1s1, [BUG]);
  const fid = f2.sql('SELECT id FROM findings')[0].id;
  f2.run(['triage', fid, '--set', 'fixed']);
  const p2s1 = f2.start('p2');
  const p2c1 = Number(f2.run(['claim', p2s1]).match(/^CHUNK (\d+)/m)[1]);
  f2.write('src/a.js', 'const fixed = true;\n');
  const p2s2 = Number(f2.run(['repeat', p2s1, '--commit', 'HEAD']).match(/^scan (\d+)/m)[1]);
  f2.drain(p2s2, []);
  f2.run(['submit', p2s1, p2c1, '--file', 'src/a.js'], [BUG]);
  const row = f2.sql('SELECT triage, gone_scan FROM findings WHERE id=?', fid)[0];
  assert.equal(row.gone_scan, p2s2, 'cross-profile late submission must record gone_scan from newer clean scan');
  assert.equal(row.triage, 'fixed', 'cross-profile late submission must not reopen fixed finding');
});

// ---------------------------------------------------------------------------
// #427: Invalid --threshold-usd on calibrate start preserves running calibration
// ---------------------------------------------------------------------------
test('#427: invalid calibrate start --threshold-usd preserves existing running calibration', (t) => {
  // Need >= 2 * medium (8KB) = 16KB of code so calibration actually starts.
  const files = {};
  for (let i = 0; i < 6; i++) files[`src/f${i}.js`] = `// file ${i}\n` + 'const v = 123456789;\n'.repeat(200);
  const f = fixture(t, files);
  f.run(['calibrate', 'start', '--model', 'opus', '--medium', '8']);
  const before = f.sql('SELECT * FROM calibrations');
  assert.equal(before.length, 1);
  assert.equal(before[0].status, 'running');

  for (const bad of ['-1', 'invalid', 'Infinity']) {
    const r = f.cmd(['calibrate', 'start', '--model', 'opus', '--medium', '8', `--threshold-usd=${bad}`]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /threshold-usd/);
    assert.deepEqual(f.sql('SELECT * FROM calibrations'), before);
  }
});

// ---------------------------------------------------------------------------
// #428: Retyping a bug finding as performance keeps it visible in its own scan
// ---------------------------------------------------------------------------
test('#428: retyping a bug finding to performance keeps it visible in its scan, status, and advance', (t) => {
  const f = fixture(t);
  f.profile();
  const s1 = f.start();
  f.drain(s1, [BUG]);
  const id = f.sql('SELECT id FROM findings')[0].id;
  f.run(['confirm', id, '--set', 'confirmed']);
  f.run(['findings', 'retype', 'performance', '--ids', String(id), '--json']);

  // Canonical findings list on the original bug scan still returns it.
  const listed = JSON.parse(f.run(['findings', 'list', '--scan', s1, '--json']));
  assert.equal(listed.count, 1);
  assert.equal(listed.results[0].id, id);
  assert.equal(listed.results[0].type, 'performance');
  assert.equal(listed.results[0].annotations.confirmation, 'confirmed');

  // Legacy query (with and without --scan) and status still include it and preserve confirmation.
  const qScan = JSON.parse(f.run(['query', '--scan', s1, '--format', 'json']));
  assert.equal(qScan.length, 1);
  assert.equal(qScan[0].confirmation, 'confirmed');
  const qDefault = JSON.parse(f.run(['query', '--format', 'json']));
  assert.equal(qDefault.length, 1);
  assert.match(f.run(['status']), /all findings \(open\+confirmed\): 1/);

  // advance --all-ready --dry-run still selects it.
  const adv = JSON.parse(f.run(['advance', '--scan', s1, '--all-ready', '--dry-run', '--json']));
  assert.ok(adv.selection.some((x) => x.findingId === id));

  // verify-prompt still treats the retyped bug finding as a bug, NOT a performance bottleneck.
  const sha = f.git(['rev-parse', 'HEAD']);
  const vp = f.run(['verify-prompt', id, '--repo', 'acme/sample', '--base', sha, '--worktree', f.repo]);
  assert.match(vp, /You are verifying ONE suspected bug/);
  assert.doesNotMatch(vp, /performance bottleneck/);

  // perf show rejects a retyped bug finding.
  const ps = f.cmd(['perf', 'show', id]);
  assert.notEqual(ps.status, 0);
  assert.match(ps.stderr, /no performance finding/);

  // Rescanning the same bug still deduplicates to the existing finding ID instead of creating a duplicate row.
  f.write('src/a.js', '// shift\nconst x = 1;\nexport default x;\n');
  const s2 = Number(f.run(['restart']).match(/^scan (\d+)/m)[1]);
  f.drain(s2, [{ ...BUG, line: 2, title: 'missing validation allows invalid state in module' }]);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 1);
});

// ---------------------------------------------------------------------------
// #429: Later rescans do not alter reported locations in comparisons of older scans
// ---------------------------------------------------------------------------
test('#429: compare of older scans uses saved observation locations after a later rescan moves the line', (t) => {
  const lines = Array.from({ length: 30 }, (_, i) => `const v${i + 1} = ${i + 1};`).join('\n') + '\n';
  const f = fixture(t, { 'src/a.js': lines });
  f.profile('p1');
  f.profile('p2', ['--prompt', 'security']);

  const s1 = f.start('p1');
  f.drain(s1, [{ ...BUG, line: 10, end_line: 10, title: 'unchecked integer overflow in parser' }]);
  const s2 = f.start('p2');
  f.drain(s2, [{ ...BUG, line: 10, end_line: 10, title: 'unchecked integer overflow in parser' }]);

  // Edit file shifting the line down, then rescan p1 reporting it at line 20.
  f.write('src/a.js', '// shift\n'.repeat(10) + lines);
  const s3 = Number(f.run(['restart', '--profile', 'p1']).match(/^scan (\d+)/m)[1]);
  f.drain(s3, [{ ...BUG, line: 20, end_line: 20, title: 'unchecked integer overflow in parser' }]);

  // Finding table now has line=20, but compare s1 s2 must report line=10 consistently!
  assert.equal(f.sql('SELECT line FROM findings')[0].line, 20);
  const cmp = JSON.parse(f.run(['compare', s1, s2, '--json']));
  assert.equal(cmp.clusters.length, 1);
  assert.equal(cmp.clusters[0].line, 10);
  assert.equal(cmp.clusters[0].seenBy[String(s1)].line, 10);
  assert.equal(cmp.clusters[0].seenBy[String(s2)].line, 10);
});

// ---------------------------------------------------------------------------
// #430: Saved drafts cannot be published after finding is dismissed or deleted
// ---------------------------------------------------------------------------
test('#430: file-gh skips dismissed, reopened, deleted, or gone findings and supports --triage all', (t) => {
  const f = fixture(t, {
    'src/a.js': 'const a = 1;\n',
    'src/b.js': 'const b = 2;\n',
    'src/c.js': 'const c = 3;\n',
    'src/d.js': 'const d = 4;\n',
  });
  const ghLog = path.join(f.dir, 'gh.log');
  const fakeGh = makeFakeBin(f.dir, 'gh', `
    require('node:fs').appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    console.log('https://github.com/acme/sample/issues/99');
  `);
  const ghEnv = { PATH: `${fakeGh.binDir}:${f.env.PATH}` };

  f.profile();
  const s1 = f.start();
  f.drain(s1, (p) => [{ ...BUG, title: `bug in ${p}` }]);
  const [id1, id2, id3, id4] = f.sql('SELECT id FROM findings ORDER BY id').map((r) => r.id);
  f.run(['triage', id1, id2, id3, id4, '--set', 'confirmed']);
  f.run(['report-config', 'set', 'target', 'gh:acme/sample']);
  f.run(['render', '--allow-unsearched', '--group-by', 'finding']);

  // Dismiss id1 as false_positive, revert id2 to open, mark id3 gone, delete id4.
  f.run(['triage', id1, '--set', 'false_positive']);
  f.run(['triage', id2, '--set', 'open']);
  f.exec(`UPDATE findings SET gone_scan=99 WHERE id=${id3}`);
  f.exec(`DELETE FROM findings WHERE id=${id4}`);

  const out = f.run(['file-gh'], undefined, { env: ghEnv });
  assert.match(out, /finding state changed.*false_positive/);
  assert.match(out, /finding state changed.*open/);
  assert.match(out, /finding state changed.*is gone/);
  assert.match(out, /finding state changed.*missing/);
  assert.match(out, /filed 0 issue/);
  assert.equal(fs.existsSync(ghLog), false, 'gh must never be invoked for ineligible drafts');

  // Rendering with --triage all must still allow file-gh to publish eligible findings.
  f.run(['triage', id2, '--set', 'confirmed']);
  f.run(['render', '--triage', 'all', '--allow-unsearched', '--ids', String(id2)]);
  const allOut = f.run(['file-gh'], undefined, { env: ghEnv });
  assert.match(allOut, /filed 1 issue/);
  assert.equal(fs.existsSync(ghLog), true);
});

// ---------------------------------------------------------------------------
// #431: Interrupted or failed GitHub filing holds retry to prevent duplicates
// ---------------------------------------------------------------------------
test('#431: uncertain GitHub filing persists pending attempt and blocks duplicate creation on retry', (t) => {
  const f = fixture(t);
  const callsFile = path.join(f.dir, 'gh-calls.txt');
  const fakeGh = makeFakeBin(f.dir, 'gh', `
    const fs = require('node:fs');
    const n = (fs.existsSync(${JSON.stringify(callsFile)}) ? Number(fs.readFileSync(${JSON.stringify(callsFile)}, 'utf8')) : 0) + 1;
    fs.writeFileSync(${JSON.stringify(callsFile)}, String(n));
    if (n === 1) {
      // Simulate network drop after GitHub created the issue.
      process.stderr.write('unexpected EOF after issue creation\\n');
      process.exit(1);
    }
    console.log('https://github.com/acme/sample/issues/101');
  `);
  const ghEnv = { PATH: `${fakeGh.binDir}:${f.env.PATH}` };

  f.profile();
  const s1 = f.start();
  f.drain(s1, [BUG]);
  const id = f.sql('SELECT id FROM findings')[0].id;
  f.run(['triage', id, '--set', 'confirmed']);
  f.run(['report-config', 'set', 'target', 'gh:acme/sample']);
  f.run(['render', '--allow-unsearched']);

  // First attempt fails with uncertain outcome.
  const first = f.run(['file-gh'], undefined, { env: ghEnv });
  assert.match(first, /FAILED d-/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM filing_attempts')[0].n, 1);
  assert.equal(fs.readFileSync(callsFile, 'utf8'), '1');

  // Immediate retry MUST hold without calling gh again.
  const retry = f.run(['file-gh'], undefined, { env: ghEnv });
  assert.match(retry, /HELD d-.*uncertain outcome/);
  assert.equal(fs.readFileSync(callsFile, 'utf8'), '1', 'gh must NOT be called a second time while attempt is uncertain');

  // Dry-run also reports HELD.
  assert.match(f.run(['file-gh', '--dry-run'], undefined, { env: ghEnv }), /HELD d-/);

  // Explicit unlink clears the uncertain attempt (after human verifies issue was not created), allowing retry.
  f.run(['unlink', id, 'gh:acme/sample']);
  assert.equal(f.sql('SELECT COUNT(*) n FROM filing_attempts')[0].n, 0);
  const afterClear = f.run(['file-gh'], undefined, { env: ghEnv });
  assert.match(afterClear, /filed 1 issue/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM filing_attempts')[0].n, 0);
  assert.equal(f.sql('SELECT COUNT(*) n FROM filings')[0].n, 1);

  // Overlapping grouped draft & dupe_groups sibling: uncertain attempt on #2 blocks both
  // a sibling draft [#1] (in same dupe group) and grouped draft [#1, #2], and HELD prints `unlink 2`.
  const f2 = fixture(t, { 'src/a.js': 'const a = 1;\n', 'src/b.js': 'const b = 2;\n' });
  const calls2 = path.join(f2.dir, 'gh-calls2.txt');
  const fakeGh2 = makeFakeBin(f2.dir, 'gh', `
    const fs = require('node:fs');
    const n = (fs.existsSync(${JSON.stringify(calls2)}) ? Number(fs.readFileSync(${JSON.stringify(calls2)}, 'utf8')) : 0) + 1;
    fs.writeFileSync(${JSON.stringify(calls2)}, String(n));
    if (n === 1) { process.stderr.write('timeout\\n'); process.exit(1); }
    console.log('https://github.com/acme/sample/issues/202');
  `);
  const ghEnv2 = { PATH: `${fakeGh2.binDir}:${f2.env.PATH}` };
  f2.profile();
  const s2 = f2.start();
  f2.drain(s2, (p) => [{ ...BUG, title: `bug in ${p}` }]);
  const [fId1, fId2] = f2.sql('SELECT id FROM findings ORDER BY id').map((r) => r.id);
  f2.run(['triage', fId1, fId2, '--set', 'confirmed']);
  f2.run(['dupes', 'merge', fId1, fId2]);
  f2.run(['report-config', 'set', 'target', 'gh:acme/sample']);
  // First attempt fails on finding fId2 alone.
  f2.run(['render', '--allow-unsearched', '--group-by', 'finding', '--ids', String(fId2)]);
  assert.match(f2.run(['file-gh'], undefined, { env: ghEnv2 }), /FAILED d-/);
  assert.equal(fs.readFileSync(calls2, 'utf8'), '1');

  // Rendering sibling fId1 alone must be HELD because fId2 (same dupe group) has an uncertain attempt!
  f2.run(['render', '--allow-unsearched', '--group-by', 'finding', '--ids', String(fId1)]);
  const heldSibling = f2.run(['file-gh'], undefined, { env: ghEnv2 });
  assert.match(heldSibling, new RegExp(`HELD d-.*unlink ${fId2} gh:acme/sample`));
  assert.equal(fs.readFileSync(calls2, 'utf8'), '1');

  // Rendering grouped draft [fId1, fId2] must also print `unlink fId2` (the actual blocking ID, not fId1).
  f2.run(['render', '--allow-unsearched', '--group-by', 'dupe-group']);
  const heldGroup = f2.run(['file-gh'], undefined, { env: ghEnv2 });
  assert.match(heldGroup, new RegExp(`HELD d-.*unlink ${fId2} gh:acme/sample`));
  assert.equal(fs.readFileSync(calls2, 'utf8'), '1');

  // Running the exact printed unlink command unblocks publication.
  f2.run(['unlink', fId2, 'gh:acme/sample']);
  assert.match(f2.run(['file-gh'], undefined, { env: ghEnv2 }), /filed 1 issue/);
});

// ---------------------------------------------------------------------------
// #432: Rejected auto-triage continue options preserve stopped state & claims
// ---------------------------------------------------------------------------
test('#432: rejected auto-triage continue options keep run stopped and preserve claimed groups', (t) => {
  const f = fixture(t);
  f.profile();
  const s1 = f.start();
  f.drain(s1, [BUG]);
  const startOut = f.run(['auto-triage', 'start', '--model', 'opus', '--threshold-usd=off']);
  const runId = Number(startOut.match(/^auto-triage run (\d+)/m)[1]);

  f.run(['auto-triage', 'claim', runId, '--owner', 'worker-1']);
  f.run(['auto-triage', 'stop', runId]);
  assert.equal(f.sql('SELECT status FROM triage_runs WHERE id=?', runId)[0].status, 'stopped');
  assert.equal(f.sql('SELECT state, owner FROM triage_groups WHERE run_id=?', runId)[0].owner, 'worker-1');

  // Invalid concurrency, effort, and threshold-usd with --reclaim must all fail WITHOUT mutating run or group.
  for (const args of [
    ['auto-triage', 'continue', runId, '--reclaim', '--concurrency', '0'],
    ['auto-triage', 'continue', runId, '--reclaim', '--effort', 'bogus-effort'],
    ['auto-triage', 'continue', runId, '--reclaim', '--threshold-usd=-5'],
  ]) {
    const r = f.cmd(args);
    assert.notEqual(r.status, 0);
    assert.equal(f.sql('SELECT status FROM triage_runs WHERE id=?', runId)[0].status, 'stopped');
    const g = f.sql('SELECT state, owner FROM triage_groups WHERE run_id=?', runId)[0];
    assert.equal(g.state, 'claimed');
    assert.equal(g.owner, 'worker-1');
  }
});

// ---------------------------------------------------------------------------
// #433: Standalone calibrate resume skips/rejects staged benchmark candidates
// ---------------------------------------------------------------------------
test('#433: calibrate run/resume skips staged init candidates implicitly and rejects explicit staged IDs', (t) => {
  const f = fixture(t);
  f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  const calId = f.sql('SELECT id FROM calibrations')[0].id;

  // Implicit `calibrate resume` must NOT pick the staged init candidate.
  const implicit = f.cmd(['calibrate', 'resume', '--json']);
  assert.notEqual(implicit.status, 0);
  assert.match(implicit.stdout + implicit.stderr, /no running calibration/);

  // Explicit `calibrate run <id>` on the staged init candidate must reject BEFORE running.
  const explicit = f.cmd(['calibrate', 'run', calId]);
  assert.notEqual(explicit.status, 0);
  assert.match(explicit.stderr, /candidate of init/);
});

// ---------------------------------------------------------------------------
// #457: Signal handler kills child agents even if SQLite throws
// ---------------------------------------------------------------------------
test('#457: SIGTERM handler kills child agents before touching SQLite and survives DB errors', { timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const childPidFile = path.join(f.dir, 'child.pid');
  const startedFile = path.join(f.dir, 'started');
  const fakeClaude = makeFakeBin(f.dir, 'fake-claude', `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args.includes('--version')) { console.log('claude 1.0.0'); process.exit(0); }
    fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
    fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
    setInterval(() => {}, 1000);
  `);
  const env = { ...f.env, BUGSCAN_CLAUDE_BIN: fakeClaude.p };
  f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'claude:opus', '--no-plan'], undefined, { env });
  const scanId = Number(f.run(['start', '--profile', 'p', '--threshold-usd=off'], undefined, { env }).match(/^scan (\d+)/m)[1]);

  const proc = spawn(process.execPath, [CLI, '-C', f.repo, 'run', String(scanId), '--concurrency', '1'], { env });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });

  // Wait until the fake agent subprocess is running.
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(startedFile)) {
    if (Date.now() > deadline) throw new Error('fake agent did not start');
    await new Promise((r) => setTimeout(r, 50));
  }
  const agentPid = Number(fs.readFileSync(childPidFile, 'utf8'));
  t.after(() => { try { process.kill(agentPid, 'SIGKILL'); } catch {} });

  // Make the store read-only so DB writes throw immediately during signal shutdown.
  fs.chmodSync(path.join(f.store, 'codescan.db'), 0o444);
  fs.chmodSync(f.store, 0o555);
  try {
    const exited = new Promise((resolve) => proc.once('exit', (code, sig) => resolve({ code, sig })));
    proc.kill('SIGTERM');
    const res = await exited;
    assert.equal(res.code, 130, 'signal handler must still reach process.exit(130) even when SQLite write throws');

    // Verify the detached child agent was killed (not orphaned).
    await new Promise((r) => setTimeout(r, 150));
    let alive = false;
    try { process.kill(agentPid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    assert.equal(alive, false, 'child agent must be killed before DB writes in signal handler');
  } finally {
    fs.chmodSync(f.store, 0o755);
    fs.chmodSync(path.join(f.store, 'codescan.db'), 0o644);
  }
});

// ---------------------------------------------------------------------------
// #458: applyPlan validates malformed plan entries cleanly with PlanError
// ---------------------------------------------------------------------------
test('#458: apply-plan reports PlanError validation errors instead of TypeError on malformed entries', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'planned', '--prompt', 'default', '--model', 'claude:opus']);
  const scan = f.start('planned');

  const badPlans = [
    { include: [{ glob: '' }] },
    { include: [{ reason: 'missing glob' }] },
    { exclude: [null] },
    { units: [{ name: 'core', globs: 'src/' }] },
    { units: [{ name: '', globs: ['src/'] }] },
    { units: [null] },
    { groups: [null] },
    { groups: [['']] },
    { groups: [[123]] },
  ];
  for (const plan of badPlans) {
    const r = f.cmd(['apply-plan', scan], plan);
    assert.notEqual(r.status, 0, `expected failure for ${JSON.stringify(plan)}`);
    assert.doesNotMatch(r.stderr, /TypeError|Cannot read properties|is not a function|is not iterable/);
  }
  // Plain glob strings are accepted in include/exclude alongside {glob, reason} objects.
  const plainOk = f.cmd(['apply-plan', scan], { exclude: ['src/'] });
  assert.equal(plainOk.status, 0, plainOk.stderr);
  // No internal_error diagnostics should have been recorded for validation errors!
  assert.equal(f.sql("SELECT COUNT(*) n FROM diagnostic_events WHERE code='internal_error'")[0].n, 0);
});

// ---------------------------------------------------------------------------
// #462: dupes merge deduplicates IDs cleanly
// ---------------------------------------------------------------------------
test('#462: dupes merge deduplicates IDs and rejects single unique ID cleanly', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a = 1;\nconst b = 2;\n' });
  f.profile();
  const scan = f.start();
  f.drain(scan, [
    { ...BUG, line: 1, title: 'first issue' },
    { ...BUG, line: 2, title: 'second issue' },
  ]);
  const [id1, id2] = f.sql('SELECT id FROM findings ORDER BY id').map((r) => r.id);

  // `dupes merge 1 1` has only 1 unique ID -> must fail cleanly, not SQLITE_CONSTRAINT.
  const same = f.cmd(['dupes', 'merge', id1, id1]);
  assert.notEqual(same.status, 0);
  assert.match(same.stderr, /at least two finding ids/);
  assert.doesNotMatch(same.stderr, /UNIQUE/i);

  // `dupes merge 1 2 2` deduplicates and succeeds.
  const out = f.run(['dupes', 'merge', id1, id2, id2]).trim();
  assert.match(out, new RegExp(`^group \\d+: #${id1} #${id2}$`));
});

// ---------------------------------------------------------------------------
// #460 & #461: tracker-sync gh and file-gh guard null r.stderr on spawn error
// ---------------------------------------------------------------------------
test('#460 & #461: tracker-sync gh and file-gh handle missing gh binary without TypeError', (t) => {
  const f = fixture(t);
  f.profile();
  const s1 = f.start();
  f.drain(s1, [BUG]);
  const id = f.sql('SELECT id FROM findings')[0].id;
  f.run(['triage', id, '--set', 'confirmed']);
  f.run(['report-config', 'set', 'target', 'gh:acme/sample']);
  f.run(['render', '--allow-unsearched']);

  const emptyBin = path.join(f.dir, 'empty-bin');
  fs.mkdirSync(emptyBin);
  const noGhEnv = { PATH: emptyBin };

  // #460: tracker-sync gh
  const syncRes = f.cmd(['tracker-sync', 'gh', '--repo', 'acme/sample'], undefined, { env: noGhEnv });
  assert.notEqual(syncRes.status, 0);
  assert.match(syncRes.stderr, /gh issue list failed:/);
  assert.doesNotMatch(syncRes.stderr, /TypeError|Cannot read properties/);

  // #461: file-gh
  const fileRes = f.cmd(['file-gh'], undefined, { env: noGhEnv });
  assert.equal(fileRes.status, 0, fileRes.stderr);
  assert.match(fileRes.stdout, /FAILED d-/);
  assert.match(fileRes.stdout, /filed 0 issue/);
  assert.doesNotMatch(fileRes.stderr, /TypeError|Cannot read properties/);
  // Spawn failure (ENOENT) must NOT leave a stuck uncertain filing_attempt.
  assert.equal(f.sql('SELECT COUNT(*) n FROM filing_attempts')[0].n, 0);
});

// ---------------------------------------------------------------------------
// #459: init run --detach checks and records runner lock before spawning
// ---------------------------------------------------------------------------
test('#459: init run --detach enforces runner lock and refuses duplicate detached launch', (t) => {
  const f = fixture(t);
  const fakeClaude = makeFakeBin(f.dir, 'fake-claude', `
    if (process.argv.includes('--version')) { console.log('claude 1.0.0'); process.exit(0); }
    setTimeout(() => {}, 15000);
  `);
  const env = { ...f.env, BUGSCAN_CLAUDE_BIN: fakeClaude.p };
  f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8', '--threshold-usd=off'], undefined, { env });
  const initId = f.sql('SELECT MAX(init_id) id FROM calibrations')[0].id;

  const first = f.run(['init', 'run', initId, '--detach'], undefined, { env });
  const pid = Number(first.match(/pid (\d+)/)[1]);
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });

  // Lock must be persisted immediately upon return.
  const lock = f.sql('SELECT value FROM config WHERE key=?', `init_runner:${initId}`)[0]?.value;
  assert.ok(lock && lock.startsWith(`pid:${pid}:`), `expected init_runner lock for pid ${pid}, got ${lock}`);

  // A second concurrent `init run --detach` must fail cleanly without spawning a duplicate runner.
  const second = f.cmd(['init', 'run', initId, '--detach'], undefined, { env });
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /already has a runner/);
});

// ---------------------------------------------------------------------------
// #436: Reclaimed replay chunks do not inherit abandoned discovery_checks
// ---------------------------------------------------------------------------
test('#436: reclaimed anonymous replay chunk does not inherit abandoned reviewer checklist', (t) => {
  const f = fixture(t);
  f.profile();
  const s1 = f.start();
  f.drain(s1, []);
  const rep = Number(f.run(['repeat', s1]).match(/^scan (\d+)/m)[1]);

  // First anonymous reviewer claims and submits a Medium candidate with --reassess, triggering checklist, then abandons.
  const c1 = Number(f.run(['claim', rep]).match(/^CHUNK (\d+)/m)[1]);
  const firstReply = JSON.parse(f.run(['submit', rep, c1, '--file', 'src/a.js', '--reassess'], [
    { ...BUG, severity: 'medium', severity_justification: 'moderate impact' },
  ]));
  assert.equal(firstReply.status, 'reassessment_required');
  assert.equal(f.sql('SELECT COUNT(*) n FROM discovery_checks WHERE chunk_id=?', c1)[0].n, 1);

  // Continue --reclaim re-queues work and clears abandoned checklist.
  f.run(['stop', '--scan', rep]);
  f.run(['continue', '--scan', rep, '--reclaim']);
  assert.equal(f.sql('SELECT COUNT(*) n FROM discovery_checks')[0].n, 0);

  // Replacement anonymous reviewer claims and submits a clean (empty) result with --reassess -> must succeed!
  const c2 = Number(f.run(['claim', rep]).match(/^CHUNK (\d+)/m)[1]);
  f.run(['submit', rep, c2, '--file', 'src/a.js', '--reassess'], []);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', rep)[0].status, 'done');
});

// ---------------------------------------------------------------------------
// #437: Duplicate answers invalidated when stored match evidence/detail changes
// ---------------------------------------------------------------------------
test('#437: discovery duplicate check re-prompts when stored match detail or evidence changes under same ID', (t) => {
  const f = fixture(t);
  f.profile('p1');
  f.profile('p2', ['--prompt', 'security']);

  // Scan 1 records finding #1 on src/a.js line 1.
  const s1 = f.start('p1');
  f.drain(s1, [{ ...BUG, line: 1, title: 'buffer overrun', detail: 'original detail A', evidence: 'original evidence A' }]);
  const fid = f.sql('SELECT id FROM findings')[0].id;

  // Scan 2 (p2) claims and submits a Low candidate on line 1 with --reassess -> receives duplicate_checks for finding:1.
  const s2 = f.start('p2');
  const c2 = Number(f.run(['claim', s2]).match(/^CHUNK (\d+)/m)[1]);
  const cand = {
    line: 1,
    severity: 'low',
    type: 'logic',
    category: 'logic',
    title: 'unchecked input length',
    detail: 'candidate detail',
    evidence: 'candidate evidence',
    severity_justification: 'low impact',
  };
  const prompt1 = JSON.parse(f.run(['submit', s2, c2, '--file', 'src/a.js', '--reassess'], [cand]));
  assert.equal(prompt1.status, 'reassessment_required');
  assert.equal(prompt1.duplicate_checks[0].matches[0].ref, `finding:${fid}`);
  assert.equal(prompt1.duplicate_checks[0].matches[0].evidence, 'original evidence A');

  // Concurrently, a legacy submission (same profile p1, same fingerprint) updates finding #1's detail and evidence!
  const s1b = Number(f.run(['repeat', s1]).match(/^scan (\d+)/m)[1]);
  f.drain(s1b, [{ ...BUG, line: 1, title: 'buffer overrun', detail: 'CHANGED detail B', evidence: 'CHANGED evidence B' }]);
  assert.equal(f.sql('SELECT evidence FROM findings WHERE id=?', fid)[0].evidence, 'CHANGED evidence B');

  // Now reviewer in scan 2 submits a stale `yes` answer based on the old evidence -> MUST re-prompt with updated match!
  const answer = [{
    ...cand,
    duplicate_check: { answer: 'yes', of: `finding:${fid}`, explanation: 'matched old evidence A' },
  }];
  const prompt2 = JSON.parse(f.run(['submit', s2, c2, '--file', 'src/a.js', '--reassess'], answer));
  assert.equal(prompt2.status, 'reassessment_required', 'changed match evidence must require fresh confirmation');
  assert.equal(prompt2.duplicate_checks[0].matches[0].evidence, 'CHANGED evidence B');
  assert.equal(prompt2.duplicate_checks[0].matches[0].detail, 'CHANGED detail B');

  // After seeing the updated match, resubmitting `no` succeeds and keeps the new finding open.
  f.run(['submit', s2, c2, '--file', 'src/a.js', '--reassess'], [{
    ...cand,
    duplicate_check: { answer: 'no' },
  }]);
  const newest = f.sql('SELECT triage FROM findings WHERE id!=?', fid)[0];
  assert.equal(newest.triage, 'open');
});

// ---------------------------------------------------------------------------
// #438: Fuzzy match to earlier duplicate resolves to group primary, not duplicate
// ---------------------------------------------------------------------------
test('#438: duplicate pointing to candidate that fuzzy-matched an earlier duplicate resolves to group primary', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a = 1;\nconst b = 2;\nconst c = 3;\n' });
  f.profile();

  // Scan 1 records original #1 and discovery duplicate #2 at line 2.
  const s1 = f.start();
  const c1 = Number(f.run(['claim', s1]).match(/^CHUNK (\d+)/m)[1]);
  const orig = {
    line: 2, severity: 'low', type: 'logic', category: 'logic',
    title: 'null dereference in handler', detail: 'orig detail', evidence: 'line 2', severity_justification: 'low',
  };
  const dup1 = {
    line: 2, severity: 'low', type: 'logic', category: 'logic',
    title: 'missing guard before property access', detail: 'dup detail', evidence: 'line 2', severity_justification: 'low',
  };
  const r1 = JSON.parse(f.run(['submit', s1, c1, '--file', 'src/a.js', '--reassess'], [orig, dup1]));
  assert.equal(r1.status, 'reassessment_required');
  f.run(['submit', s1, c1, '--file', 'src/a.js', '--reassess'], [
    orig,
    { ...dup1, duplicate_check: { answer: 'yes', of: 'candidate:0', explanation: 'same null guard bug' } },
  ]);
  const [f1, f2] = f.sql('SELECT id, triage FROM findings ORDER BY id');
  assert.equal(f1.triage, 'open');
  assert.equal(f2.triage, 'duplicate');

  // Shift line 2 down to line 3 so scan 2 does not see #1 via line-exact duplicate comparison.
  f.write('src/a.js', '// added header\nconst a = 1;\nconst b = 2;\nconst c = 3;\n');
  const s2 = Number(f.run(['restart']).match(/^scan (\d+)/m)[1]);
  const c2 = Number(f.run(['claim', s2]).match(/^CHUNK (\d+)/m)[1]);

  // Candidate 0 matches #2's exact title+snippet (fuzzy reuse of duplicate #2); candidate 1 marks itself duplicate of candidate:0.
  const cand0 = { ...dup1, line: 3 };
  const cand1 = {
    line: 3, severity: 'low', type: 'logic', category: 'logic',
    title: 'unvalidated object read crashes', detail: 'cand1 detail', evidence: 'line 3', severity_justification: 'low',
  };
  const r2 = JSON.parse(f.run(['submit', s2, c2, '--file', 'src/a.js', '--reassess'], [cand0, cand1]));
  assert.equal(r2.status, 'reassessment_required');
  const subOut = f.run(['submit', s2, c2, '--file', 'src/a.js', '--reassess'], [
    cand0,
    { ...cand1, duplicate_check: { answer: 'yes', of: 'candidate:0', explanation: 'same bug as candidate 0' } },
  ]);

  // Must link to primary #1 (NOT duplicate #2), and primary #1 must NOT be marked gone_scan!
  assert.match(subOut, new RegExp(`duplicate of #${f1.id}\\b`));
  assert.doesNotMatch(subOut, new RegExp(`duplicate of #${f2.id}\\b`));
  const f3 = f.sql('SELECT id, triage, note FROM findings WHERE id NOT IN (?,?)', f1.id, f2.id)[0];
  assert.equal(f3.triage, 'duplicate');
  assert.match(f3.note, new RegExp(`^duplicate of #${f1.id}:`));
  const obs3 = JSON.parse(f.sql('SELECT payload_json FROM finding_observations WHERE scan_id=? AND finding_id=?', s2, f3.id)[0].payload_json);
  assert.equal(obs3.discovery.duplicate_of, f1.id);
  assert.equal(f.sql('SELECT gone_scan FROM findings WHERE id=?', f1.id)[0].gone_scan, null, 'primary original must not be marked gone');
});

// ---------------------------------------------------------------------------
// #361: Standalone and hyphenated test filenames excluded from default inventory
// ---------------------------------------------------------------------------
test('#361: test-path and default inventory exclude standalone and hyphenated test filenames', (t) => {
  const excluded = [
    'tests.py',
    'src/tests.py',
    'src/test.go',
    'src/spec.rb',
    'src/specs.ts',
    'src/parser-test.js',
    'src/parser-tests.py',
    'src/parser-spec.ts',
    'src/parser-specs.js',
    'src/parser.tests.js',
    'src/test-parser.js',
    'src/ParserTest.java',
    'benches/throughput.rs',
  ];
  const included = [
    'latest.js',
    'src/contest.ts',
    'src/testimony.py',
    'src/inspector.js',
    'src/parser.js',
  ];
  for (const p of excluded) assert.equal(TEST_PAT.test(p), true, `expected ${p} to match TEST_PAT`);
  for (const p of included) assert.equal(TEST_PAT.test(p), false, `expected ${p} NOT to match TEST_PAT`);

  const files = Object.fromEntries([...excluded, ...included].map((p) => [p, 'const ok = 1;\n']));
  const f = fixture(t, files);
  f.profile();
  const scan = f.start();
  const states = new Map(f.sql('SELECT path, state, reason FROM files WHERE scan_id=?', scan).map((r) => [r.path, r]));
  for (const p of excluded) {
    assert.equal(states.get(p).state, 'excluded', `${p} should be excluded`);
    assert.equal(states.get(p).reason, 'test', `${p} should have reason=test`);
  }
  for (const p of included) {
    assert.equal(states.get(p).state, 'pending', `${p} should be pending`);
  }
});
