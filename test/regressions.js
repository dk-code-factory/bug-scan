'use strict';
// Reproduce the scan-21 failures with temporary repositories and simulated agents, without LLM calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const RN = require('../bin/lib/runners');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin/code-scan.js');
const bug = { line: 1, severity: 'high', type: 'logic', category: 'logic', title: 'missing validation allows invalid data' };

function fixture(t, files = { 'src/a.js': 'function a() { return 1; }\n' }, storeName = 'acme-private-project') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-scan-regression-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), store = path.join(dir, 'stores', storeName);
  fs.mkdirSync(repo, { recursive: true });
  const env = { ...process.env, CODESCAN_HOME: store, CODESCAN_DETECT: 'env', CLAUDE_CONFIG_DIR: path.join(dir, 'claude') };
  for (const k of ['CODESCAN_RUNNER', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED',
    'CODEX_THREAD_ID', 'GEMINI_CLI', 'ANTIGRAVITY_CLI', 'ANTIGRAVITY_AGENT', 'COPILOT_CLI', 'COPILOT_AGENT', 'CURSOR_AGENT', 'CURSOR_CLI', 'OPENCODE']) delete env[k];
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
  const write = (p, text) => { const dest = path.join(repo, p); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, text); };
  for (const [p, text] of Object.entries(files)) write(p, text);
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  commit(); git('remote', 'add', 'origin', 'https://github.com/acme/private-project.git');
  const cmd = (args, input, extra = {}) => RN.spawnSyncIn(process.execPath, [CLI, ...args.map(String)], {
    cwd: repo, env: { ...env, ...extra }, encoding: 'utf8', input: input === undefined ? '' : JSON.stringify(input), maxBuffer: 8 << 20,
  });
  const run = (args, input, extra) => { const r = cmd(args, input, extra); assert.equal(r.status, 0, r.stderr || r.stdout); return r.stdout; };
  const db = () => new DatabaseSync(path.join(store, 'codescan.db'), { timeout: 30000 });
  const sql = (s, ...params) => { const d = db(); try { return d.prepare(s).all(...params); } finally { d.close(); } };
  const exec = (s) => { const d = db(); try { d.exec(s); } finally { d.close(); } };
  const profile = (name = 'p', more = []) => run(['profile', 'register', name, '--prompt', 'default', '--model', 'opus', '--chunk-kb', '8', '--no-plan', ...more]);
  const start = (name = 'p', more = []) => Number(run(['start', '--profile', name, ...more]).match(/^scan (\d+)/m)[1]);
  const drain = (id, findings = []) => {
    let out;
    while ((out = run(['claim', id])).startsWith('CHUNK')) {
      const chunk = Number(out.match(/^CHUNK (\d+)/)[1]);
      const c = sql('SELECT items_json FROM chunks WHERE id=?', chunk)[0];
      for (const it of JSON.parse(c.items_json)) run(['submit', id, chunk, '--file', it.path, ...(it.slice === undefined ? [] : ['--slice', it.slice])], findings);
    }
  };
  return { dir, repo, store, env, git, write, commit, cmd, run, sql, exec, db, profile, start, drain };
}

test('a reverted blob is reviewed again and its returning finding becomes visible (#40)', (t) => {
  const f = fixture(t); f.profile(); const first = f.start(); f.drain(first, [bug]);
  f.write('src/a.js', 'function a() { return 2; }\n'); f.commit();
  f.drain(f.start(), []);
  assert.match(f.run(['query', '--format', 'json']), /no findings match/);
  f.git('checkout', 'HEAD~1', '--', 'src/a.js'); f.commit();
  const reverted = f.start(); f.drain(reverted, [bug]);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', reverted)[0].state, 'reviewed');
  assert.equal(JSON.parse(f.run(['query', '--format', 'json'])).length, 1);
});

test('superseded and void chunks cannot submit late results (#42)', (t) => {
  const f = fixture(t); f.profile(); const old = f.start();
  const c = Number(f.run(['claim', old]).match(/^CHUNK (\d+)/)[1]);
  const newer = Number(f.run(['restart', '--profile', 'p', '--force']).match(/^scan (\d+)/m)[1]); f.drain(newer);
  const result = f.cmd(['submit', old, c, '--file', 'src/a.js'], [bug]);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /no longer accepts/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 0);
});

