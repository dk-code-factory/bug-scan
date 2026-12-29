'use strict';
// Reproduce scan findings with temporary repositories and simulated agents, without LLM calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const RN = require('../bin/lib/runners');
const runnerRequire = require('node:module').createRequire(require.resolve('../bin/lib/runners'));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin/bug-scan.js');
const bug = { line: 1, severity: 'high', type: 'logic', category: 'logic', title: 'missing validation allows invalid data' };

for (const bytes of [100, 5000]) test(`same-stem files retain their planned units at ${bytes} bytes`, (t) => {
  const f = fixture(t, { 'src/foo.c': ' '.repeat(bytes), 'src/foo.h': ' '.repeat(bytes) });
  f.profile(); const scan = f.start();
  f.run(['apply-plan', scan], { units: [
    { name: 'implementation', globs: ['src/foo.c'], priority: 1, hint: 'Inspect implementation details' },
    { name: 'interface', globs: ['src/foo.h'], priority: 2, hint: 'Inspect public declarations' },
  ] });
  const chunks = f.sql("SELECT unit,items_json FROM chunks WHERE scan_id=? AND state='pending' ORDER BY ord", scan);
  assert.deepEqual(chunks.map((c) => [c.unit, JSON.parse(c.items_json).map((i) => i.path)]),
    [['interface', ['src/foo.h']], ['implementation', ['src/foo.c']]]);
  const claim = f.run(['claim', scan]);
  assert.match(claim, /unit interface/); assert.match(claim, /Inspect public declarations/);
});

test('delimiter characters in stems and unit names preserve distinct packing atoms', (t) => {
  const f = fixture(t, { 'src/foo.c': ' '.repeat(100), 'src/foo|a.h': ' '.repeat(100) });
  f.profile(); const scan = f.start();
  f.run(['apply-plan', scan], { units: [
    { name: 'a|b', globs: ['src/foo.c'], priority: 1, hint: 'Inspect implementation details' },
    { name: 'b', globs: ['src/foo|a.h'], priority: 2, hint: 'Inspect public declarations' },
  ] });
  const chunks = f.sql("SELECT unit,items_json FROM chunks WHERE scan_id=? AND state='pending' ORDER BY ord", scan);
  assert.deepEqual(chunks.map((c) => [c.unit, JSON.parse(c.items_json).map((i) => i.path)]),
    [['b', ['src/foo|a.h']], ['a|b', ['src/foo.c']]]);
  assert.match(f.run(['claim', scan]), /Inspect public declarations/);
});

test('splitting planner groups preserves delimiter-bearing units and every file', (t) => {
  const f = fixture(t, { 'src/foo.c': ' '.repeat(5000), 'src/foo.h': ' '.repeat(5000), 'src/foo.js': ' '.repeat(100) });
  f.profile(); const scan = f.start();
  f.run(['apply-plan', scan], { groups: ['src/'], units: [
    { name: 'a', globs: ['src/foo.c', 'src/foo.h'], priority: 1, hint: 'Inspect implementation details' },
    { name: 'a|src/foo.c', globs: ['src/foo.js'], priority: 2, hint: 'Inspect public declarations' },
  ] });
  const chunks = f.sql("SELECT unit,items_json FROM chunks WHERE scan_id=? AND state='pending' ORDER BY ord", scan);
  assert.deepEqual(chunks.map((c) => [c.unit, JSON.parse(c.items_json).map((i) => i.path)]),
    [['a|src/foo.c', ['src/foo.js']], ['a', ['src/foo.c']], ['a', ['src/foo.h']]]);
  const claim = f.run(['claim', scan]); assert.match(claim, /Inspect public declarations/);
  const chunk = Number(claim.match(/^CHUNK (\d+)/)[1]);
  f.run(['submit', scan, chunk, '--file', 'src/foo.js'], []); f.drain(scan);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'done');
});

for (const threshold of ['invalid', '-1', 'Infinity']) test(`invalid init threshold ${threshold} preserves the running benchmark`, (t) => {
  const f = fixture(t); f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  const before = f.sql('SELECT * FROM calibrations'), scans = f.sql('SELECT * FROM scans'), config = f.sql('SELECT * FROM config ORDER BY key');
  const profiles = f.sql('SELECT * FROM profiles'), promptFile = path.join(f.dir, 'replacement-prompt.md');
  fs.writeFileSync(promptFile, 'Replacement prompt must not change a rejected benchmark.');
  const r = f.cmd(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8', '--prompt', 'default', '--prompt-file', promptFile, `--threshold-usd=${threshold}`]);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /threshold-usd/);
  assert.deepEqual(f.sql('SELECT * FROM calibrations'), before);
  assert.deepEqual(f.sql('SELECT * FROM scans'), scans);
  assert.deepEqual(f.sql('SELECT * FROM config ORDER BY key'), config);
  assert.deepEqual(f.sql('SELECT * FROM profiles'), profiles);
  assert.match(f.run(['init', 'next', 1]), /RUN/);
  assert.ok(!f.run(['claim', scans[0].id]).includes('Replacement prompt must not change a rejected benchmark.'));
});

test('spend readers reuse costs cached after their transcript-size snapshot', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start('p', ['--max-usd', '1']);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'agent-review.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', message: { content: `Run: BUGSCAN_HOME=${f.store} node x -C ${f.repo} claim --inline ${scan}` } },
    { type: 'assistant', message: { id: 'cost', model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } },
  ].map(JSON.stringify).join('\n') + '\n');
  assert.match(f.run(['limits', '--scan', scan]), /spend: \$1\.20/);
  const cached = f.sql('SELECT * FROM spend_files2'), d = f.db(); t.after(() => d.close());
  const source = fs.readFileSync(CLI, 'utf8');
  const fn = source.slice(source.indexOf('function transcriptSpendUsd('), source.indexOf('/** One snapshot per Claude config dir'));
  const context = { fs, Buffer, db: () => d, cfgGet: (key) => d.prepare('SELECT value FROM config WHERE key=?').get(key)?.value, transcriptKeys: () => new Set([cached[0].scan_key]),
    SHW_RE: '\\S+', recentAgentTranscripts: () => [{ p: file, size: cached[0].size - 10 }], scan: f.sql('SELECT * FROM scans WHERE id=?', scan)[0] };
  assert.equal(vm.runInNewContext(fn + '\ntranscriptSpendUsd(scan)', context), 1.2);
  assert.deepEqual(f.sql('SELECT * FROM spend_files2'), cached);
});

test('init advancement reserves the round snapshot against concurrent coordinators', { timeout: 15000 }, async (t) => {
  const commands = [];
  let release;
  const bounded = async (promise, ms, message) => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), ms); })]); }
    finally { clearTimeout(timer); }
  };
  // Register process cleanup before fixture cleanup and before either coordinator can launch.
  t.after(async () => {
    if (release && fs.existsSync(path.dirname(release))) fs.writeFileSync(release, 'release');
    for (const { child } of commands) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await bounded(Promise.allSettled(commands.map((c) => c.done)), 2000, 'coordinator cleanup timed out');
  });
  const f = fixture(t); f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  // Leave a running candidate with no rounds so the next decision must create its work.
  f.exec('DELETE FROM chunks; DELETE FROM files; DELETE FROM scans;');
  const ready = path.join(f.dir, 'snapshot-ready'), arrived = path.join(f.dir, 'second-arrived');
  release = path.join(f.dir, 'release');
  const preload = path.join(f.dir, 'pause.cjs'), arrivalPreload = path.join(f.dir, 'arrive.cjs');
  fs.writeFileSync(preload, `const fs=require('node:fs'),{DatabaseSync}=require('node:sqlite');
    const prepare=DatabaseSync.prototype.prepare;let snapshots=0;
    DatabaseSync.prototype.prepare=function(sql){const st=prepare.call(this,sql);
      if(sql.startsWith('SELECT id, options_json, status, workflow_task FROM scans')){const all=st.all.bind(st);
        st.all=(...args)=>{const rows=all(...args);if(++snapshots===2){fs.writeFileSync(${JSON.stringify(ready)},'ready');
          const until=Date.now()+5000;while(!fs.existsSync(${JSON.stringify(release)})){if(Date.now()>until)throw Error('snapshot release timed out');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}}
          return rows;};}return st;};`);
  fs.writeFileSync(arrivalPreload, `const fs=require('node:fs'),{DatabaseSync}=require('node:sqlite');
    const prepare=DatabaseSync.prototype.prepare,exec=DatabaseSync.prototype.exec;let readInit=false;
    DatabaseSync.prototype.prepare=function(sql){const st=prepare.call(this,sql);
      if(sql==='SELECT * FROM calibrations WHERE init_id=? ORDER BY id'){const all=st.all.bind(st);st.all=(...args)=>{const rows=all(...args);readInit=true;return rows;};}return st;};
    DatabaseSync.prototype.exec=function(sql){if(readInit&&sql==='BEGIN IMMEDIATE'){readInit=false;exec.call(this,'PRAGMA busy_timeout=10');
      try{return exec.call(this,sql);}catch(e){if(!/database (?:table )?is locked/i.test(e.message))throw e;fs.writeFileSync(${JSON.stringify(arrived)},'blocked');}
      finally{exec.call(this,'PRAGMA busy_timeout=30000');}}return exec.call(this,sql);};`);
  const original = f.env.NODE_OPTIONS; f.env.NODE_OPTIONS = `${original || ''} --require=${preload}`;
  const first = asyncCommand(f, ['init', 'next', 1]); commands.push(first);
  const waitForFile = async (file, message) => {
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(file)) { assert.ok(Date.now() < deadline, message); await new Promise((r) => setTimeout(r, 10)); }
  };
  await waitForFile(ready, 'round snapshot not reached');
  const competitor = f.db(); competitor.exec('PRAGMA busy_timeout=10');
  try { assert.throws(() => competitor.exec('UPDATE calibrations SET updated=updated'), /locked/); }
  finally { competitor.close(); }
  f.env.NODE_OPTIONS = `${original || ''} --require=${arrivalPreload}`;
  const second = asyncCommand(f, ['init', 'next', 1]); commands.push(second);
  await waitForFile(arrived, 'second coordinator did not arrive');
  assert.equal(fs.readFileSync(arrived, 'utf8'), 'blocked');
  fs.writeFileSync(release, 'release');
  for (const r of await bounded(Promise.all(commands.map((c) => c.done)), 5000, 'coordinators did not finish')) assert.equal(r.code, 0, r.err);
  assert.equal(f.sql("SELECT COUNT(*) n FROM scans WHERE kind='cal'")[0].n, 1);
});

test('agy read-only workers pre-approve inspection and deny file writes (#78)', () => {
  for (const mode of [{}, { full: false }, { full: false, network: true }]) {
    const args = RN.RUNNERS.agy.argv({ prompt: 'review', model: 'test-model', extra: [], ...mode });
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(args.includes('--settings'));
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(settings.agentMode, '');
    assert.equal(settings.toolPermission, 'request-review');
    assert.deepEqual(settings.permissions.deny, ['write_file(*)']);
    for (const rule of ['read_file(*)', 'command(grep)', 'command(head)', 'command(tail)',
      'command(git ls-files)', 'command(gh issue view)', 'command(gh search)']) {
      assert.ok(settings.permissions.allow.includes(rule), rule);
    }
    for (const rule of settings.permissions.allow) {
      assert.ok(rule === 'read_file(*)' || /^command\((?:git (?:blame|ls-files|rev-parse|cat-file)|grep|cat|head|tail|wc|ls|cut|tr|nl|gh (?:search|issue (?:list|view)|pr (?:list|view)|label list))\)$/.test(rule), rule);
    }
    assert.deepEqual(args.slice(0, 4), ['-p', 'review', '--output-format', 'json']);
    assert.deepEqual(args.slice(-2), ['--model', 'test-model']);
  }
});

test('agy full-access workers retain permission bypass and explicit runner arguments (#78)', () => {
  const extra = ['--settings', '{"showThinking":true}'];
  const args = RN.RUNNERS.agy.argv({ prompt: 'verify', full: true, model: 'test-model', extra });
  assert.deepEqual(args, ['-p', 'verify', '--output-format', 'json', '--dangerously-skip-permissions',
    '--model', 'test-model', ...extra]);
  assert.deepEqual(RN.RUNNERS.agy.argv({ prompt: 'review', extra }).slice(-extra.length), extra);
});

for (const runner of ['agy', 'copilot']) {
  test(`${runner} read-only workers receive permission guidance through their actual prompt transport (#82)`, async (t) => {
    const f = fixture(t), capture = path.join(f.dir, 'received.json');
    t.after(installRunner(f, runner, `const fs=require('node:fs'),args=process.argv.slice(2);
      const prompt=args[args.indexOf('-p')+1];
      fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({prompt,args}));
      // Simulate a headless model choosing an unavailable inspection command without guidance.
      const guided=prompt.startsWith('Read-only ${runner} worker permissions:');
      if(!guided&&!args.includes('--dangerously-skip-permissions')&&!args.includes('--allow-all-tools'))process.exit(1);
      console.log(${JSON.stringify(runner === 'copilot' ? JSON.stringify({ type: 'assistant.message', data: { content: 'inspected' } }) : JSON.stringify({ response: 'inspected' }))});`));
    for (const full of [false, true]) {
      const prompt = 'Read pinned source with git show COMMIT:path | nl -ba.\nBatch GitHub shell searches in one Bash call.';
      const result = await RN.runAgent({ runner, prompt, cwd: f.repo, full, network: true, extra: [], timeoutMs: 5000 });
      assert.equal(result.ok, true, result.error);
      const received = JSON.parse(fs.readFileSync(capture, 'utf8'));
      if (full) { assert.equal(received.prompt, prompt); continue; }
      assert.ok(received.prompt.endsWith(prompt));
      for (const text of ['grep', 'git ls-files', 'gh search', 'gh issue view', 'gh pr list',
        'sed', 'awk', 'rg', 'find', 'sort', 'uniq', 'file', 'git grep', 'git log', 'git show', 'git diff',
        '$(...)', 'backticks', '<(...)', '>(...)', '$((...))', '{a,b}', 'pipes', 'chaining', 'redirects',
        'state that limitation', 'do not request permission or retry',
        'constraints take precedence over any task instructions below', 'Perform those searches in separate simple calls instead',
        'git cat-file -p COMMIT:path instead of git show', 'do not substitute current checkout contents']) assert.ok(received.prompt.includes(text), text);
      if (runner === 'agy') {
        const settings = JSON.parse(received.args[received.args.indexOf('--settings') + 1]);
        for (const rule of settings.permissions.allow.filter((r) => r.startsWith('command('))) {
          assert.ok(received.prompt.includes(rule.slice(8, -1)), rule);
        }
        const tools = settings.permissions.allow.filter((r) => !r.startsWith('command(')).map((r) => r.replace(/\(\*\)$/, ''));
        assert.ok(received.prompt.includes(`Prefer these native read tools: ${tools.join(', ')}.`));
      }
    }
  });
}

test('agy oversized prompt files include read-only guidance and are cleaned after completion (#82)', async (t) => {
  const f = fixture(t), capture = path.join(f.dir, 'received.json');
  t.after(installRunner(f, 'agy', `const fs=require('node:fs'),args=process.argv.slice(2),wrapper=args[args.indexOf('-p')+1];
    const file=wrapper.match(/^Read the file (.+) completely/)[1];
    const prompt=fs.readFileSync(file,'utf8');
    fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({file,prompt}));
    console.log(JSON.stringify({response:'inspected'}));`));
  const prompt = 'Review all supplied source.\n' + 'x'.repeat(97 * 1024);
  const result = await RN.runAgent({ runner: 'agy', prompt, cwd: f.repo, tmpDir: f.dir, extra: [], timeoutMs: 5000 });
  assert.equal(result.ok, true, result.error);
  const received = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.match(received.prompt, /^Read-only agy worker permissions:/);
  assert.ok(received.prompt.endsWith(prompt));
  assert.ok(!fs.existsSync(received.file));
  assert.ok(!fs.existsSync(path.dirname(received.file)));
});

test('final unfenced JSON takes precedence over earlier fenced examples (scan 25)', () => {
  const final = { 'src/a.js': [bug] };
  for (const reply of [JSON.stringify(final), '```json\n' + JSON.stringify(final) + '\n```',
    '```json\n{"src/a.js":[]}\n```\nFinal answer:\n' + JSON.stringify(final)]) {
    assert.deepEqual(RN.extractJson(reply), final);
  }
});

test('reply JSON extraction scans malformed delimiters and parses disjoint spans', () => {
  const final = { text: 'quoted " value \\', nested: [{ ok: true }] };
  for (const reply of [
    `}}] Earlier: {} Final: ${JSON.stringify(final)} done`,
    `unfinished [ prefix ${JSON.stringify(final)}`,
    `unfinished [ "quoted prefix ${JSON.stringify(final)}`,
    `Example: {} Final: ${JSON.stringify(final)} trailing [invalid]`,
    `Text "before" ${JSON.stringify(final)} text "after"`,
    `Final: ${JSON.stringify(final)} Note: "]"`,
    `Final: ${JSON.stringify(final)} Note: "]`,
    `Final: ${JSON.stringify(final)} trailing "`,
    `unfinished [ "prefix ${JSON.stringify(final)} Note: "]"`,
  ]) assert.deepEqual(RN.extractJson(reply), final);
  assert.deepEqual(RN.extractJson('Result: [1] Note: "]"'), [1]);
  for (const reply of ['}}]]}', '{unquoted: true}', 'prefix [} suffix']) assert.equal(RN.extractJson(reply), null);
  // Count parser input: the whole-reply attempt plus disjoint spans from each of the two passes.
  let parsedChars = 0;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8'), {
    module, require: (name) => runnerRequire(name),
    process: { ...process, once() {} }, Buffer, setTimeout, clearTimeout,
    JSON: { parse(text) { parsedChars += text.length; return JSON.parse(text); } },
  });
  const reply = 'prefix {bad:[{},{}]} ] } [invalid] trailing';
  assert.equal(module.exports.extractJson(reply), null);
  assert.ok(parsedChars <= reply.length * 3);
});

test('stdin preparation closes descriptors and removes files after each setup failure', () => {
  for (const failure of ['write', 'open', 'remove']) {
    let exists = false, open = false, removed = 0, exit;
    const error = Error(`failed ${failure}`), module = { exports: {} };
    const fakeFs = Object.create(fs);
    Object.assign(fakeFs, {
      mkdtempSync() { exists = true; return '/fixture/stdin'; },
      writeFileSync() { if (failure === 'write') throw error; },
      openSync() { if (failure === 'open') throw error; open = true; return 0; },
      closeSync(fd) { assert.equal(fd, 0); assert.ok(open); open = false; },
      rmSync() { if (++removed === 1 && failure === 'remove') throw error; exists = false; },
    });
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8'), {
      module, require: (name) => name === 'fs' ? fakeFs : runnerRequire(name),
      process: { ...process, once(event, fn) { assert.equal(event, 'exit'); exit = fn; } }, Buffer, setTimeout, clearTimeout,
    });
    assert.throws(() => module.exports.stdinFd('prompt'), (e) => e === error);
    assert.equal(exists, false); assert.equal(open, false);
    exit(); assert.equal(removed, failure === 'remove' ? 2 : 1);
  }
});

test('stdin preparation retains failed removal for exit cleanup', () => {
  let open = false, removable = false, removed = false, exit;
  const module = { exports: {} }, error = Error('remove failed'), fakeFs = Object.create(fs);
  Object.assign(fakeFs, {
    mkdtempSync() { return '/fixture/stdin'; }, writeFileSync() {},
    openSync() { open = true; return 4; }, closeSync() { open = false; },
    rmSync() { if (!removable) throw error; removed = true; },
  });
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8'), {
    module, require: (name) => name === 'fs' ? fakeFs : runnerRequire(name),
    process: { ...process, once(event, fn) { exit = fn; } }, Buffer, setTimeout, clearTimeout,
  });
  assert.throws(() => module.exports.stdinFd('prompt'), (e) => e === error);
  assert.equal(open, false); assert.equal(removed, false);
  removable = true; exit(); assert.equal(removed, true);
});

test('assessment JSON preserves outer syntax errors instead of extracting nested tasks (issue 66)', () => {
  const { extractAssessment } = require('../bin/lib/performance');
  const group = [{ taskId: 1, result: { note: 'alpha ](x) `code`' } }, { taskId: 2, result: { note: 'beta' } }];
  const valid = JSON.stringify(group);
  const malformed = [valid.replace('alpha', 'unescaped "word"'), valid.slice(0, -1),
    valid.replace('},{', '} {'), valid.replace('},{', '}],{'), valid + ']',
    '[unquoted, {"taskId":2,"result":{}}', '{unquoted:{"taskId":2,"result":{}}}',
    '[{"taskId":1,"result":{"note":"unterminated\nFinal answer:\n{"taskId":2,"result":{}}'];
  for (const raw of malformed) {
    let original;
    try { JSON.parse(raw); } catch (e) { original = e; }
    for (const reply of [raw, `\`\`\`json\n${raw}\n\`\`\``]) {
      assert.throws(() => extractAssessment(reply), (error) => error instanceof SyntaxError && error.message === original.message);
    }
  }
  for (const reply of [valid, `\n${valid}\n`, `\`\`\`json\n${valid}\n\`\`\``]) {
    assert.deepEqual(extractAssessment(reply), group);
  }
  for (const reply of [`Reply: ${valid}`, `Example: {}\nFinal answer:\n${valid}`,
    `\`\`\`json\n{}\n\`\`\`\nFinal answer:\n${valid}`, `Result: ${malformed.at(-1)}`]) {
    assert.throws(() => extractAssessment(reply), SyntaxError);
  }
  assert.equal(extractAssessment(''), null);
});

for (const reason of ['output-limit', 'progress-error', 'null-progress-error', 'undefined-progress-error']) test(`runner contains ${reason} failures and terminates its worker (scan 25)`, { timeout: 1000 }, async () => {
  const { EventEmitter } = require('node:events');
  const module = { exports: {} }, signals = [], timers = [];
  const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter() });
  let pipesClosed = 0;
  child.stdout.destroy = child.stderr.destroy = () => { pipesClosed++; };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8'), {
    module, Buffer, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {},
    require: (name) => name === 'child_process' ? { spawn: () => child,
      spawnSync: () => ({ status: 0, stdout: `${child.pid} 1 ${child.pid} fixture` }) }
      : runnerRequire(name),
    process: { platform: 'linux', env: { BUGSCAN_OPENCODE_BIN: process.execPath }, once() {}, kill: (pid, sig) => signals.push([pid, sig]) },
  });
  let callbacks = 0, settled = false;
  const result = module.exports.runAgent({ runner: 'opencode', cwd: ROOT, prompt: 'fixture', maxOutputBytes: 8,
    onOutput: () => {
      callbacks++;
      if (reason === 'null-progress-error') throw null;
      if (reason === 'undefined-progress-error') throw undefined;
      if (reason === 'progress-error') throw new Error('write failed');
    } }).then((r) => { settled = true; return r; });
  child.stdout.emit('data', Buffer.from('12345678'));
  child.stdout.emit('data', Buffer.from('overflow'));
  child.stdout.emit('data', Buffer.alloc(64));
  // The worker ignores SIGTERM and keeps its output pipes open.
  await Promise.resolve(); assert.equal(settled, false);
  const escalation = timers.find((timer) => timer.ms === 10000); assert.ok(escalation); escalation.fn();
  const reply = await result;
  assert.equal(reply.ok, false); assert.match(reply.error, reason === 'output-limit' ? /output limit/ : /progress callback failed:/);
  assert.equal(callbacks, 1); assert.ok(signals.some(([, sig]) => sig === 'SIGTERM'));
  assert.ok(signals.some(([, sig]) => sig === 'SIGKILL')); assert.equal(pipesClosed, 2);
});

for (const flag of ['medium', 'big-kb', 'small-kb', 'sizes']) test(`init rejects nonfinite ${flag} before scheduling work (scan 25)`, (t) => {
  const f = fixture(t); f.profile();
  const result = f.cmd(['init', 'start', '--models', 'opus', '--efforts', 'low', '--' + flag, 'Infinity']);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /finite/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM calibrations')[0].n, 0);
});

for (const select of [['--all'], ['--profile', 'p']]) test(`restart supersedes older open repeats via ${select.join(' ')} (scan 25)`, (t) => {
  const f = fixture(t); f.profile(); const original = f.start();
  const replay = Number(f.run(['repeat', original]).match(/^scan (\d+)/m)[1]); f.drain(replay);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', original)[0].status, 'active');
  const next = Number(f.run(['restart', ...select, '--force']).match(/^scan (\d+)/m)[1]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', original)[0].status, 'superseded');
  assert.deepEqual(f.sql("SELECT id FROM scans WHERE status IN ('active','stopped')").map((s) => s.id), [next]);
});

test('replay restores a required failed slice without reviving superseded whole files (scan 25)', (t) => {
  const f = fixture(t); f.profile(); const first = f.start(); f.drain(first);
  const d = f.db(), c = d.prepare('SELECT * FROM chunks WHERE scan_id=?').get(first), item = JSON.parse(c.items_json)[0];
  d.prepare('UPDATE files SET slices_json=? WHERE scan_id=?').run(JSON.stringify([{ start: 1, end: 1 }, { start: 2, end: 2 }]), first);
  d.prepare('UPDATE chunks SET items_json=? WHERE id=?').run(JSON.stringify([{ ...item, slice: 0 }]), c.id);
  const ins = d.prepare("INSERT INTO chunks(scan_id,ord,unit,items_json,bytes,state) VALUES(?,1,?,?,1,'void')");
  ins.run(first, c.unit, JSON.stringify([item]));
  ins.run(first, c.unit, JSON.stringify([{ ...item, slice: 1 }])); d.close();
  const replay = Number(f.run(['repeat', first]).match(/^scan (\d+)/m)[1]);
  assert.equal(f.sql('SELECT COUNT(*) n FROM chunks WHERE scan_id=?', replay)[0].n, 2);
  f.drain(replay);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', replay)[0].state, 'reviewed');
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', replay)[0].status, 'done');
});

test('stopped planners cannot settle follower plans before their final plan arrives (scan 25)', (t) => {
  const f = fixture(t, { 'src/a.js': '// production\n', 'test/a.js': '// test\n' });
  for (const name of ['a', 'b']) f.run(['profile', 'register', name, '--prompt', 'default', '--model', 'opus', '--chunk-kb', '8']);
  f.run(['start', '--profile', 'a,b']);
  f.run(['set-run', 1, 'workflow-in-flight']); f.run(['stop', '--scan', 1]);
  assert.match(f.run(['claim', 2]), /^NONE \(waiting for the plan/);
  assert.ok(!JSON.parse(f.sql('SELECT options_json FROM scans WHERE id=2')[0].options_json).planAdopted);
  f.run(['apply-plan', 1], { include: [{ glob: 'test/', reason: 'inspect helper' }] });
  assert.equal(f.sql("SELECT state FROM files WHERE scan_id=2 AND path='test/a.js'")[0].state, 'pending');
});

test('immediately stopped Workflow planners release followers without losing the cancellation task (scan 25)', (t) => {
  const f = fixture(t);
  for (const name of ['a', 'b']) f.run(['profile', 'register', name, '--prompt', 'default', '--model', 'opus', '--chunk-kb', '8']);
  f.run(['start', '--profile', 'a,b']); f.run(['set-run', 1, 'workflow-cancelled']);
  assert.match(f.run(['stop', '--scan', 1, '--now']), /TASK workflow-cancelled/);
  assert.equal(f.sql('SELECT workflow_task FROM scans WHERE id=1')[0].workflow_task, null);
  const resumed = f.run(['continue', '--scan', 2]); assert.doesNotMatch(resumed, /waits for the plan/);
  assert.match(f.run(['claim', 2, '--owner', 'follower']), /^CHUNK/);
  assert.equal(JSON.parse(f.sql('SELECT options_json FROM scans WHERE id=2')[0].options_json).planAdopted, 'none');
});

test('Workflow ignores claimed completion when the executor has no accepted plan', async (t) => {
  const f=fixture(t);
  t.after(installRunner(f,'claude',`if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}
    const p=require('fs').readFileSync(0,'utf8');
    console.log(JSON.stringify({result:p.includes('== YOUR TASK ==')?'not a plan':JSON.stringify({'src/a.js':[]}),total_cost_usd:0,usage:{input_tokens:0,output_tokens:0}}));`));
  for (const name of ['a','b']) f.run(['profile','register',name,'--prompt','default','--model','opus','--chunk-kb','8']);
  f.run(['start','--profile','a,b']);
  const r=await workflow('scan',{cli:CLI,root:f.repo,home:f.store,scanId:1,plan:true,workers:1,follow:[{scanId:2,workers:1}]},async (prompt) => {
    const scan=Number(prompt.match(/ run (\d+)/)[1]); f.cmd(['run',scan]);
    return {scan,completed:f.sql('SELECT status FROM scans WHERE id=?',scan)[0].status === 'done'};
  });
  assert.equal(r.batchVersion,2);assert.equal(r.operations.length,2);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=1')[0].plan_json,null);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=1')[0].status,'active');
});

test('next and detached preflights skip planning while reviewers own chunks', (t) => {
  const f=fixture(t,{'src/a.js':'function a() { return 1; }\n'.repeat(500),'src/b.js':'function b() { return 2; }\n'.repeat(500)});
  t.after(installRunner(f,'claude',`if(process.argv.includes('--version')){console.log('fixture');process.exit(0)};throw Error('no worker should launch');`));
  f.run(['profile','register','p','--prompt','default','--model','opus','--chunk-kb','8']);
  const scan=f.start('p',['--threshold-usd','0']);
  assert.ok(f.sql('SELECT COUNT(*) n FROM chunks WHERE scan_id=?',scan)[0].n >= 2);
  assert.match(f.run(['claim',scan,'--owner','existing']),/^CHUNK/);
  for (const args of [['cost','check',`scan-${scan}`,'next'],['run',scan,'--detach'],['run',scan]]) {
    const r=f.cmd(args); assert.equal(r.status,2,r.stderr);
    assert.match(r.stderr,new RegExp(`cost approve scan-${scan} review`));
  }
  const stages=f.sql('SELECT stage,status FROM cost_stages');
  assert.equal(stages.length,1); assert.equal(stages[0].stage,'review'); assert.equal(stages[0].status,'pending');
  assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n,0);
});

test('native triage history keeps default and custom stores separate at the same run ID', (t) => {
  const f=fixture(t), cache=path.join(f.dir,'cache');
  const defaultEnv={BUGSCAN_HOME:'',XDG_CACHE_HOME:cache};
  for (const extra of [{},defaultEnv]) {
    f.run(['profile','register','p','--prompt','default','--model','opus','--chunk-kb','8','--no-plan'],undefined,extra);
    f.run(['start','--profile','p'],undefined,extra);
    const claim=f.run(['claim',1,'--owner','fixture'],undefined,extra);
    const chunk=Number(claim.match(/^CHUNK (\d+)/m)[1]);
    f.run(['submit',1,chunk,'--owner','fixture'],{'src/a.js':[bug]},extra);
    f.run(['auto-triage','start','--model','opus','--threshold-usd','off'],undefined,extra);
  }
  const key=require('../bin/lib/repository').repositoryKey(f.repo,false);
  const defaultHome=require('../bin/lib/identity').storeDirectory(key,{XDG_CACHE_HOME:cache});
  for (const home of [f.store,defaultHome]) {
    const d=new DatabaseSync(path.join(home,'codescan.db'));
    try { d.exec("UPDATE triage_runs SET status='done'"); } finally { d.close(); }
  }
  const dir=path.join(f.env.CLAUDE_CONFIG_DIR,'projects/p/s/subagents/workflows/wf_triage');
  fs.mkdirSync(dir,{recursive:true});
  for (const [name,prefix,input] of [['default','',100],['custom',`BUGSCAN_HOME=${f.store} `,9]]) {
    fs.writeFileSync(path.join(dir,`agent-${name}.jsonl`),[
      {type:'user',message:{content:`Run: ${prefix}node cli -C ${f.repo} auto-triage claim 1`}},
      {type:'assistant',timestamp:new Date().toISOString(),message:{id:name,model:'claude-opus-5-5',usage:{input_tokens:input,output_tokens:1}}},
    ].map(JSON.stringify).join('\n'));
  }
  for (const [extra,home,input] of [[{},f.store,9],[defaultEnv,defaultHome,100]]) {
    f.run(['cost','replay','--json'],undefined,extra);
    const d=new DatabaseSync(path.join(home,'codescan.db'));
    try {
      const rows=d.prepare("SELECT usage_json,missing FROM cost_observations WHERE operation='triage-1'").all();
      assert.equal(rows.length,1); assert.equal(JSON.parse(rows[0].usage_json).input,input); assert.equal(rows[0].missing,0);
    } finally { d.close(); }
  }
});

