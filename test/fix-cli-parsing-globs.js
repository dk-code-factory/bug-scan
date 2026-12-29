'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const CLI = path.resolve(__dirname, '../bin/bug-scan.js');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-cli-globs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const store = path.join(dir, 'store');
  const cfg = path.join(dir, 'config');
  fs.mkdirSync(path.join(repo, 'src', 'a'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'b', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'foo'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(repo, 'src/a/one.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/a/two.ts'), 'export const b: number = 2;\n');
  fs.writeFileSync(path.join(repo, 'src/b/nested/three.js'), 'export const c = 3;\n');
  fs.writeFileSync(path.join(repo, 'src/foobar.js'), 'export const d = 4;\n');
  fs.writeFileSync(path.join(repo, 'src/foo/bar.js'), 'export const e = 5;\n');
  const env = { ...process.env, XDG_CONFIG_HOME: cfg, BUGSCAN_HOME: store, NODE_NO_WARNINGS: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('CODESCAN_') || k.startsWith('FAKE_')) delete env[k];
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
  return { dir, repo, store, cfg, env, git, cmd, run, sql };
}

test('#485 bare executable .env is classified as config, not script or no-ext', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'p', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const s = JSON.parse(f.run(['scan', '--type', 'bugs', '--profile', 'p', '--prepare', '--json']));
  const row = f.sql("SELECT state, reason FROM files WHERE scan_id=? AND path='.env'", s.scanId)[0];
  assert.equal(row.state, 'excluded');
  assert.equal(row.reason, 'config');
});

test('#489 #490 #491 #500 globRe, splitSpecs, and pathMatcher handle mid-segment **/, nested braces, wildcards in braces, unclosed {, and empty specs', (t) => {
  const f = fixture(t);
  // Seed a scan with all files
  f.run(['profile', 'register', 'all', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const sAll = JSON.parse(f.run(['scan', '--type', 'bugs', '--profile', 'all', '--prepare', '--json']));
  const files = (extra) => f.run(['files', String(sAll.scanId), ...extra]).trim().split('\n').filter(Boolean);

  // #489: mid-segment **/ must NOT drop the slash (src/foo**/bar.js must match src/foo/bar.js, NOT src/foobar.js)
  const midStar = files(['--path', 'src/foo**/bar.js']);
  assert.ok(midStar.some((l) => l.includes('src/foo/bar.js')), `expected src/foo/bar.js in ${midStar}`);
  assert.ok(!midStar.some((l) => l.includes('src/foobar.js')), `src/foobar.js must not match src/foo**/bar.js: ${midStar}`);

  // #490: wildcards inside braces ({*.js,*.ts}) and nested braces (src/{a/{one.js,two.ts},foo/bar.js})
  const wildBraces = files(['--path', 'src/a/{*.js,*.ts}']);
  assert.ok(wildBraces.some((l) => l.includes('src/a/one.js')));
  assert.ok(wildBraces.some((l) => l.includes('src/a/two.ts')));
  assert.ok(!wildBraces.some((l) => l.includes('src/foo/bar.js')));

  const nestedBraces = files(['--path', 'src/{a/{one.js,two.ts},foo/bar.js}']);
  assert.ok(nestedBraces.some((l) => l.includes('src/a/one.js')));
  assert.ok(nestedBraces.some((l) => l.includes('src/a/two.ts')));
  assert.ok(nestedBraces.some((l) => l.includes('src/foo/bar.js')));
  assert.ok(!nestedBraces.some((l) => l.includes('src/foobar.js')));

  // #490: brace branch with `/` does not anchor sibling branch without `/` ({src/foo/bar.js,one.js})
  const mixedAnchor = files(['--path', '{src/foo/bar.js,one.js}']);
  assert.ok(mixedAnchor.some((l) => l.includes('src/foo/bar.js')));
  assert.ok(mixedAnchor.some((l) => l.includes('src/a/one.js')));

  // #489/#490: `**/` immediately after brace ending in `/` (`src/{foo/,b/}**/bar.js`) matches 0 intermediate dirs
  const postBraceStar = files(['--path', 'src/{foo/,b/}**/bar.js']);
  assert.ok(postBraceStar.some((l) => l.includes('src/foo/bar.js')));

  // #491: unclosed `{` in comma-separated list does not swallow following specs
  const unclosed = files(['--path', 'unclosed{a,src/foo/bar.js']);
  assert.ok(unclosed.some((l) => l.includes('src/foo/bar.js')), `unclosed brace swallowed next spec: ${unclosed}`);

  // #500: empty/whitespace/comma-only --path behaves like no filter (returns all files, not empty)
  const emptyPath = files(['--path', ' , ']);
  assert.ok(emptyPath.some((l) => l.includes('src/a/one.js')));
  assert.ok(emptyPath.some((l) => l.includes('src/foo/bar.js')));
});

test('#501 parseArgs validates explicit boolean flag values and rejects typos', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'p', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  // Explicit --prepare=false / --json=TRUE / --dry-run=1 work
  const ok = f.cmd(['scan', '--type', 'bugs', '--profile', 'p', '--dry-run=1', '--json=TRUE', '--force=no']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).status, 'preview');

  // Typos like --force=flase are rejected cleanly
  const bad = f.cmd(['scan', '--type', 'bugs', '--profile', 'p', '--force=flase', '--json']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout + bad.stderr, /--force expects true or false/);
});