test('an older active profile preserves newer merged finding metadata (#42)', (t) => {
  const f = fixture(t); f.profile('older'); f.profile('newer');
  const older = f.start('older'), newer = f.start('newer');
  f.drain(newer, [{ ...bug, detail: 'new evidence' }]);
  f.drain(older, [{ ...bug, detail: 'old evidence' }]);
  const row = f.sql('SELECT last_scan,detail FROM findings')[0];
  assert.equal(row.last_scan, newer); assert.equal(row.detail, 'new evidence');
  assert.equal(f.sql('SELECT COUNT(*) n FROM seen')[0].n, 2);
});

test('repeating legacy sliced work requires every slice (#41)', (t) => {
  const f = fixture(t); f.profile(); const first = f.start(); f.drain(first);
  const d = f.db();
  const c = d.prepare('SELECT * FROM chunks WHERE scan_id=?').get(first);
  const original = JSON.parse(c.items_json)[0];
  d.prepare('UPDATE files SET slices_json=? WHERE scan_id=?').run(JSON.stringify([{ start: 1, end: 1 }, { start: 2, end: 2 }]), first);
  d.prepare('UPDATE chunks SET items_json=? WHERE id=?').run(JSON.stringify([{ ...original, slice: 0 }]), c.id);
  d.prepare("INSERT INTO chunks(scan_id,ord,unit,items_json,bytes,state) VALUES(?,1,?,?,1,'done')")
    .run(first, c.unit, JSON.stringify([{ ...original, slice: 1 }])); d.close();
  const repeat = Number(f.run(['repeat', first]).match(/^scan (\d+)/m)[1]);
  const held = Number(f.run(['claim', repeat]).match(/^CHUNK (\d+)/)[1]);
  f.run(['submit', repeat, held, '--file', 'src/a.js', '--slice', 0], []);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', repeat)[0].state, 'partial');
  f.drain(repeat); assert.equal(f.sql('SELECT status FROM scans WHERE id=?', repeat)[0].status, 'done');
});

test('a plan excluding all work completes the leader scan (#34)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start();
  f.run(['apply-plan', scan], { exclude: [{ glob: 'src/', reason: 'fixture' }] });
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'done');
  assert.doesNotThrow(() => f.start());
});

test('confirming an unchanged severity locks it against later scans (#47)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  f.run(['confirm', 1, '--set', 'confirmed', '--set-severity', 'high']);
  f.drain(f.start('p', ['--force']), [{ ...bug, severity: 'low' }]);
  assert.equal(f.sql('SELECT severity,severity_locked FROM findings')[0].severity, 'high');
  assert.equal(f.sql('SELECT severity_locked FROM findings')[0].severity_locked, 1);
});

test('requested init sizes finish even when all reuse one layout (#43)', (t) => {
  const f = fixture(t, { 'src/large.js': '// fixture\n'.repeat(6000) });
  f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8,16', '--medium', '8']);
  for (let i = 0; i < 5; i++) {
    for (const s of f.sql("SELECT id FROM scans WHERE status='active'")) f.drain(s.id);
    const out = f.run(['init', 'next', 1]);
    if (out.startsWith('DONE')) break;
  }
  assert.equal(f.sql('SELECT status FROM calibrations')[0].status, 'done');
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, 1);
});

test('init next preserves live claims across repeated advances (#44)', (t) => {
  const f = fixture(t); f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  const scan = f.sql('SELECT id FROM scans')[0].id;
  const chunk = Number(f.run(['claim', scan]).match(/^CHUNK (\d+)/)[1]);
  for (let n = 0; n < 3; n++) assert.match(f.run(['init', 'next', 1]), /^WAIT/m);
  assert.equal(f.sql('SELECT state FROM chunks WHERE id=?', chunk)[0].state, 'claimed');
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'active');
  f.run(['submit', scan, chunk, '--file', 'src/a.js'], []);
  assert.match(f.run(['init', 'next', 1]), /^DONE/m);
});