test('deleted historical calibration prompts do not block fresh stage forecasts', (t) => {
  const f=fixture(t,{'src/a.js':'function a() { return 1; }\n'.repeat(1200)});
  const prompt=path.join(f.dir,'custom.md'); fs.writeFileSync(prompt,'Review this custom calibration.');
  f.run(['prompt','add','old-custom','--file',prompt]);
  f.run(['calibrate','start','--model','codex:m1','--prompt','old-custom','--medium','8']);
  const frozen=JSON.parse(f.sql('SELECT options_json FROM scans WHERE id=1')[0].options_json).costProtocol;
  f.exec(`UPDATE scans SET status='done'; UPDATE files SET state='reviewed'; UPDATE calibrations SET status='done';
    INSERT INTO agent_runs(scan_id,kind,runner,started,ended,ok,input_tokens,output_tokens,cache_read,cache_write,usd)
    VALUES(1,'review','codex','2026-12-01','2026-12-02',1,10,2,0,0,1);`);
  f.run(['prompt','rm','old-custom']);
  f.profile(); const scan=f.start();
  const estimate=JSON.parse(f.run(['cost','check',`scan-${scan}`,'review','--threshold-usd','off','--json']));
  assert.ok(estimate.usd > 0);
  const job=f.sql("SELECT payload_json FROM cost_observations WHERE operation='calibration-1'")[0];
  assert.equal(JSON.parse(job.payload_json).candidates[0].protocol,frozen);
});

test('foreign historical blobs never fetch or announce review before cost approval (#57)', (t) => {
  const old=fixture(t,{'src/old.js':'historical source from another repository\n'});
  const foreign=old.git('rev-parse','HEAD:src/old.js');
  const f=fixture(t); f.profile(); const previous=f.start(); f.drain(previous);
  const d=f.db();
  try {
    d.prepare('UPDATE files SET blob_sha=? WHERE scan_id=?').run(foreign,previous);
    d.prepare(`INSERT INTO agent_runs(scan_id,kind,runner,started,ended,ok,input_tokens,output_tokens,cache_read,cache_write,usd)
      VALUES(?,'review','claude','2026-12-01','2026-12-02',1,10,2,0,0,1)`).run(previous);
  } finally { d.close(); }
  f.write('src/a.js','function changed() { return 2; }\n'); f.commit();
  const scan=f.start('p',['--threshold-usd','0']);
  // A local promisor remote makes any accidental fetch observable without network access.
  const remote=path.join(f.dir,'origin.git'); f.git('clone','--bare',f.repo,remote);
  f.git('--git-dir='+remote,'config','uploadpack.allowFilter','true');
  f.git('remote','set-url','origin',`file://${remote}`);
  f.git('config','remote.origin.promisor','true');
  f.git('config','remote.origin.partialclonefilter','blob:none');
  const trace=path.join(f.dir,'git.trace');
  t.after(installRunner(f,'claude',`if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}
    const args=process.argv.slice(2),MCP=require(${JSON.stringify(path.join(ROOT, 'test/fake-runners/mcp-client.js'))});(async()=>{const c=await MCP.client(MCP.config('claude',args));await c.request('tools/call',{name:'submit_result',arguments:{result:{'src/a.js':[]}}});c.close();console.log(JSON.stringify({result:'',total_cost_usd:0,usage:{input_tokens:0,output_tokens:0}}));})();`));
  const blocked=f.cmd(['run',scan],undefined,{GIT_TRACE:trace,GIT_NO_LAZY_FETCH:'0'});
  assert.equal(blocked.status,2,blocked.stderr);
  assert.match(blocked.stderr,/Estimating cost[\s\S]*APPROVAL run cost approve/);
  assert.doesNotMatch(blocked.stdout+blocked.stderr,/reviewing \d+ chunk\(s\) in/);
  assert.doesNotMatch(fs.readFileSync(trace,'utf8'),/\bfetch\b/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM cost_observations WHERE operation=?',`scan-${previous}`)[0].n,0);
  assert.equal(f.sql('SELECT COUNT(*) n FROM cost_loc WHERE blob=?',foreign)[0].n,0);
  assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs WHERE scan_id=?',scan)[0].n,0);
  assert.ok(f.sql('SELECT state FROM chunks WHERE scan_id=?',scan).every((r)=>r.state === 'pending'));
  assert.equal(f.sql('SELECT workflow_task FROM scans WHERE id=?',scan)[0].workflow_task,null);
  f.run(['cost','approve',`scan-${scan}`,'review']);
  const admitted=f.cmd(['run',scan],undefined,{GIT_TRACE:trace});
  assert.equal(admitted.status,0,admitted.stderr);
  assert.match(admitted.stdout+admitted.stderr,/reviewing 1 chunk\(s\) in 1 lane\(s\)/);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',scan)[0].status,'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE scan_id=? AND kind='review'",scan)[0].n,1);
  assert.doesNotMatch(fs.readFileSync(trace,'utf8'),/\bfetch\b/);
});

test('first legacy triage admission prices the selected model before direct or detached launch', (t) => {
  const f=fixture(t);
  t.after(installRunner(f,'claude',`if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}
    throw Error('cost admission must stop before launching a worker');`));
  f.profile(); f.drain(f.start(),[bug]);
  f.exec(`WITH RECURSIVE n(x) AS (SELECT 2 UNION ALL SELECT x+1 FROM n WHERE x<500)
    INSERT INTO findings(fingerprint,first_scan,last_scan,commit_sha,path,severity,category,title,created,updated)
    SELECT 'legacy-'||x,first_scan,last_scan,commit_sha,path,severity,category,title||x,created,updated FROM findings,n WHERE id=1;`);
  f.run(['auto-triage','start','--model','haiku','--threshold-usd','off']);
  f.exec("DELETE FROM cost_stages; DELETE FROM config WHERE key='cost_threshold:triage-1'");
  for (const extra of [[],['--detach']]) {
    const r=f.cmd(['auto-triage','run',1,'--model','opus',...extra]);
    assert.equal(r.status,2,r.stderr); assert.match(r.stderr,/cost approve triage-1 triage/);
    const stage=f.sql("SELECT status,estimate_json FROM cost_stages WHERE operation='triage-1'")[0];
    assert.equal(stage.status,'pending');
    const estimate=JSON.parse(stage.estimate_json);
    assert.equal(estimate.units,500); assert.match(estimate.model,/opus/); assert.ok(estimate.usd > 50);
    assert.equal(f.sql('SELECT COUNT(*) n FROM agent_runs')[0].n,0);
    assert.equal(f.sql('SELECT task_id FROM triage_runs WHERE id=1')[0].task_id,null);
  }
});

test('fallback planning preserves existing plans and owned work (scan 25)', (t) => {
  for (const planned of [false, true]) {
    const f = fixture(t); f.profile(); const scan = f.start();
    if (planned) f.run(['apply-plan', scan], { units: [{ name: 'saved-unit', globs: ['src/'] }] });
    f.run(['claim', scan, '--owner', 'healthy']);
    const before = f.sql('SELECT plan_json FROM scans WHERE id=?', scan)[0].plan_json;
    f.run(['apply-plan', scan, '--fallback']);
    assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', scan)[0].plan_json, before);
    assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='claimed' AND owner='healthy'", scan)[0].n, 1);
  }
});

test('Workflow preserves an executor cost-approval request without admitting workers', async () => {
  let calls=0;
  const r=await workflow('scan',{cli:CLI,root:ROOT,scanId:1,plan:true,workers:1},async (prompt) => {
    calls++; assert.match(prompt,/run 1/); return {scan:1,completed:false,reason:'cost approval required'};
  });
  assert.equal(calls,1);assert.equal(r.batchVersion,2);assert.equal(r.operations[0].id,1);
});

test('CLI planner without accepted submission leaves work stopped and resumable', (t) => {
  const f = fixture(t);
  t.after(installRunner(f, 'claude', `if(process.argv.includes('--version')){console.log('fixture');process.exit(0)}
    console.log(JSON.stringify({result:'not a plan',total_cost_usd:2,usage:{input_tokens:0,output_tokens:0}}));`));
  for (const name of ['a', 'b']) f.run(['profile', 'register', name, '--prompt', 'default', '--model', 'opus', '--chunk-kb', '8']);
  f.run(['start','--profile','a,b','--max-usd',5]);assert.notEqual(f.cmd(['run',1]).status,0);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=1')[0].plan_json,null);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=1')[0].status,'active');
  assert.match(f.run(['claim',2,'--owner','follower']),/^NONE/);
});

test('last triage submission finalizes the run without an extra empty claim (scan 25)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  f.run(['auto-triage', 'start', '--runner', 'codex']); f.run(['auto-triage', 'claim', 1, '--owner', 'worker']);
  f.run(['auto-triage', 'submit', 1, 1, '--owner', 'worker'], [{ id: 1, verdict: 'real', severity: 'high', type: 'logic', fix_loc: 2, issue: null, note: 'Confirmed fixture.' }]);
  assert.equal(f.sql('SELECT status FROM triage_runs WHERE id=1')[0].status, 'done');
  f.run(['auto-triage', 'continue', 1]);
  assert.equal(f.sql('SELECT status FROM triage_runs WHERE id=1')[0].status, 'done');
});

test('late worker cleanup preserves a replacement owner (scan 25)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start();
  const chunk = Number(f.run(['claim', scan, '--owner', 'replacement']).match(/^CHUNK (\d+)/)[1]);
  const source = fs.readFileSync(CLI, 'utf8');
  const cleanup = source.slice(source.indexOf('function releaseChunk('), source.indexOf('let stopSignalsInstalled'));
  const d = f.db(); t.after(() => d.close());
  const context = { tx: (fn) => fn(d), scan, chunk, attempts: new Map() };
  vm.runInNewContext(cleanup + '\nreleaseChunk(scan,chunk,attempts,"stale");', context);
  assert.equal(f.sql('SELECT owner FROM chunks WHERE id=?', chunk)[0].owner, 'replacement');
  vm.runInNewContext('releaseChunk(scan,chunk,attempts,"replacement");', context);
  assert.equal(f.sql('SELECT state FROM chunks WHERE id=?', chunk)[0].state, 'pending');
});

test('concurrent profile registration allocates unique versions atomically (scan 25)', { timeout: 10000 }, async (t) => {
  const f = fixture(t); f.profile();
  const preload = path.join(f.dir, 'synchronize-version.cjs'), ready = path.join(f.dir, 'first-ready'), competing = path.join(f.dir, 'second-attempt'), release = path.join(f.dir, 'release-first');
  fs.writeFileSync(preload, `const {DatabaseSync}=require('node:sqlite'),fs=require('node:fs');const original=DatabaseSync.prototype.prepare,exec=DatabaseSync.prototype.exec;
    const first=process.env.PROFILE_ALLOCATION_ROLE==='first';
    DatabaseSync.prototype.exec=function(sql){if(!first&&sql==='BEGIN IMMEDIATE'&&fs.existsSync(${JSON.stringify(ready)}))fs.writeFileSync(${JSON.stringify(competing)},'transaction attempted');return exec.call(this,sql)};
    DatabaseSync.prototype.prepare=function(sql){const st=original.call(this,sql);if(sql.startsWith('SELECT MAX(version)')){
      const get=st.get.bind(st);st.get=(...args)=>{const r=get(...args);fs.writeFileSync(first?${JSON.stringify(ready)}:${JSON.stringify(competing)},'allocation read');
        const end=Date.now()+5000;while(!fs.existsSync(${JSON.stringify(release)})){if(Date.now()>end)throw Error('allocation barrier timed out');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}return r}}return st};`);
  f.env.NODE_OPTIONS = `--require=${preload}`;
  const runs = [];
  t.after(() => { for (const r of runs) r.child.kill('SIGKILL'); });
  const waitForFile = async (file) => { const end = Date.now() + 5000; while (!fs.existsSync(file)) { assert.ok(Date.now() < end, 'allocation barrier was not reached'); await new Promise((resolve) => setTimeout(resolve, 10)); } };
  f.env.PROFILE_ALLOCATION_ROLE = 'first';
  runs.push(asyncCommand(f, ['profile', 'register', 'parallel', '--prompt', 'default', '--model', 'opus', '--chunk-kb', '8', '--no-plan']));
  await waitForFile(ready);
  f.env.PROFILE_ALLOCATION_ROLE = 'second';
  runs.push(asyncCommand(f, ['profile', 'register', 'parallel', '--prompt', 'default', '--model', 'sonnet', '--chunk-kb', '8', '--no-plan']));
  await waitForFile(competing); fs.writeFileSync(release, 'go');
  const results = await Promise.all(runs.map((r) => r.done));
  for (const result of results) assert.equal(result.code, 0, result.err);
  assert.deepEqual(f.sql("SELECT version FROM review_profiles WHERE name='parallel' ORDER BY version").map((r) => r.version), [1, 2]);
});

test('scan removal rechecks liveness under its write lock (scan 25)', { timeout: 10000 }, async (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.run(['stop', '--scan', scan]);
  const ready = path.join(f.dir, 'ready'), proceed = path.join(f.dir, 'proceed'), preload = path.join(f.dir, 'pause-removal.cjs');
  fs.writeFileSync(preload, `const {DatabaseSync}=require('node:sqlite'),fs=require('node:fs');const original=DatabaseSync.prototype.prepare;let paused=false;
    DatabaseSync.prototype.prepare=function(sql){const st=original.call(this,sql);if(!sql.startsWith('SELECT * FROM scans WHERE'))return st;
      const get=st.get.bind(st);st.get=(...args)=>{const r=get(...args);if(!paused&&r?.status==='stopped'){paused=true;fs.writeFileSync(${JSON.stringify(ready)},'ready');
        const end=Date.now()+5000;while(!fs.existsSync(${JSON.stringify(proceed)})){if(Date.now()>end)throw Error('removal barrier timed out');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}}return r};return st};`);
  f.env.NODE_OPTIONS = `--require=${preload}`; const running = asyncCommand(f, ['scans', 'rm', scan]); delete f.env.NODE_OPTIONS;
  t.after(() => running.child.kill('SIGKILL'));
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(ready)) { assert.ok(Date.now() < deadline, 'removal did not reach its barrier'); await new Promise((resolve) => setTimeout(resolve, 10)); }
  f.run(['continue', '--scan', scan]); fs.writeFileSync(proceed, 'go');
  const result = await running.done; assert.notEqual(result.code, 0); assert.match(result.err, /active/);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'active');
  assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state!='void'", scan)[0].n, 1);
});

test('native scan executor charges count against the next claim', async t => {
  const f=fixture(t); f.profile(); const scan=f.start('p',['--max-usd','1']);
  const dir=path.join(f.env.CLAUDE_CONFIG_DIR,'projects/p/s/subagents/workflows/wf_x');
  fs.mkdirSync(dir,{recursive:true});
  await workflow('scan',{cli:CLI,root:f.repo,home:f.store,scanId:scan},async prompt=>{
    fs.writeFileSync(path.join(dir,'agent-executor.jsonl'),[
      {type:'user',message:{content:prompt}},
      {type:'assistant',message:{id:'cost',model:'claude-opus-5-5',usage:{output_tokens:60000}}},
    ].map(JSON.stringify).join('\n')+'\n');
  });
  assert.match(f.run(['claim',scan]),/^NONE \(spend/);
});
test('JSON-escaped Workflow paths retain spend attribution and cached costs (scan 25)', (t) => {
  const f = fixture(t, undefined, 'store"with\\escapes'); f.profile(); const scan = f.start('p', ['--max-usd', '1']);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  const task = `Run: BUGSCAN_HOME='${f.store}' node x -C '${f.repo}' claim --inline ${scan}\n${'padding'.repeat(4000)}`;
  fs.writeFileSync(path.join(dir, 'agent-review.jsonl'), [
    { type: 'user', message: { content: task } },
    { type: 'assistant', message: { id: 'cost', model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } },
  ].map(JSON.stringify).join('\n') + '\n');
  for (let i = 0; i < 2; i++) assert.match(f.run(['limits', '--scan', scan]), /spend: \$1\.20/);
  assert.match(f.run(['claim', scan]), /^NONE \(spend/);
});

test('a Workflow head ending in an incomplete JSON escape still attributes spending (scan 25)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start('p', ['--max-usd', '1']);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  const command = `Run: BUGSCAN_HOME=${f.store} node x -C ${f.repo} claim --inline ${scan}\n`;
  const prefixBytes = Buffer.byteLength(JSON.stringify({ type: 'user', message: { content: command } }).slice(0, -3));
  const content = command + 'x'.repeat(19999 - prefixBytes) + '\n' + 'x'.repeat(21000);
  const transcript = [ { type: 'user', message: { content } },
    { type: 'assistant', message: { id: 'cost', model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } } ].map(JSON.stringify).join('\n') + '\n';
  assert.equal(Buffer.from(transcript)[19999], 92);
  fs.writeFileSync(path.join(dir, 'agent-review.jsonl'), transcript);
  for (let i = 0; i < 2; i++) assert.match(f.run(['limits', '--scan', scan]), /spend: \$1\.20/);
  assert.match(f.run(['claim', scan]), /^NONE \(spend/);
});

test('empty scan enumeration stays JSON for benchmark-only store exports (scan 25)', (t) => {
  const f = fixture(t); f.run(['init', 'start', '--models', 'opus', '--efforts', 'low']);
  const d = f.db();
  const calScan = d.prepare("SELECT id FROM scans WHERE kind='cal' ORDER BY id LIMIT 1").get().id;
  d.close();
  f.drain(calScan, [bug]);
  f.exec("UPDATE calibrations SET status='done', result_kb=40 WHERE status='running'");
  assert.deepEqual(JSON.parse(f.run(['scans', '--json'])), []);
  const config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  fs.writeFileSync(config, JSON.stringify({ minInitIssues: 1 }));
  const result = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--home', path.dirname(f.store), '--config', config, '--out', out], { env: f.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr); assert.ok(fs.existsSync(out));
});

test('below-threshold effort studies retain effort and complete prices (scan 25)', (t) => {
  const f = fixture(t); const ids = [];
  for (const effort of ['low', 'high']) { f.profile(effort, ['--effort', effort]); const id = f.start(effort); f.drain(id, [bug]); ids.push(id); }
  const d = f.db();
  for (const id of ids) d.prepare("INSERT INTO agent_runs(scan_id,kind,runner,started,ok,usd) VALUES(?,'review','claude',?,1,?)").run(id, new Date().toISOString(), id);
  d.close();
  const config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  fs.writeFileSync(config, JSON.stringify({ minScanKb: 100, effortStudies: [{ store: path.basename(f.store), scans: ids, combos: [ids] }] }));
  const exportData = () => spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--home', path.dirname(f.store), '--config', config, '--out', out], { env: f.env, encoding: 'utf8', timeout: 15000 });
  let result = exportData(); assert.equal(result.status, 0, result.stderr);
  let study = JSON.parse(fs.readFileSync(out)).repos[0].efforts[0];
  assert.deepEqual(study.rows.map((r) => r.effort), ['low', 'high']);
  assert.deepEqual(study.rows.map((r) => r.usd), ids); assert.equal(study.combos[0].usd, 3);
  fs.writeFileSync(config, JSON.stringify({ minScanKb: 100, stores: { [path.basename(f.store)]: { noPrice: [ids[1]] } }, effortStudies: [{ store: path.basename(f.store), scans: ids, combos: [ids] }] }));
  result = exportData(); assert.equal(result.status, 0, result.stderr);
  study = JSON.parse(fs.readFileSync(out)).repos[0].efforts[0]; assert.equal(study.combos[0].usd, null);
  fs.writeFileSync(config, JSON.stringify({ minScanKb: 100, effortStudies: [{ store: path.basename(f.store), scans: ids, combos: [ids] }] }));
  f.exec(`UPDATE agent_runs SET usd=NULL WHERE scan_id=${ids[1]}`);
  result = exportData(); assert.equal(result.status, 0, result.stderr);
  study = JSON.parse(fs.readFileSync(out)).repos[0].efforts[0]; assert.equal(study.rows[1].usd, null); assert.equal(study.combos[0].usd, null);
  const mixed = f.db(); mixed.prepare("INSERT INTO agent_runs(scan_id,kind,runner,started,ok,usd) VALUES(?,'review','claude',?,1,3)").run(ids[1], new Date().toISOString()); mixed.close();
  result = exportData(); assert.equal(result.status, 0, result.stderr);
  study = JSON.parse(fs.readFileSync(out)).repos[0].efforts[0]; assert.equal(study.rows[1].usd, null); assert.equal(study.combos[0].usd, null);
});

test('Codex missing terminal usage remains unknown while complete zero and aggregate usage remain known', () => {
  const encode = (events) => events.map((e) => JSON.stringify(e)).join('\n');
  const parse = (events) => RN.RUNNERS.codex.parse(encode(events));
  const message = { type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } };
  for (const events of [[], [{ type: 'error', message: '429 Too Many Requests' }], [message],
    [{ type: 'turn.completed' }], [{ type: 'turn.completed', usage: {} }],
    [{ type: 'turn.completed', usage: { input_tokens: 100 } }]]) {
    assert.equal(parse(events).usage, null);
  }
  assert.equal(parse([message]).text, '{"ok":true}');
  const turn = (input, cached, output) => ({ type: 'turn.completed', usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } });
  assert.deepEqual(parse([turn(0, 0, 0)]).usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(parse([turn(400, 300, 50), turn(200, 100, 25)]).usage,
    { input: 200, output: 75, cacheRead: 400, cacheWrite: 0 });
  assert.equal(parse([turn(400, 300, 50), { type: 'turn.completed' }]).usage, null);
});

test('Codex response without usage is stored as unpriced rather than a free scan', (t) => {
  const f = fixture(t);
  t.after(installRunner(f, 'codex', `
    if (process.argv.includes('--version')) { console.log('codex-fixture'); process.exit(0); }
    const MCP=require(${JSON.stringify(path.join(ROOT, 'test/fake-runners/mcp-client.js'))});(async()=>{const c=await MCP.client(MCP.config('codex',process.argv.slice(2)));await c.request('tools/call',{name:'submit_result',arguments:{result:{'src/a.js':[]}}});c.close();console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:''}}));})();
  `));
  f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:gpt-6.1-sol', '--chunk-kb', '8', '--no-plan']);
  const scan = f.start('p'); f.run(['run', scan]);
  const rows = f.sql('SELECT ok,input_tokens,output_tokens,cache_read,cache_write,usd,usd_estimated FROM agent_runs WHERE scan_id=?', scan);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, 1, 'response delivery and usage availability are independent');
  for (const key of ['input_tokens', 'output_tokens', 'cache_read', 'cache_write', 'usd']) assert.equal(rows[0][key], null, key);
  assert.equal(rows[0].usd_estimated, 1);
});

test('run-prompt prices Codex from actual arguments and never reads ignored user model', (t) => {
  const f = fixture(t), dir = path.join(f.env.XDG_CONFIG_HOME,'bug-scan');
  fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'owned-repos.json'),'["acme/*"]');
  f.env.CODEX_HOME = f.dir;
  fs.writeFileSync(path.join(f.dir,'config.toml'),'model = "gpt-6.2-astra"');
  t.after(installRunner(f,'codex',`
    const text=JSON.stringify(process.argv.slice(2));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:0,output_tokens:100}}));`));
  for (const args of ['-m gpt-6.2-sol', '--model=gpt-6.2-sol', '']) {
    const argv=JSON.parse(f.run(['run-prompt','src/a.js','--runner','codex'],undefined,{BUGSCAN_CODEX_ARGS:args}));
    assert.ok(argv.includes('--ignore-user-config'));
    const received=argv.filter((arg,i)=>/^(-m|--model)(=|$)/.test(arg) || ['-m','--model'].includes(argv[i-1]));
    assert.deepEqual(received,args ? args.split(' ') : []);
    const row=f.sql('SELECT model,usd_source FROM agent_runs ORDER BY id DESC LIMIT 1')[0];
    assert.equal(row.model,args?'gpt-6.2-sol':null);
    assert.equal(row.usd_source,args?'list':'fallback');
  }
});

test('list-price conversion distinguishes explicit models, fallback estimates and missing usage (#81)', () => {
  const source=fs.readFileSync(CLI,'utf8');
  const pricing=source.slice(source.indexOf('const PRICES ='),source.indexOf('const HAIKU_55_LONG'));
  class FixedDate extends Date { static now() { return Date.parse('2026-12-19T00:00:00Z'); } }
  const evaluate=(model,u)=>vm.runInNewContext(pricing+`\nusageUsd(${JSON.stringify(model)},'agy',${JSON.stringify(u)})`,{RN,Date:FixedDate});
  const usage={input:1000000,output:1000000,cacheRead:1000000,cacheWrite:0};
  const explicit=evaluate('agy:gemini-4-neon-high',usage);
  assert.equal(explicit.usd,18.15); assert.equal(explicit.estimated,true); assert.equal(explicit.fallback,false); assert.equal(explicit.source,'list');
  const fallback=evaluate('agy:gemini-helium-high',usage);
  assert.equal(fallback.usd,24.2); assert.equal(fallback.estimated,true); assert.equal(fallback.fallback,true); assert.equal(fallback.source,'fallback');
  assert.equal(evaluate('agy:gemini-helium-high',null).usd,null);
});

test('init report exposes failed/retried spend and unknown prices without recommending free candidates (#81)', (t) => {
  const f=fixture(t);
  f.run(['init','start','--models','agy:gemini-helium-high,agy:gemini-4-neon-high','--sizes','8']);
  const scans=f.sql('SELECT id,cal_id FROM scans ORDER BY id');
  assert.equal(scans.length,2);
  const d=f.db();
  try {
    const put=d.prepare(`INSERT INTO agent_runs(scan_id,kind,runner,model,unit,started,ok,input_tokens,output_tokens,cache_read,cache_write,usd,usd_estimated,usd_source)
      VALUES(?,'review','agy',?,'1','2026-12-19',?,100,200,300,0,?,1,?)`);
    put.run(scans[0].id,'gemini-helium-high',0,2,'fallback');
    put.run(scans[0].id,'gemini-helium-high',1,3,'fallback');
    put.run(scans[0].id,'gemini-helium-high',1,1,'fallback');
    d.prepare("UPDATE agent_runs SET kind='fix' WHERE id=(SELECT MAX(id) FROM agent_runs)").run();
    d.prepare("INSERT INTO agent_runs(scan_id,kind,runner,started,ok,usd_source) VALUES(?,'review','agy','2026-12-19',1,'missing')").run(scans[1].id);
    d.prepare("UPDATE scans SET status='failed' WHERE id=?").run(scans[0].id);
    d.prepare("UPDATE calibrations SET status='failed' WHERE id=?").run(scans[0].cal_id);
    d.prepare("UPDATE scans SET status='done' WHERE id=?").run(scans[1].id);
    d.prepare("UPDATE calibrations SET status='done',result_kb=8 WHERE id=?").run(scans[1].cal_id);
  } finally { d.close(); }
  const report=f.run(['init','report','1']), lines=report.split('\n');
  const header=lines.find((l)=>l.startsWith('model\t')).split('\t');
  const row=(model)=>Object.fromEntries(lines.find((l)=>l.startsWith(model+'\t')).split('\t').map((v,i)=>[header[i],v]));
  const failed=row('agy:gemini-helium-high');
  assert.equal(failed['calibration $'],'6.00'); assert.equal(failed['successful $'],'4.00'); assert.equal(failed['failed $'],'2.00'); assert.equal(failed['retry $'],'4.00');
  assert.equal(failed.input,'300'); assert.equal(failed['output+thinking'],'600'); assert.equal(failed['cache read'],'900'); assert.equal(failed['cache write'],'0');
  assert.equal(failed['$/100KB'],'-'); assert.match(failed['price basis'],/fallback.*unknown model/);
  const unknown=row('agy:gemini-4-neon-high');
  assert.equal(unknown['calibration $'],'-'); assert.equal(unknown['known $'],'0.00'); assert.equal(unknown['missing usage'],'1'); assert.equal(unknown['missing cost'],'1');
  assert.equal(unknown['$/100KB'],'-'); assert.equal(unknown['$/1kLOC'],'-'); assert.doesNotMatch(report,/recommended:/);
  assert.match(report,/[Rr]etry is a subset/); assert.match(report,/not subscription charges/);
});

test('agy usage charges thinking once and records list-price provenance (#81)', (t) => {
  const f=fixture(t);
  t.after(installRunner(f,'agy',`
    if (process.argv.includes('--version')) { console.log('agy-fixture'); process.exit(0); }
    console.log(JSON.stringify({response:JSON.stringify({'src/a.js':[]}),usage:{input_tokens:1000,output_tokens:200,thinking_tokens:300,cache_read_tokens:400}}));
  `));
  f.run(['profile','register','p','--prompt','default','--model','agy:gemini-4-neon-high','--chunk-kb','8','--no-plan']);
  const scan=f.start('p'); f.run(['run',scan]);
  const [row]=f.sql('SELECT * FROM agent_runs WHERE scan_id=?',scan);
  assert.equal(row.input_tokens,600); assert.equal(row.cache_read,400); assert.equal(row.cache_write,0); assert.equal(row.output_tokens,500);
  assert.equal(row.usd_source,'list'); assert.equal(row.usd_estimated,1);
  assert.ok(Math.abs(row.usd-(600*3+400*.15+500*15)/1e6)<1e-12);
});

test('init report retains partial Workflow dollars when transcript evidence becomes unavailable (#81)', (t) => {
  const f=fixture(t); f.run(['init','start','--models','opus','--efforts','low','--sizes','8']);
  const scan=f.sql('SELECT id FROM scans')[0].id;
  const dir=path.join(f.env.CLAUDE_CONFIG_DIR,'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'agent-review.jsonl');
  fs.writeFileSync(file,[
    null,
    {type:'user',message:{content:`Run: BUGSCAN_HOME=${f.store} node x -C ${f.repo} claim --inline ${scan}`}},
    {type:'assistant',message:{id:'known',model:'claude-opus-5-5',usage:{input_tokens:100,output_tokens:100000}}},
    {type:'assistant',message:{id:'missing',model:'claude-opus-5-5'}},
  ].map(JSON.stringify).join('\n')+'\n');
  const report=()=>{
    const lines=f.run(['init','report','1']).split('\n'), header=lines.find((l)=>l.startsWith('model\t')).split('\t');
    return Object.fromEntries(lines.find((l)=>l.startsWith('claude-opus-5-5\t')).split('\t').map((v,i)=>[header[i],v]));
  };
  const partial=report();
  assert.equal(partial['calibration $'],'-'); assert.equal(partial['known $'],'2.00');
  assert.equal(partial.input,'100');
  assert.equal(partial['missing cost'],'1'); assert.equal(partial['missing usage'],'1'); assert.match(partial['price basis'],/estimated list-price/);
  fs.rmSync(file);
  const cached=report();
  assert.equal(cached['calibration $'],'-'); assert.equal(cached['known $'],'2.00'); assert.equal(cached['unclassified $'],'-');
  assert.match(cached['price basis'],/legacy price source unknown/);
});

test('init report does not recommend null Workflow token counts as zero-dollar measurements (#81)', (t) => {
  const f=fixture(t); f.run(['init','start','--models','opus','--efforts','low','--sizes','8']);
  const scan=f.sql('SELECT id FROM scans')[0].id;
  f.exec("UPDATE scans SET status='done'; UPDATE calibrations SET status='done',result_kb=8");
  const dir=path.join(f.env.CLAUDE_CONFIG_DIR,'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'agent-review.jsonl'),[
    {type:'user',message:{content:`Run: BUGSCAN_HOME=${f.store} node x -C ${f.repo} claim --inline ${scan}`}},
    {type:'assistant',message:{id:'null-counts',model:'claude-opus-5-5',usage:{input_tokens:null,output_tokens:null}}},
  ].map(JSON.stringify).join('\n')+'\n');
  const report=f.run(['init','report','1']), lines=report.split('\n'), header=lines.find((l)=>l.startsWith('model\t')).split('\t');
  const row=Object.fromEntries(lines.find((l)=>l.startsWith('claude-opus-5-5\t')).split('\t').map((v,i)=>[header[i],v]));
  assert.equal(row['$/100KB'],'-'); assert.equal(row['missing usage'],'1'); assert.equal(row['missing cost'],'1');
  assert.equal(row['known $'],'0.00'); assert.doesNotMatch(report,/recommended:/);
});

test('completed calibration without usage evidence is unpriced, while explicit zero remains measured (#81)', (t) => {
  const f=fixture(t); f.run(['init','start','--models','opus','--efforts','low','--sizes','8']);
  const scan=f.sql('SELECT id FROM scans')[0].id;
  f.exec("UPDATE scans SET status='done'; UPDATE calibrations SET status='done',result_kb=8");
  const report=()=>f.run(['init','report','1']);
  const missing=report(), lines=missing.split('\n'), header=lines.find((l)=>l.startsWith('model\t')).split('\t');
  const row=Object.fromEntries(lines.find((l)=>l.startsWith('claude-opus-5-5\t')).split('\t').map((v,i)=>[header[i],v]));
  assert.equal(row['$/100KB'],'-'); assert.equal(row['calibration $'],'-'); assert.equal(row['missing cost'],'1');
  assert.doesNotMatch(missing,/recommended:/);
  const d=f.db();
  try {
    d.prepare(`INSERT INTO agent_runs(scan_id,kind,runner,started,ok,input_tokens,output_tokens,cache_read,cache_write,usd,usd_source)
      VALUES(?,'review','claude','2026-12-19',1,0,0,0,0,0,'reported')`).run(scan);
  } finally { d.close(); }
  const zero=report();
  const measured=Object.fromEntries(zero.split('\n').find((l)=>l.startsWith('claude-opus-5-5\t')).split('\t').map((v,i)=>[header[i],v]));
  assert.match(zero,/recommended:/); assert.equal(measured['$/100KB'],'0.00'); assert.equal(measured['missing cost'],'0');
});