test('#502 listFlag treats comma/whitespace-only filters as unset without SQL syntax errors or TypeErrors', (t) => {
  const f = fixture(t);
  f.run(['profile', 'register', 'p', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const s = JSON.parse(f.run(['scan', '--type', 'bugs', '--profile', 'p', '--prepare', '--json']));

  // Empty/comma-only category, confirmation, severity, triage, sort, profile, status, recommendation, benefit-evidence must not crash or fail SQL
  assert.equal(f.cmd(['query', '--category', ' , ', '--confirmation', ' , ', '--severity', ' , ', '--triage', ' , ', '--sort', ' , ', '--type', ' , ', '--json']).status, 0);
  assert.equal(f.cmd(['findings', 'list', '--scan', String(s.scanId), '--category', ' , ', '--confirmation', ' , ', '--triage', ' , ', '--sort', ' , ', '--recommendation', ' , ', '--benefit-evidence', ' , ', '--json']).status, 0);
  assert.equal(f.cmd(['scans', 'list', '--profile', ' , ', '--status', ' , ', '--json']).status, 0);

  // Empty plan.groups entry ([[]]) must not throw TypeError in packPlan
  const planFile = path.join(f.dir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify({ units: [{ name: 'src', globs: ['src/'] }], groups: [[]] }));
  assert.equal(f.cmd(['apply-plan', String(s.scanId), '--file', planFile]).status, 0);
});

test('#487 isOwnedRepo matches ssh:// GitHub URLs with explicit port, userinfo, and ssh.github.com', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cfg, 'bug-scan'), { recursive: true });
  fs.writeFileSync(path.join(f.cfg, 'bug-scan', 'owned-repos.json'), JSON.stringify(['acme/*']));
  f.run(['profile', 'register', 'p', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const s = JSON.parse(f.run(['scan', '--type', 'bugs', '--profile', 'p', '--prepare', '--json']));

  f.git('remote', 'add', 'origin', 'https://github.com/other/repo.git');
  for (const [origin, expectedOwned] of [
    ['ssh://git@github.com:22/acme/widget.git', true],
    ['ssh://deploy@github.com:2222/acme/widget', true],
    ['ssh://git@ssh.github.com:443/acme/widget.git', true],
    ['ssh://git@evil-github.com:22/acme/widget.git', false],
    ['attacker.com:foo@github.com:acme/widget.git', false],
  ]) {
    f.git('remote', 'set-url', 'origin', origin);
    const out = f.run(['claim', String(s.scanId), '--inline', '--owner', 'w1']);
    const cid = out.match(/^CHUNK (\d+)/m)[1];
    f.run(['release', String(s.scanId), cid, '--owner', 'w1']);
    assert.equal(out.includes('type: exactly one of'), expectedOwned, `origin=${origin} expectedOwned=${expectedOwned}`);
  }
});

test('#486 git() reports non-empty error detail when spawn fails or exits without stderr', (t) => {
  const f = fixture(t);
  // Wrapper `git` succeeds on rev-parse --show-toplevel, then fails silently (exit 2, empty stderr) on rev-parse --verify
  const fakeBin = path.join(f.dir, 'fake-git-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "$2" = "--show-toplevel" ]; then exec '${realGit}' "$@"; fi
if [ "$1" = "rev-parse" ] && [ "$2" = "--verify" ]; then exit 2; fi
exec '${realGit}' "$@"
`, { mode: 0o755 });
  f.run(['profile', 'register', 'p', '--type', 'bugs', '--stage', 'scan', '--prompt', 'default', '--model', 'codex:m1', '--no-plan']);
  const r = f.cmd(['scan', '--type', 'bugs', '--profile', 'p', '--commit', 'HEAD', '--dry-run', '--json'], {
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /git rev-parse --verify .* failed: exit 2/);
});