test('init retries can continue while successful file reviews make progress (#32)', (t) => {
  const files = Object.fromEntries(Array.from({ length: 5 }, (_, n) => [`src/unit/d${n}/a.js`, '// fixture\n'.repeat(600)]));
  const f = fixture(t, files); f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  const scan = f.sql('SELECT id FROM scans')[0].id;
  for (let i = 0; i < 5; i++) {
    const chunk = Number(f.run(['claim', scan]).match(/^CHUNK (\d+)/)[1]);
    const item = JSON.parse(f.sql('SELECT items_json FROM chunks WHERE id=?', chunk)[0].items_json)[0];
    f.run(['submit', scan, chunk, '--file', item.path], []);
    f.run(['init', 'next', 1]);
    assert.notEqual(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'failed');
  }
});

test('fallback reviewer transcripts count toward spending limits (#31, #33, #46)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start('p', ['--max-usd', '1']);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  for (const [i, flags] of ['--inline --rules', '--rules --inline', '--rules'].entries()) {
    const data = [{ type: 'user', message: { content: `Run: CODESCAN_HOME=${f.store} node x -C ${f.repo} claim ${flags} ${scan}\n${'padding'.repeat(3000)}` } },
      { type: 'assistant', message: { id: `m${i}`, model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } }];
    fs.writeFileSync(path.join(dir, `agent-${i}.jsonl`), data.map((x) => JSON.stringify(x)).join('\n') + '\n');
  }
  const d = f.db();
  d.exec('CREATE TABLE IF NOT EXISTS spend_files2(path TEXT PRIMARY KEY,size INTEGER NOT NULL,scan_key TEXT,usd REAL NOT NULL,last_id TEXT)');
  for (const file of fs.readdirSync(dir)) {
    const p = path.join(dir, file);
    d.prepare('INSERT OR REPLACE INTO spend_files2(path,size,scan_key,usd,last_id) VALUES(?,?,?,0,NULL)').run(p, fs.statSync(p).size, '');
  }
  d.exec("DELETE FROM config WHERE key='_spend_owner_format'"); d.close();
  assert.match(f.run(['limits', '--scan', scan]), /spend: \$3\.60/);
  assert.match(f.run(['claim', scan]), /^NONE \(spend/);
});

function fakeGh(f, body) {
  const bin = path.join(f.dir, 'bin'); fs.mkdirSync(bin, { recursive: true });
  const p = path.join(bin, 'gh'); fs.writeFileSync(p, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  f.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
}

test('issue sync excludes skipped filings and preserves later manual decisions (#49, #50)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug, { ...bug, category: 'other', title: 'unrelated resource leak' }]);
  const state = path.join(f.dir, 'issue.json');
  fs.writeFileSync(state, JSON.stringify({ state: 'CLOSED', stateReason: 'COMPLETED' }));
  fakeGh(f, `process.stdout.write(require('fs').readFileSync(${JSON.stringify(state)}));`);
  f.run(['link', 1, 'gh:acme/toy', 7]); f.run(['link', 2, 'gh:acme/toy', 7, '--kind', 'skipped']);
  f.run(['issues-sync']);
  assert.equal(f.sql('SELECT triage FROM findings WHERE id=1')[0].triage, 'fixed');
  assert.equal(f.sql('SELECT triage FROM findings WHERE id=2')[0].triage, 'open');
  fs.writeFileSync(state, JSON.stringify({ state: 'OPEN' })); f.run(['issues-sync']);
  assert.equal(f.sql('SELECT triage FROM findings WHERE id=1')[0].triage, 'confirmed');
  f.run(['triage', 1, '--set', 'wontfix', '--note', 'manual decision']); f.run(['issues-sync']);
  assert.equal(f.sql('SELECT triage FROM findings WHERE id=1')[0].triage, 'wontfix');
});

test('issue filing records the original manifest when another render becomes current (#51)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  const first = path.join(f.dir, 'first'), second = path.join(f.dir, 'second');
  for (const d of [first, second]) fs.mkdirSync(d);
  const body = path.join(first, 'body.md'); fs.writeFileSync(body, 'Issue body');
  fs.writeFileSync(path.join(first, 'manifest.json'), JSON.stringify({ target: 'gh:acme/toy', drafts: [{ draft: 'd1', finding_ids: [1], title: 'Bug', body_file: body }] }));
  fs.writeFileSync(path.join(second, 'manifest.json'), JSON.stringify({ target: 'gh:acme/toy', drafts: [] }));
  const d = f.db(); d.prepare("INSERT OR REPLACE INTO config VALUES('_last_render',?)").run(first); d.close();
  fakeGh(f, `const {DatabaseSync}=require('node:sqlite'); const d=new DatabaseSync(${JSON.stringify(path.join(f.store, 'codescan.db'))}); d.prepare("UPDATE config SET value=? WHERE key='_last_render'").run(${JSON.stringify(second)}); d.close(); console.log('https://github.com/acme/toy/issues/9');`);
  f.run(['file-gh']);
  assert.equal(f.sql("SELECT key FROM filings WHERE kind='filed'")[0].key, '9');
});