for (const legacy of [false, true]) test(`init report keeps cost and quality when a sample blob is unavailable (legacy=${legacy})`, (t) => {
  const f=fixture(t, {'src/a.js':'a();\n', 'src/b.js':'b();\n'});
  f.run(['init','start','--models','opus','--efforts','low','--sizes','8']);
  const scan=f.sql('SELECT id FROM scans')[0].id;
  f.drain(scan,[bug]);
  f.exec(`INSERT INTO agent_runs(scan_id,kind,runner,started,ok,usd,usd_source)
    VALUES(${scan},'review','claude','2026-12-19',1,2,'reported');
    UPDATE calibrations SET status='done',result_kb=8`);
  const sample=JSON.parse(f.sql('SELECT sample_json FROM calibrations')[0].sample_json);
  assert.equal(sample.b.length,2);
  const setSample=()=>{
    const d=f.db();
    try {
      d.prepare('UPDATE calibrations SET sample_json=?,init_opts=CASE WHEN ? THEN NULL ELSE init_opts END')
        .run(JSON.stringify(legacy ? sample.b : sample), Number(legacy));
    } finally { d.close(); }
  };
  const report=()=>{
    const text=f.run(['init','report',1]);
    const lines=text.split('\n'), header=lines.find(l=>l.startsWith('model\t')).split('\t');
    const values=lines.find(l=>l.startsWith('claude-opus-5-5\t')).split('\t');
    return {text,row:Object.fromEntries(header.map((key,i)=>[key,values[i]]))};
  };
  setSample();
  const before=report().row;
  assert.ok(Number(before['$/1kLOC'])>0 && Number(before['$/100KB'])>0 && Number(before.quality)>0);
  sample.b[1].sha='f'.repeat(40);
  setSample();
  const after=report();
  assert.match(after.text,/\/ - lines/);
  assert.match(after.text,/recommended:/);
  assert.deepEqual(after.row,{...before,'$/1kLOC':'-'});
});

test('missing prices do not lower measured quality requirements in modern or legacy recommendations (#81)', () => {
  const source=fs.readFileSync(CLI,'utf8');
  const compare=source.slice(source.indexOf('function initCompare('),source.indexOf('\nfunction calibrationSpend('));
  for (const legacy of [false,true]) {
    const cals=[1,2].map((id)=>({id,model:`m${id}`,status:'done',result_kb:8,sample_bytes:100,init_opts:legacy ? null : '{}'}));
    let known=false;
    const context={
      COST:require('../bin/lib/cost'),initCals:()=>cals,calibrationSpend:()=>({usd:null}),getScan:(id)=>({id}),
      scanAttemptRows:({id})=>[{usd:id===1 && !known ? null : id===1 ? 0 : 1}],
      initScores:()=>({issues:{a:2,b:0}}),
      initPoints:(c)=>[{size:8,q:c.id===1 ? 1 : .5,qa:1,qb:null,usd100:c.id===1 ? 0 : 1,usdKloc:1,rounds:[{id:c.id}],findings:0}],
      db:()=>({prepare:(sql)=>({all:(id)=>sql.includes('FROM scans') ? [{id,options_json:'{"chunkKb":8}'}] :
        (id===1 ? [{line:1,severity:'low'},{line:2,severity:'low'}] : [{line:1,severity:'low'}])})}),
      clusterFindings:(all)=>all.map((f)=>f.line-1),SEV_RANK:{low:1},sampleLines:()=>100,scanSpendUsd:({id})=>id===1 ? 0 : 1,
    };
    const run=vm.runInNewContext(compare+'\ninitCompare',context);
    assert.equal(run(1).rec,null,`legacy=${legacy}: lower-quality priced candidate must not become the quality reference`);
    known=true;
    assert.equal(run(1).rec.model,'m1',`legacy=${legacy}: an explicit zero-dollar observation remains eligible`);
  }
});

function fixture(t, files = { 'src/a.js': 'function a() { return 1; }\n' }, storeName = 'acme-private-project') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-regression-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), store = path.join(dir, 'stores', storeName);
  fs.mkdirSync(repo, { recursive: true });
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(dir, 'config'), BUGSCAN_HOME: store, BUGSCAN_DETECT: 'env', CLAUDE_CONFIG_DIR: path.join(dir, 'claude') };
  for (const k of Object.keys(env)) if (k.startsWith('CODESCAN_')) delete env[k];
  for (const k of ['BUGSCAN_RUNNER', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED',
    'CODEX_THREAD_ID', 'ANTIGRAVITY_CLI', 'ANTIGRAVITY_AGENT', 'COPILOT_CLI', 'COPILOT_AGENT', 'CURSOR_AGENT', 'CURSOR_CLI', 'OPENCODE']) delete env[k];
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

test('CLI preview preserves execution options and restart supersedes only the open source', (t) => {
  const f=fixture(t); f.profile();
  const original=f.git('rev-parse','HEAD');
  const args=['scan','--profile','p','--commit',original,'--prepare','--max-usd','5','--approval-threshold-usd','7',
    '--force-path','src/a.js','--force-path','src/b.js','--concurrency','2','--json'];
  const action=JSON.parse(f.run([...args,'--dry-run'])).nextActions[0];
  f.write('src/b.js','new file'); f.commit();
  const first=JSON.parse(f.run([action.command,...action.args]));
  assert.equal(first.commit,original);
  const opts=JSON.parse(f.sql('SELECT options_json FROM scans WHERE id=?',first.scanId)[0].options_json);
  assert.equal(opts.maxUsd,5); assert.equal(opts.costThresholdUsd,7); assert.equal(opts.lanes,2);
  assert.deepEqual(opts.forcePath,['src/a.js','src/b.js']);
  f.run(['stop','--scan',first.scanId]);
  const restart=JSON.parse(f.cmd(args).stdout).nextActions.find(a=>a.command==='restart');
  const second=JSON.parse(f.run([restart.command,...restart.args,'--prepare','--json']));
  f.drain(second.scanId);
  for (const [id,status] of [[first.scanId,'superseded'],[second.scanId,'done']]) {
    assert.equal(JSON.parse(f.run(['stop','--scan',id,'--json'])).status,status);
  }
  const third=f.start('p',['--force']);
  f.run(['stop','--scan',third,'--close']); f.run(['stop','--scan',third]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?',third)[0].status,'closed');
});

test('CLI concurrent legacy starts preserve the winning scan', {timeout:15000}, async (t) => {
  const f=fixture(t); f.profile();
  const runs=Array.from({length:4},()=>asyncCommand(f,['start','--profile','p']));
  t.after(()=>runs.forEach(r=>r.child.kill('SIGKILL')));
  const results=await Promise.all(runs.map(r=>r.done));
  assert.equal(results.filter(r=>r.code===0).length,1);
  for (const r of results.filter(r=>r.code!==0)) assert.match(r.err,/is active/);
  assert.deepEqual(f.sql('SELECT status FROM scans').map(s=>s.status),['active']);
});

test('inventory separates production names from benchmark and test conventions', (t) => {
  const files = ['latest.js', 'src/contest.ts', 'benches/throughput.rs', 'src/parser_spec.rb', 'src/ParserTest.java', 'src/ParserTests.cs'];
  const f = fixture(t, Object.fromEntries(files.map(file => [file, 'example();'])));
  f.profile(); const scan = f.start();
  const states = new Map(f.sql('SELECT path,state FROM files WHERE scan_id=?', scan).map(r => [r.path,r.state]));
  assert.deepEqual(files.map(file => states.get(file)), ['pending','pending','excluded','excluded','excluded','excluded']);
});

test('concurrent legacy restarts supersede all previous scans of the profile', async (t) => {
  const f = fixture(t); f.profile(); f.start();
  const results = await Promise.all([1,2].map(() => asyncCommand(f,['restart','--profile','p']).done));
  for (const r of results) assert.equal(r.code, 0, r.err);
  assert.deepEqual(f.sql('SELECT status FROM scans ORDER BY id').map(r => r.status), ['superseded','superseded','active']);
});

test('continue preserves an external reviewer claim on an active scan', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start();
  const claim = f.run(['claim', scan, '--owner', 'external']).match(/^CHUNK (\d+)/)[1];
  assert.match(f.run(['continue', '--scan', scan]), /still claimed/);
  f.run(['submit', scan, claim, '--owner', 'external'], { 'src/a.js': [] });
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', scan)[0].state, 'reviewed');
});

test('repeat recovers a void whole file and removal cleans only its materialized chunks', (t) => {
  const f = fixture(t, { 'src/a.js': 'x\n'.repeat(3400) }); f.profile(); const scan = f.start();
  f.write('src/a.js', 'changed');
  const claim = id => {
    const chunk = f.run(['claim', id, '--inline']).match(/^CHUNK (\d+)/)[1];
    const dir = path.join(f.store, 'chunks', chunk);
    assert.ok(fs.existsSync(path.join(dir, 'src/a.js')));
    return dir;
  };
  const original = claim(scan);
  f.run(['stop','--scan',scan,'--now']);
  const repeat = JSON.parse(f.run(['repeat','--scan',scan,'--prepare','--json'])).scanId;
  const copy = claim(repeat);
  f.run(['scans','rm',scan,'--dry-run']);
  assert.ok(fs.existsSync(original));
  f.run(['scans','rm',scan]);
  assert.ok(!fs.existsSync(original));
  assert.ok(fs.existsSync(copy));
});

test('CLI repeat retains accepted siblings from a void chunk on resume', (t) => {
  const f=fixture(t,{'src/a.js':'a();','src/b.js':'b();'}); f.profile();
  const scan=f.start(), chunk=f.run(['claim',scan]).match(/^CHUNK (\d+)/)[1];
  f.run(['submit',scan,chunk,'--file','src/a.js'],[]);
  f.run(['stop','--scan',scan,'--now']); f.run(['continue','--scan',scan]); f.drain(scan);
  const id=JSON.parse(f.run(['repeat','--scan',scan,'--prepare','--json'])).scanId;
  const items=f.sql("SELECT items_json FROM chunks WHERE scan_id=? AND state='pending'",id).flatMap(r=>JSON.parse(r.items_json));
  assert.deepEqual(items.map(i=>i.path).sort(),['src/a.js','src/b.js']);
  f.drain(id);
  assert.equal(f.sql("SELECT COUNT(*) n FROM files WHERE scan_id=? AND state='reviewed'",id)[0].n,2);
});

test('CLI missing pinned blob fails an inline claim and releases the work', (t) => {
  const f=fixture(t); f.profile(); const scan=f.start();
  const sha=f.sql('SELECT blob_sha FROM files')[0].blob_sha;
  f.exec("UPDATE files SET blob_sha='0000000000000000000000000000000000000000'");
  const claim=f.cmd(['claim',scan,'--inline','--owner','worker']);
  assert.notEqual(claim.status,0); assert.match(claim.stderr,/pinned Git blob/);
  assert.equal(f.sql('SELECT state FROM chunks')[0].state,'pending');
  f.exec(`UPDATE files SET blob_sha='${sha}'`);
  assert.match(f.run(['claim',scan,'--inline']),/function a/);
});

test('CLI refuses removal of a donor for an incremental scan', (t) => {
  const f=fixture(t); f.profile(); const first=f.start(); f.drain(first,[bug]);
  const second=f.start(); f.drain(second);
  assert.equal(f.sql('SELECT reuse_scan_id FROM files WHERE scan_id=?',second)[0].reuse_scan_id,first);
  f.write('src/a.js','changed();'); f.commit(); f.drain(f.start(),[bug]);
  const result=f.cmd(['scans','rm',first]);
  assert.notEqual(result.status,0); assert.match(result.stderr,/supplies unchanged files/);
  f.run(['scans','rm',second]); f.run(['scans','rm',first]);
});

test('CLI retype respects filters, recheck visits confirmed rows and query replaces empty exports', (t) => {
  const f=fixture(t,{'src/a.js':'a();','src/b.js':'b();'}); f.profile(); f.drain(f.start(),[bug]);
  f.exec("UPDATE findings SET type='other'");
  assert.match(f.run(['retype','--list-other']),/2 finding/);
  f.run(['retype','--auto','--path','src/a.js','--force']);
  assert.deepEqual(f.sql('SELECT type FROM findings ORDER BY path').map(r=>r.type),['logic','other']);
  const file=path.join(f.dir,'findings.json'), args=['query','--format','json','--out',file,'--triage','open'];
  f.run(args); assert.equal(JSON.parse(fs.readFileSync(file)).length,2);
  f.run(['triage','1,2','--set','confirmed']); f.run(['confirm','1,2','--set','confirmed']);
  assert.match(f.run(['auto-triage','plan']),/no findings/);
  assert.match(f.run(['auto-triage','plan','--recheck']),/#1/);
  f.run(args); assert.deepEqual(JSON.parse(fs.readFileSync(file)),[]);
  assert.match(f.run(['tracker-import','jira','--project','PROJ'],[{key:'OTHER-1',summary:'issue'}]),/\(PROJ\)/);
  f.run(['install','--project']); assert.ok(fs.existsSync(path.join(f.repo,'.agents','skills')));
});

for (const weaker of [false,true]) test(`CLI init screening retains the quality bar with missing spend (weaker priced model=${weaker})`, (t) => {
  const f=fixture(t,{'src/a.js':'a();\n','src/b.js':'b();\n'});
  f.run(['init','start','--models','unpriced-model,priced-model','--efforts','high','--keep','1']);
  for (let n=0;n<5;n++) {
    for (const scan of f.sql("SELECT s.id,c.model FROM scans s JOIN calibrations c ON c.id=s.cal_id WHERE s.status='active'")) {
      const chunk=f.run(['claim',scan.id]).match(/^CHUNK (\d+)/)[1];
      const second=weaker && scan.model==='priced-model' ? [] : [bug];
      f.run(['submit',scan.id,chunk],{'src/a.js':[bug],'src/b.js':second});
      if (scan.model==='priced-model') f.exec(`INSERT INTO agent_runs(scan_id,kind,runner,started,ok,usd,usd_source)
        VALUES(${scan.id},'review','claude','2026-12-19',1,1,'reported')`);
    }
    if (f.run(['init','next',1]).startsWith('DONE')) break;
  }
  assert.deepEqual(f.sql("SELECT model FROM calibrations WHERE status='done'").map(r=>r.model),
    [weaker ? 'unpriced-model' : 'priced-model']);
  const report=f.run(['init','report',1]);
  if (weaker) {
    const line=report.split('\n').find(l=>l.startsWith('priced-model\t'));
    assert.equal(line.split('\t')[5],'0.50');
    assert.doesNotMatch(report,/recommended:/);
  }
  else assert.match(report,/recommended: priced-model/);
});

test('bug-scan accepts legacy settings and CLI while canonical settings take precedence', (t) => {
  const f = fixture(t); f.profile('saved');
  const env = { ...f.env, CODESCAN_HOME: f.store }; delete env.BUGSCAN_HOME;
  const result = spawnSync(process.execPath, [path.join(ROOT, 'bin/code-scan.js'), 'profile', 'list'], { cwd: f.repo, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /saved@1/);
  const unused = path.join(f.dir, 'unused');
  assert.match(f.run(['profile', 'list'], undefined, { CODESCAN_HOME: unused }), /saved@1/);
  assert.equal(fs.existsSync(unused), false);
});

test('bug-scan runners accept legacy binary and argument overrides', (t) => {
  const f = fixture(t), keys = ['BUGSCAN_OPENCODE_BIN', 'CODESCAN_OPENCODE_BIN', 'BUGSCAN_OPENCODE_ARGS', 'CODESCAN_OPENCODE_ARGS'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  delete process.env.BUGSCAN_OPENCODE_BIN; delete process.env.BUGSCAN_OPENCODE_ARGS;
  process.env.CODESCAN_OPENCODE_BIN = process.execPath; process.env.CODESCAN_OPENCODE_ARGS = '--variant legacy';
  assert.equal(RN.binOf('opencode'), process.execPath); assert.deepEqual(RN.extraArgs('opencode'), ['--variant', 'legacy']);
  const runner = path.join(f.dir, 'runner'); fs.writeFileSync(runner, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  process.env.BUGSCAN_OPENCODE_BIN = runner; process.env.BUGSCAN_OPENCODE_ARGS = '--variant canonical';
  assert.equal(RN.binOf('opencode'), runner); assert.deepEqual(RN.extraArgs('opencode'), ['--variant', 'canonical']);
});

test('bug-scan links issues carrying legacy fingerprint markers', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  const fp = f.sql('SELECT fingerprint FROM findings')[0].fingerprint;
  const issues = [{ number: 12, title: 'existing issue', state: 'OPEN', body: `<!-- code-scan:fp=${fp} -->`, url: 'https://github.com/acme/toy/issues/12' }];
  fakeGh(f, `console.log(${JSON.stringify(JSON.stringify(issues))});`);
  assert.match(f.run(['tracker-sync', 'gh', '--repo', 'acme/toy']), /1 finding\(s\) linked/);
  assert.equal(f.sql('SELECT key FROM filings')[0].key, '12');
});

test('bug-scan automatically imports legacy default stores on first use', (t) => {
  const f = fixture(t); f.profile('saved');
  const key = require('../bin/lib/repository').repositoryKey(f.repo, false), cache = path.join(f.dir, 'cache');
  const legacy = path.join(cache, 'code-scan', key); fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.renameSync(f.store, legacy);
  const env = { BUGSCAN_HOME: '', XDG_CACHE_HOME: cache };
  assert.match(f.run(['profile', 'list'], undefined, env), /saved@1/);
  assert.equal(fs.existsSync(path.join(cache, 'bug-scan', key, 'codescan.db')), true);
  assert.equal(fs.existsSync(path.join(legacy, 'codescan.db')), true);
});

for (const name of ['custom', 'group/custom', '', 'linked']) test(`upgrade retains old transcript ownership for ${name || 'cache root'}`, (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.drain(scan, [bug]);
  const cache = path.join(f.dir, 'cache'), old = path.join(cache, 'code-scan', name);
  fs.mkdirSync(path.dirname(old), { recursive: true });
  if (name === 'linked') fs.symlinkSync(f.store, old); else fs.renameSync(f.store, old);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, 'agent-old.jsonl');
  const cost = (id) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } }) + '\n';
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: `Run: CODESCAN_HOME=${old} node old -C ${f.repo} claim --inline ${scan}` } }) + '\n' + cost('old-cost'));
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, { BUGSCAN_HOME: old }))[0].usd, 1.2);
  const upgraded = JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache }));
  assert.ok(upgraded.imported.length >= 1);
  if (!name) {
    const journal = path.join(cache, 'bug-scan', '.code-scan-upgrade.json');
    const saved = JSON.parse(fs.readFileSync(journal, 'utf8')); saved.complete = false;
    saved.entries = saved.entries.filter((entry) => entry.name !== 'codescan.db');
    fs.writeFileSync(journal, JSON.stringify(saved));
    const resumed = JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache }));
    assert.equal(resumed.imported.length, 0, JSON.stringify(resumed));
  }
  const home = path.join(cache, 'bug-scan', name);
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, { BUGSCAN_HOME: home }))[0].usd, 1.2);
  fs.appendFileSync(transcript, cost('later-cost'));
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, { BUGSCAN_HOME: home }))[0].usd, 2.4);
  assert.match(f.run(['query'], undefined, { BUGSCAN_HOME: home }), /missing validation/);
  if (name === 'custom') {
    const fresh = Number(f.run(['start', '--profile', 'p'], undefined, { BUGSCAN_HOME: home }).match(/^scan (\d+)/m)[1]);
    const oldFresh = Number(f.run(['start', '--profile', 'p'], undefined, { BUGSCAN_HOME: old }).match(/^scan (\d+)/m)[1]);
    assert.equal(fresh, oldFresh);
    fs.writeFileSync(path.join(dir, 'agent-independent.jsonl'), JSON.stringify({ type: 'user', message: { content: `Run: CODESCAN_HOME=${old} node old -C ${f.repo} claim --inline ${oldFresh}` } }) + '\n' + cost('independent-cost'));
    assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, { BUGSCAN_HOME: home })).find((s) => s.id === fresh).usd, 0);
  }
});

test('upgrade preserves default-home transcript costs in conflicting archived stores', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.drain(scan);
  const key = require('../bin/lib/repository').repositoryKey(f.repo, false), cache = path.join(f.dir, 'cache');
  const old = path.join(cache, 'code-scan', key); fs.mkdirSync(path.dirname(old), { recursive: true }); fs.renameSync(f.store, old);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, 'agent-old.jsonl');
  const cost = (id) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } }) + '\n';
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: `Run: node old -C ${f.repo} claim --inline ${scan}` } }) + '\n' + cost('old-cost'));
  const legacyEnv = { ...f.env, BUGSCAN_HOME: '', XDG_CACHE_HOME: cache, BUGSCAN_READONLY_REPO: '1' };
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, legacyEnv))[0].usd, 1.2);
  const current = path.join(cache, 'bug-scan', key); fs.mkdirSync(current, { recursive: true }); fs.writeFileSync(path.join(current, 'keep'), 'current');
  const result = JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache }));
  const home = result.imported[0].destination; assert.notEqual(home, current);
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, { BUGSCAN_HOME: home }))[0].usd, 1.2);
  fs.appendFileSync(transcript, cost('later-cost'));
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, { BUGSCAN_HOME: home }))[0].usd, 2.4);
  assert.equal(fs.readFileSync(path.join(current, 'keep'), 'utf8'), 'current');
});

test('upgraded default stores scope new task commands and reject future legacy costs', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) }); f.profile(); f.drain(f.start());
  const key = require('../bin/lib/repository').repositoryKey(f.repo, false), cache = path.join(f.dir, 'cache');
  const old = path.join(cache, 'code-scan', key); fs.mkdirSync(path.dirname(old), { recursive: true }); fs.renameSync(f.store, old);
  f.run(['upgrade'], undefined, { XDG_CACHE_HOME: cache });
  const env = { BUGSCAN_HOME: '', XDG_CACHE_HOME: cache }, home = path.join(cache, 'bug-scan', key);
  const scan = Number(f.run(['start', '--profile', 'p', '--force'], undefined, env).match(/^scan (\d+)/m)[1]);
  const claim = f.run(['claim', scan], undefined, env); assert.ok(claim.includes(`BUGSCAN_HOME=${home} node`));
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  for (const [name, prefix] of [['legacy', ''], ['current', `BUGSCAN_HOME=${home} `]]) {
    fs.writeFileSync(path.join(dir, `agent-${name}.jsonl`), [
      { type: 'user', message: { content: `Run: ${prefix}node old -C ${f.repo} claim --inline ${scan}` } },
      { type: 'assistant', message: { id: name, model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } },
    ].map(JSON.stringify).join('\n') + '\n');
  }
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, env)).find((s) => s.id === scan).usd, 1.2);
  const chunk = Number(claim.match(/^CHUNK (\d+)/m)[1]);
  f.run(['submit', scan, chunk, '--file', 'src/a.js'], [], env); f.run(['claim', scan], undefined, env);
  fs.appendFileSync(path.join(dir, 'agent-current.jsonl'), JSON.stringify({ type: 'assistant', message: { id: 'extra', model: 'claude-opus-5-5', usage: { output_tokens: 30000 } } }) + '\n');
  const config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1 }));
  const exported = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--config', config, '--out', out],
    { cwd: f.repo, env: { ...f.env, XDG_CACHE_HOME: cache }, encoding: 'utf8' });
  assert.equal(exported.status, 0, exported.stderr);
  const scans = JSON.parse(fs.readFileSync(out, 'utf8')).repos.flatMap((r) => r.scans);
  assert.equal(scans.reduce((sum, s) => sum + (s.usd || 0), 0), 1.8);
});

test('nested custom stores named after the repo key do not inherit default-store costs', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.drain(scan);
  const key = require('../bin/lib/repository').repositoryKey(f.repo, false), cache = path.join(f.dir, 'cache');
  const old = path.join(cache, 'code-scan/group', key); fs.mkdirSync(path.dirname(old), { recursive: true }); fs.renameSync(f.store, old);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  for (const [name, prefix, tokens] of [['default', '', 60000], ['custom', `CODESCAN_HOME=${old} `, 30000]]) {
    fs.writeFileSync(path.join(dir, `agent-${name}.jsonl`), [
      { type: 'user', message: { content: `Run: ${prefix}node old -C ${f.repo} claim --inline ${scan}` } },
      { type: 'assistant', message: { id: name, model: 'claude-opus-5-5', usage: { output_tokens: tokens } } },
    ].map(JSON.stringify).join('\n') + '\n');
  }
  f.run(['upgrade'], undefined, { XDG_CACHE_HOME: cache });
  const home = path.join(cache, 'bug-scan/group', key);
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, { BUGSCAN_HOME: home }))[0].usd, 0.6);
});

test('conflicting canonical and archived stores keep independently created scan costs separate', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) }); f.profile(); f.drain(f.start());
  const key = require('../bin/lib/repository').repositoryKey(f.repo, false), cache = path.join(f.dir, 'cache');
  const current = path.join(cache, 'bug-scan', key); fs.mkdirSync(path.dirname(current), { recursive: true }); fs.cpSync(f.store, current, { recursive: true });
  const oldScan = f.start('p', ['--force']); f.drain(oldScan);
  const old = path.join(cache, 'code-scan', key); fs.mkdirSync(path.dirname(old), { recursive: true }); fs.renameSync(f.store, old);
  const result = JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache }));
  const archive = result.imported[0].destination, env = { BUGSCAN_HOME: '', XDG_CACHE_HOME: cache };
  const scan = Number(f.run(['start', '--profile', 'p', '--force'], undefined, env).match(/^scan (\d+)/m)[1]); assert.equal(scan, oldScan);
  const claim = f.run(['claim', scan], undefined, env); assert.ok(claim.includes(`BUGSCAN_HOME=${current} node`));
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  for (const [name, prefix, tokens] of [['legacy', '', 30000], ['canonical', `BUGSCAN_HOME=${current} `, 60000]]) {
    fs.writeFileSync(path.join(dir, `agent-${name}.jsonl`), [
      { type: 'user', message: { content: `Run: ${prefix}node old -C ${f.repo} claim --inline ${scan}` } },
      { type: 'assistant', message: { id: name, model: 'claude-opus-5-5', usage: { output_tokens: tokens } } },
    ].map(JSON.stringify).join('\n') + '\n');
  }
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, env)).find((s) => s.id === scan).usd, 1.2);
  assert.equal(JSON.parse(f.run(['scans', '--json'], undefined, { BUGSCAN_HOME: archive })).find((s) => s.id === oldScan).usd, 0.6);
  const chunk = Number(claim.match(/^CHUNK (\d+)/m)[1]); f.run(['submit', scan, chunk, '--file', 'src/a.js'], [], env); f.run(['claim', scan], undefined, env);
  const config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json'); fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1 }));
  const exported = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--config', config, '--out', out], { cwd: f.repo, env: { ...f.env, XDG_CACHE_HOME: cache }, encoding: 'utf8' });
  assert.equal(exported.status, 0, exported.stderr);
  const scans = JSON.parse(fs.readFileSync(out, 'utf8')).repos.flatMap((r) => r.scans);
  assert.equal(Math.round(scans.reduce((sum, s) => sum + (s.usd || 0), 0) * 100), 180);
});

test('custom homes and read-only exports do not trigger automatic cache import', (t) => {
  const f = fixture(t), cache = path.join(f.dir, 'cache'); f.profile();
  const old = path.join(cache, 'code-scan', 'other'); fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'keep'), 'old');
  f.run(['profile', 'list'], undefined, { XDG_CACHE_HOME: cache });
  f.run(['runners'], undefined, { BUGSCAN_HOME: '', BUGSCAN_READONLY_REPO: '1', XDG_CACHE_HOME: cache });
  f.run(['help'], undefined, { BUGSCAN_HOME: '', XDG_CACHE_HOME: cache });
  assert.equal(fs.existsSync(path.join(cache, 'bug-scan', 'other')), false);
  assert.equal(fs.existsSync(path.join(cache, 'bug-scan', '.code-scan-upgrade.json')), false);
});

test('bug-scan preserves legacy shallow-clone store keys after deepening', (t) => {
  const f = fixture(t); f.write('src/a.js', '// second commit\n'); f.commit();
  const shallow = path.join(f.dir, 'shallow');
  const result = spawnSync('git', ['clone', '-q', '--depth', '1', `file://${f.repo}`, shallow], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const { repositoryKey } = require('../bin/lib/repository'); const saved = repositoryKey(shallow);
  fs.renameSync(path.join(shallow, '.git/bug-scan-store-key'), path.join(shallow, '.git/code-scan-store-key'));
  const fetch = spawnSync('git', ['-C', shallow, 'fetch', '-q', '--unshallow'], { encoding: 'utf8' });
  assert.equal(fetch.status, 0, fetch.stderr); assert.equal(repositoryKey(shallow), saved);
  assert.equal(fs.existsSync(path.join(shallow, '.git/bug-scan-store-key')), false);
});

test('bug-scan migrates owned standalone skills while preserving unrelated skills', (t) => {
  const f = fixture(t), dir = path.join(f.dir, 'skills');
  fs.mkdirSync(path.join(dir, 'code-scan-scan'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'code-scan-scan/SKILL.md'), 'legacy');
  const removed = ['scan', 'auto-triage', 'configure', 'triage'].map((n) => `bug-scan-${n}`);
  for (const name of removed) {
    fs.mkdirSync(path.join(dir, name)); fs.writeFileSync(path.join(dir, name, 'SKILL.md'), 'retired');
  }
  fs.writeFileSync(path.join(dir, '.bug-scan-installed.json'), JSON.stringify({ skills: removed }));
  fs.mkdirSync(path.join(dir, 'my-skill')); fs.writeFileSync(path.join(dir, 'my-skill/SKILL.md'), 'keep');
  fs.writeFileSync(path.join(dir, '.code-scan-installed.json'), JSON.stringify({ skills: ['code-scan-scan', '../my-skill'] }));
  f.run(['install', '--dir', dir]);
  assert.equal(fs.existsSync(path.join(dir, 'code-scan-scan')), false);
  assert.equal(fs.existsSync(path.join(dir, '.code-scan-installed.json')), false);
  assert.match(fs.readFileSync(path.join(dir, 'bug-scan-bugs/SKILL.md'), 'utf8'), /^name: bug-scan-bugs$/m);
  for (const name of removed) assert.equal(fs.existsSync(path.join(dir, name)), false);
  const installed = JSON.parse(fs.readFileSync(path.join(dir, '.bug-scan-installed.json'), 'utf8')).skills;
  for (const name of removed) assert.equal(installed.includes(name), false);
  assert.equal(fs.readFileSync(path.join(dir, 'my-skill/SKILL.md'), 'utf8'), 'keep');
  f.run(['install', '--dir', dir, '--uninstall']);
  assert.equal(fs.existsSync(path.join(dir, 'bug-scan-bugs')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'my-skill/SKILL.md'), 'utf8'), 'keep');
});

test('standalone installation preserves internal skill policy through reinstall and uninstall', (t) => {
  const f = fixture(t), dir = path.join(f.dir, 'skills');
  const internal = path.join(dir, 'bug-scan-report-issue');
  const policy = path.join(internal, 'agents', 'openai.yaml');
  f.run(['install', '--dir', dir]);
  assert.match(fs.readFileSync(path.join(internal, 'SKILL.md'), 'utf8'), /^user-invocable: false$/m);
  assert.match(fs.readFileSync(policy, 'utf8'), /allow_implicit_invocation: false/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '.bug-scan-installed.json'), 'utf8'));
  assert.ok(manifest.skills.includes('bug-scan-report-issue'));
  fs.writeFileSync(policy, 'stale policy\n');
  f.run(['install', '--dir', dir]);
  assert.equal(fs.readFileSync(policy, 'utf8'), fs.readFileSync(path.join(ROOT, 'skills/report-issue/agents/openai.yaml'), 'utf8'));
  f.run(['install', '--dir', dir, '--uninstall']);
  assert.equal(fs.existsSync(internal), false);
});

test('standalone skills retain linked pipeline, scoring and manual-update references', (t) => {
  const f = fixture(t), dir = path.join(f.dir, 'skills');
  const references = ['bugs/references/api.md', 'bugs/references/next-steps.md',
    'perf/references/assessment.md', 'findings/references/manual-updates.md'];
  f.run(['install', '--dir', dir]);
  const installed = JSON.parse(fs.readFileSync(path.join(dir, '.bug-scan-installed.json'), 'utf8')).skills;
  for (const name of installed) {
    const skill = path.join(dir, name, 'SKILL.md');
    for (const [, link] of fs.readFileSync(skill, 'utf8').matchAll(/\]\(([^)]+)\)/g)) {
      if (/^https?:/.test(link)) continue;
      assert.ok(fs.existsSync(path.resolve(path.dirname(skill), link)), `${name}: missing ${link}`);
    }
  }
  for (const name of references) {
    const file = path.join(dir, `bug-scan-${name}`);
    assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(path.join(ROOT, 'skills', name), 'utf8'));
    fs.writeFileSync(file, 'stale reference\n');
  }
  f.run(['install', '--dir', dir]);
  for (const name of references) assert.equal(fs.readFileSync(path.join(dir, `bug-scan-${name}`), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'skills', name), 'utf8'));
  f.run(['install', '--dir', dir, '--uninstall']);
  for (const name of references) assert.equal(fs.existsSync(path.join(dir, `bug-scan-${name}`)), false);
});

test('bug-scan skill migration preserves the old installation on a destination collision', (t) => {
  const f = fixture(t), dir = path.join(f.dir, 'skills');
  for (const name of ['code-scan-bugs', 'bug-scan-bugs']) {
    fs.mkdirSync(path.join(dir, name), { recursive: true }); fs.writeFileSync(path.join(dir, name, 'SKILL.md'), name);
  }
  fs.writeFileSync(path.join(dir, '.code-scan-installed.json'), JSON.stringify({ skills: ['code-scan-bugs'] }));
  const result = f.cmd(['install', '--dir', dir]); assert.notEqual(result.status, 0);
  for (const name of ['code-scan-bugs', 'bug-scan-bugs']) assert.equal(fs.readFileSync(path.join(dir, name, 'SKILL.md'), 'utf8'), name);
  assert.ok(fs.existsSync(path.join(dir, '.code-scan-installed.json')));
});

test('bug-scan retains costs from legacy transcript command prefixes', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.drain(scan);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-old.jsonl'), [
    { type: 'user', message: { content: `Run: CODESCAN_HOME=${f.store} node old -C ${f.repo} claim --inline ${scan}` } },
    { type: 'assistant', message: { id: 'old-cost', model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } },
  ].map(JSON.stringify).join('\n') + '\n');
  assert.equal(JSON.parse(f.run(['scans', '--json']))[0].usd, 1.2);
});

for (const [link, oldReceipt] of [[false, false], [true, false], [false, true], [true, true]]) test(`site export counts scans once across repeated imports (database link=${link}, old receipt=${oldReceipt})`, (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) });
  f.profile(); f.drain(f.start());
  const cache = path.join(f.dir, 'cache'), config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  const legacy = path.join(cache, 'code-scan', 'backup');
  fs.mkdirSync(legacy, { recursive: true });
  if (link) fs.symlinkSync(path.join(f.store, 'codescan.db'), path.join(legacy, 'codescan.db'));
  const upgrade = () => {
    if (!link) fs.copyFileSync(path.join(f.store, 'codescan.db'), path.join(legacy, 'codescan.db'));
    return JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache })).imported[0];
  };
  const first = upgrade();
  assert.equal(first.archived, false);
  if (oldReceipt) {
    // 2.9.0 saved only source and stamp for a store whose directory was not a link.
    const db = new DatabaseSync(path.join(first.destination, 'codescan.db'));
    try {
      db.exec("UPDATE config SET value=json_remove(value,'$.linkedHome','$.linkedDatabase') WHERE key='_upgrade_import'");
    } finally { db.close(); }
  }
  f.drain(f.start('p', ['--force']));
  assert.ok(upgrade().archived);
  fs.renameSync(legacy, path.join(f.dir, 'offline'));
  fs.writeFileSync(config, JSON.stringify({ minScanKb: 1 }));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--config', config, '--out', out],
    { cwd: f.repo, env: { ...f.env, XDG_CACHE_HOME: cache, BUGSCAN_STORES: '' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).repos.flatMap(repo => repo.scans).length, 2);
});

test('site export selects eligible linked copies after migration, including older calibration schemas', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) });
  f.profile(); f.drain(f.start());
  const cache = path.join(f.dir, 'cache'), config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  const external = path.join(f.dir, 'external');
  fs.mkdirSync(external);
  fs.symlinkSync(path.join(f.store, 'codescan.db'), path.join(external, 'codescan.db'));
  for (const root of ['bug-scan', 'code-scan']) {
    fs.mkdirSync(path.join(cache, root), { recursive: true });
    fs.symlinkSync(external, path.join(cache, root, 'shared'));
  }
  const upgrade = () => JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache })).imported[0];
  const exportData = () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--config', config, '--out', out],
      { cwd: f.repo, env: { ...f.env, XDG_CACHE_HOME: cache, BUGSCAN_STORES: '' }, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(out, 'utf8')).repos;
  };
  const sizes = () => exportData().flatMap((repo) => repo.scans.map((scan) => scan.kb));
  fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1, minCurveFindings: 1 }));
  f.exec(`UPDATE files SET bytes=4096;
    INSERT INTO calibrations(id, model, profile_name, commit_sha, sample_json, sample_bytes, medium_kb, status, created, updated)
      SELECT 1, 'claude-opus-5-5', profile_name, commit_sha, '[]', 4096, 8, 'done', created, updated FROM scans WHERE id=1;
    INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,kind,cal_id,created,updated)
      SELECT 2,commit_sha,profile_name,profile_hash,'{"chunkKb":8}','done','cal',1,created,updated FROM scans WHERE id=1;
    INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,kind,cal_id,created,updated)
      SELECT 3,commit_sha,profile_name,profile_hash,'{"chunkKb":16}','done','cal',1,created,updated FROM scans WHERE id=1;
    INSERT INTO cal_findings(scan_id,path,line,severity,category,title) VALUES(2,'src/a.js',1,'high','logic','example');
    ALTER TABLE calibrations DROP COLUMN init_id;`);
  assert.ok(upgrade().archived);
  fs.symlinkSync(f.store, path.join(cache, 'bug-scan/alternate'));
  f.exec('UPDATE files SET bytes=8192');
  const live = exportData();
  assert.deepEqual(live.flatMap(repo => repo.scans.map(scan => scan.kb)), [8]);
  assert.equal(live.flatMap(repo => repo.curves).length, 1);
  fs.renameSync(external, external + '-offline');
  assert.deepEqual(sizes(), [8], 'the direct database alias still owns the live version');
  fs.renameSync(external + '-offline', external);
  fs.unlinkSync(path.join(cache, 'bug-scan/alternate'));
  f.exec("UPDATE scans SET status='active' WHERE id=1");
  assert.deepEqual(sizes(), [4]);
  // The next backup has a greater scan boundary, but scan 1 is incomplete.
  f.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,kind,created,updated)
    SELECT 4,commit_sha,profile_name,profile_hash,options_json,'active','scan',created,updated FROM scans WHERE id=1`);
  assert.ok(upgrade().archived);
  fs.renameSync(external, external + '-offline');
  assert.deepEqual(sizes(), [4]);
});

test('site export keeps long labels out of bounded CLI responses without changing the original', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) });
  f.profile(); f.drain(f.start());
  f.exec("UPDATE scans SET label=hex(zeroblob(65536)) WHERE id=1");
  const preload = path.join(f.dir, 'small-buffer.cjs'), config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  fs.writeFileSync(preload, `const cp = require('node:child_process'), spawn = cp.spawnSync;
    cp.spawnSync = (exe, args, opts) => spawn(exe, args, args.includes('scans') ? {...opts, maxBuffer:4096} : opts);`);
  fs.writeFileSync(config, JSON.stringify({ minScanKb: 1 }));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--home', path.dirname(f.store), '--config', config, '--out', out],
    { cwd: f.repo, env: { ...f.env, NODE_OPTIONS: '--require=' + preload }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).repos[0].scans.length, 1);
  assert.equal(f.sql('SELECT length(label) n FROM scans WHERE id=1')[0].n, 131072);
});

test('different alias filters preserve eligible pairs with one copy of each scan', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) });
  f.profile('first'); f.drain(f.start('first'));
  f.run(['profile', 'register', 'second', '--prompt', 'default', '--model', 'sonnet', '--chunk-kb', '8', '--no-plan']);
  f.drain(f.start('second', ['--force']));
  const home = path.join(f.dir, 'aliases'), config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  fs.mkdirSync(home);
  for (const key of ['a', 'b', 'c']) fs.symlinkSync(f.store, path.join(home, key));
  fs.writeFileSync(config, JSON.stringify({ stores: { a: { excludeScans: [2] } }, minScanKb: 1 }));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--home', home, '--config', config, '--out', out],
    { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const repos = JSON.parse(fs.readFileSync(out, 'utf8')).repos;
  assert.equal(repos.length, 1);
  const [repo] = repos;
  assert.equal(repo.scans.length, 2);
  assert.equal(repo.compares.length, 1);
  assert.deepEqual(repo.compares[0].scans.map(s => s.id).sort(), repo.scans.map(s => s.id).sort());
});

test('linked copies under different names retain comparison members, uniqueness and independent IDs', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) });
  f.profile('first'); f.drain(f.start('first'));
  f.run(['profile', 'register', 'second', '--prompt', 'default', '--model', 'sonnet', '--chunk-kb', '8', '--no-plan']);
  f.drain(f.start('second', ['--force']));
  const cache = path.join(f.dir, 'cache'), config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  for (const [root, key] of [['code-scan', 'backup'], ['bug-scan', 'live']]) {
    fs.mkdirSync(path.join(cache, root), { recursive: true });
    fs.symlinkSync(f.store, path.join(cache, root, key));
  }
  const upgraded = JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache }));
  assert.equal(upgraded.imported[0].archived, false);
  const backup = upgraded.imported[0].destination;
  // Both stores independently allocate ID 3. Only the backup exports ID 2.
  f.drain(f.start('second', ['--force']));
  f.exec("UPDATE files SET bytes=8192 WHERE scan_id=1");
  const run = (args, input) => f.run(args, input, { BUGSCAN_HOME: backup });
  const id = Number(run(['start', '--profile', 'second', '--force']).match(/^scan (\d+)/m)[1]);
  assert.equal(id, 3);
  const claim = run(['claim', id]);
  run(['submit', id, Number(claim.match(/^CHUNK (\d+)/m)[1]), '--file', 'src/a.js'], []);
  run(['claim', id]);
  fs.writeFileSync(config, JSON.stringify({ stores: { live: { excludeScans: [2] } }, minScanKb: 1 }));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--config', config, '--out', out],
    { cwd: f.repo, env: { ...f.env, XDG_CACHE_HOME: cache, BUGSCAN_STORES: '' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const repos = JSON.parse(fs.readFileSync(out, 'utf8')).repos;
  assert.equal(repos.length, 1);
  const [repo] = repos;
  assert.equal(repo.scans.length, 4);
  const preferred = repo.scans.find(s => s.kb === 8);
  assert.equal(preferred.uniqueAgainst, 2);
  assert.equal(repo.compares.length, 3);
  const partners = repo.compares.map(pair => {
    assert.ok(pair.scans.some(s => s.id === preferred.id));
    return pair.scans.find(s => s.id !== preferred.id).id;
  });
  assert.deepEqual(partners.sort(), repo.scans.filter(s => s !== preferred).map(s => s.id).sort());
});

test('site export prefers a live matching store link and falls back to its independent backup', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) });
  f.profile(); f.drain(f.start());
  const cache = path.join(f.dir, 'cache'), config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  for (const root of ['bug-scan', 'code-scan']) {
    fs.mkdirSync(path.join(cache, root), { recursive: true });
    fs.symlinkSync(f.store, path.join(cache, root, 'shared'));
  }
  const upgraded = JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache }));
  assert.ok(upgraded.imported[0].archived);
  fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1 }));
  const count = () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--config', config, '--out', out],
      { cwd: f.repo, env: { ...f.env, XDG_CACHE_HOME: cache, BUGSCAN_STORES: '' }, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(out, 'utf8')).repos.reduce((n, repo) => n + repo.scans.length, 0);
  };
  assert.equal(count(), 1);
  // The archive and live store each allocate ID 2 independently.
  const live = f.env.BUGSCAN_HOME;
  try {
    f.env.BUGSCAN_HOME = upgraded.imported[0].destination;
    const id = Number(f.run(['start', '--profile', 'p', '--force']).match(/^scan (\d+)/m)[1]);
    assert.equal(id, 2);
    const claim = f.run(['claim', id]);
    f.run(['submit', id, Number(claim.match(/^CHUNK (\d+)/m)[1]), '--file', 'src/a.js'], []);
    f.run(['claim', id]);
  } finally { f.env.BUGSCAN_HOME = live; }
  assert.equal(count(), 2);
  const next = f.start('p', ['--force']); assert.equal(next, 2); f.drain(next);
  // Even equal timestamps cannot place an archive-only scan below its import boundary.
  const archive = new DatabaseSync(path.join(upgraded.imported[0].destination, 'codescan.db'));
  try { archive.prepare('UPDATE scans SET created=? WHERE id=2').run(f.sql('SELECT created FROM scans WHERE id=2')[0].created); }
  finally { archive.close(); }
  assert.equal(count(), 3);
  const second = JSON.parse(f.run(['upgrade', '--json'], undefined, { XDG_CACHE_HOME: cache }));
  assert.ok(second.imported[0].archived);
  assert.equal(count(), 3);
  f.drain(f.start('p', ['--force']));
  fs.unlinkSync(path.join(cache, 'bug-scan/shared'));
  assert.equal(count(), 4, 'legacy link is now the selected live store');
  fs.renameSync(f.store, f.store + '-offline');
  assert.equal(count(), 3, 'overlapping backups share only their first scan');
});

test('bug-scan exports both cache roots and prefers canonical stores for duplicate keys', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(600) }); f.profile(); f.drain(f.start());
  const cache = path.join(f.dir, 'cache');
  for (const [root, key] of [['code-scan', 'legacy-only'], ['code-scan', 'shared'], ['bug-scan', 'fresh'], ['bug-scan', 'shared']]) {
    const dest = path.join(cache, root, key); fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(path.join(f.store, 'codescan.db'), path.join(dest, 'codescan.db'));
  }
  const config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1 }));
  const result = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--config', config, '--out', out],
    { cwd: f.repo, env: { ...f.env, XDG_CACHE_HOME: cache, BUGSCAN_STORES: '', CODESCAN_HOME: f.store }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).repos.reduce((n, r) => n + r.scans.length, 0), 3);
});

test('incremental scans default to matching profile hashes and allow explicit cross-profile reuse', (t) => {
  const f = fixture(t); f.profile('p'); f.profile('other', ['--model', 'sonnet']);
  f.drain(f.start('p'), [bug]);
  const same = f.start('p');
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', same)[0].state, 'unchanged');
  const other = f.start('other');
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', other)[0].state, 'pending');
  f.run(['stop', '--scan', other, '--close']);
  const reused = f.start('other', ['--incremental-from', 'any-profile']);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', reused)[0].state, 'unchanged');
  assert.equal(f.sql('SELECT COUNT(*) n FROM seen WHERE scan_id=?', reused)[0].n, 0);
  assert.match(f.run(['scans', 'show', reused]), /incremental from any-profile/);
  const restarted = Number(f.run(['restart', '--profile', 'other']).match(/^scan (\d+)/m)[1]);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', restarted)[0].state, 'pending');
  assert.equal(JSON.parse(f.sql('SELECT options_json FROM scans WHERE id=?', restarted)[0].options_json).incrementalFrom, 'same-profile');
});

test('changing a profile spec requires fresh review while identical specs share cached reviews', (t) => {
  const f = fixture(t); f.profile('p'); f.drain(f.start('p'));
  f.profile('alias');
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', f.start('alias'))[0].state, 'unchanged');
  f.profile('p', ['--model', 'sonnet']);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', f.start('p'))[0].state, 'pending');
});

for (const policy of ['same-profile', 'any-profile']) test(`planner inclusions honor ${policy} reuse and force overrides`, (t) => {
  const f = fixture(t, { 'src/a.js': 'function a() {}\n', 'tests/a.js': 'function testA() {}\n' });
  f.profile('donor', ['--include-tests']); f.drain(f.start('donor'));
  f.profile('p');
  const scan = f.start('p', ['--incremental-from', policy]);
  f.run(['apply-plan', scan], { include: [{ glob: 'tests/' }] });
  const states = f.sql('SELECT state FROM files WHERE scan_id=?', scan).map((r) => r.state);
  assert.deepEqual(states, Array(2).fill(policy === 'any-profile' ? 'unchanged' : 'pending'));
  f.run(['stop', '--scan', scan, '--close']);
  const forced = f.start('p', ['--incremental-from', policy, '--force']);
  f.run(['apply-plan', forced], { include: [{ glob: 'tests/' }] });
  assert.deepEqual(f.sql('SELECT state FROM files WHERE scan_id=?', forced).map((r) => r.state), ['pending', 'pending']);
});

test('cross-profile reuse survives resume and allows forced paths', (t) => {
  const f = fixture(t, { 'src/a.js': 'function a() {}\n', 'src/b.js': 'function b() {}\n' });
  f.profile('donor'); f.drain(f.start('donor')); f.profile('p', ['--model', 'sonnet']);
  const scan = f.start('p', ['--incremental-from', 'any-profile', '--force-path', 'src/a.js']);
  f.run(['stop', '--scan', scan, '--now']); f.run(['continue', '--scan', scan]);
  assert.deepEqual(f.sql('SELECT path,state FROM files WHERE scan_id=? ORDER BY path', scan).map((r) => [r.path, r.state]),
    [['src/a.js', 'pending'], ['src/b.js', 'unchanged']]);
  assert.equal(JSON.parse(f.sql('SELECT options_json FROM scans WHERE id=?', scan)[0].options_json).incrementalFrom, 'any-profile');
});

test('cross-profile reuse checks the latest review instead of an older matching blob', (t) => {
  const f = fixture(t); f.profile('p'); f.drain(f.start('p'));
  f.write('src/a.js', 'function a() { return 2; }\n'); f.commit();
  f.profile('other', ['--model', 'sonnet']); f.drain(f.start('other'));
  f.git('checkout', 'HEAD~1', '--', 'src/a.js'); f.commit();
  const scan = f.start('p', ['--incremental-from', 'any-profile']);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', scan)[0].state, 'pending');
});

for (const policy of ['same-profile', 'any-profile']) test(`${policy} reuse keeps latest per-path history when files share a blob`, (t) => {
  const f = fixture(t); f.profile('p'); f.drain(f.start('p'));
  const newer = 'function a() { return 2; }\n';
  f.write('src/a.js', newer); f.commit();
  const donor = policy === 'same-profile' ? 'p' : 'other';
  if (donor !== 'p') f.profile(donor, ['--model', 'sonnet']);
  f.drain(f.start(donor));
  f.write('src/b.js', newer); f.commit(); f.drain(f.start(donor));
  f.git('checkout', 'HEAD~2', '--', 'src/a.js'); f.commit();
  const scan = f.start('p', ['--incremental-from', policy]);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=? AND path=?', scan, 'src/a.js')[0].state, 'pending');
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=? AND path=?', scan, 'src/b.js')[0].state, 'unchanged');
});

test('cross-profile incremental comparisons carry findings from the reused review', (t) => {
  const f = fixture(t); f.profile('donor'); f.drain(f.start('donor'), [bug]);
  f.profile('p', ['--model', 'sonnet']);
  const first = f.start('p', ['--incremental-from', 'any-profile']);
  const repeated = Number(f.run(['repeat', first]).match(/^scan (\d+)/m)[1]);
  f.write('README.md', 'second commit\n'); f.commit();
  const second = f.start('p', ['--incremental-from', 'any-profile']);
  for (const previous of [first, repeated]) {
    const result = JSON.parse(f.run(['compare', previous, second, '--json']))[0];
    assert.equal(result.carried.length, 1); assert.deepEqual(result.carried[0].findings, [1]);
    assert.equal(result.new.length, 0); assert.equal(result.gone.length, 0);
  }
});

test('invalid incremental reuse policies fail before creating or superseding scans', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start();
  const result = f.cmd(['restart', '--profile', 'p', '--incremental-from', 'typo']);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /--incremental-from must be/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, 1);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'active');
});

test('delayed planner inclusions retain findings from a newer donor scan', (t) => {
  const f = fixture(t, { 'src/a.js': 'function a() {}\n', 'tests/a.js': 'function testA() {}\n' });
  f.profile('p'); const first = f.start('p', ['--incremental-from', 'any-profile']);
  f.profile('donor', ['--include-tests']); const donor = f.start('donor'); f.drain(donor, [bug]);
  f.run(['apply-plan', first], { include: [{ glob: 'tests/' }] }); f.drain(first);
  f.write('README.md', 'next commit\n'); f.commit();
  const second = f.start('p', ['--incremental-from', 'any-profile']);
  f.run(['apply-plan', second], { include: [{ glob: 'tests/' }] }); f.drain(second);
  const result = JSON.parse(f.run(['compare', first, second, '--path', 'tests/', '--json']))[0];
  assert.equal(result.carried.length, 1); assert.equal(result.new.length, 0); assert.equal(result.gone.length, 0);
});

test('exact replays retain the original donor after another review changes its findings', (t) => {
  const f = fixture(t); f.profile('donor'); f.drain(f.start('donor'), [bug]);
  f.profile('p', ['--model', 'sonnet']);
  const first = f.start('p', ['--incremental-from', 'any-profile']);
  f.drain(f.start('donor', ['--force']));
  const repeated = Number(f.run(['repeat', first]).match(/^scan (\d+)/m)[1]);
  f.write('README.md', 'next commit\n'); f.commit();
  const second = f.start('p', ['--force']); f.drain(second, [bug]);
  for (const previous of [first, repeated]) {
    const result = JSON.parse(f.run(['compare', previous, second, '--json']))[0];
    assert.equal(result.refound.length, 1); assert.equal(result.new.length, 0);
  }
});

test('older stores gain donor metadata without losing historical comparison findings', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]); const first = f.start();
  f.exec('ALTER TABLE files DROP COLUMN reuse_scan_id');
  f.write('README.md', 'next commit\n'); f.commit(); const second = f.start();
  const result = JSON.parse(f.run(['compare', first, second, '--json']))[0];
  assert.equal(result.carried.length, 1); assert.equal(result.new.length, 0);
  assert.ok(f.sql('PRAGMA table_info(files)').some((r) => r.name === 'reuse_scan_id'));
});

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

test('apply-plan rejects error JSON replies instead of caching an empty plan', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a=1;\n' });
  f.profile();
  const scan = f.start();
  const r = f.cmd(['apply-plan', scan], { error: 'refused' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /planner returned an error/);
  assert.equal(f.sql('SELECT plan_json FROM scans WHERE id=?', scan)[0].plan_json, null);
  f.drain(scan, []);
  f.exec(`UPDATE scans SET plan_json='{"error":"refused"}'`);
  assert.match(f.cmd(['repeat', scan]).stderr, /failed planner response/);
});

test('review submission and headless lanes reject refusal JSON with error keys', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a=1;\n' });
  f.profile('p', ['--model', 'codex:gpt-test']);
  const scan = f.start('p');
  const claimed = f.run(['claim', scan, '--owner', 'probe']);
  const chunk = Number(claimed.match(/^CHUNK (\d+)/)[1]);
  const sub = f.cmd(['submit', scan, chunk, '--owner', 'probe'], { 'src/a.js': [], error: 'No review was performed.' });
  assert.notEqual(sub.status, 0);
  assert.match(sub.stderr, /reviewer returned an error/);
  assert.equal(f.sql("SELECT state FROM files WHERE scan_id=? AND path='src/a.js'", scan)[0].state, 'in_progress');
  for (const extra of [{ error: false }, { error: { toString: null } }, { other: [] }, { './src/a.js': [] }]) {
    const rejected = f.cmd(['submit', scan, chunk, '--owner', 'probe'], { 'src/a.js': [], ...extra });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /reviewer returned an error|not in chunk|duplicate key/);
  }
  f.run(['release', scan, '--owner', 'probe']);

  t.after(installRunner(f, 'codex', `process.argv.splice(2,0,'codex');require(${JSON.stringify(path.join(ROOT, 'test/fake-runners/fake-agent.js'))});`));
  const out = f.run(['run', scan, '--concurrency', 1], null, { FAKE_REVIEW_REFUSAL:'1' });
  assert.equal(f.sql("SELECT COUNT(*) n FROM agent_runs WHERE kind='fix'")[0].n,0);
  assert.match(out, /reviewer returned an error/);
  assert.equal(f.sql("SELECT state FROM files WHERE scan_id=? AND path='src/a.js'", scan)[0].state, 'pending');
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
    const data = [{ type: 'user', message: { content: `Run: BUGSCAN_HOME=${f.store} node x -C ${f.repo} claim ${flags} ${scan}\n${'padding'.repeat(3000)}` } },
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

test('verification disposition survives reopening an issue that sync previously closed', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  const state = path.join(f.dir, 'issue.json');
  fs.writeFileSync(state, JSON.stringify({ state: 'CLOSED', stateReason: 'COMPLETED' }));
  fakeGh(f, `process.stdout.write(require('fs').readFileSync(${JSON.stringify(state)}));`);
  f.run(['link', 1, 'gh:acme/toy', 7]); f.run(['issues-sync']);
  assert.deepEqual({...f.sql('SELECT triage,sync_triage FROM findings WHERE id=1')[0]}, { triage:'fixed',sync_triage:'gh:acme/toy#7' });
  const outcome = path.join(f.dir, 'verification.json');
  fs.writeFileSync(outcome, JSON.stringify({ verdict:'wontfix',note:'Independent recheck found that the supported usage requires this behavior' }));
  const result = JSON.parse(f.run(['verification-submit', 1, '--repo', 'acme/toy', '--base', f.git('rev-parse', 'HEAD'), '--operation', 'independent-verification', '--file', outcome]));
  assert.equal(result.accepted, true);
  assert.deepEqual({...f.sql('SELECT triage,confirmation,sync_triage FROM findings WHERE id=1')[0]}, { triage:'wontfix',confirmation:'not_confirmed',sync_triage:null });
  fs.writeFileSync(state, JSON.stringify({ state:'OPEN' })); f.run(['issues-sync']);
  assert.deepEqual({...f.sql('SELECT triage,confirmation,sync_triage FROM findings WHERE id=1')[0]}, { triage:'wontfix',confirmation:'not_confirmed',sync_triage:null });
  assert.equal(f.sql('SELECT issue_state FROM filings WHERE finding_id=1')[0].issue_state, 'open');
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

test('OpenCode uses an isolated agent and denies shell redirections and substitutions (#35, #36)', () => {
  const opts = { cwd: '/tmp/repo', prompt: 'review', full: false };
  const env = RN.RUNNERS.opencode.env(opts), config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true');
  assert.ok(RN.RUNNERS.opencode.argv(opts).includes('bug-scan-review'));
  const permission = config.agent['bug-scan-review'].permission;
  assert.equal(permission['*'], 'deny'); assert.equal(permission.read, 'allow');
  assert.equal(permission.bash, 'deny');
  assert.equal(JSON.parse(env.OPENCODE_PERMISSION).bash, 'deny');
});

test('OpenCode terminal errors invalidate earlier assistant text (#37)', () => {
  const result = RN.RUNNERS.opencode.parse([JSON.stringify({ type: 'text', part: { text: 'incomplete' } }),
    JSON.stringify({ type: 'error', error: { data: { message: 'API failure' } } })].join('\n'));
  assert.equal(result.text, 'incomplete'); assert.equal(result.error, 'API failure');
});

async function workflow(name, args, agent, extra = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'workflows', name + '.js'), 'utf8').replace(/^export const meta =/, 'const meta =');
  const context = { args:{batchVersion:2,...args}, agent, log() {}, phase() {}, parallel: (tasks) => Promise.all(tasks.map((fn) => fn())), ...extra };
  // Match the host's deterministic sandbox, including on retry and replay paths.
  return vm.runInNewContext(`
    Date.now = Math.random = function () { throw Error('Workflow scripts must be deterministic'); };
    const NativeDate = Date;
    Date = class extends NativeDate {
      constructor(...values) { if (!values.length) throw Error('Workflow scripts must be deterministic'); super(...values); }
    };
    (async () => { ${source}\n})()`, context);
}

test('Workflow triage preserves claim text in paths', async () => {
  const args = { cli:'/work/claim 1/cli.js', root:'/work/claim 1/repo auto-triage claim files', home:'/work/claim 1/state',
    batchVersion:2, batchId:'batch-1', work:[{prompt:'triage',submitArgs:['auto-triage','validated-submit','session']}] };
  const prompts = [];
  await workflow('auto-triage', args, async prompt => { prompts.push(prompt); });
  assert.equal(prompts.length,1);
  assert.ok(prompts[0].includes(`BUGSCAN_HOME='${args.home}' node '${args.cli}' -C '${args.root}' 'auto-triage' 'validated-submit' 'session'`));
});

for (const name of ['bugs', 'perf']) test(`Workflow ${name} shell commands preserve apostrophes in every path`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-workflow-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const cliPath = path.join(dir, "cli's file.js"), repoPath = path.join(dir, "repo's files"), storePath = path.join(dir, "store's files");
  fs.mkdirSync(repoPath);
  fs.writeFileSync(cliPath, 'console.log(JSON.stringify({argv:process.argv.slice(2),store:process.env.BUGSCAN_HOME}));');
  const calls = [], owner = 'fixture-owner';
  const submitArgs=['job','submit','job-1','group','--owner',owner,'--session','session-1','--json'];
  await workflow(name, { batchVersion:2,batchId:'batch-1',type:name,cliPath,repoPath,storePath,work:[{stage:'review',prompt:'review',submitArgs}] }, async prompt => {
    const command = prompt.split('\n').find(line=>line.startsWith('BUGSCAN_HOME='));
    const r = spawnSync('/bin/sh', ['-c', command], { encoding:'utf8', timeout:5000, killSignal:'SIGKILL' });
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.store, storePath);
    assert.deepEqual(parsed.argv.slice(0, 2), ['-C', repoPath]);
    const argv = parsed.argv.slice(2); calls.push(argv);
  });
  assert.deepEqual(calls,[submitArgs]);
});

for (const [name,args,command] of [
  ['calibrate',{calId:1},'calibrate run 1'], ['init',{initId:1},'init run 1'],
]) test(`Workflow ${name} delegates the complete job to its admitted executor`, async () => {
  let calls=0;
  const r=await workflow(name,{cli:CLI,root:ROOT,...args},async (prompt) => {
    calls++; assert.ok(prompt.includes(command)); assert.match(prompt,/Do not approve costs/); return {done:true};
  });
  assert.equal(calls,1);assert.equal(r.batchVersion,2);assert.equal(r.operations[0].id,1);
});

test('native triage batches retain ownership and host recovers unfinished work independently of summaries',async t=>{
  const f=fixture(t);f.profile();f.drain(f.start(),[bug]);f.run(['auto-triage','start','--runner','claude']);
  const first=JSON.parse(f.run(['auto-triage','batch',1,'--json']));assert.equal(first.work.length,1);
  const summaries=[];
  for(const summary of [null,{group:1,findings:999,released:true}]) {
    const result=await workflow('auto-triage',first,async()=>{summaries.push(summary);return summary;});
    assert.equal(result.batchId,first.batchId);assert.equal(f.sql("SELECT COUNT(*) n FROM triage_groups WHERE state='claimed'")[0].n,1);
  }
  assert.equal(JSON.parse(f.run(['auto-triage','batch-status',1,first.batchId])).batchId,first.batchId);
  assert.equal(f.sql("SELECT COUNT(*) n FROM triage_groups WHERE state='pending'")[0].n,1);
  const second=JSON.parse(f.run(['auto-triage','batch',1,'--json']));assert.notEqual(first.work[0].owner,second.work[0].owner);
});
test('unlimited auto-triage tries later groups before retrying failures',t=>{
  const f=fixture(t); f.profile();
  f.drain(f.start(),[bug,{...bug,title:'another bug',category:'other'}]);
  f.run(['auto-triage','start','--runner','claude','--group-size','1','--concurrency','1']);
  t.after(installRunner(f,'claude',`
    if (process.argv.includes('--version')) { console.log('fake 1.0'); process.exit(0); }
    process.exit(1);
  `));
  const output=f.run(['auto-triage','run',1,'--max-consecutive-failures','off']);
  assert.match(output,/group 1 failed:.*group 2 failed:.*group 1 failed:/s);
});
test('repeated native triage preparation respects occupied lanes',t=>{
  const f=fixture(t); f.profile();
  f.drain(f.start(),[bug,{...bug,title:'another bug',category:'other'}]);
  f.run(['auto-triage','start','--runner','claude','--group-size','1','--concurrency','1']);
  assert.equal(f.sql('SELECT COUNT(*) n FROM triage_groups')[0].n,2);
  for (const n of [1,0]) assert.equal(JSON.parse(f.run(['auto-triage','batch',1,'--json'])).work.length,n);
});
test('native legacy triage pins the prepared HEAD for mixed-origin findings and later source reads',async t=>{
  const f=fixture(t);f.profile();
  const firstCommit=f.git('rev-parse','HEAD');f.drain(f.start(),[bug]);
  f.write('src/a.js','function a() { return 2; }\n');const secondCommit=f.commit();
  f.drain(f.start(),[{...bug,title:'independent missing guard'}]);
  assert.deepEqual(f.sql('SELECT commit_sha FROM findings ORDER BY id').map(r=>r.commit_sha),[firstCommit,secondCommit]);
  f.write('src/a.js','// existing report #123\nfunction a() { return 3; }\n');const analysisCommit=f.commit();
  f.run(['auto-triage','start','1,2','--runner','claude','--model','sonnet','--effort','low','--group-size','5']);
  const batch=JSON.parse(f.run(['auto-triage','batch',1,'--json'],undefined,{BUGSCAN_HOME:f.store+path.sep}));assert.equal(batch.work.length,1);
  const work=batch.work[0],session=f.sql("SELECT * FROM submission_sessions WHERE operation='triage-1'")[0];
  assert.equal(session.commit_sha,analysisCommit);assert.match(session.commit_sha,/^[a-f0-9]{40}$/);
  assert.deepEqual(JSON.parse(session.allowed_tasks_json),['1','2']);
  assert.equal(work.model,'sonnet');assert.equal(work.effort,'low');
  assert.ok(work.prompt.includes(`pinned analysis commit ${analysisCommit}`));
  assert.ok(work.prompt.includes(`git -C '${f.repo}' show '${analysisCommit}:<path>'`));
  assert.match(work.prompt,/do not read source from working-tree paths or a later HEAD/);
  assert.match(work.prompt,/#123 \(src\/a.js:1\)/);
  assert.ok(!work.prompt.includes('in the current checkout'));
  assert.doesNotMatch(work.prompt,/never run bug-scan|final answer is the submission|never.*create files/);
  assert.match(work.prompt,/RESULT FILE.*taskId.*result.id/);
  assert.match(work.prompt,/"taskId":1,"result":\{"id":1/);
  await workflow('auto-triage',batch,async prompt=>{
    const dir=path.join(f.env.CLAUDE_CONFIG_DIR,'projects/p/s/subagents/workflows/wf_native');
    fs.mkdirSync(dir,{recursive:true});
    assert.match(prompt,/^BUGSCAN_TRIAGE_V1 [a-f0-9]{64}\n/);
    const legacy=prompt.slice(prompt.indexOf('\n')+1);
    const reordered=prompt.replace(/'auto-triage' 'validated-submit' .*?\. Replace/,
      `auto-triage validated-submit ${session.id} --file result.json --owner ${work.owner}. Replace`);
    assert.notEqual(reordered,prompt);
    const {triageMarker,readTriageMarker}=require('../bin/lib/cost-workflow');
    assert.equal(readTriageMarker(prompt),triageMarker(f.repo+path.sep,f.store,session.id,work.owner));
    const other=triageMarker(f.repo,f.store,session.id,'other-owner');
    for (const [name,content,input] of [['original',prompt,101],['reordered',reordered,7],['legacy',legacy,11],['other',other+'\n'+legacy,200],
      ['blocks',[{type:'text',text:reordered}],13],['wrong-blocks',[{type:'text',text:other+'\n'+legacy}],400]]) {
      fs.writeFileSync(path.join(dir,`agent-${name}.jsonl`),[
        {type:'user',message:{content}},
        {type:'assistant',timestamp:new Date().toISOString(),message:{id:'cost',model:'claude-opus-5-5',usage:{input_tokens:input,output_tokens:1}}},
      ].map(JSON.stringify).join('\n')+'\n');
    }
  });
  f.write('src/a.js','// later report #999\nfunction a() { return 4; }\n');const laterCommit=f.commit();
  assert.notEqual(laterCommit,analysisCommit);
  const saved=JSON.parse(f.sql('SELECT work_json FROM native_batches WHERE id=?',batch.batchId)[0].work_json)[0];
  assert.equal(saved.prompt,work.prompt);assert.ok(!saved.prompt.includes(laterCommit));
  const resultFile=path.join(f.dir,'triage-result.json');
  fs.writeFileSync(resultFile,JSON.stringify([1,2].map(id=>({taskId:id,result:{id,verdict:'real',severity:'high',type:'logic',fix_loc:2,issue:null,issue_search:{},note:`Checked src/a.js at ${analysisCommit}.`}}))));
  assert.equal(JSON.parse(f.run(work.submitArgs.map(arg=>arg==='<result-file>'?resultFile:arg))).accepted,true);
  assert.equal(f.sql('SELECT COUNT(*) n FROM submission_receipts WHERE session_id=?',session.id)[0].n,2);
  f.run(['cost','replay','--json']);
  const observed=f.sql("SELECT usage_json FROM cost_observations WHERE operation='triage-1'")[0];
  assert.equal(JSON.parse(observed.usage_json).input,132);
  assert.equal(f.sql('SELECT commit_sha FROM submission_sessions WHERE id=?',session.id)[0].commit_sha,analysisCommit);
  assert.equal(f.sql('SELECT status FROM triage_runs WHERE id=1')[0].status,'done');
});
test('Workflow triage rejects stale batch contract before launching agents',async()=>{
  let calls=0;
  await assert.rejects(workflow('auto-triage',{batchVersion:1,cli:CLI,root:ROOT,runId:1},async()=>{calls++;}),/Refresh preparation/);
  assert.equal(calls,0);
});

for (const storeName of ['acme-private-project', 'abcdef012345']) test(`exports preserve ${storeName} costs and anonymize all identifiers (#23–#27)`, (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(11000) }, storeName);
  const name = 'acme-secret-profile'; f.profile(name); f.profile('other-profile', ['--model', 'sonnet']);
  const first = f.start(name); f.drain(first, [bug]);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-review.jsonl'), [
    { type: 'user', message: { content: `Run: BUGSCAN_HOME=${f.store} node x -C ${f.repo} claim --inline ${first}` } },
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
  fs.writeFileSync(config, JSON.stringify({ public: ['acme/private-project'], minScanKb: 1, stores: { [key]: { repo: 'acme/private-project' } },
    effortStudies: [{ store: key, scans: [second, third] }] }));
  const r = exportData();
  assert.equal(r.status, 0, r.stderr);
  const raw = fs.readFileSync(out, 'utf8'), data = JSON.parse(raw), repo = data.repos[0];
  assert.ok(repo); assert.equal(repo.scans.length, 3); assert.equal(repo.efforts.length, 1);
  for (const secret of ['acme/private-project', key, name, f.git('rev-parse', 'HEAD').slice(0, 12)]) assert.ok(!raw.includes(secret), `export leaked ${secret}`);
  assert.equal(repo.scans.find((s) => s.id === first).usd, 1.2);
  assert.equal(f.sql('SELECT SUM(usd) n FROM spend_files2')[0].n, 1.2);
});