function asyncCommand(f, args) {
  const input = RN.stdinFd('');
  const child = spawn(process.execPath, [CLI, ...args.map(String)], { cwd: f.repo, env: f.env, stdio: [input.fd, 'pipe', 'pipe'] }); input.close();
  const out = [], err = [];
  child.stdout.on('data', (b) => out.push(b)); child.stderr.on('data', (b) => err.push(b));
  const done = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', (code) => resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() })); });
  return { child, done };
}

test('concurrent init starts allocate separate IDs (#45)', async (t) => {
  const f = fixture(t); f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  const results = await Promise.all(Array.from({ length: 4 }, () => asyncCommand(f, ['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']).done));
  for (const r of results) assert.equal(r.code, 0, r.err);
  assert.equal(new Set(results.map((r) => r.out.match(/^init (\d+)/m)[1])).size, 4);
});

test('concurrent triage submitters cannot overwrite a committed verdict (#52)', async (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]); f.run(['auto-triage', 'start', '--runner', 'claude']);
  f.run(['auto-triage', 'claim', 1]);
  const fifo = path.join(f.dir, 'results.fifo'); assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const late = asyncCommand(f, ['auto-triage', 'submit', 1, 1, '--input', fifo]);
  // Opening the writer guarantees the late process passed its initial group-state check.
  const writer = await fs.promises.open(fifo, 'w');
  const result = [{ id: 1, verdict: 'real', severity: 'high', type: 'logic', fix_loc: 1, issue: null, note: 'first verdict' }];
  f.run(['auto-triage', 'submit', 1, 1], result);
  await writer.writeFile(JSON.stringify([{ ...result[0], verdict: 'false_positive', note: 'late verdict' }])); await writer.close();
  const r = await late.done; assert.notEqual(r.code, 0); assert.match(r.err, /already submitted/);
  assert.equal(f.sql('SELECT verdict FROM triage_results')[0].verdict, 'real');
});

test('failed triage claim owners can be released without disrupting other lanes (#29)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug, { ...bug, category: 'other', title: 'independent leak' }]);
  f.run(['auto-triage', 'start', '--group-size', '1', '--runner', 'claude']);
  f.run(['auto-triage', 'claim', 1, '--owner', 'failed']); f.run(['auto-triage', 'claim', 1, '--owner', 'healthy']);
  f.run(['auto-triage', 'release', 1, '--owner', 'failed']);
  assert.equal(f.sql("SELECT state FROM triage_groups WHERE owner='healthy'")[0].state, 'claimed');
  assert.match(f.run(['auto-triage', 'claim', 1]), /^GROUP 1/);
});

test('OpenCode uses an isolated agent and denies unknown shell commands before allowances (#35, #36)', () => {
  const opts = { cwd: '/tmp/repo', prompt: 'review', full: false };
  const env = RN.RUNNERS.opencode.env(opts), config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true');
  assert.ok(RN.RUNNERS.opencode.argv(opts).includes('code-scan-review'));
  const permission = config.agent['code-scan-review'].permission;
  assert.equal(permission['*'], 'deny'); assert.equal(permission.read, 'allow');
  assert.equal(Object.keys(permission.bash)[0], '*'); assert.equal(permission.bash['gh search *'], 'allow');
});

test('OpenCode terminal errors invalidate earlier assistant text (#37)', () => {
  const result = RN.RUNNERS.opencode.parse([JSON.stringify({ type: 'text', part: { text: 'incomplete' } }),
    JSON.stringify({ type: 'error', error: { data: { message: 'API failure' } } })].join('\n'));
  assert.equal(result.text, 'incomplete'); assert.equal(result.error, 'API failure');
});