test('failed exports remove staged database snapshots (#28)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start());
  const config = path.join(f.dir, 'site.json'); fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 1 }));
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('bug-scan-site-')));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--home', path.dirname(f.store), '--config', config,
    '--out', path.join(f.dir, 'missing', 'out.json')], { env: f.env, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('bug-scan-site-') && !before.has(n)), []);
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
  f.env.BUGSCAN_CODEX_BIN = runner;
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
  const previous = process.env.BUGSCAN_OPENCODE_BIN; process.env.BUGSCAN_OPENCODE_BIN = script;
  t.after(() => { if (previous === undefined) delete process.env.BUGSCAN_OPENCODE_BIN; else process.env.BUGSCAN_OPENCODE_BIN = previous; });
  const promise = RN.runAgent({ runner: 'opencode', cwd: f.repo, prompt: 'fixture', full: true });
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(pidFile)); const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  RN.killAll('SIGKILL'); assert.equal((await promise).ok, false);
  // A dead child can briefly remain as a zombie until PID 1 reaps it.
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  assert.ok(ps.status !== 0 || /^Z/.test(ps.stdout.trim()), `descendant still alive: ${ps.stdout}`);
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
  const previous = process.env.BUGSCAN_OPENCODE_BIN; process.env.BUGSCAN_OPENCODE_BIN = script;
  t.after(() => { RN.killAll('SIGKILL'); if (previous === undefined) delete process.env.BUGSCAN_OPENCODE_BIN; else process.env.BUGSCAN_OPENCODE_BIN = previous; });
  const result = await RN.runAgent({ runner: 'opencode', cwd: f.repo, prompt: 'fixture', full: true, timeoutMs: 300 });
  assert.equal(result.ok, false); assert.match(result.error, /timed out/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  RN.killAll('SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  assert.ok(ps.status !== 0 || /^Z/.test(ps.stdout.trim()), `descendant still alive: ${ps.stdout}`);
});

test('deepening a shallow clone preserves its store across linked worktrees (#64)', (t) => {
  const f = fixture(t); f.write('src/a.js', '// second commit\n'); f.commit();
  const shallow = path.join(f.dir, 'shallow'), checkout = path.join(f.dir, 'worktree');
  let r = spawnSync('git', ['clone', '-q', '--depth', '1', `file://${f.repo}`, shallow], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const env = { BUGSCAN_HOME: '', XDG_CACHE_HOME: path.join(f.dir, 'cache') };
  f.run(['-C', shallow, 'profile', 'register', 'saved', '--prompt', 'default', '--model', 'opus', '--no-plan'], undefined, env);
  r = spawnSync('git', ['-C', shallow, 'fetch', '-q', '--unshallow'], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr);
  assert.match(f.run(['-C', shallow, 'profile', 'list'], undefined, env), /saved@1/);
  r = spawnSync('git', ['-C', shallow, 'worktree', 'add', '-q', '--detach', checkout], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr);
  assert.match(f.run(['-C', checkout, 'profile', 'list'], undefined, env), /saved@1/);
});

test('partially initialized stores recreate missing tables (#65)', (t) => {
  const f = fixture(t); f.profile(); f.exec('DROP TABLE filings');
  f.run(['profile', 'list']);
  assert.ok(f.sql("SELECT name FROM sqlite_master WHERE name='filings'").length);
});

test('old Git reads historical attributes from a private index (#66)', (t) => {
  const f = fixture(t); const commit = f.git('rev-parse', 'HEAD');
  f.write('.gitattributes', 'src/a.js linguist-generated=true\n'); f.commit();
  const bin = path.join(f.dir, 'bin'); fs.mkdirSync(bin);
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}\nconst a=process.argv.slice(2);
    if(a.some(x=>x.startsWith('--source=')))process.exit(129);
    const r=require('node:child_process').spawnSync(${JSON.stringify(realGit)},a,{stdio:'inherit'});process.exit(r.status ?? 1);`, { mode: 0o755 });
  f.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  f.profile(); const scan = f.start('p', ['--commit', commit]);
  assert.equal(f.sql("SELECT state FROM files WHERE scan_id=? AND path='src/a.js'", scan)[0].state, 'pending');
  assert.equal(f.git('status', '--porcelain'), '');
});

test('a reused plan cannot include files outside explicit profile scope (#67)', (t) => {
  const f = fixture(t, { 'src/a.js': '// production\n', 'test/a.js': '// tests\n' });
  f.profile('wide'); const first = f.start('wide');
  f.run(['apply-plan', first], { include: [{ glob: 'test/', reason: 'review tests' }] }); f.drain(first);
  for (const [name, scope] of [['only', ['--only', 'src/']], ['exclude', ['--exclude', 'test/']]]) {
    f.profile(name, scope); const scan = f.start(name);
    assert.equal(f.sql("SELECT state FROM files WHERE scan_id=? AND path='test/a.js'", scan)[0].state, 'excluded');
    assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND items_json LIKE '%test/a.js%'", scan)[0].n, 0);
    f.drain(scan);
  }
});

test('stop and continue preserve completed slices of an exact replay (#68)', (t) => {
  const f = fixture(t); f.profile(); const first = f.start(); f.drain(first);
  const d = f.db(), c = d.prepare('SELECT * FROM chunks WHERE scan_id=?').get(first), item = JSON.parse(c.items_json)[0];
  d.prepare('UPDATE files SET slices_json=? WHERE scan_id=?').run(JSON.stringify([{ start: 1, end: 1 }, { start: 2, end: 2 }]), first);
  d.prepare('UPDATE chunks SET items_json=? WHERE id=?').run(JSON.stringify([{ ...item, slice: 0 }]), c.id);
  d.prepare("INSERT INTO chunks(scan_id,ord,unit,items_json,bytes,state) VALUES(?,1,?,?,1,'done')").run(first, c.unit, JSON.stringify([{ ...item, slice: 1 }])); d.close();
  const scan = Number(f.run(['repeat', first]).match(/^scan (\d+)/m)[1]);
  const chunk = Number(f.run(['claim', scan]).match(/^CHUNK (\d+)/m)[1]);
  f.run(['submit', scan, chunk, '--file', item.path, '--slice', 0], []);
  f.run(['stop', '--scan', scan]); f.run(['continue', '--scan', scan]); f.drain(scan);
  assert.equal(f.sql('SELECT state FROM files WHERE scan_id=?', scan)[0].state, 'reviewed');
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'done');
});

test('identical statements at different locations retain separate findings (#69)', (t) => {
  const f = fixture(t, { 'src/a.js': 'function read1(p) {\nreturn p.value;\n}\nfunction read2(p) {\nreturn p.value;\n}\n' });
  f.profile(); const scan = f.start();
  f.drain(scan, [{ ...bug, line: 2, title: 'Null pointer dereference in read1' }, { ...bug, line: 5, title: 'Null pointer dereference in read2' }]);
  assert.deepEqual(f.sql('SELECT line FROM findings ORDER BY line').map((r) => r.line), [2, 5]);
  assert.equal(f.sql('SELECT COUNT(*) n FROM seen WHERE scan_id=?', scan)[0].n, 2);
  f.write('src/a.js', '// line drift\n' + fs.readFileSync(path.join(f.repo, 'src/a.js'), 'utf8')); f.commit();
  f.drain(f.start(), [{ ...bug, line: 3, title: 'Null pointer dereference in read1' }, { ...bug, line: 6, title: 'Null pointer dereference in read2' }]);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 2);
});

test('rejected init picks leave every saved default unchanged (#70)', (t) => {
  const f = fixture(t); f.run(['init', 'pick', 'opus', '--force']);
  const before = f.sql('SELECT * FROM config ORDER BY key'), profiles = f.sql('SELECT * FROM review_profiles');
  for (const flags of [['--prompt', 'missing'], ['--name', 'not a profile name']]) {
    const r = f.cmd(['init', 'pick', 'sonnet', '--force', ...flags]); assert.notEqual(r.status, 0);
    assert.deepEqual(f.sql('SELECT * FROM config ORDER BY key'), before);
    assert.deepEqual(f.sql('SELECT * FROM review_profiles'), profiles);
  }
});

test('linking nonexistent findings cannot create orphan filings (#71)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  const r = f.cmd(['link', '1,2', 'gh:acme/toy', 123]);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /no finding 2/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM filings')[0].n, 0);
});

test('issue permalinks encode each component of unusual filenames (#72)', (t) => {
  const f = fixture(t, { 'src/a#b? c%.js': '// bug\n' }); f.profile(); f.drain(f.start(), [bug]);
  const dir = path.join(f.dir, 'render');
  f.run(['render', '--target', 'gh:acme/toy', '--triage', 'any', '--allow-unsearched', '--out', dir]);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.match(fs.readFileSync(m.drafts[0].body_file, 'utf8'), /src\/a%23b%3F%20c%25\.js#L1/);
});

test('overlapping saved drafts and reported duplicate siblings cannot be filed twice (#73)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug, { ...bug, category: 'leak', title: 'unrelated resource leak' }]);
  const first = path.join(f.dir, 'separate'), grouped = path.join(f.dir, 'grouped');
  const render = (dir, grouping) => f.run(['render', '--target', 'gh:acme/toy', '--triage', 'any', '--allow-unsearched', '--group-by', grouping, '--out', dir]);
  render(first, 'finding'); render(grouped, 'file');
  const log = path.join(f.dir, 'created');
  fakeGh(f, `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)},${JSON.stringify('created\n')});console.log('https://github.com/acme/toy/issues/'+fs.readFileSync(${JSON.stringify(log)},'utf8').trim().split(${JSON.stringify('\n')}).length);`);
  f.run(['file-gh', '--render', first]); f.run(['file-gh', '--render', grouped]);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
  f.exec('DELETE FROM filings'); render(first, 'finding');
  f.run(['dupes', 'merge', 1, 2]); f.run(['link', 1, 'gh:acme/toy', 99]);
  f.run(['file-gh', '--render', first]);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
});

test('slow triage claims remain exclusive and released owners cannot submit (#74)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]); f.run(['auto-triage', 'start', '--runner', 'claude']);
  const claimed = f.run(['auto-triage', 'claim', 1, '--owner', 'slow']); assert.match(claimed, /submit 1 1 --owner/);
  f.exec("UPDATE triage_groups SET claimed_at='2000-01-01T00:00:00.000Z'");
  assert.equal(f.run(['auto-triage', 'claim', 1, '--owner', 'other']).trim(), 'NONE');
  f.run(['auto-triage', 'release', 1, '--owner', 'slow']); f.run(['auto-triage', 'claim', 1, '--owner', 'replacement']);
  const result = [{ id: 1, verdict: 'real', severity: 'medium', type: 'logic', fix_loc: 1, issue: null, note: 'checked' }];
  const late = f.cmd(['auto-triage', 'submit', 1, 1, '--owner', 'slow'], result);
  assert.notEqual(late.status, 0); assert.match(late.stderr, /no longer owned/);
  f.run(['auto-triage', 'release', 1, '--owner', 'slow']);
  assert.equal(f.sql('SELECT owner FROM triage_groups')[0].owner, 'replacement');
  f.run(['auto-triage', 'submit', 1, 1, '--owner', 'replacement'], result);
});

function exportFixture(f, extra = {}) {
  const config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'data.json');
  fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 0.001, ...extra }));
  const argv = [path.join(ROOT, 'bin/site-export.js'), '--home', path.dirname(f.store), '--config', config, '--out', out];
  return { argv, out, run() {
    const r = spawnSync(process.execPath, argv, { cwd: f.repo, env: f.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  } };
}

test('exports add Workflow spend across checkouts and count shared runner spend once (#58)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.drain(scan, [bug]);
  const other = path.join(f.dir, 'other'); f.git('worktree', 'add', '-q', '--detach', other);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  for (const [repo, tokens] of [[f.repo, 150000], [other, 250000]]) fs.writeFileSync(path.join(dir, `agent-${tokens}.jsonl`), [
    { type: 'user', message: { content: `Run: BUGSCAN_HOME=${f.store} node x -C ${repo} claim --inline ${scan}` } },
    { type: 'assistant', message: { id: `cost-${tokens}`, model: 'claude-opus-5-5', usage: { output_tokens: tokens } } },
  ].map(JSON.stringify).join('\n') + '\n');
  f.exec(`INSERT INTO agent_runs(scan_id,kind,runner,started,usd) VALUES(${scan},'review','codex','2026-01-01',2)`);
  f.run(['scans', '--json']); f.run(['-C', other, 'scans', '--json']);
  const data = exportFixture(f).run();
  assert.equal(data.repos[0].scans[0].usd, 10);
});

test('exports respect independent confirmation in totals and price metrics (#59)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start();
  f.drain(scan, [bug, { ...bug, category: 'leak', title: 'resource leak' }, { ...bug, category: 'integer', title: 'integer overflow' }]);
  f.run(['confirm', 1, '--set', 'confirmed']); f.run(['triage', 2, '--set', 'false_positive', '--note', 'guarded']);
  f.run(['triage', 3, '--set', 'fixed']);
  f.exec(`INSERT INTO agent_runs(scan_id,kind,runner,started,usd) VALUES(${scan},'review','codex','2026-01-01',4)`);
  const row = exportFixture(f).run().repos[0].scans[0];
  assert.equal(row.confirmed, 2); assert.equal(row.falsePositive, 1); assert.equal(row.untriaged, 0);
  assert.equal(row.precision, 0.67); assert.equal(row.usdPerConfirmed, 2);
  assert.equal(Object.values(row.confirmedSeverity).reduce((a, b) => a + b, 0), row.confirmed);
});

for (const signal of ['SIGINT', 'SIGTERM']) test(`interrupted exports remove their private snapshots on ${signal} (#60)`, async (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start());
  const ex = exportFixture(f), scratch = path.join(f.dir, 'tmp'), ready = path.join(f.dir, 'staged'); fs.mkdirSync(scratch);
  const preload = path.join(f.dir, 'pause-export.cjs');
  fs.writeFileSync(preload, `const cp=require('node:child_process'),fs=require('node:fs'),spawn=cp.spawnSync;
    cp.spawnSync=function(cmd,argv,opts){
      if(argv && argv.includes('scans')){fs.writeFileSync(${JSON.stringify(ready)},'ready');spawn(process.execPath,['-e','setTimeout(()=>{},300)']);}
      return spawn.call(this,cmd,argv,opts);
    };`);
  const child = spawn(process.execPath, ex.argv, { cwd: f.repo, env: { ...f.env, TMPDIR: scratch, NODE_OPTIONS: `--require=${preload}` }, stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const done = new Promise((resolve) => child.on('close', (code, sig) => resolve({ code, sig })));
  for (let n = 0; n < 100 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(ready)); assert.ok(fs.readdirSync(scratch).some((n) => n.startsWith('bug-scan-site-')));
  child.kill(signal); const result = await done;
  assert.equal(result.sig, null); assert.equal(result.code, signal === 'SIGINT' ? 130 : 143);
  assert.deepEqual(fs.readdirSync(scratch).filter((n) => n.startsWith('bug-scan-site-')), []);
});

async function renderStudy(rows, ids = ['tip', 'effort-body'], extra = {}) {
  let count = 0;
  class Element {
    constructor() { assert.ok(++count < 10000, 'rendering created too many nodes'); this.children = []; this.style = {}; }
    appendChild(child) { this.children.push(child); return child; }
    setAttribute(name, value) { assert.ok(!/NaN|Infinity/.test(String(value)), `invalid ${name}: ${value}`); }
    addEventListener() {}
  }
  const elements = Object.fromEntries(ids.map((id) => [id, new Element()]));
  for (const [id, value] of Object.entries({ 'pick-lang': 'any', 'pick-goal': 'value', ...extra.values })) if (elements[id]) elements[id].value = value;
  const study = { rows, basisKb: 100, basisFiles: 1, issues: 2, confirmedIssues: 2 };
  const repo = { name: 'test', lang: 'js', scans: [], compares: [], inits: [], curves: [], triage: [], efforts: [study], ...extra.repo };
  const document = { getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
    createElement: () => new Element(), createElementNS: () => new Element() };
  await vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'docs/app.js'), 'utf8'), {
    document, fetch: async () => ({ json: async () => ({ generated: 'fixture', repos: extra.repos || [repo] }) }), addEventListener() {}, window: { addEventListener() {} },
  });
  return elements;
}
const studyRow = { id: 1, model: 'codex:gpt-6.1-sol', effort: 'low', usdPer100Kb: 1, confirmedRecall: 0.5,
  findings: 2, confirmed: 2, falsePositive: 0, precision: 1, usd: 1, unique: 2, agents: 1 };

test('completed scans reactivate when a plan includes more files (#84)', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a = 1;\n', 'test/a.js': 'const test = 1;\n' });
  f.profile(); const scan = f.start(); f.drain(scan);
  f.run(['apply-plan', scan], { include: [{ glob: 'test/', reason: 'requested' }] });
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'active');
  f.drain(scan);
  assert.equal(f.sql("SELECT state FROM files WHERE scan_id=? AND path='test/a.js'", scan)[0].state, 'reviewed');
});

test('batch submission preserves literal #digits filename suffixes (#85)', (t) => {
  const f = fixture(t, { 'scripts/tool#1': '#!/bin/sh\necho fixture\n' });
  fs.chmodSync(path.join(f.repo, 'scripts/tool#1'), 0o755); f.commit(); f.profile(); const scan = f.start();
  const chunk = Number(f.run(['claim', scan]).match(/^CHUNK (\d+)/)[1]);
  f.run(['submit', scan, chunk], { './scripts/tool#1': [] });
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'done');
});

test('invalid init model lists preserve running benchmarks (#86)', (t) => {
  const f = fixture(t); f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  const before = f.sql('SELECT * FROM calibrations');
  const r = f.cmd(['init', 'start', '--models', ',']);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /nonempty/);
  assert.deepEqual(f.sql('SELECT * FROM calibrations'), before);
});

test('calibration rejects invalid sizes before changing state (#87)', (t) => {
  const f = fixture(t); f.profile();
  for (const [flag, value] of [['medium', '-1'], ['medium', '0'], ['medium', 'NaN'], ['medium', 'Infinity'], ['sample-kb', '-1'], ['sample-kb', '0']]) {
    const r = f.cmd(['calibrate', 'start', '--model', 'opus', `--${flag}=${value}`]);
    assert.notEqual(r.status, 0); assert.match(r.stderr, new RegExp(`--${flag}`));
  }
  assert.equal(f.sql('SELECT COUNT(*) n FROM calibrations')[0].n, 0);
  assert.equal(f.sql("SELECT COUNT(*) n FROM config WHERE key LIKE 'chunk_kb:%'")[0].n, 0);
});

test('scan model filters apply before the requested limit (#88)', (t) => {
  const f = fixture(t); f.profile(); const first = f.start(); f.drain(first);
  f.run(['profile', 'register', 'q', '--prompt', 'default', '--model', 'sonnet', '--chunk-kb', '8', '--no-plan']);
  f.drain(f.start('q'));
  const rows = JSON.parse(f.run(['scans', '--model', 'opus', '--limit', '1', '--json']));
  assert.deepEqual(rows.map((r) => r.id), [first]);
});

for (const planned of [false, true]) test(`scan removal preserves leaders until followers have their plans (planned=${planned}) (#89)`, (t) => {
  const f = fixture(t);
  for (const name of ['a', 'b']) f.run(['profile', 'register', name, '--prompt', 'default', '--model', 'opus', '--chunk-kb', '8']);
  f.run(['start', '--profile', 'a,b']); f.run(['stop', '--scan', 1]);
  const r = f.cmd(['scans', 'rm', 1]); assert.notEqual(r.status, 0); assert.match(r.stderr, /pending plan/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n, 2);
  if (planned) f.run(['apply-plan', 1], {});
  else { f.run(['claim', 2, '--owner', 'follower']); f.run(['release', 2, '--owner', 'follower']); }
  f.run(['scans', 'rm', 1]); f.drain(2);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=2')[0].status, 'done');
});

for (const outcome of ['carried', 'gone', 'refound']) test(`incremental comparisons preserve inherited findings (${outcome}) (#90)`, (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  f.write('README.md', 'second commit\n'); f.commit(); const second = f.start();
  assert.equal(f.sql('SELECT COUNT(*) n FROM seen WHERE scan_id=?', second)[0].n, 0);
  f.write(outcome === 'carried' ? 'README.md' : 'src/a.js', outcome === 'carried' ? 'third commit\n' : 'function a() { return 2; }\n'); f.commit();
  const third = f.start(); f.drain(third, outcome === 'refound' ? [bug] : []);
  const result = JSON.parse(f.run(['compare', second, third, '--json']))[0];
  assert.equal(result[outcome].length, 1); assert.equal(result.new.length, 0);
  assert.deepEqual(result[outcome][0].findings, [1]);
});

test('nonexistent duplicate members cannot mutate existing groups (#91)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug, { ...bug, category: 'leak', title: 'resource leak' }]);
  f.run(['dupes', 'merge', 1, 2]); const before = f.sql('SELECT * FROM dupe_groups ORDER BY finding_id');
  const r = f.cmd(['dupes', 'merge', 2, 999]); assert.notEqual(r.status, 0); assert.match(r.stderr, /no finding #999/);
  assert.deepEqual(f.sql('SELECT * FROM dupe_groups ORDER BY finding_id'), before);
});

test('concurrent filing commands create one issue and keep the store available (#92)', async (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  f.run(['render', '--target', 'gh:acme/toy', '--triage', 'any', '--allow-unsearched']);
  const log = path.join(f.dir, 'created');
  fakeGh(f, `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)},'created\\n');
    const {DatabaseSync}=require('node:sqlite'),d=new DatabaseSync(${JSON.stringify(path.join(f.store, 'codescan.db'))});
    d.prepare("INSERT OR REPLACE INTO config VALUES('during_filing','available')").run();d.close();
    setTimeout(()=>console.log('https://github.com/acme/toy/issues/1'),300);`);
  const first = asyncCommand(f, ['file-gh']);
  for (let n = 0; n < 100 && !fs.existsSync(log); n++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fs.existsSync(log));
  const second = await asyncCommand(f, ['file-gh']).done;
  assert.notEqual(second.code, 0); assert.match(second.err, /filing already has a runner/);
  const result = await first.done; assert.equal(result.code, 0, result.err);
  f.run(['file-gh']);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
  assert.equal(f.sql('SELECT COUNT(*) n FROM filings')[0].n, 1);
  assert.equal(f.sql("SELECT value FROM config WHERE key='during_filing'")[0].value, 'available');
  assert.equal(f.sql("SELECT COUNT(*) n FROM config WHERE key='filing_runner'")[0].n, 0);
});

test('read-only exports never infer source visibility from a public issue target (#77)', (t) => {
  const f = fixture(t); f.profile('secret-profile'); f.drain(f.start('secret-profile'), [bug]);
  f.exec("INSERT OR REPLACE INTO config VALUES('target','gh:acme/public-project')");
  const data = exportFixture(f, { public: ['acme/public-project'] }).run();
  assert.equal(data.repos[0].name, 'Project A');
  assert.equal('public' in data.repos[0], false);
  assert.equal('url' in data.repos[0], false);
  assert.ok(!JSON.stringify(data).includes('secret-profile'));
  assert.ok(!JSON.stringify(data).includes('acme-private-project'));
});

test('custom-store exports discover uncached Workflow spend (#78)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start(); f.drain(scan, [bug]);
  const dir = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects/p/s/subagents/workflows/wf_x'); fs.mkdirSync(dir, { recursive: true });
  const transcript = (name, tokens) => fs.writeFileSync(path.join(dir, `agent-${name}.jsonl`), [
    { type: 'user', message: { content: `Run: BUGSCAN_HOME=${f.store} node x -C ${f.repo} claim --inline ${scan}` } },
    { type: 'assistant', message: { id: name, model: 'claude-opus-5-5', usage: { output_tokens: tokens } } },
  ].map(JSON.stringify).join('\n') + '\n');
  transcript('cached', 150000); f.run(['scans', '--json']); transcript('uncached', 250000);
  assert.equal(exportFixture(f).run().repos[0].scans[0].usd, 8);
  assert.equal(f.sql('SELECT COUNT(*) n FROM spend_files2')[0].n, 1);
});

test('comparisons and effort exports count manually fixed and wontfix findings (#79)', (t) => {
  const f = fixture(t); f.profile('a'); f.profile('b');
  const first = f.start('a'), second = f.start('b');
  const findings = [bug, { ...bug, category: 'leak', title: 'resource leak' }];
  f.drain(first, findings); f.drain(second, findings);
  f.run(['triage', 1, '--set', 'fixed']); f.run(['triage', 2, '--set', 'wontfix', '--note', 'accepted']);
  const comparison = JSON.parse(f.run(['compare', first, second, '--json']));
  assert.ok(comparison.clusters.every((c) => c.confirmed));
  assert.ok(comparison.scans.every((s) => s.confirmed === 2));
  const data = exportFixture(f, { effortStudies: [{ store: path.basename(f.store), scans: [first, second] }] }).run();
  const study = data.repos[0].efforts[0];
  assert.equal(study.confirmedIssues, 2);
  assert.ok(study.rows.every((r) => r.confirmed === 2 && r.confirmedRecall === 1 && r.untriaged === 0));
});

test('mixed-repository triage exports split verdicts and group spend (#80)', (t) => {
  const f = fixture(t); f.profile('a'); f.profile('b', ['--model', 'sonnet']);
  const first = f.start('a'), second = f.start('b');
  f.drain(first, [bug]); f.drain(second, [{ ...bug, category: 'leak', title: 'resource leak' }]);
  f.run(['auto-triage', 'start', '--runner', 'claude']); f.run(['auto-triage', 'claim', 1]);
  f.run(['auto-triage', 'submit', 1, 1], [
    { id: 1, verdict: 'real', severity: 'medium', type: 'logic', fix_loc: 1, issue: null, note: 'checked' },
    { id: 2, verdict: 'false_positive', severity: 'high', type: 'leak', fix_loc: 0, issue: null, note: 'guarded' },
  ]);
  f.exec("INSERT INTO agent_runs(triage_run_id,kind,runner,unit,started,usd) VALUES(1,'triage','claude','1','2026-01-01',4)");
  const data = exportFixture(f, { public: ['acme/a', 'acme/b'], stores: { [path.basename(f.store)]: { scans: { [first]: 'acme/a', [second]: 'acme/b' } } } }).run();
  for (const repo of data.repos) {
    const row = repo.triage[0]; assert.equal(row.findings, 1); assert.equal(row.usd, 2); assert.equal(row.usdPerFinding, 2);
    assert.deepEqual(row.verdicts, repo.scans.some((s) => s.model === 'claude-opus-5-5') ? { real: 1 } : { false_positive: 1 });
    assert.equal(row.severityChanged, repo.scans.some((s) => s.model === 'claude-opus-5-5') ? 1 : 0);
  }
  assert.equal(data.repos.length, 2);
});

test('provider tables recognize additional OpenAI models (#81)', async () => {
  const models = ['codex:gpt-6.2-sol', 'opencode:openai/gpt-6.2-sol', 'gpt-6.2-sol', 'claude-opus-5-5', 'gemini:gemini-model'];
  const scans = models.map((model, id) => ({ ...studyRow, model, id, kb: 1, triaged: 2 }));
  const elements = await renderStudy([], ['tip', 'prov-sum', 'prov-table'], { repo: { scans, efforts: [] } });
  const html = elements['prov-sum'].innerHTML;
  assert.equal((html.match(/<b>OpenAI<\/b>/g) || []).length, 1); // all spellings share one model family
  assert.match(html, /gpt-6\.2-sol/); assert.match(html, /<b>Anthropic<\/b>/); assert.match(html, /<b>Other<\/b>/);
});

test('goal cards show unavailable metrics when effort studies are missing (#82)', async () => {
  for (const goal of ['value', 'cheap', 'quick']) {
    const elements = await renderStudy([], ['tip', 'pick-lang', 'pick-goal', 'pick-claude', 'pick-out'], { repo: { efforts: [] }, values: { 'pick-goal': goal } });
    const html = elements['pick-out'].innerHTML;
    assert.ok(html.includes('recall')); assert.doesNotMatch(html, /undefined|NaN/);
  }
});

test('initial cancellation does not adopt an unrelated reused child PID (#83)', () => {
  const source = fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8');
  for (const exitCode of [null, 0]) for (const psOk of [true, false]) {
    let triedPs = false;
    const signals = [], child = { pid: process.pid, exitCode, signalCode: null, birthIdentity: 'stale' };
    vm.runInNewContext(source + '\nkillTree(child, "SIGTERM");', {
      child, module: { exports: {} }, require: (name) => name === 'child_process' ? {
        spawnSync: () => { triedPs = true; return { status: psOk ? 0 : 1, stdout: `${process.pid} 1 ${process.pid} fixture` }; },
      } : name === 'fs' ? { ...fs, readdirSync: () => [] } : runnerRequire(name),
      process: { platform: 'linux', env: {}, once() {}, kill: (...args) => signals.push(args) },
    });
    assert.ok(triedPs);
    assert.deepEqual(signals, []);
  }
});

test('stopped init rounds count toward the replacement limit', t=>{
  const f=fixture(t);
  f.run(['init','start','--models','opus','--efforts','low','--sizes','8']);
  for(let n=0;n<2;n++){
    f.exec("UPDATE scans SET status='stopped' WHERE status='active'");
    assert.match(f.run(['init','next',1]),n===0 ? /^NEXT /m : /^DONE/m);
  }
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n,2);
  assert.equal(f.sql('SELECT status FROM calibrations')[0].status,'failed');
});

test('simultaneous standalone calibration decisions create only one next round',async t=>{
  const f=fixture(t,{'src/a.js':'// fixture\n'.repeat(6000)});
  f.run(['calibrate','start','--model','opus','--medium','8']);
  f.drain(1);
  const next=()=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[CLI,'calibrate','next','1'],{cwd:f.repo,env:f.env});
    let err='';child.stderr.on('data',data=>{err+=data;});
    child.on('error',reject);
    child.on('exit',code=>code===0 ? resolve() : reject(Error(err)));
  });
  await Promise.all([next(),next()]);
  assert.equal(f.sql("SELECT COUNT(*) n FROM scans WHERE status='active'")[0].n,1);
  assert.equal(f.sql('SELECT COUNT(*) n FROM scans')[0].n,2);
});

test('standalone calibration preserves live claims across decision calls (#93)', (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(6000) });
  f.run(['calibrate', 'start', '--model', 'opus', '--medium', '8']);
  const scan = f.sql('SELECT id FROM scans')[0].id;
  const chunk = Number(f.run(['claim', scan]).match(/^CHUNK (\d+)/)[1]);
  for (let n = 0; n < 2; n++) assert.match(f.run(['calibrate', 'next', 1]), /^WAIT/);
  assert.equal(f.sql('SELECT state FROM chunks WHERE id=?', chunk)[0].state, 'claimed');
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'active');
  f.drain(scan); assert.doesNotThrow(() => f.run(['calibrate', 'next', 1]));
});

for (const recover of [false, true]) test(`standalone calibration owns its runner and recovers dead claims (recover=${recover}) (#93)`, async (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(6000) });
  t.after(installRunner(f, 'codex', `process.argv.splice(2,0,'codex');require(${JSON.stringify(path.join(ROOT, 'test/fake-runners/fake-agent.js'))});`));
  f.env.FAKE_SLEEP_MS = '300';
  f.run(['calibrate', 'start', '--model', 'codex:m1', '--medium', '8', '--threshold-usd', 'off']);
  if (recover) {
    f.run(['claim', 1]); f.exec("INSERT OR REPLACE INTO config VALUES('calibration_runner:1','pid:2147483647')");
  }
  const running = asyncCommand(f, ['calibrate', 'run', 1, '--concurrency', '1']);
  t.after(() => { try { running.child.kill('SIGTERM'); } catch {} });
  const owned = () => f.sql("SELECT value FROM config WHERE key='calibration_runner:1'")[0]?.value.startsWith(`pid:${running.child.pid}:`);
  for (let n = 0; n < 200 && !(owned() && f.sql("SELECT 1 FROM chunks WHERE state='claimed'").length); n++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(owned());
  assert.ok(f.sql("SELECT 1 FROM chunks WHERE state='claimed'").length);
  const second = f.cmd(['calibrate', 'run', 1]); assert.notEqual(second.status, 0); assert.match(second.stderr, /already has a runner/);
  const result = await running.done; assert.equal(result.code, 0, result.err);
  assert.equal(f.sql('SELECT status FROM calibrations')[0].status, 'done');
  assert.equal(f.sql("SELECT COUNT(*) n FROM config WHERE key='calibration_runner:1'")[0].n, 0);
});

test('detached calibration passes its reservation to its own runner (#93)', async (t) => {
  const f = fixture(t, { 'src/a.js': '// fixture\n'.repeat(6000) });
  t.after(installRunner(f, 'codex', `process.argv.splice(2,0,'codex');require(${JSON.stringify(path.join(ROOT, 'test/fake-runners/fake-agent.js'))});`));
  f.run(['calibrate', 'start', '--model', 'codex:m1', '--medium', '8', '--threshold-usd', 'off']);
  const pid = Number(f.run(['calibrate', 'run', 1, '--detach']).match(/pid (\d+)/)[1]), identity = RN.processIdentity(pid);
  t.after(() => { if (identity && RN.processIdentity(pid) === identity) { try { process.kill(pid, 'SIGTERM'); } catch {} } });
  const finished = () => f.sql('SELECT status FROM calibrations')[0].status === 'done' && !f.sql("SELECT 1 FROM config WHERE key='calibration_runner:1'").length;
  for (let n = 0; n < 200 && !finished(); n++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(finished());
});

test('zero-price and unpriced study rows leave the log chart finite and keep tables (#55)', async () => {
  const elements = await renderStudy([{ ...studyRow, usdPer100Kb: 0 }, { ...studyRow, id: 2, usdPer100Kb: null }]);
  assert.ok(elements['effort-body'].children.length);
});

test('study evidence renders with any available model families (#56)', async () => {
  for (const models of [['codex:gpt-6.1-sol'], ['claude-opus-5-5', 'claude-sonnet-5-5']]) {
    const elements = await renderStudy(models.map((model, id) => ({ ...studyRow, model, id })), ['tip', 'lang-table']);
    assert.match(elements['lang-table'].innerHTML, /JavaScript/);
  }
});

test('study points with default effort render with an explicit label (#57)', async () => {
  const elements = await renderStudy([{ ...studyRow, effort: null }]);
  const texts = [];
  const walk = (el) => { if (el.textContent) texts.push(el.textContent); for (const child of el.children) walk(child); };
  walk(elements['effort-body']); assert.ok(texts.includes('default'));
});

function installRunner(f, name, script) {
  const bin = path.join(f.dir, `fake-${name}`); fs.writeFileSync(bin, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const key = `BUGSCAN_${name.toUpperCase()}_BIN`, previous = process.env[key]; process.env[key] = bin; f.env[key] = bin;
  return () => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; };
}

// A detached fixture records its own identity before signalling readiness. A PID read
// after supervisor shutdown may already have been reused by an unrelated process.
function detachedFixture(pidFile) {
  return `const fs=require('node:fs'),RN=require(${JSON.stringify(path.join(ROOT,'bin/lib/runners'))});
    const file=${JSON.stringify(pidFile)};
    fs.writeFileSync(file+'.tmp',JSON.stringify({pid:process.pid,identity:RN.processIdentity(process.pid)}));
    fs.renameSync(file+'.tmp',file);
    setTimeout(()=>{},15000); console.log('ready');`;
}

function fixtureAlive({pid, identity}) {
  if (!identity || !(pid > 0) || RN.processIdentity(pid) !== identity) return false;
  if (process.platform === 'linux') return true; // processIdentity already excludes zombies.
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {encoding:'utf8',timeout:1000});
  return !/^Z/.test((ps.stdout || '').trim());
}

async function assertFixtureExited(pidFile,delay=require('node:timers/promises').setTimeout) {
  const child = JSON.parse(fs.readFileSync(pidFile,'utf8'));
  assert.ok(child.pid > 0 && child.identity);
  // Pipe closure can precede process exit. Wait only for the observed child.
  for (let i=0; i<50 && fixtureAlive(child); i++) await delay(20);
  assert.ok(!fixtureAlive(child),'fixture still alive');
}

function stopFixture(pidFile) {
  if (!fs.existsSync(pidFile)) return;
  const child = JSON.parse(fs.readFileSync(pidFile,'utf8'));
  if (fixtureAlive(child) && RN.processIdentity(child.pid)===child.identity) {
    try { process.kill(child.pid,'SIGKILL'); } catch {}
  }
}

test('synchronous supervisor exit kills a detached agent', async (t) => {
  const f=fixture(t), pidFile=path.join(f.dir,'agent.pid');
  t.after(installRunner(f,'opencode',detachedFixture(pidFile)));
  try {
    const r=spawnSync(process.execPath,['-e',`
      const RN=require(${JSON.stringify(path.join(ROOT,'bin/lib/runners'))});
      RN.runAgent({runner:'opencode',cwd:process.cwd(),prompt:'fixture',full:true,onOutput:()=>process.exit(0),timeoutMs:4000});`],
      {env:f.env,cwd:f.repo,timeout:6000,encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    await assertFixtureExited(pidFile);
  } finally { stopFixture(pidFile); }
});

for (const [detached,noPs] of [[false,false],[true,false],...(process.platform==='linux'?[[true,true]]:[])])
test(`timeout closes orphaned output pipes after the agent leader exits (detached=${detached}, noPs=${noPs}) (#61)`, async (t) => {
  const f = fixture(t), pidFile = path.join(f.dir, 'child.pid');
  t.after(installRunner(f, 'opencode', `const {spawn}=require('node:child_process');
    spawn(process.execPath,['-e',${JSON.stringify(detachedFixture(pidFile))}],{detached:${detached},stdio:['ignore',1,2]});
    process.exit(0);`));
  const oldPath=process.env.PATH;
  const delay = require('node:timers/promises').setTimeout;
  let leader;
  t.mock.timers.enable({apis:['setTimeout']});
  try {
    if(noPs) {
      fs.writeFileSync(path.join(f.dir,'ps'),'#!/bin/sh\nexit 1\n',{mode:0o755});
      process.env.PATH=f.dir+path.delimiter+oldPath;
    }
    const promise = RN.runAgent({runner:'opencode',cwd:f.repo,prompt:'fixture',full:true,timeoutMs:500,
      onSpawn:pid=>{leader=pid;}});
    // Advance the runner deadline only once the orphan has published its identity
    // and the leader has exited. Real time bounds both setup and pipe cleanup.
    const deadline=Date.now()+6000;
    while (!fs.existsSync(pidFile) || !leader || RN.processIdentity(leader)) {
      assert.ok(Date.now()<deadline,'orphan setup timed out');
      await delay(20);
    }
    t.mock.timers.tick(500);
    const result = await Promise.race([promise,delay(3000,null,{ref:false})]);
    assert.ok(result, 'timeout never resolved after its process exited'); assert.match(result.error, /timed out/);
    await assertFixtureExited(pidFile,delay);
  } finally {
    process.env.PATH=oldPath;
    try { RN.killAll('SIGKILL'); } finally { t.mock.timers.reset(); stopFixture(pidFile); }
  }
});

for (const suppliedDir of [false, true]) test(`long prompt files stay private and synchronous exit cleans them (suppliedDir=${suppliedDir}) (#62, #63)`, async (t) => {
  const f = fixture(t), ready = path.join(f.dir, 'ready'), tmp = path.join(f.dir, 'prompts'); fs.mkdirSync(tmp);
  const runner = path.join(f.dir, 'prompt-runner.cjs');
  fs.writeFileSync(runner, `const {runAgent,killAll}=require(${JSON.stringify(path.join(ROOT, 'bin/lib/runners'))});
    process.on('SIGTERM',()=>{killAll('SIGKILL');process.exit(143)});
    runAgent({runner:'opencode',cwd:${JSON.stringify(f.repo)},prompt:'private source '.repeat(9000),full:true${suppliedDir ? `,tmpDir:${JSON.stringify(tmp)}` : ''}});`);
  installRunner(f, 'opencode', `const fs=require('node:fs');
    const prompt=process.argv.at(-1),file=prompt.match(/^Read the file (.+) completely/)[1];
    fs.writeFileSync(${JSON.stringify(ready)},file);setInterval(()=>{},1000);`)();
  const child = spawn(process.execPath, [runner], { env: f.env, stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const done = new Promise((resolve) => child.on('close', resolve));
  for (let n = 0; n < 100 && !fs.existsSync(ready); n++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(ready)); const file = fs.readFileSync(ready, 'utf8');
  assert.equal(fs.statSync(file).mode & 0o077, 0); assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
  child.kill('SIGTERM'); assert.equal(await done, 143); assert.ok(!fs.existsSync(file)); assert.ok(!fs.existsSync(path.dirname(file)));
});

test('stale or legacy runner records cannot stop unrelated processes (#75)', async (t) => {
  const f = fixture(t); f.profile(); const scan = f.start();
  const innocent = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  t.after(() => { try { innocent.kill('SIGKILL'); } catch {} });
  for (const task of [`pid:${innocent.pid}:00000000000000000000`, `pid:${innocent.pid}`]) {
    const d = f.db(); d.prepare("UPDATE scans SET workflow_task=?,status='active' WHERE id=?").run(task, scan); d.close();
    f.run(['stop', '--scan', scan, '--now']);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(RN.processIdentity(innocent.pid), 'unrelated process was terminated');
  }
});

test('graceful stop releases a batch follower while the leader is still planning', async (t) => {
  const f=fixture(t);
  t.after(installRunner(f,'claude',"if(process.argv.includes('--version'))console.log('fixture');else process.exit(1);"));
  for(const name of ['a','b']) f.run(['profile','register',name,'--prompt','default','--model','opus','--chunk-kb','8']);
  f.run(['start','--profile','a,b']);
  const running=asyncCommand(f,['run',2]);
  t.after(()=>running.child.kill('SIGKILL'));
  const row=()=>f.sql('SELECT status,workflow_task,options_json FROM scans WHERE id=2')[0];
  for(let n=0;n<150 && !row().workflow_task;n++) await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(row().workflow_task);
  f.run(['stop','--scan',2]);
  let timer;
  try {
    const result=await Promise.race([running.done,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('stopped follower retained reservation')),7000);})]);
    assert.equal(result.code,0,result.err); assert.match(result.out,/waiting for the plan/);
  } finally { clearTimeout(timer); }
  assert.equal(row().status,'stopped'); assert.equal(row().workflow_task,null);
  assert.ok(!JSON.parse(row().options_json).planAdopted);
});

for (const expire of [false, true]) test(`followers preserve unsettled plans and release runner records (expire=${expire}) (#75, #76)`, async (t) => {
  const f = fixture(t); const preload = path.join(f.dir, 'fast-clock.cjs');
  fs.writeFileSync(preload, 'const now=Date.now;let n=0;Date.now=()=>now()+7200000*n++;');
  t.after(installRunner(f, 'claude', "if(process.argv.includes('--version'))console.log('fixture');else process.exit(1);"));
  for (const name of ['a', 'b']) f.run(['profile', 'register', name, '--prompt', 'default', '--model', 'opus', '--chunk-kb', '8']);
  f.run(['start', '--profile', 'a,b']); if (expire) f.env.NODE_OPTIONS = `--require=${preload}`;
  const running = asyncCommand(f, ['run', 2]); t.after(() => { try { running.child.kill('SIGKILL'); } catch {} });
  for (let n = 0; n < 100 && !f.sql('SELECT workflow_task FROM scans WHERE id=2')[0].workflow_task; n++) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const row = f.sql('SELECT options_json,workflow_task FROM scans WHERE id=2')[0];
  assert.ok(!JSON.parse(row.options_json).planAdopted);
  if (expire) {
    assert.equal((await running.done).code, 0);
    f.run(['apply-plan', 1], { units: [{ name: 'source', globs: ['src/'] }] });
    assert.equal(JSON.parse(f.sql('SELECT options_json FROM scans WHERE id=2')[0].options_json).planAdopted, 1);
  } else {
    assert.match(row.workflow_task, /^pid:\d+:[a-f0-9]{20}$/);
    running.child.kill('SIGTERM'); assert.equal((await running.done).code, 130);
  }
  assert.equal(f.sql('SELECT workflow_task FROM scans WHERE id=2')[0].workflow_task, null);
});

test('export subprocesses leave shallow source checkouts untouched (#64)', (t) => {
  const f = fixture(t); f.write('src/a.js', '// second commit\n'); f.commit();
  const shallow = path.join(f.dir, 'shallow'), cache = path.join(f.dir, 'cache');
  const clone = spawnSync('git', ['clone', '-q', '--depth', '1', `file://${f.repo}`, shallow], { encoding: 'utf8' });
  assert.equal(clone.status, 0, clone.stderr);
  const env = { BUGSCAN_HOME: '', XDG_CACHE_HOME: cache };
  f.run(['-C', shallow, 'profile', 'register', 'p', '--prompt', 'default', '--model', 'opus', '--no-plan'], undefined, env);
  f.run(['-C', shallow, 'start', '--profile', 'p'], undefined, env);
  f.run(['-C', shallow, 'scans', '--json'], undefined, env);
  const marker = path.join(shallow, '.git/bug-scan-store-key'), key = fs.readFileSync(marker, 'utf8').trim();
  const d = new DatabaseSync(path.join(cache, 'bug-scan', key, 'codescan.db'));
  d.exec("UPDATE scans SET status='done'; UPDATE files SET state='reviewed'; UPDATE chunks SET state='done'");
  d.prepare('INSERT INTO spend_files2(path,size,scan_key,usd) VALUES(?,0,?,1)').run('cached-review', `${shallow}||1`); d.close();
  fs.unlinkSync(marker);
  const config = path.join(f.dir, 'site.json'), out = path.join(f.dir, 'export.json');
  fs.writeFileSync(config, JSON.stringify({ public: [], minScanKb: 0.001 }));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/site-export.js'), '--home', path.join(cache, 'bug-scan'), '--config', config, '--out', out],
    { cwd: shallow, env: { ...f.env, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.ok(!fs.existsSync(marker));
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).repos[0].scans[0].usd, 1);
});

test('parallel first access publishes one complete shallow repository key (#64)', async (t) => {
  const f = fixture(t); const shallow = path.join(f.dir, 'shallow');
  const clone = spawnSync('git', ['clone', '-q', '--depth', '1', `file://${f.repo}`, shallow], { encoding: 'utf8' });
  assert.equal(clone.status, 0, clone.stderr);
  f.env.BUGSCAN_HOME = ''; f.env.XDG_CACHE_HOME = path.join(f.dir, 'cache');
  const results = await Promise.all(Array.from({ length: 8 }, () => asyncCommand(f, ['-C', shallow, 'profile', 'list']).done));
  for (const r of results) assert.equal(r.code, 0, r.err);
  const key = fs.readFileSync(path.join(shallow, '.git/bug-scan-store-key'), 'utf8').trim();
  assert.match(key, /^[a-f0-9]{12}$/);
  assert.deepEqual(fs.readdirSync(path.join(f.env.XDG_CACHE_HOME, 'bug-scan')), [key]);
});

test('ownerless file reviews reject empty input, conflicting paths and retries', (t) => {
  const f = fixture(t, {'a.js':'a();','b.js':'b();'}); f.profile(); const scan=f.start();
  const chunk=Number(f.run(['claim',scan]).match(/^CHUNK (\d+)/)[1]);
  const args=['submit',scan,chunk,'--file','a.js'];
  assert.match(f.cmd(args).stderr,/not valid JSON/);
  assert.match(f.cmd(args,[{...bug,path:'b.js'}]).stderr,/must belong/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n,0);
  f.run(args,[bug]);
  assert.match(f.cmd(args,[bug]).stderr,/already submitted/);
  const input = path.join(f.dir,'clean.json');
  fs.writeFileSync(input,'\uFEFF[]');
  f.run(['submit',scan,chunk,'--file','b.js','--input',input]);
  assert.match(f.cmd(args,[{...bug,title:'another bug'}]).stderr,/no longer owned/);
  assert.equal(f.sql('SELECT findings_n FROM files WHERE path=?','a.js')[0].findings_n,1);
  assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n,1);
});

test('released triage owner cannot submit into an anonymous replacement', (t) => {
  const f=fixture(t); f.profile(); f.drain(f.start(),[bug]); f.run(['auto-triage','start','--runner','claude']);
  f.run(['auto-triage','claim',1,'--owner','old']);
  f.run(['auto-triage','release',1,'--owner','old']);
  f.run(['auto-triage','claim',1]);
  const result=[{id:1,verdict:'real',severity:'medium',type:'logic',fix_loc:1,issue:null,note:'checked'}];
  assert.match(f.cmd(['auto-triage','submit',1,1,'--owner','old'],result).stderr,/no longer owned/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM triage_results')[0].n,0);
  f.run(['auto-triage','submit',1,1],result);
});

test('released reviewers cannot submit into replacement claims (#103)', (t) => {
  const f = fixture(t); f.profile(); const scan = f.start();
  const claim = f.run(['claim', scan, '--inline', '--owner', 'old']);
  const chunk = Number(claim.match(/^CHUNK (\d+)/)[1]);
  assert.match(claim, /submit \d+ \d+ --owner 'old'/);
  f.run(['release', scan, '--owner', 'old']);
  for (const reclaimed of [false, true]) {
    if (reclaimed) f.run(['claim', scan, '--owner', 'new']);
    const late = f.cmd(['submit', scan, chunk, '--owner', 'old'], { 'src/a.js': [bug] });
    assert.notEqual(late.status, 0); assert.match(late.stderr, /no longer owned/);
    assert.equal(f.sql('SELECT COUNT(*) n FROM findings')[0].n, 0);
  }
  assert.notEqual(f.cmd(['submit', scan, chunk, '--file', 'src/a.js'], [bug]).status, 0);
  f.run(['submit', scan, chunk, '--owner', 'new'], { 'src/a.js': [bug] });
  assert.equal(f.sql('SELECT status FROM scans')[0].status, 'done');
  assert.notEqual(f.cmd(['submit', scan, chunk, '--owner', 'old'], { 'src/a.js': [] }).status, 0);
});

test('Workflow scans delegate legacy NEXT and all followers through cost admission', async () => {
  const scans=[];
  const r=await workflow('scan',{cli:CLI,root:ROOT,scanId:1,workers:1,follow:[{scanId:2,workers:1}]},async (prompt) => {
    const id=Number(prompt.match(/ run (\d+)/)[1]); scans.push(id); return {scan:id,completed:true};
  });
  assert.deepEqual(scans.sort(),[1,2]);assert.equal(r.operations.length,2);
});

test('latest finding filters skip deleted scan stubs (#105)', (t) => {
  const f = fixture(t); f.profile('a'); f.profile('b', ['--model', 'sonnet']);
  const first = f.start('a'); f.drain(first, [bug]);
  const second = f.start('b'); f.drain(second, [{ ...bug, title: 'independent resource leak', category: 'leak' }]);
  f.run(['triage', 2, '--set', 'confirmed']); f.run(['scans', 'rm', second]);
  assert.equal(f.sql('SELECT status FROM scans WHERE id=?', second)[0].status, 'deleted');
  const rows = JSON.parse(f.run(['query', '--latest', '--format', 'json']));
  assert.deepEqual(rows.map((r) => r.id), [1]);
  f.run(['triage', '--latest', '--set', 'fixed']);
  assert.equal(f.sql('SELECT triage FROM findings WHERE id=1')[0].triage, 'fixed');
  assert.equal(f.sql('SELECT triage FROM findings WHERE id=2')[0].triage, 'confirmed');
});

for (const added of [false, true]) test(`nonadjacent comparisons retain intervening changes (added=${added}) (#106)`, (t) => {
  const f = fixture(t, { 'src/a.js': 'const a=1;\n', 'src/b.js': 'const b=1;\n' }); f.profile();
  const first = f.start(); f.drain(first, added ? [] : [bug]);
  f.write('src/a.js', 'const a=2;\n'); f.commit(); f.drain(f.start(), added ? [bug] : []);
  f.write('src/b.js', 'const b=2;\n'); f.commit(); const third = f.start(); f.drain(third);
  const result = JSON.parse(f.run(['compare', first, third, '--json']))[0];
  assert.equal(result[added ? 'new' : 'gone'].filter((x) => x.path === 'src/a.js').length, 1);
  assert.equal(result.carried.length, 0); assert.equal(result.refound.length, 0);
});

test('relative binary overrides resolve before changing network workspaces (#102)', async (t) => {
  const f = fixture(t);
  t.after(installRunner(f, 'codex', `console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ready'}}));`));
  process.env.BUGSCAN_CODEX_BIN = path.relative(process.cwd(), process.env.BUGSCAN_CODEX_BIN);
  assert.ok(path.isAbsolute(RN.binOf('codex')));
  const result = await RN.runAgent({ runner: 'codex', prompt: 'fixture', cwd: f.repo, network: true });
  assert.equal(result.ok, true, result.error); assert.equal(result.text, 'ready');
});

test('OpenCode can read external cached sources and spilled prompts without shell or write access (#101)', () => {
  const env = RN.RUNNERS.opencode.env({ full: false });
  for (const p of [JSON.parse(env.OPENCODE_PERMISSION), JSON.parse(env.OPENCODE_CONFIG_CONTENT).agent['bug-scan-review'].permission]) {
    assert.equal(p.external_directory, 'allow'); assert.equal(p.read, 'allow');
    assert.equal(p['*'], 'deny'); assert.equal(p.bash, 'deny');
  }
});

test('exports recover stale checkout paths and retain scan data (#97)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start(), [bug]);
  const stale = path.join(f.dir, 'removed-checkout'); fs.mkdirSync(stale);
  f.run(['scans', '--json']);
  const d = f.db(); d.prepare('INSERT INTO spend_files2(path,size,scan_key,usd) VALUES(?,0,?,1)').run('cached-review', `${stale}||1`); d.close();
  const data = exportFixture(f).run();
  assert.equal(data.repos[0].scans.length, 1); assert.equal(data.repos[0].scans[0].usd, 1);
});

test('failed scan enumeration preserves the previous export (#97)', (t) => {
  const f = fixture(t); f.profile(); f.drain(f.start()); const ex = exportFixture(f);
  fs.writeFileSync(ex.out, 'previous export');
  const preload = path.join(f.dir, 'fail-enumeration.cjs');
  fs.writeFileSync(preload, `const cp=require('node:child_process'),original=cp.spawnSync;
    cp.spawnSync=function(cmd,args,opts){return args.includes('scans')?{status:1,stderr:'enumeration failed'}:original.call(this,cmd,args,opts)};`);
  const r = spawnSync(process.execPath, ex.argv, { env: { ...f.env, NODE_OPTIONS: `--require=${preload}` }, encoding: 'utf8' });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /cannot enumerate scans/);
  assert.equal(fs.readFileSync(ex.out, 'utf8'), 'previous export');
});

test('study severity counts use confirmed clusters on the common comparison basis (#98)', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a=1;\n', 'other/b.js': 'const b=1;\n' });
  f.profile('all'); f.profile('subset', ['--only', 'src/']);
  const first = f.start('all'); f.drain(first, [bug]);
  const second = f.start('subset'); f.drain(second, [bug]);
  f.run(['triage', 1, 2, '--set', 'confirmed']);
  const data = exportFixture(f, { effortStudies: [{ store: path.basename(f.store), scans: [first, second] }] }).run();
  for (const row of data.repos[0].efforts[0].rows) {
    assert.equal(row.confirmed, 1); assert.deepEqual(row.confirmedSeverity, { high: 1 });
    assert.equal(row.wallMinutes, data.repos[0].scans.find((s) => s.id === row.id).wallMinutes);
  }
});

test('failed triage groups retain costs in their own repository (#99)', (t) => {
  const f = fixture(t); f.profile('a'); f.profile('b', ['--model', 'sonnet']);
  const first = f.start('a'); f.drain(first, [bug]);
  const second = f.start('b'); f.drain(second, [{ ...bug, title: 'independent resource leak', category: 'leak' }]);
  f.run(['auto-triage', 'start', '--runner', 'claude']);
  f.exec("UPDATE triage_groups SET ids_json='[1]' WHERE gid=1; INSERT INTO triage_groups(run_id,gid,ids_json,state) VALUES(1,2,'[2]','pending')");
  f.run(['auto-triage', 'claim', 1]);
  f.run(['auto-triage', 'submit', 1, 1], [{ id: 1, verdict: 'real', severity: 'high', type: 'logic', fix_loc: 1, issue: null, note: 'checked' }]);
  f.exec("INSERT INTO agent_runs(triage_run_id,kind,runner,unit,started,usd) VALUES(1,'triage','claude','1','2026-01-01',2),(1,'triage','claude','2','2026-01-01',5)");
  const data = exportFixture(f, { public: ['acme/a', 'acme/b'], stores: { [path.basename(f.store)]: { scans: { [first]: 'acme/a', [second]: 'acme/b' } } } }).run();
  assert.ok(!JSON.stringify(data).includes('acme/'));
  const a = data.repos.find((r) => r.scans.some((s) => s.model === 'claude-opus-5-5')).triage[0], b = data.repos.find((r) => r.scans.some((s) => s.model === 'claude-sonnet-5-5')).triage[0];
  assert.equal(a.usd, 2); assert.equal(a.findings, 1);
  assert.equal(b.usd, 5); assert.equal(b.findings, 0); assert.equal(b.usdPerFinding, null);
});

test('overview omits custom model labels while counting scans and calibration models (#94)', async () => {
  const injected = '<img src=x onerror=alert(1)>';
  const scans = [{ ...studyRow, model: injected, kb: 1, triaged: 2 }];
  const elements = await renderStudy([], ['tip', 'headline'], { repo: { scans, inits: [{ rows: [{ model: 'other' + injected }] }] } });
  assert.doesNotMatch(elements.headline.innerHTML, /<img|onerror|&lt;img/);
  assert.match(elements.headline.innerHTML, /models compared<\/div><div class="v">2/);
});

test('configuration explorer renders an empty export (#95)', async () => {
  const ids = ['tip', 'headline', 'triage-table', 'triage-summary', 'ex-table', 'ex-repo', 'ex-lang', 'ex-model', 'ex-effort', 'ex-view', 'ex-x', 'ex-y', 'ex-chart-repo', 'ex-chart', 'ex-cap', 'ex-note'];
  // Match the minimal DOM methods used by the explorer.
  const source = fs.readFileSync(path.join(ROOT, 'docs/app.js'), 'utf8');
  class Element {
    constructor() { this.value = ''; this.style = {}; this.parentElement = {}; this.children = []; }
    appendChild(x) { this.children.push(x); } setAttribute() {} addEventListener() {} querySelectorAll() { return []; }
  }
  const els = Object.fromEntries(ids.map((id) => [id, new Element()])); els['ex-view'].value = 'overview';
  await vm.runInNewContext(source, { document: { getElementById: (id) => els[id] || null, querySelector: () => null, querySelectorAll: () => [], createElementNS: () => new Element() },
    fetch: async () => ({ json: async () => ({ generated: 'fixture', repos: [] }) }), addEventListener() {}, window: { addEventListener() {} } });
  assert.equal(els['ex-chart-repo'].value, 'any'); assert.doesNotMatch(els.headline.innerHTML, /NaN|Infinity/);
  assert.doesNotMatch(els['triage-summary'].innerHTML, /NaN|Infinity/);
});

test('triage pages display costs when every group failed (#99)', async () => {
  const triage = [{ model: 'codex:m1', runner: 'codex', groupSize: 5, findings: 0, verdicts: {}, severityChanged: 0, usd: 5 }];
  const els = await renderStudy([], ['tip', 'triage-table', 'triage-summary'], { repo: { triage } });
  assert.match(els['triage-summary'].innerHTML, /\$5\.00/);
  assert.doesNotMatch(els['triage-summary'].innerHTML + els['triage-table'].innerHTML, /NaN|Infinity/);
});