async function workflow(name, args, agent, extra = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'workflows', name + '.js'), 'utf8').replace(/^export const meta =/, 'const meta =');
  const context = { args, agent, log() {}, phase() {}, parallel: (tasks) => Promise.all(tasks.map((fn) => fn())), ...extra };
  return vm.runInNewContext(`(async () => { ${source}\n})()`, context);
}

test('Workflow calibration executes valid searches longer than eight rounds (#30)', async () => {
  let calls = 0;
  const r = await workflow('calibrate', { cli: CLI, root: ROOT, calId: 1, scanId: 1, workers: 1 }, async () => {
    calls++; return calls === 10 ? { done: true, chunk_kb: 180 } : { done: false, next: { scanId: calls + 1, workers: 1 } };
  }, { workflow: async () => {} });
  assert.equal(calls, 10); assert.equal(r.chunk_kb, 180);
});

test('Workflow init drains rounds larger than 600 chunks (#32)', async () => {
  let chunks = 0;
  const r = await workflow('init', { cli: CLI, root: ROOT, initId: 1, rounds: [{ scanId: 1, workers: 701 }] }, async (_, opts) => {
    if (opts.phase === 'Decide') return { done: true };
    return { chunk: ++chunks <= 701 ? chunks : null, files: 1, findings: 0 };
  });
  assert.equal(r.done, true); assert.ok(chunks > 701);
});

test('Workflow triage releases a failed owner before starting a replacement (#29)', async () => {
  let calls = 0, released = false;
  const r = await workflow('auto-triage', { cli: CLI, root: ROOT, runId: 1, groups: 1, lanes: 1 }, async (prompt, opts) => {
    if (opts.label.startsWith('release')) { assert.match(prompt, /release 1 --owner workflow-1-/); released = true; return { released: true }; }
    calls++;
    if (calls === 1) { assert.match(prompt, /claim 1 --owner workflow-1-/); return null; }
    assert.ok(released); return calls === 2 ? { group: 1, findings: 1 } : { group: null, findings: 0 };
  });
  assert.equal(r.groups, 1); assert.equal(r.failed_agents, 1);
});

for (const storeName of ['acme-private-project', 'abcdef012345']) test(`exports preserve ${storeName} costs and anonymize private identifiers (#23–#27)`, (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(11000) }, storeName);
  const name = 'acme-secret-profile'; f.profile(name); f.profile('other-profile', ['--model', 'sonnet']);
  const first = f.start(name); f.drain(first, [bug]);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-review.jsonl'), [
    { type: 'user', message: { content: `Run: CODESCAN_HOME=${f.store} node x -C ${f.repo} claim --inline ${first}` } },
    { type: 'assistant', message: { id: 'cost', model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } },
  ].map(JSON.stringify).join('\n') + '\n');
  assert.equal(JSON.parse(f.run(['scans', '--json'])).find((s) => s.id === first).usd, 1.2);
  f.write('src/a.js', '// changed\n'.repeat(11000)); f.commit();
  const second = f.start(name); f.drain(second, [bug]);
  const config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  const key = path.basename(f.store);
  const exportData = () => spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--home', path.dirname(f.store), '--config', config, '--out', out],
    { cwd: f.repo, env: f.env, encoding: 'utf8' });
  fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1 }));
  const lineageOnly = exportData(); assert.equal(lineageOnly.status, 0, lineageOnly.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).repos[0].scans.length, 2);
  const third = f.start('other-profile'); f.drain(third, [bug]);
  fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1, stores: { [key]: { repo: 'acme/private-project' } },
    effortStudies: [{ store: key, scans: [second, third] }] }));
  const r = exportData();
  assert.equal(r.status, 0, r.stderr);
  const raw = fs.readFileSync(out, 'utf8'), data = JSON.parse(raw), repo = data.repos[0];
  assert.ok(repo); assert.equal(repo.scans.length, 3); assert.equal(repo.efforts.length, 1);
  for (const secret of ['acme/private-project', key, name]) assert.ok(!raw.includes(secret), `export leaked ${secret}`);
  assert.equal(repo.scans.find((s) => s.id === first).usd, 1.2);
  assert.equal(f.sql('SELECT SUM(usd) n FROM spend_files2')[0].n, 1.2);
});