test('study timing stays attached to its own store when scan IDs collide (#96)', async () => {
  const row = { ...studyRow, wallMinutes: 7 };
  const scans = [{ ...studyRow, wallMinutes: 99, kb: 100 }, { ...studyRow, wallMinutes: 7, kb: 100 }];
  const els = await renderStudy([row], ['tip', 'effort-body'], { repo: { scans } });
  const html = [];
  const walk = (e) => { if (e.innerHTML) html.push(e.innerHTML); for (const c of e.children) walk(c); };
  walk(els['effort-body']);
  assert.match(html.join(''), /<td>7<\/td>/); assert.doesNotMatch(html.join(''), /<td>99<\/td>/);
});

test('cancellation never adopts unrelated processes sharing redirected stdio (#100)', async () => {
  const { EventEmitter } = require('node:events');
  const signals = [], module = { exports: {} };
  const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter() });
  const unrelated = 2147483000;
  const mockFs = Object.create(fs);
  mockFs.readlinkSync = (p) => p.endsWith('/fd/1') ? 'socket:[12345]' : '/dev/null';
  mockFs.readdirSync = (p) => p === `/proc/${process.pid}/fd` ? ['1', '2'] : ['0'];
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8'), {
    module, Buffer, setTimeout, clearTimeout,
    require: (name) => name === 'fs' ? mockFs : name === 'child_process' ? {
      spawn: () => child,
      spawnSync: () => ({ status: 0, stdout: `${process.pid} 1 ${process.pid} child\n${unrelated} 1 ${unrelated} unrelated` }),
    } : runnerRequire(name),
    process: { platform: 'linux', env: { BUGSCAN_OPENCODE_BIN: process.execPath }, once() {}, kill: (pid) => signals.push(pid) },
  });
  const pending = module.exports.runAgent({ runner: 'opencode', cwd: ROOT, prompt: 'fixture' });
  module.exports.killAll('SIGTERM'); child.emit('close', 0); await pending;
  assert.ok(signals.includes(process.pid));
  assert.ok(!signals.includes(unrelated) && !signals.includes(-unrelated));
});

test('canonical detached resume preserves concurrency override instead of reusing stored lanes', async (t) => {
  const f = fixture(t);
  t.after(installRunner(f, 'codex', `if(process.argv.includes('--version')){console.log('fixture 1');process.exit(0)}setInterval(()=>{},1000);`));
  f.profile('p', ['--model', 'codex:m1']);
  const scan = f.start('p', ['--concurrency', '4']);
  const result = JSON.parse(f.run(['resume', '--scan', scan, '--detach', '--concurrency', '1', '--json']));
  assert.equal(result.scanId, scan);
  try {
    const logPath = path.join(f.store, 'scans', String(scan), 'run.log');
    const deadline = Date.now() + 5000;
    let log = '';
    while (Date.now() < deadline) {
      if (fs.existsSync(logPath)) log = fs.readFileSync(logPath, 'utf8');
      if (log.includes('lane(s)')) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.match(log, /reviewing .* in 1 lane\(s\)/);
  } finally {
    const task=f.sql('SELECT workflow_task FROM scans WHERE id=?',scan)[0].workflow_task;
    const pid=Number(task?.match(/^pid:(\d+):/)?.[1]),identity=RN.processIdentity(pid);
    try { f.run(['stop', '--scan', scan, '--now']); }
    finally {
      // Stop signals the detached executor; its DB/log cleanup must finish before fixture removal.
      const deadline=Date.now()+5000;
      while(identity && RN.processIdentity(pid)===identity && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));
      if(identity && RN.processIdentity(pid)===identity) {
        try {process.kill(pid,'SIGKILL');}catch(e){/* already exited */}
        const killDeadline=Date.now()+1000;
        while(RN.processIdentity(pid)===identity && Date.now()<killDeadline)await new Promise(resolve=>setTimeout(resolve,25));
        assert.fail('detached executor did not exit after stop');
      }
    }
  }
});


for (const triage of [false, true]) for (const detach of [false, true]) test(`concurrent ${triage ? 'triage' : 'scan'} launches reserve one runner (detach=${detach}) (#107)`, async (t) => {
  const f = fixture(t);
  t.after(installRunner(f, 'codex', `if(process.argv.includes('--version')){console.log('fixture 1');process.exit(0)}setInterval(()=>{},1000);`));
  f.profile('p', ['--model', 'codex:m1']); const scan = f.start();
  if (triage) { f.drain(scan, [bug]); f.run(['auto-triage', 'start', '--runner', 'codex']); }
  const barrier = path.join(f.dir, 'barrier'); fs.mkdirSync(barrier);
  const preload = path.join(f.dir, 'synchronize-launches.cjs');
  const sql = `SELECT * FROM ${triage ? 'triage_runs' : 'scans'} WHERE id=?`;
  fs.writeFileSync(preload, `const {DatabaseSync}=require('node:sqlite'),fs=require('node:fs'),path=require('node:path');
    const original=DatabaseSync.prototype.prepare;let waited=false;
    DatabaseSync.prototype.prepare=function(sql){const st=original.call(this,sql);
      if(sql!==${JSON.stringify(sql)})return st;
      const get=st.get.bind(st);st.get=(...args)=>{const r=get(...args);
        if(!waited){waited=true;fs.writeFileSync(path.join(${JSON.stringify(barrier)},String(process.pid)),'ready');
          const deadline=Date.now()+5000;while(fs.readdirSync(${JSON.stringify(barrier)}).length<2){
            if(Date.now()>deadline)throw Error('launch barrier timed out');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}}return r};return st};`);
  f.env.NODE_OPTIONS = `--require=${preload}`;
  const args = triage ? ['auto-triage', 'run', 1] : ['run', scan]; if (detach) args.push('--detach');
  const running = [asyncCommand(f, args), asyncCommand(f, args)];
  delete f.env.NODE_OPTIONS;
  t.after(() => { for (const r of running) { try { r.child.kill('SIGTERM'); } catch {} } });
  let timer;
  const first = await Promise.race([...running.map((r) => r.done), new Promise((resolve) => { timer = setTimeout(() => resolve(null), 7000); })]); clearTimeout(timer);
  assert.ok(first, 'neither runner rejected the competing launch');
  if (!detach) { assert.equal(first.code, 1, first.err); assert.match(first.err, /already has a runner/); }
  if (detach) {
    const results = await Promise.all(running.map((r) => r.done));
    assert.deepEqual(results.map((r) => r.code).sort(), [0, 1]);
    assert.match(results.find((r) => r.code === 1).err, /already has a runner/);
  }
  // Cancellation must be able to find and stop the sole successful runner.
  const task = triage ? f.sql('SELECT task_id t FROM triage_runs')[0].t : f.sql('SELECT workflow_task t FROM scans WHERE id=?', scan)[0].t;
  assert.match(task, /^pid:\d+:[a-f0-9]{20}$/);
  const pid = Number(task.split(':')[1]), identity = RN.processIdentity(pid);
  t.after(() => { if (identity && RN.processIdentity(pid) === identity) { try { process.kill(pid, 'SIGTERM'); } catch {} } });
  if (triage) f.run(['auto-triage', 'stop', 1, '--now']); else f.run(['stop', '--scan', scan, '--now']);
  if (!detach) await Promise.all(running.map((r) => r.done));
});


test('OpenCode uses explicit headless titles and configured provider/model IDs', () => {
  for (const full of [false, true]) {
    const args = RN.RUNNERS.opencode.argv({ cwd: '/repo', model: 'provider/model', prompt: 'review', full });
    assert.equal(args[args.indexOf('--title') + 1], 'bug-scan');
    assert.equal(args[args.indexOf('-m') + 1], 'provider/model');
    assert.equal(args.includes('--agent'), !full);
    assert.equal(args.includes('--standalone'), !full);
    assert.equal(args.includes('--dir'), false);
  }
});

test('OpenCode v2 encodes explicit effort in the model selector (#55)', () => {
  for (const full of [false, true]) for (const model of ['provider/model', 'provider/model#low']) {
    const args = RN.RUNNERS.opencode.argv({ cwd: '/repo', model, effort: 'high', prompt: 'review', full, extra: [] });
    assert.equal(args[args.indexOf('-m') + 1], 'provider/model#high');
    assert.equal(args.filter((a) => a === '-m').length, 1);
    assert.equal(args.includes('--variant'), false);
  }
  const args = RN.RUNNERS.opencode.argv({ model: 'provider/model#low', prompt: 'review', extra: [] });
  assert.equal(args[args.indexOf('-m') + 1], 'provider/model#low');
  assert.match(RN.effortError('opencode', 'high'), /requires an explicit --model/);
  assert.match(RN.effortError('opencode', 'high', 'opencode:'), /requires an explicit --model/);
  assert.equal(RN.effortError('opencode', 'high', 'opencode:provider/model'), null);
  assert.equal(RN.effortError('opencode', undefined), null);
});

test('OpenCode v2 reviewer invocation loads isolated config in the repository cwd (#55)', async (t) => {
  const f = fixture(t);
  t.after(installRunner(f, 'opencode', `const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    assert.equal(process.cwd(), ${JSON.stringify(f.repo)});
    assert.equal(args[0], 'run');
    assert.ok(!args.includes('--dir') && !args.includes('--variant'));
    assert.equal(args[args.indexOf('-m') + 1], 'provider/model#high');
    assert.ok(args.includes('--standalone'));
    assert.equal(args[args.indexOf('--agent') + 1], 'bug-scan-review');
    const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
    assert.equal(config.agent['bug-scan-review'].permission['*'], 'deny');
    assert.equal(JSON.parse(process.env.OPENCODE_PERMISSION).bash, 'deny');
    assert.equal(process.env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true');
    console.log(JSON.stringify({ type: 'text', part: { text: 'reviewed' } }));`));
  const result = await RN.runAgent({ runner: 'opencode', cwd: f.repo, model: 'provider/model', effort: 'high',
    prompt: 'review', extra: [], timeoutMs: 5000 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.text, 'reviewed');
});

test('OpenCode preserves provider configuration while disabling read-only language servers', (t) => {
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  });
  const config = { provider: { custom: { options: { baseURL: 'https://example.invalid/v1', apiKey: '{env:PROVIDER_API_KEY}' } } },
    small_model: 'custom/helper', lsp: { custom: { command: ['language-server'] } }, agent: { custom: { mode: 'subagent' } } };
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  const env = RN.RUNNERS.opencode.env({ full: false });
  const actual = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(actual.provider, config.provider);
  assert.equal(actual.small_model, config.small_model);
  assert.deepEqual(actual.agent.custom, config.agent.custom);
  assert.equal(actual.lsp, false);
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true');
  assert.equal(actual.agent['bug-scan-review'].permission.bash, 'deny');
  assert.equal(actual.agent['bug-scan-review'].permission.edit, undefined);
  assert.equal(actual.agent['bug-scan-review'].permission['*'], 'deny');
  assert.deepEqual(RN.RUNNERS.opencode.env({ full: true }), {});
  assert.equal(process.env.OPENCODE_CONFIG_CONTENT, JSON.stringify(config));
});

test('historical finding views retain the submitted source after same-profile redetection', t => {
  const f=fixture(t); f.profile(); const first=f.start();
  const original={...bug,detail:'original explanation',evidence:'original evidence'};
  f.drain(first,[original]);
  const before=JSON.parse(f.run(['findings','show',1,'--scan',first,'--json'])).results[0];
  f.write('src/a.js','function a() { return 1; }\n// changed source\n'); f.commit();
  const second=f.start('p',['--force']); f.drain(second,[{...bug,detail:'new explanation',evidence:'new evidence'}]);
  f.run(['triage',1,'--set','confirmed','--note','current annotation']);
  for (const command of [['show',1],['list']]) {
    const after=JSON.parse(f.run(['findings',...command,'--scan',first,'--json'])).results[0];
    for (const key of ['commit_sha','detail','evidence','blob_sha','snippet','scanId']) assert.equal(after[key],before[key],key);
    assert.equal(after.annotations.triage,'confirmed'); assert.equal(after.note,'current annotation');
  }
  assert.equal(JSON.parse(f.run(['findings','show',1,'--scan',second,'--json'])).results[0].detail,'new explanation');
  for (const [scan,stale] of [[first,1],[second,0]]) {
    for (const command of [['show',1],['list']]) {
      const result=JSON.parse(f.run(['findings',...command,'--scan',scan,'--format','json','--json'])).results[0];
      assert.equal(result.stale,stale);
    }
    for (const [flag,count] of [['--stale',stale],['--no-stale',1-stale]]) {
      assert.equal(JSON.parse(f.run(['findings','list','--scan',scan,flag,'--json'])).count,count);
      const selected=f.cmd(['advance','--scan',scan,'--all-ready',flag,'--dry-run','--json']);
      const result=JSON.parse(selected.stdout);
      if (count) {assert.equal(selected.status,0,selected.stderr);assert.equal(result.selection[0].findingId,1);}
      else {assert.notEqual(selected.status,0);assert.equal(result.error.code,'empty_selection');}
    }
  }

});

for (const historical of [false,true]) test(`matched bug submissions preserve their own complete evidence (${historical?'older scan':'another profile'})`, t => {
  const f=fixture(t); f.profile(); f.profile('other');
  const first=f.start(); f.drain(first,[{...bug,detail:'first explanation',evidence:'first evidence',confidence:0.2}]);
  const older=historical ? f.start('other',['--force']) : null;
  f.write('src/a.js','function a() { return 1; }\n// later revision\n'); f.commit();
  if (historical) f.drain(f.start('p',['--force']),[{...bug,detail:'newest explanation',evidence:'newest evidence'}]);
  const scan=older || f.start('other',['--force']);
  f.drain(scan,[{...bug,category:'validation',detail:'submitted explanation',evidence:[{quote:'submitted evidence'}],confidence:0.91}]);
  const row=JSON.parse(f.run(['findings','show',1,'--scan',scan,'--json'])).results[0];
  assert.equal(row.detail,'submitted explanation'); assert.deepEqual(JSON.parse(row.evidence),[{quote:'submitted evidence'}]);
  assert.equal(row.confidence,0.91); assert.equal(row.category,'validation'); assert.equal(row.profile_name,'other'); assert.ok(!row.historyIncomplete);
  for (const flags of [['--category','valid%tion'],['--min-confidence','0.8'],['--category','validation','--min-confidence','0.8']]) {
    assert.equal(JSON.parse(f.run(['findings','list','--scan',scan,...flags,'--json'])).count,1);
    assert.equal(JSON.parse(f.run(['advance','--scan',scan,...flags,'--dry-run','--json'])).selection.length,1);
  }
  for (const flags of [['--category','logic'],['--min-confidence','0.95']]) {
    assert.equal(JSON.parse(f.run(['findings','list','--scan',scan,...flags,'--json'])).count,0);
  }
  const saved=JSON.parse(f.sql('SELECT payload_json FROM finding_observations WHERE scan_id=? AND finding_id=1',scan)[0].payload_json);
  assert.equal(saved.detail,row.detail); assert.equal(saved.evidence,row.evidence);
  assert.equal(saved.commit_sha,f.sql('SELECT commit_sha FROM scans WHERE id=?',scan)[0].commit_sha);
});

test('finding edits reject partial explicit selections before any writes', t => {
  const f=fixture(t); f.profile(); const first=f.start(); f.drain(first,[bug]);
  const next=f.start('p',['--force']); f.drain(next,[{...bug,category:'leak',title:'resource leak'}]);
  const before=f.sql('SELECT * FROM findings ORDER BY id');
  assert.equal(before.length,2);
  for (const args of [['update','--triage','fixed'],['confirm','confirmed'],['retype','other']]) {
    for (const selection of [['--scan',first,'--ids','1,2'],['--ids','1,999']]) {
      const result=f.cmd(['findings',...args,...selection,'--json']);
      assert.notEqual(result.status,0);
      assert.equal(JSON.parse(result.stdout).error.code,'invalid_selection');
    }
  }
  assert.notEqual(f.cmd(['triage','1,999','--set','fixed']).status,0);
  assert.deepEqual(f.sql('SELECT * FROM findings ORDER BY id'),before);
});

test('forced retyping honors each standalone stale, gone and primary filter', t => {
  const f=fixture(t); f.profile(); f.drain(f.start(),[bug,{...bug,title:'separate finding'}]);
  f.run(['dupes','merge',1,2]);
  f.exec("UPDATE findings SET blob_sha='changed' WHERE id=2");
  for (const [flag,expected] of [['--stale',2],['--no-stale',1],['--primary-only',1],['--gone',2]]) {
    f.exec("UPDATE findings SET type='other'");
    if (flag==='--gone') f.exec('UPDATE findings SET gone_scan=1 WHERE id=2');
    f.run(['findings','retype','--auto','--force',flag]);
    assert.deepEqual(f.sql("SELECT id FROM findings WHERE type='logic'").map(r=>r.id),[expected],flag);
  }
});

test('manual duplicate status preserves the selected target independently of primary ranking', t => {
  const f=fixture(t); f.profile(); const scan=f.start();
  f.drain(scan,[bug,{...bug,severity:'low',title:'target'},{...bug,severity:'medium',title:'sibling'}]);
  f.run(['findings','update','--ids',1,'--triage','duplicate','--of',2]);
  const primary=()=>f.sql('SELECT finding_id FROM dupe_groups WHERE is_primary=1')[0].finding_id;
  assert.equal(primary(),2);
  f.run(['dupes','merge',1,2,3]);
  assert.equal(primary(),3);
  f.run(['findings','update','--ids',1,'--triage','duplicate','--note','further evidence']);
  assert.match(f.run(['findings','list','--scan',scan]),/duplicate of #2/);
  assert.deepEqual(JSON.parse(f.run(['status','--scan',scan,'--json'])).duplicates,[{findingId:1,duplicate_of:2}]);
  f.run(['triage',1,'--set','open']);
  assert.equal(f.sql('SELECT manual_duplicate_of FROM findings WHERE id=1')[0].manual_duplicate_of,null);
});

test('removing a shared observation restores surviving source fields and keeps locks', t => {
  const f=fixture(t); f.profile(); const first=f.start();
  f.drain(first,[{...bug,detail:'original',evidence:'earlier',confidence:0.4}]);
  const read=()=>f.sql('SELECT first_scan,last_scan,commit_sha,blob_sha,line,snippet,detail,evidence,confidence,severity FROM findings')[0];
  const original=read();
  f.write('src/a.js','// moved\nfunction a() { return 1; }\n'); f.commit();
  const second=f.start(); f.drain(second,[{...bug,line:2,severity:'low',detail:'new',evidence:'later',confidence:0.9}]);
  assert.equal(read().last_scan,second);
  f.run(['retype',1,'--set','other','--note','keep this']);
  f.run(['scans','rm',second]);
  assert.deepEqual(read(),original);
  const row=f.sql('SELECT type,note FROM findings')[0];
  assert.equal(row.type,'other'); assert.match(row.note,/keep this/);
  assert.equal(f.sql('SELECT COUNT(*) n FROM finding_observations WHERE scan_id=?',second)[0].n,0);
});

test('removing the original profile transfers shared source fields to the surviving lineage', t => {
  const f=fixture(t); f.profile(); f.profile('other'); const first=f.start(); f.drain(first,[bug]);
  f.write('src/a.js','// moved\nfunction a() { return 1; }\n'); const commit=f.commit();
  const second=f.start('other',['--force']); f.drain(second,[{...bug,line:2,detail:'survivor',severity:'low'}]);
  f.run(['confirm',1,'--set','confirmed','--set-severity','medium']);
  f.run(['scans','rm',first]);
  const row=f.sql('SELECT * FROM findings')[0];
  assert.equal(row.first_scan,second); assert.equal(row.last_scan,second);
  assert.equal(row.profile_name,'other'); assert.equal(row.line,2);
  assert.equal(row.commit_sha,commit); assert.equal(row.detail,'survivor');
  assert.equal(row.severity,'medium'); assert.equal(row.confirmation,'confirmed');
});

test('late clean reviews and scan removal preserve a newer discovery duplicate target', t => {
  const f=fixture(t); f.profile(); const first=f.start(); f.drain(first,[bug]);
  f.write('src/a.js','function a() { return 1; }\n// modified\n'); f.commit();
  const clean=f.start(), newer=Number(f.run(['repeat',clean]).match(/^scan (\d+)/m)[1]);
  const chunk=Number(f.run(['claim',newer]).match(/^CHUNK (\d+)/)[1]);
  const submit=['submit',newer,chunk,'--file','src/a.js','--reassess'];
  const row={...bug,severity:'low',detail:'matched trigger',severity_justification:'Limited impact.'};
  assert.equal(JSON.parse(f.run(submit,[row])).duplicate_checks[0].matches[0].ref,'finding:1');
  f.run(submit,[{...row,duplicate_check:{answer:'yes',of:'finding:1',explanation:'same trigger'}}]);
  f.drain(newer); f.drain(clean);
  const visible=()=>f.sql("SELECT id FROM findings WHERE gone_scan IS NULL AND triage='open'").map(r=>r.id);
  assert.deepEqual(visible(),[1]);
  f.run(['scans','rm',first]);
  assert.deepEqual(visible(),[1]);
  assert.deepEqual(JSON.parse(f.run(['status','--scan',newer,'--json'])).duplicates,[{findingId:2,duplicate_of:1}]);
});

test('discovery still compares and links reports to a manually merged primary', t => {
  const f=fixture(t,{'src/a.js':'function a() { return 1; }\nfunction b() { return 2; }\n'});
  f.profile(); f.drain(f.start(),[bug,{...bug,line:2,title:'second report'}]);
  f.run(['dupes','merge',1,2]);
  const scan=f.start('p',['--force']), chunk=Number(f.run(['claim',scan]).match(/^CHUNK (\d+)/)[1]);
  const args=['submit',scan,chunk,'--file','src/a.js','--reassess'];
  const row={...bug,severity:'low',detail:'same line',severity_justification:'Limited impact.'};
  const checks=JSON.parse(f.run(args,[row,row])).duplicate_checks;
  assert.deepEqual(checks.map(c=>c.matches.map(m=>m.ref)),[['finding:1'],['finding:1','candidate:0']]);
  f.run(args,[{...row,duplicate_check:{answer:'no'}},
    {...row,duplicate_check:{answer:'yes',of:'finding:1',explanation:'same trigger'}}]);
  assert.deepEqual(f.sql('SELECT finding_id FROM seen WHERE scan_id=? ORDER BY finding_id',scan).map(r=>r.finding_id),[3,4]);
  const group=f.sql('SELECT * FROM dupe_groups ORDER BY finding_id');
  assert.deepEqual(group.map(r=>r.finding_id),[1,2,4]);
  assert.ok(group.every(r=>r.group_id===group[0].group_id));
  assert.equal(group[0].is_primary,1);
  assert.deepEqual(JSON.parse(f.run(['status','--scan',scan,'--json'])).duplicates,[{findingId:4,duplicate_of:1}]);
});

test('split findings stay excluded from direct and candidate discovery links', t => {
  const f=fixture(t); f.profile(); f.drain(f.start(),[bug]); f.run(['dupes','split',1]);
  const scan=f.start('p',['--force']), chunk=Number(f.run(['claim',scan]).match(/^CHUNK (\d+)/)[1]);
  const args=['submit',scan,chunk,'--file','src/a.js','--reassess'];
  const row={...bug,severity:'low',detail:'matched trigger',severity_justification:'Limited impact.'};
  const checks=JSON.parse(f.run(args,[row,row])).duplicate_checks;
  assert.deepEqual(checks.map(c=>c.matches.map(m=>m.ref)),[['candidate:0']]);
  f.run(args,[row,{...row,duplicate_check:{answer:'yes',of:'candidate:0',explanation:'same trigger'}}]);
  assert.equal(f.sql('SELECT COUNT(*) n FROM dupe_groups WHERE finding_id=1')[0].n,0);
});

test('duplicate annotations join complete existing groups and retain sibling filing coverage', t => {
  const f=fixture(t); f.profile(); f.drain(f.start(),[bug,...['leak','integer','validation'].map(category=>({...bug,category,title:`separate ${category} finding`}))]);
  f.run(['dupes','merge',1,2]); f.run(['dupes','merge',3,4]); f.run(['link',2,'gh:acme/toy',99]);
  f.run(['findings','update',3,'--triage','duplicate','--of',1,'--json']);
  const rows=f.sql('SELECT group_id,finding_id,is_primary,manual FROM dupe_groups ORDER BY finding_id');
  assert.deepEqual(rows.map(r=>r.finding_id),[1,2,3,4]); assert.equal(new Set(rows.map(r=>r.group_id)).size,1);
  assert.equal(rows.filter(r=>r.is_primary).length,1); assert.ok(rows.every(r=>r.manual));
  const dir=path.join(f.dir,'covered-drafts');
  f.run(['render','--target','gh:acme/toy','--triage','any','--allow-unsearched','--out',dir]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8')).drafts.length,0);
});

test('deleted scan labels can be reassigned and legacy stubs cannot shadow live scans', t => {
  const f=fixture(t); f.profile(); const older=f.start(); f.drain(older);
  const newer=f.start('p',['--force']); f.drain(newer,[bug]); f.run(['triage',1,'--set','confirmed']);
  f.run(['scans','label',newer,'shared']); f.run(['scans','rm',newer]);
  assert.equal(f.sql('SELECT label FROM scans WHERE id=?',newer)[0].label,null);
  for (const ref of ['p','p@1']) {
    assert.equal(JSON.parse(f.run(['status','--scan',ref,'--json'])).scanId,older);
    assert.match(f.run(['query','--scan',ref]), /no findings match/);
  }
  f.run(['scans','label',older,'shared']);
  // Old stores may already have a deleted stub retaining the reassigned label.
  f.exec(`UPDATE scans SET label='shared' WHERE id=${newer}`);
  assert.equal(JSON.parse(f.run(['scans','show','shared','--json'])).scan.id,older);
  assert.equal(JSON.parse(f.run(['status','--scan','shared','--json'])).scanId,older);
});

test('concurrent label assignments serialize the uniqueness check with the update', {timeout:15000}, async t => {
  const f=fixture(t); f.profile(); f.profile('other'); const scans=[f.start(),f.start('other')];
  for (const scan of scans) f.drain(scan);
  const preload=path.join(f.dir,'synchronize-label.cjs'), firstReady=path.join(f.dir,'first-ready'), secondReady=path.join(f.dir,'second-ready');
  const startFirst=path.join(f.dir,'start-first'), startSecond=path.join(f.dir,'start-second');
  const checked=path.join(f.dir,'first-checked'), competing=path.join(f.dir,'second-attempt'), release=path.join(f.dir,'release-check');
  fs.writeFileSync(preload, `const {DatabaseSync}=require('node:sqlite'),fs=require('node:fs');
    const original=DatabaseSync.prototype.prepare,exec=DatabaseSync.prototype.exec,first=process.env.LABEL_TEST_ROLE==='first';let ready=false;
    function wait(file){const end=Date.now()+5000;while(!fs.existsSync(file)){if(Date.now()>end)throw Error('label barrier timed out');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}}
    DatabaseSync.prototype.exec=function(sql){if(!first&&ready&&sql==='BEGIN IMMEDIATE')fs.writeFileSync(${JSON.stringify(competing)},'transaction attempted');return exec.call(this,sql)};
    DatabaseSync.prototype.prepare=function(sql){const st=original.call(this,sql);
      if(sql==='SELECT * FROM scans WHERE id=?'){const get=st.get.bind(st);st.get=(...args)=>{const row=get(...args);
        if(!ready&&row){ready=true;fs.writeFileSync(first?${JSON.stringify(firstReady)}:${JSON.stringify(secondReady)},'initialized');wait(first?${JSON.stringify(startFirst)}:${JSON.stringify(startSecond)})}return row}};
      if(sql.startsWith('SELECT id FROM scans WHERE label=? AND id!=?')){const get=st.get.bind(st);st.get=(...args)=>{const row=get(...args);
        fs.writeFileSync(first?${JSON.stringify(checked)}:${JSON.stringify(competing)},'uniqueness read');if(!row)wait(${JSON.stringify(release)});return row}};
      return st};`);
  const workers=[],timers=[];
  const cleanup=()=>{for(const timer of timers)clearTimeout(timer);for(const worker of workers)if(worker.child.exitCode===null)worker.child.kill('SIGKILL')};
  t.after(cleanup);
  const waitForFile=async file=>{const end=Date.now()+5000;while(!fs.existsSync(file)){assert.ok(Date.now()<end,'label barrier was not reached');await new Promise(resolve=>setTimeout(resolve,10))}};
  try {
    f.env.NODE_OPTIONS=`--require=${preload}`;
    for (const [index,role] of ['first','second'].entries()) {
      f.env.LABEL_TEST_ROLE=role;
      const worker=asyncCommand(f,['scans','label',scans[index],'shared']);workers.push(worker);
      worker.done.catch(()=>{});
      timers.push(setTimeout(()=>worker.child.kill('SIGKILL'),10000));
    }
    await waitForFile(firstReady);await waitForFile(secondReady);
    fs.writeFileSync(startFirst,'go');await waitForFile(checked);
    fs.writeFileSync(startSecond,'go');await waitForFile(competing);fs.writeFileSync(release,'go');
    const results=await Promise.all(workers.map(worker=>worker.done));
    assert.equal(results.filter(r=>r.code===0).length,1,JSON.stringify(results));
    assert.match(results.find(r=>r.code!==0).err,/label shared is already scan/);
    delete f.env.NODE_OPTIONS;delete f.env.LABEL_TEST_ROLE;
    assert.equal(f.sql("SELECT COUNT(*) n FROM scans WHERE label='shared' AND status!='deleted'")[0].n,1);
  } finally {cleanup();}
});

test('scan removal rechecks persisted stage jobs after obtaining its transaction', t => {
  const f=fixture(t); f.profile(); const scan=f.start(); f.drain(scan,[bug]);
  const d=f.db(), source=fs.readFileSync(CLI,'utf8');
  const command=source.slice(source.indexOf('function cmdScans(a)'),source.indexOf('// ------------------------------------------------------------------ compare'));
  const getScan=id=>d.prepare('SELECT * FROM scans WHERE id=?').get(id);
  const context={db:()=>d,scanByRef:()=>getScan(scan),getScan,pidAlive:()=>false,die:message=>{throw Error(message);},
    tx:callback=>{
      // Model an advance that committed after removal resolved its target but before its write lock.
      d.prepare(`INSERT INTO stage_jobs(scan_id,commit_sha,type,target,selection_json,config_json,status,created,updated)
        VALUES(?,?,'bugs','next','[]','{}','prepared','now','now')`).run(scan,getScan(scan).commit_sha);
      d.exec('BEGIN IMMEDIATE'); try {return callback();} finally {d.exec('ROLLBACK');}
    }};
  try {
    assert.throws(()=>vm.runInNewContext(command+`\ncmdScans({pos:['rm','${scan}'],f:{}});`,context),/persisted stage jobs/);
    assert.equal(getScan(scan).status,'done'); assert.equal(d.prepare('SELECT COUNT(*) n FROM findings').get().n,1);
    assert.ok(d.prepare('SELECT 1 FROM stage_jobs WHERE scan_id=?').get(scan));
  } finally {d.close();}
});

test('stage preparation refuses a scan removed while it waited for the write lock', t => {
  const f=fixture(t); f.profile(); const id=f.start(); f.drain(id,[bug]);
  const d=f.db(), scan=d.prepare('SELECT * FROM scans WHERE id=?').get(id);
  const stages=require('../bin/lib/stages').create({db:()=>d,isPerf:()=>false,now:()=>new Date().toISOString(),
    listFlag:value=>value===undefined?null:String(value).split(','),loadFindings:()=>d.prepare('SELECT * FROM findings').all(),
    scanSpec:()=>({runner:'claude',model:'opus'}),types:['logic'],parseConcurrency:Number,forecast:()=>({}),
    tx:callback=>{
      d.prepare('DELETE FROM scans WHERE id=?').run(id);
      d.exec('BEGIN IMMEDIATE'); try {return callback();} finally {d.exec('ROLLBACK');}
    }});
  try {
    assert.throws(()=>stages.prepare(scan,{ids:'1'}),error=>error.code==='not_found' && /unknown scan/.test(error.message));
    assert.equal(d.prepare('SELECT COUNT(*) n FROM stage_jobs').get().n,0);
    assert.equal(d.prepare('SELECT COUNT(*) n FROM stage_tasks').get().n,0);
  } finally {d.close();}
});

test('historical source fields control sorting before finding and stage selection limits', t => {
  const f=fixture(t);f.profile();f.profile('other');
  const unrelated={...bug,category:'validation',title:'separate resource lifetime check is missing'};
  f.drain(f.start(),[{...bug,confidence:0.2},{...unrelated,confidence:0.8}]);
  const scan=f.start('other',['--force']);
  f.drain(scan,[{...bug,category:'validation',confidence:0.9},{...unrelated,category:'integer',confidence:0.1}]);
  for (const [sort,id] of [['confidence:desc',1],['category',2]]) {
    const result=JSON.parse(f.run(['findings','list','--scan',scan,'--sort',sort,'--limit',1,'--json']));
    assert.equal(result.results[0].id,id);
    const selected=JSON.parse(f.run(['advance','--scan',scan,'--all-ready','--sort',sort,'--limit',1,'--dry-run','--json']));
    assert.equal(selected.selection[0].findingId,id);
  }
});

test('codex workers use a clean runtime config without user MCPs, apps, or plugins by default', () => {
  const args = RN.RUNNERS.codex.argv({ cwd: '/tmp/repo', model: 'gpt-test', extra: [] });
  assert.ok(args.includes('--ignore-user-config'));
  assert.ok(args.some((x, i) => x === '--disable' && args[i + 1] === 'apps'));
  assert.ok(args.some((x, i) => x === '--disable' && args[i + 1] === 'plugins'));

  const custom = RN.RUNNERS.codex.argv({ cwd: '/tmp/repo', extra: ['-p', 'custom', '--enable', 'apps', '--enable', 'plugins'] });
  assert.ok(!custom.includes('--ignore-user-config'));
  assert.ok(!custom.some((x, i) => x === '--disable' && custom[i + 1] === 'apps'));
  assert.ok(!custom.some((x, i) => x === '--disable' && custom[i + 1] === 'plugins'));

  for (const flag of ['-pcustom', '-p=custom', '--profile=custom', '--ignore-user-config']) {
    const extra = [flag, '--disable=apps', '--enable=plugins'];
    const argv = RN.RUNNERS.codex.argv({ cwd: '/tmp/repo', extra });
    assert.deepEqual(argv.filter(x => extra.includes(x) || ['--ignore-user-config', '--disable', '--enable'].includes(x)), extra);
  }
  const partial = RN.RUNNERS.codex.argv({ cwd: '/tmp/repo', extra: ['--enable', 'apps'] });
  assert.ok(partial.includes('--ignore-user-config'));
  assert.deepEqual(partial.filter((x, i) => partial[i - 1] === '--disable'), ['plugins']);
});

test('codex mounts repo into a random /tmp dir and never leaks the original folder', async (t) => {
  const f = fixture(t);
  const realRepo = fs.realpathSync(f.repo);
  const linkRepo = path.join(f.dir, 'secret-symlink-name');
  fs.symlinkSync(f.repo, linkRepo);
  const capture = path.join(f.dir, 'codex-capture.json');
  t.after(installRunner(f, 'codex', `
    const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
    const prompt = fs.readFileSync(0, 'utf8');
    const cwd = process.cwd(), realCwd = fs.realpathSync(cwd);
    const gitTop = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).stdout.trim();
    const fileOk = fs.existsSync(path.join(cwd, 'src/a.js'));
    let writeErr = null;
    try { fs.writeFileSync(path.join(cwd, 'probe.txt'), 'x'); } catch (e) { writeErr = e.code; }
    const mountinfo = fs.existsSync('/proc/self/mountinfo') ? fs.readFileSync('/proc/self/mountinfo', 'utf8') : '';
    fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ cwd, realCwd, argv: process.argv.slice(2), prompt, env: process.env, gitTop, fileOk, writeErr, mountinfo }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ seen: path.join(cwd, 'src/a.js') }) } }));
  `));
  const prevEnv = { PWD: process.env.PWD, OLDPWD: process.env.OLDPWD, INIT_CWD: process.env.INIT_CWD, CUSTOM_REPO: process.env.CUSTOM_REPO };
  process.env.PWD = linkRepo;
  process.env.OLDPWD = realRepo;
  process.env.INIT_CWD = linkRepo;
  process.env.CUSTOM_REPO = `${linkRepo}/sub:${realRepo}`;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const prompt = `Repository: ${linkRepo}\nAlso real: ${realRepo}\nRead ${linkRepo}/src/a.js\ngit -C '${linkRepo}' show HEAD:src/a.js\n(repo ${realRepo})\n`;
  const result = await RN.runAgent({ runner: 'codex', prompt, cwd: linkRepo, extra: [], timeoutMs: 10000 });
  assert.equal(result.ok, true, result.error);
  const seen = JSON.parse(fs.readFileSync(capture, 'utf8'));
  const flagC = seen.argv[seen.argv.indexOf('-C') + 1];
  assert.match(seen.cwd, /^\/tmp\/[0-9a-f]{24}$/);
  assert.equal(seen.realCwd, seen.cwd);
  assert.equal(flagC, seen.cwd);
  assert.equal(seen.gitTop, seen.cwd);
  assert.equal(seen.fileOk, true);
  assert.equal(seen.writeErr, 'EROFS');
  assert.equal(seen.env.PWD, seen.cwd);
  assert.equal(seen.env.OLDPWD, undefined);
  assert.equal(seen.env.INIT_CWD, undefined);
  assert.equal(seen.env.CUSTOM_REPO, `${seen.cwd}/sub:${seen.cwd}`);
  for (const leaked of [linkRepo, realRepo, path.basename(linkRepo)]) {
    assert.ok(!seen.cwd.includes(leaked), `cwd leaked ${leaked}`);
    assert.ok(!seen.realCwd.includes(leaked), `realCwd leaked ${leaked}`);
    assert.ok(!seen.argv.join(' ').includes(leaked), `argv leaked ${leaked}`);
    assert.ok(!seen.prompt.includes(leaked), `prompt leaked ${leaked}: ${seen.prompt}`);
    assert.ok(!seen.mountinfo.includes(leaked), `mountinfo leaked ${leaked}`);
  }
  for (const [k, v] of Object.entries(seen.env)) {
    if (typeof v !== 'string') continue;
    assert.ok(!v.includes(linkRepo), `env.${k} leaked ${linkRepo}`);
    assert.ok(!v.includes(realRepo), `env.${k} leaked ${realRepo}`);
  }
  // Mount directory must be unmounted and removed after codex exits.
  assert.equal(fs.existsSync(seen.cwd), false);
  // Mount path returned by codex is normalized back to the caller's repo path.
  assert.equal(JSON.parse(result.text).seen, path.join(linkRepo, 'src/a.js'));
});

test('codex network triage and full modes isolate repo under /tmp and leave non-codex runners unchanged', async (t) => {
  const f = fixture(t);
  const realRepo = fs.realpathSync(f.repo);
  const capture = path.join(f.dir, 'capture.json');
  t.after(installRunner(f, 'codex', `
    const fs = require('node:fs'), path = require('node:path');
    const prompt = fs.readFileSync(0, 'utf8');
    const m = prompt.match(/Repository: (\\S+)/);
    const repoArg = m ? m[1] : null;
    let writable = false;
    if (repoArg) { try { fs.writeFileSync(path.join(repoArg, 'cow.txt'), 'ok'); writable = true; } catch (e) { writable = false; } }
    fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), prompt, repoArg, repoReadable: !!(repoArg && fs.existsSync(path.join(repoArg, 'src/a.js'))), writable }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
  `));
  // Network triage: -C is scratch, repo is mounted read-only at random /tmp dir
  let res = await RN.runAgent({ runner: 'codex', prompt: `Repository: ${f.repo}\n`, cwd: f.repo, network: true, full: false, timeoutMs: 10000 });
  assert.equal(res.ok, true, res.error);
  let seen = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.match(seen.cwd, /^\/tmp\/bug-scan-net-/);
  assert.match(seen.repoArg, /^\/tmp\/[0-9a-f]{24}$/);
  assert.equal(seen.repoReadable, true);
  assert.equal(seen.writable, false);
  assert.ok(!seen.prompt.includes(f.repo) && !seen.prompt.includes(realRepo));
  assert.equal(fs.existsSync(seen.cwd), false);
  assert.equal(fs.existsSync(seen.repoArg), false);

  // Full mode: CoW mount allows writes without mutating original repo or leaking path
  res = await RN.runAgent({ runner: 'codex', prompt: `Repository: ${f.repo}\n`, cwd: f.repo, full: true, timeoutMs: 10000 });
  assert.equal(res.ok, true, res.error);
  seen = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.match(seen.cwd, /^\/tmp\/[0-9a-f]{24}$/);
  assert.equal(seen.repoArg, seen.cwd);
  assert.equal(seen.writable, true);
  assert.equal(fs.existsSync(path.join(f.repo, 'cow.txt')), false);
  assert.equal(fs.existsSync(seen.cwd), false);

  // Non-codex runner keeps original repo directory directly
  const claudeCap = path.join(f.dir, 'claude-capture.json');
  t.after(installRunner(f, 'claude', `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(claudeCap)}, JSON.stringify({ cwd: process.cwd(), prompt: fs.readFileSync(0, 'utf8') }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }));
  `));
  res = await RN.runAgent({ runner: 'claude', prompt: `Repository: ${f.repo}\n`, cwd: f.repo, timeoutMs: 10000 });
  assert.equal(res.ok, true, res.error);
  const claudeSeen = JSON.parse(fs.readFileSync(claudeCap, 'utf8'));
  assert.equal(fs.realpathSync(claudeSeen.cwd), realRepo);
  assert.ok(claudeSeen.prompt.includes(f.repo));
});

test('Codex parser preserves turn.failed and trailing errors after commentary text (#101)', () => {
  const encode = (events) => events.map((e) => JSON.stringify(e)).join('\n');
  const parse = (events) => RN.RUNNERS.codex.parse(encode(events));
  const commentary = { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'Reading files...' } };
  const finalMsg = { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: '{"src/a.js":[]}' } };
  const completed = { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } };

  // Commentary followed by turn.failed must preserve the failure reason
  const failed = parse([commentary, { type: 'turn.failed', error: { message: '429 rate limit exceeded' } }]);
  assert.equal(failed.error, '429 rate limit exceeded');

  // Commentary followed by an unrecovered trailing error event must preserve it
  const trailing = parse([commentary, { type: 'error', message: 'stream disconnected' }]);
  assert.equal(trailing.error, 'stream disconnected');

  // Transient error followed by final_answer and turn.completed succeeds cleanly
  const recovered = parse([commentary, { type: 'error', message: 'Reconnecting...' }, finalMsg, completed]);
  assert.equal(recovered.error, null);
  assert.equal(recovered.text, '{"src/a.js":[]}');
  const retry = { type: 'error', message: 'Reconnecting...' };
  assert.equal(parse([completed, commentary, retry]).error, retry.message);
  assert.equal(parse([retry, completed]).error, null);
  assert.equal(parse([retry, commentary]).error, retry.message);
  assert.equal(parse([retry, finalMsg]).error, null);
});

test('planner context stays structural and omits review-profile text', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a=1;\n' });
  f.profile('p', ['--prompt', 'security']);
  const scan = f.start('p');
  const ctx = f.run(['plan-context', scan]);
  assert.doesNotMatch(ctx, /== REVIEW PROFILE/);
  assert.doesNotMatch(ctx, /security-sensitive|untrusted|injection|exploited/i);
  assert.match(ctx, /== DIRECTORY DIGEST/);
  assert.match(ctx, /== INSTRUCTIONS ==/);
});

test('plan-context --reply omits apply-plan CLI command for headless planners', (t) => {
  const f = fixture(t, { 'src/a.js': 'const a=1;\n' });
  f.profile();
  const scan = f.start();
  const interactive = f.run(['plan-context', scan]);
  const headless = f.run(['plan-context', '--reply', scan]);
  assert.match(interactive, /apply-plan/);
  assert.doesNotMatch(headless, /apply-plan|BUGSCAN_HOME|bug-scan\.js/);
  assert.match(headless, /Reply with exactly one JSON object with this shape:/);
});

test('owned repo globs match GitHub origins only and restore standard Codex claims', (t) => {
  const f = fixture(t);
  const dir = path.join(f.env.XDG_CONFIG_HOME, 'bug-scan');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'owned-repos.json');
  fs.writeFileSync(file, JSON.stringify(['scylladb/*', 'dkropachev/*', 'acme/private-?roject']));
  f.profile('p', ['--model', 'codex:gpt-5.4']);
  const scan = f.start();
  for (const [url, owned] of [
    ['https://github.com/acme/private-project.git', true],
    ['git@github.com:ScyllaDB/foo.git', true],
    ['ssh://git@github.com/dkropachev/bar', true],
    ['https://github.com/scylladb-other/foo', false],
    ['https://othergithub.com/scylladb/foo', false],
    [null, false],
  ]) {
    if (url) f.git('remote', 'set-url', 'origin', url);
    else f.git('remote', 'remove', 'origin');
    const claim = f.run(['claim', '--inline', '--rules', scan, '--owner', 'w']);
    assert.equal(claim.includes('"type":"<type>"'), owned, url);
    f.run(['release', scan, '--owner', 'w']);
  }
  fs.writeFileSync(file, '["*"]');
  assert.match(f.cmd(['claim', scan]).stderr, /owner\/repo globs/);
  assert.equal(f.sql("SELECT id FROM chunks WHERE state='claimed'").length, 0);
});

test('Codex scan claims omit typeList while keeping performance type and triage typeList (#103)', (t) => {
  const src = 'function request(items) { return items.map(cost); }\nfunction cost(value) { return JSON.parse(JSON.stringify(value)); }\n';
  const f = fixture(t, { 'src/a.js': src, 'src/b.js': 'const b = 2;\n' });

  // Codex non-performance scan: inline + rules + reply and non-inline + rules
  f.run(['profile', 'register', 'codex-bug', '--prompt', 'default', '--model', 'codex:gpt-5.4', '--chunk-kb', '8', '--no-plan']);
  const codexScan = f.start('codex-bug');
  const codexInline = f.run(['claim', '--inline', '--rules', '--reply', codexScan, '--owner', 'w1']);
  assert.doesNotMatch(codexInline, /type: exactly one of/);
  assert.doesNotMatch(codexInline, /security: injection|dos: resource exhaustion/);
  assert.doesNotMatch(codexInline, /"type":"<type>"/);
  assert.doesNotMatch(codexInline, /type \(one of the[\s\S]*?fixed types/);
  assert.match(codexInline, /== REVIEWER INSTRUCTIONS ==/);
  assert.match(codexInline, /category: your own short free-form tag/);
  const runMeta = JSON.parse(f.sql('SELECT run_json FROM scans WHERE id=?', codexScan)[0].run_json);
  assert.deepEqual(runMeta.reviewerDrift, []);
  // Release and re-claim in non-inline mode (with --rules, without --reply)
  f.run(['release', codexScan, '--owner', 'w1']);
  const codexList = f.run(['claim', '--rules', codexScan, '--owner', 'w2']);
  assert.doesNotMatch(codexList, /type: exactly one of/);
  assert.doesNotMatch(codexList, /security: injection|dos: resource exhaustion/);
  assert.doesNotMatch(codexList, /"type":"<type>"/);
  assert.doesNotMatch(codexList, /type \(one of the[\s\S]*?fixed types/);
  assert.match(codexList, /category: your own short free-form tag/);
  // Submitting without "type" derives type from category/title
  const chunkId = Number(codexList.match(/^CHUNK (\d+)/m)[1]);
  f.run(['submit', codexScan, chunkId, '--owner', 'w2'], {
    'src/a.js': [{ line: 1, end_line: 1, severity: 'high', category: 'nil-deref', title: 'null pointer dereference in request', detail: 'd', evidence: 'src/a.js:1', confidence: 0.9 }],
    'src/b.js': [],
  });
  const finding = f.sql('SELECT id, type FROM findings ORDER BY id LIMIT 1')[0];
  assert.equal(finding.type, 'crash');

  // Codex performance scan: omits typeList(), keeps "type":"performance" in both inline and non-inline templates
  const fakePerf = require('./fake-runners/performance');
  f.run(['profile', 'register', 'codex-perf', '--prompt', 'performance', '--model', 'codex:gpt-5.4', '--chunk-kb', '40']);
  const perfScan = Number(f.run(['perf', 'scan', '--profile', 'codex-perf', '--prepare', '--hot-paths', 'all']).match(/(?:starting|resuming) performance scan (\d+)/)[1]);
  f.run(['perf', 'discovery-submit', perfScan], JSON.parse(fakePerf('PERFORMANCE DISCOVERY')));
  const perfInline = f.run(['claim', '--inline', '--rules', '--reply', perfScan, '--owner', 'p1']);
  assert.doesNotMatch(perfInline, /type: exactly one of/);
  assert.doesNotMatch(perfInline, /security: injection|dos: resource exhaustion/);
  assert.match(perfInline, /"type":"performance"/);
  assert.match(perfInline, /Use type=performance\./);
  f.run(['release', perfScan, '--owner', 'p1']);
  const perfList = f.run(['claim', '--rules', perfScan, '--owner', 'p2']);
  assert.doesNotMatch(perfList, /type: exactly one of/);
  assert.doesNotMatch(perfList, /security: injection|dos: resource exhaustion/);
  assert.match(perfList, /"type":"performance"/);

  // Non-Codex scan: keeps typeList(), "type":"<type>", and reviewer instruction type clause
  f.run(['profile', 'register', 'claude-bug', '--prompt', 'default', '--model', 'claude-sonnet-4-6', '--chunk-kb', '8', '--no-plan']);
  const claudeScan = f.start('claude-bug');
  const claudeInline = f.run(['claim', '--inline', '--rules', '--reply', claudeScan, '--owner', 'c1']);
  assert.match(claudeInline, /type: exactly one of/);
  assert.match(claudeInline, /security: injection/);
  assert.match(claudeInline, /"type":"<type>"/);
  assert.match(claudeInline, /type \(one of the[\s\S]*?fixed types/);
  f.run(['release', claudeScan, '--owner', 'c1']);
  const claudeList = f.run(['claim', '--rules', claudeScan, '--owner', 'c2']);
  assert.match(claudeList, /type: exactly one of/);
  assert.match(claudeList, /"type":"<type>"/);

  // Codex auto-triage claim keeps typeList()
  const atStart = f.run(['auto-triage', 'start', '--ids', String(finding.id), '--model', 'codex:gpt-5.4']);
  const runId = Number(atStart.match(/auto-triage run (\d+)/)[1]);
  const atClaim = f.run(['auto-triage', 'claim', '--rules', '--reply', String(runId), '--owner', 't1']);
  assert.match(atClaim, /type:.*exactly one of:/);
  assert.match(atClaim, /security: injection/);

  // Codex stage triage keeps full finding type taxonomy
  const triagePromptFile = path.join(f.dir, 'stage-triage-prompt.txt');
  t.after(installRunner(f, 'codex', `
    const fs = require('node:fs');
    if (process.argv.includes('--version')) { console.log('fake-codex 1.0.0'); process.exit(0); }
    fs.writeFileSync(${JSON.stringify(triagePromptFile)}, fs.readFileSync(0, 'utf8'));
    const MCP = require(${JSON.stringify(path.join(ROOT, 'test/fake-runners/mcp-client.js'))});
    (async () => {
      const c = await MCP.client(MCP.config('codex', process.argv.slice(2)));
      try {
        await c.request('tools/call', { name: 'submit_result', arguments: { result: {
          verdict: 'real', severity: 'low', severity_justification:'Only unsupported inputs fail.',
          revised_title:'Mapping fails on invalid inputs', revised_detail:'Non-array inputs lack a map method.',
          type: 'crash', fix_loc: 2, note: 'confirmed',
          evidence: [{ path: 'src/a.js', line: 1, quote: 'function request(items) { return items.map(cost); }' }],
          issue_search: {}, issues: [],
        } } });
      } finally { c.close(); }
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 10 } }));
    })();
  `));
  f.run(['advance', '--scan', codexScan, '--ids', String(finding.id), '--to', 'triage', '--json']);
  const stagePrompt = fs.readFileSync(triagePromptFile, 'utf8');
  assert.match(stagePrompt, /type is crash\|memory-safety\|leak\|concurrency\|data-integrity\|logic\|error-handling\|integer\|validation\|security\|dos\|other/);
});

test('reviewLanes tolerates Codex Daybreak failures below 30% and stops cleanly at >= 30% (#105)', (t) => {
  const files = {};
  for (let i = 1; i <= 12; i++) files[`src/f${String(i).padStart(2, '0')}.js`] = `// file ${i}\n${'const x = 1;\n'.repeat(420)}`;
  const mcpPath = JSON.stringify(path.join(ROOT, 'test/fake-runners/mcp-client.js'));
  const makeFakeCodex = (countFile, mode) => `
    const fs = require('node:fs');
    if (process.argv.includes('--version')) { console.log('fake-codex 1.0.0'); process.exit(0); }
    const prompt = fs.readFileSync(0, 'utf8');
    const n = (fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0) + 1;
    fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
    const failDaybreak = () => {
      console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk. Please apply for Daybreak access.' } }));
      process.exit(1);
    };
    if (${JSON.stringify(mode)} === 'tolerate' && n <= 2) failDaybreak();
    if (${JSON.stringify(mode)} === 'exceed' && n <= 3) failDaybreak();
    if (${JSON.stringify(mode)} === 'non-daybreak') {
      console.log(JSON.stringify({ type: 'turn.failed', error: { message: '429 rate limit exceeded' } }));
      process.exit(1);
    }
    const objKeys = prompt.match(/^Reply with exactly one JSON object[^\\n]*\\n(\\{.*\\})$/m);
    const keys = Object.keys(JSON.parse(objKeys[1].replace(/\\[ \\]/g, '[]')));
    const payload = Object.fromEntries(keys.map((k) => [k, []]));
    const MCP = require(${mcpPath});
    (async () => {
      const c = await MCP.client(MCP.config('codex', process.argv.slice(2)));
      try { await c.request('tools/call', { name: 'submit_result', arguments: { result: payload } }); }
      finally { c.close(); }
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: JSON.stringify(payload) } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
    })();
  `;

  // 1) 2 consecutive Daybreak failures out of 12 chunks (16.7% < 30%): lane survives and finishes remaining 10 chunks
  {
    const f = fixture(t, files);
    const countFile = path.join(f.dir, 'count-tolerate');
    t.after(installRunner(f, 'codex', makeFakeCodex(countFile, 'tolerate')));
    f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:gpt-5.4', '--chunk-kb', '8', '--no-plan']);
    const scan = f.start('p');
    assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='pending'", scan)[0].n, 12);
    const r = f.cmd(['run', scan, '--concurrency', '1']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 12);
    assert.match(r.stdout, /skipped \(Codex Daybreak\/cybersecurity-risk refusal/);
    assert.match(r.stdout, /done: 10 chunk\(s\) reviewed, 0 finding\(s\), 2 failed agent\(s\), 2 Daybreak-skipped/);
    assert.doesNotMatch(r.stdout, /lane stops after 2 failures in a row/);
    assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='done'", scan)[0].n, 10);
    assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='void'", scan)[0].n, 2);
    assert.equal(f.sql("SELECT COUNT(*) n FROM files WHERE scan_id=? AND state='reviewed'", scan)[0].n, 10);
    assert.equal(f.sql("SELECT COUNT(*) n FROM files WHERE scan_id=? AND state='pending'", scan)[0].n, 2);
  }

  // 2) 3 Daybreak failures out of first 10 runs (30% >= 30%): fail-close, stops scan cleanly before chunks 11-12
  {
    const f = fixture(t, files);
    const countFile = path.join(f.dir, 'count-exceed');
    t.after(installRunner(f, 'codex', makeFakeCodex(countFile, 'exceed')));
    f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:gpt-5.4', '--chunk-kb', '8', '--no-plan']);
    const scan = f.start('p');
    const r = f.cmd(['run', scan, '--concurrency', '1']);
    assert.equal(r.status, 1, `expected fail-close exit 1: ${r.stdout}\n${r.stderr}`);
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 10);
    assert.match(r.stdout, /30% \(3\/10 runs\).*30% tolerance threshold/);
    assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'stopped');
    assert.equal(f.sql("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='pending'", scan)[0].n, 2);
    const stopReason = f.sql('SELECT value FROM config WHERE key=?', `stop_reason:${scan}`)[0]?.value;
    assert.match(stopReason, /Daybreak.*30% \(3\/10 runs\).*30% tolerance threshold/);
    const diag = f.sql("SELECT code, detail FROM diagnostic_events WHERE scan_id=? AND code='daybreak_threshold'", scan);
    assert.equal(diag.length, 1);
    assert.match(diag[0].detail, /30% tolerance threshold/);
  }

  // Owned repos use the checkout and count refusals as ordinary failures.
  {
    const f = fixture(t, files);
    const dir = path.join(f.env.XDG_CONFIG_HOME, 'bug-scan');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'owned-repos.json'), '["acme/*"]');
    const count = path.join(f.dir, 'count-owned');
    t.after(installRunner(f, 'codex', `
      if (process.cwd() !== ${JSON.stringify(f.repo)}) process.exit(1);
      ${makeFakeCodex(count, 'tolerate')}
    `));
    f.profile('p', ['--model', 'codex:gpt-5.4']);
    const result = f.run(['run', f.start(), '--concurrency', '1']);
    assert.match(result, /lane stops after 2 failures in a row/);
    assert.equal(fs.readFileSync(count, 'utf8'), '2');
    assert.doesNotMatch(result, /Daybreak-skipped/);
  }

  for (const [mode,flag] of [['non-daybreak','max-consecutive-failures'],['exceed','daybreak-max-pct']]) {
    const f = fixture(t, files);
    const count = path.join(f.dir, 'calls');
    t.after(installRunner(f, 'codex', makeFakeCodex(count, mode)));
    f.run(['profile','register','p','--prompt','default','--model','codex:gpt-5.4','--chunk-kb','8','--no-plan']);
    f.run(['config','set','run.'+flag,'off','--user']);
    const scan = f.start('p');
    if (mode==='non-daybreak') {
      f.run(['config','set','run.'+flag,'3','--repo']);
      assert.match(f.run(['run',scan,'--concurrency','1']),/lane stops after 3 failures in a row/);
      assert.equal(fs.readFileSync(count,'utf8'),'3');
      f.run(['resume','--scan',scan,'--concurrency','1','--'+flag,'off','--json']);
      assert.ok(Number(fs.readFileSync(count,'utf8')) > 10);
      assert.equal(JSON.parse(f.run(['config','show','--json'])).results.failureLimits[flag].value,3);
    } else {
      f.run(['run',scan,'--concurrency','1']);
      assert.equal(fs.readFileSync(count,'utf8'),'12');
    }
  }

  // 3) Non-Daybreak errors still stop a lane after 2 consecutive failures
  {
    const f = fixture(t, files);
    const countFile = path.join(f.dir, 'count-nondaybreak');
    t.after(installRunner(f, 'codex', makeFakeCodex(countFile, 'non-daybreak')));
    f.run(['profile', 'register', 'p', '--prompt', 'default', '--model', 'codex:gpt-5.4', '--chunk-kb', '8', '--no-plan']);
    const scan = f.start('p');
    const r = f.cmd(['run', scan, '--concurrency', '1']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 2);
    assert.match(r.stdout, /lane stops after 2 failures in a row/);
    assert.equal(f.sql('SELECT status FROM scans WHERE id=?', scan)[0].status, 'active');
    assert.equal(f.sql('SELECT value FROM config WHERE key=?', `stop_reason:${scan}`).length, 0);
  }
});

test('removed gemini CLI runner is rejected cleanly without rerouting to claude while legacy gemini: pricing replays accurately', async (t) => {
  assert.deepEqual(RN.splitModel('gemini:gemini-3.1-pro-preview'), { runner: 'gemini', model: 'gemini-3.1-pro-preview' });
  assert.throws(() => RN.resolve({ flagRunner: 'gemini' }), /runner 'gemini' has been removed.*agy:/);
  assert.throws(() => RN.resolve({ flagModel: 'gemini:gemini-3.1-pro-preview' }), /runner 'gemini' has been removed.*agy:/);
  assert.throws(() => RN.resolve({ storedRunner: 'gemini', storedModel: 'gemini:gemini-3.1-pro-preview' }), /runner 'gemini' has been removed.*agy:/);
  assert.throws(() => RN.resolve({ storedModel: 'gemini:gemini-3.1-pro-preview' }), /runner 'gemini' has been removed.*agy:/);
  const runRes = await RN.runAgent({ runner: 'gemini', model: 'gemini-3.1-pro-preview', prompt: 'hi', cwd: os.tmpdir() });
  assert.equal(runRes.ok, false);
  assert.match(runRes.error, /runner 'gemini' has been removed/);

  const f = fixture(t, {
    'src/a.js': 'function a(){return 1;}\n'.repeat(400),
    'src/b.js': 'function b(){return 2;}\n'.repeat(400),
  });
  for (const args of [
    ['profile', 'register', 'g', '--prompt', 'default', '--model', 'gemini:gemini-3.1-pro-preview'],
    ['calibrate', 'start', '--model', 'gemini:gemini-3.1-pro-preview'],
    ['init', 'start', '--models', 'gemini:gemini-3.1-pro-preview'],
  ]) {
    const r = f.cmd(args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr + r.stdout, /runner 'gemini' has been removed/);
  }
  // Legacy stored gemini profile, default_model, calibrations, and init fail explicitly without poisoning claude.
  f.profile('leg');
  f.exec("UPDATE review_profiles SET spec_json=json_set(spec_json,'$.runner','gemini','$.model','gemini:gemini-3.1-pro-preview') WHERE name='leg'");
  const startRes = f.cmd(['start', '--profile', 'leg']);
  assert.notEqual(startRes.status, 0);
  assert.match(startRes.stderr + startRes.stdout, /runner 'gemini' has been removed/);
  const defRes = f.cmd(['profile', 'default', 'leg']);
  assert.notEqual(defRes.status, 0);
  assert.match(defRes.stderr + defRes.stdout, /runner 'gemini' has been removed/);

  // Legacy gemini stage job fails before detach, and legacy gemini scan cannot advance without a supported stage profile.
  f.profile('okp');
  const sid = f.start('okp');
  f.drain(sid, [bug]);
  const prepJob = JSON.parse(f.run(['advance', '--scan', sid, '--all-ready', '--prepare', '--json']));
  const jobId = prepJob.jobs[0].jobId;
  f.exec("UPDATE stage_tasks SET config_json=json_set(config_json,'$.runner','gemini','$.model','gemini:gemini-3.1-pro-preview')");
  const resumeJobRes = f.cmd(['resume', '--job', jobId, '--detach', '--json']);
  assert.notEqual(resumeJobRes.status, 0);
  assert.match(resumeJobRes.stderr + resumeJobRes.stdout, /runner 'gemini' has been removed/);

  f.exec(`UPDATE scans SET options_json=json_set(options_json,'$.runner','gemini','$.model','gemini:gemini-3.1-pro-preview'), profile_id=NULL WHERE id=${sid}`);
  const advRes = f.cmd(['advance', '--scan', sid, '--all-ready', '--prepare', '--json']);
  assert.notEqual(advRes.status, 0);
  assert.match(advRes.stderr + advRes.stdout, /runner 'gemini' has been removed/);

  f.exec("INSERT OR REPLACE INTO config VALUES('default_model','gemini:gemini-3.1-pro-preview')");
  const runnersOut = f.run(['runners'], undefined, { CLAUDECODE: '1' });
  assert.doesNotMatch(runnersOut, /gemini:gemini-3\.1-pro-preview/);
  assert.equal(f.sql("SELECT value FROM config WHERE key='default_model:claude'").length, 0);

  // Stored running gemini calibration & init fail before advancing or detaching.
  f.run(['calibrate', 'start', '--model', 'opus', '--medium', '8', '--sample-kb', '200']);
  const calId = f.sql("SELECT id FROM calibrations WHERE init_opts IS NULL ORDER BY id DESC LIMIT 1")[0]?.id;
  assert.ok(calId, 'calibrate start should create a calibration row on >=16KB fixture');
  f.exec(`UPDATE calibrations SET model='gemini:gemini-3.1-pro-preview', status='running' WHERE id=${calId}`);
  for (const args of [['calibrate', 'next', calId], ['calibrate', 'run', calId, '--detach']]) {
    const r = f.cmd(args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr + r.stdout, /runner 'gemini' has been removed/);
  }
  f.run(['init', 'start', '--models', 'opus', '--efforts', 'low', '--sizes', '8']);
  const initId = f.sql('SELECT MAX(init_id) id FROM calibrations')[0].id;
  f.exec(`UPDATE calibrations SET model='gemini:gemini-3.1-pro-preview', status='running' WHERE init_id=${initId}`);
  for (const args of [['init', 'next', initId], ['init', 'run', initId, '--detach']]) {
    const r = f.cmd(args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr + r.stdout, /runner 'gemini' has been removed/);
  }

  // Legacy gemini:<model> cost replay prices using Google Gemini rates (not PRICE_MAX).
  const src = fs.readFileSync(CLI, 'utf8');
  const pricingStart = src.indexOf('const PRICES = [');
  const pricingEnd = src.indexOf('const HAIKU_55_LONG');
  const usageUsd = vm.runInNewContext(src.slice(pricingStart, pricingEnd) + '\nusageUsd', { RN });
  const legacy = usageUsd('gemini:gemini-3.1-pro-preview', 'gemini', { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 });
  const current = usageUsd('agy:gemini-3.1-pro-preview', 'agy', { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 });
  assert.equal(legacy.fallback, false);
  assert.equal(legacy.usd, current.usd);
  const split = usageUsd('gemini:gemini-3.1-pro-preview', 'gemini', { byModel: { 'gemini-3.1-pro-preview': { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  assert.equal(split.fallback, false);
  assert.ok(split.usd > 0 && split.usd < 10);
  const nullModel = usageUsd(null, 'gemini', { input: 0, output: 1e6, cacheRead: 0, cacheWrite: 0 });
  assert.equal(nullModel.fallback, true);
  assert.ok(nullModel.usd < 50, 'null-model legacy gemini run should use Google vendor fallback, not PRICE_MAX');
});