test('failed exports remove staged database snapshots (#28)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start());
  const config = path.join(f.dir, 'site.json'); fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1 }));
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('code-scan-site-')));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--home', path.dirname(f.store), '--config', config,
    '--out', path.join(f.dir, 'missing', 'out.json')], { env: f.env, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('code-scan-site-') && !before.has(n)), []);
});

test('unique findings can be selected on either scatter axis (#54)', async () => {
  class Element {
    constructor() { this.value = ''; this.children = []; this.listeners = {}; this.parentElement = { scrollWidth: 100, clientWidth: 100 }; }
    set innerHTML(value) {
      this.html = value; this.children = [];
      if (value.startsWith('<option')) this.value = value.match(/value="([^"]*)"/)[1];
    }
    get innerHTML() { return this.html || ''; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    appendChild(child) { this.children.push(child); }
    setAttribute() {}
    querySelectorAll() { return []; }
  }
  const ids = ['tip', 'ex-table', 'ex-repo', 'ex-lang', 'ex-model', 'ex-effort', 'ex-view', 'ex-x', 'ex-y', 'ex-chart-repo', 'ex-chart', 'ex-cap', 'ex-note'];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element()])); elements['ex-view'].value = 'overview';
  const document = { getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [], createElementNS: () => new Element() };
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/data.json'), 'utf8'));
  const context = { document, fetch: async () => ({ json: async () => data }), addEventListener() {}, window: { addEventListener() {} } };
  await vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'docs/app.js'), 'utf8'), context);
  elements['ex-chart-repo'].value = 'any';
  for (const axis of ['ex-x', 'ex-y']) {
    elements[axis].value = 'uniq';
    for (const listener of elements[axis].listeners.change) listener();
    assert.ok(elements['ex-chart'].children.length > 0);
  }
});

test('scan removal determines sole ownership inside its write transaction (#48)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.drain(scan, [bug]);
  const preload = path.join(f.dir, 'assert-transaction.cjs');
  fs.writeFileSync(preload, `const {DatabaseSync}=require('node:sqlite'); const prepare=DatabaseSync.prototype.prepare;
    const exec=DatabaseSync.prototype.exec, transactions=new WeakSet();
    DatabaseSync.prototype.exec=function(sql) {
      const result=exec.call(this,sql);
      if (/^BEGIN/i.test(sql)) transactions.add(this);
      if (/^(COMMIT|ROLLBACK)/i.test(sql)) transactions.delete(this);
      return result;
    };
    DatabaseSync.prototype.prepare=function(sql) {
      if (sql.includes('SELECT f.* FROM findings f WHERE f.id IN') && sql.includes('NOT EXISTS')) {
        if (!transactions.has(this)) throw new Error('ownership read outside transaction');
      }
      return prepare.call(this,sql);
    };`);
  f.run(['scans', 'rm', scan], undefined, { NODE_OPTIONS: `--require=${preload}` });
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 0);
});

test('parallel startup tolerates legacy schema migrations (#39)', async (t) => {
  const f = fixture(t); f.profile();
  // Recreate the pre-migration columns, then let several CLIs discover and upgrade them at once.
  const d = f.db();
  for (const [table, cols] of [['scans', ['kind', 'cal_id']], ['calibrations', ['init_id', 'single']], ['cal_findings', ['end_line']], ['findings', ['gone_scan']]]) {
    for (const col of cols) d.exec(`ALTER TABLE ${table} DROP COLUMN ${col}`);
  }
  d.close();
  const results = await Promise.all(Array.from({ length: 8 }, () => asyncCommand(f, ['profile', 'list']).done));
  for (const r of results) assert.equal(r.code, 0, r.err);
});

test('init reviewer concurrency is shared across rounds (#53)', async (t) => {
  const f = fixture(t, { 'src/a.js': '// big\n'.repeat(9000), 'src/b.js': '// small\n' });
  const runner = path.join(f.dir, 'fake-codex');
  fs.writeFileSync(runner, `#!/bin/sh\nexec ${process.execPath} ${path.join(ROOT, 'test/fake-runners/fake-agent.js')} codex "$@"\n`, { mode: 0o755 });
  f.env.CODESCAN_CODEX_BIN = runner;
  f.run(['init', 'start', '--models', 'codex:m1', '--efforts', 'low', '--sizes', '8', '--medium', '8']);
  // Simulate an abruptly killed runner with fresh outstanding claims in both rounds.
  for (const s of f.sql("SELECT id FROM scans WHERE status='active'")) f.run(['claim', s.id]);
  f.exec("INSERT OR REPLACE INTO config VALUES('init_runner:1','pid:2147483647')");
  const r = await asyncCommand(f, ['init', 'run', 1, '--concurrency', 1]).done; assert.equal(r.code, 0, r.err);
  assert.match(r.out, /DONE init 1/);
  const rows = f.sql('SELECT started,ended FROM agent_runs ORDER BY started'); assert.ok(rows.length >= 2);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].started >= rows[i - 1].ended, 'reviewer lifetimes overlapped');
});

test('cancellation kills detached descendant shell processes (#38)', async (t) => {
  const f = fixture(t); const script = path.join(f.dir, 'fake-opencode');
  const pidFile = path.join(f.dir, 'shell.pid');
  fs.writeFileSync(script, `#!${process.execPath}\nconst {spawn}=require('node:child_process');const fs=require('node:fs');
    const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
    fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000);`, { mode: 0o755 });
  const previous = process.env.CODESCAN_OPENCODE_BIN; process.env.CODESCAN_OPENCODE_BIN = script;
  t.after(() => { if (previous === undefined) delete process.env.CODESCAN_OPENCODE_BIN; else process.env.CODESCAN_OPENCODE_BIN = previous; });
  const promise = RN.runAgent({ runner: 'opencode', cwd: f.repo, prompt: 'fixture', full: true });
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(pidFile)); const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  RN.killAll('SIGKILL'); assert.equal((await promise).ok, false);
  // A dead child can briefly remain as a zombie until PID 1 reaps it.
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  assert.ok(ps.status !== 0 || /^Z/.test(ps.stdout.trim()), `descendant still alive: ${ps.stdout}`);
});

test('Workflow init releases only its failed reviewer before retrying (#44)', async () => {
  let calls = 0, released = false;
  const r = await workflow('init', { cli: CLI, root: ROOT, initId: 1, rounds: [{ scanId: 1, workers: 1 }] }, async (prompt, opts) => {
    if (opts.phase === 'Decide') return { done: true };
    if (opts.label.startsWith('release')) { assert.match(prompt, /release 1 --owner init-1-1-/); released = true; return { released: true }; }
    calls++;
    if (calls === 1) return null;
    assert.ok(released); return { chunk: null, files: 0, findings: 0 };
  });
  assert.equal(r.done, true); assert.ok(released);
});

test('releasing a failed reviewer preserves other reviewers claims (#44)', (t) => {
  const f = fixture(t, { 'src/a.js': '// a\n'.repeat(2000), 'src/b.js': '// b\n'.repeat(2000) });
  f.profile(); const scan = f.start(); f.run(['claim', scan, '--owner', 'failed']); f.run(['claim', scan, '--owner', 'healthy']);
  f.run(['release', scan, '--owner', 'failed']);
  assert.equal(f.sql("SELECT state FROM chunks WHERE owner='healthy'")[0].state, 'claimed');
  assert.match(f.run(['claim', scan]), /^CHUNK/);
});

test('timeout failure and subsequent cancellation retain detached descendants (#38)', async (t) => {
  const f = fixture(t), script = path.join(f.dir, 'timeout-opencode'), pidFile = path.join(f.dir, 'shell.pid');
  fs.writeFileSync(script, `#!${process.execPath}\nconst {spawn}=require('node:child_process');const fs=require('node:fs');
    const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{detached:true,stdio:'ignore'});
    fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);`, { mode: 0o755 });
  const previous = process.env.CODESCAN_OPENCODE_BIN; process.env.CODESCAN_OPENCODE_BIN = script;
  t.after(() => { RN.killAll('SIGKILL'); if (previous === undefined) delete process.env.CODESCAN_OPENCODE_BIN; else process.env.CODESCAN_OPENCODE_BIN = previous; });
  const result = await RN.runAgent({ runner: 'opencode', cwd: f.repo, prompt: 'fixture', full: true, timeoutMs: 300 });
  assert.equal(result.ok, false); assert.match(result.error, /timed out/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  RN.killAll('SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  assert.ok(ps.status !== 0 || /^Z/.test(ps.stdout.trim()), `descendant still alive: ${ps.stdout}`);
});
