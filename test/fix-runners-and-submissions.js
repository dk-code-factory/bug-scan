'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const RN = require('../bin/lib/runners');
const S = require('../bin/lib/submissions');
const CONFIG = require('../bin/lib/submission-config');
const RECOVERY = require('../bin/lib/stage-recovery');
const runnerRequire = require('node:module').createRequire(require.resolve('../bin/lib/runners'));

function submissionFixture(t) {
  const d = new DatabaseSync(':memory:');
  S.migrate(d);
  d.exec('CREATE TABLE results(id TEXT PRIMARY KEY, value TEXT)');
  let depth = 0;
  const tx = (fn) => {
    if (depth) return fn(d);
    d.exec('BEGIN IMMEDIATE');
    depth++;
    try { const r = fn(d); d.exec('COMMIT'); return r; }
    catch (e) { d.exec('ROLLBACK'); throw e; }
    finally { depth--; }
  };
  const service = S.create({ db: () => d, tx });
  t.after(() => { service.close(); d.close(); });
  const open = (tasks, format, progress) => service.open(
    { repository: '/repo', commit: 'pinned', operation: 'scan-1', owner: 'worker-1', stage: 'review' },
    tasks, progress, format,
  );
  return { d, service, open };
}

function runMcpBridge(t, endpoint, session, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-mcp-fix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const credFile = path.join(dir, 'session.json');
  fs.writeFileSync(credFile, JSON.stringify({ endpoint, sessionId: session.id, token: session.token }), { mode: 0o600 });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/submission-mcp.js'), credFile], { stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { try { child.kill('SIGKILL'); } catch {} });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      const responses = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      resolve({ code, stdout, stderr, responses });
    });
    for (const line of lines) child.stdin.write(line + '\n');
    child.stdin.end();
  });
}

// --- Finding #396: Failed Codex unmounts are marked clean and never retried ---
test('#396: failed Codex unmount retains handle and backing stageDir and retries on exit', (t) => {
  const source = fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8');
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-codex-src-'));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));

  let unmountShouldSucceed = false;
  let unmountCalls = 0;
  let exitHandler = null;
  const ctx = {
    module: { exports: {} },
    Buffer, setTimeout, clearTimeout,
    require: (name) => {
      if (name === 'child_process') {
        return {
          spawn: require('node:child_process').spawn,
          spawnSync: (bin, args) => {
            if (bin.endsWith('fuse-overlayfs')) return { status: 0, stdout: '', stderr: '' };
            unmountCalls++;
            return { status: unmountShouldSucceed ? 0 : 1, stdout: '', stderr: unmountShouldSucceed ? '' : 'busy' };
          },
        };
      }
      if (name === 'fs') {
        return {
          ...fs,
          accessSync: (p, mode) => {
            if (/\/(?:fuse-overlayfs|fusermount3|fusermount|umount)$/.test(p)) return;
            return fs.accessSync(p, mode);
          },
          statSync: (p, ...rest) => {
            if (/\/(?:fuse-overlayfs|fusermount3|fusermount|umount)$/.test(p)) return { isFile: () => true };
            return fs.statSync(p, ...rest);
          },
        };
      }
      return runnerRequire(name);
    },
    process: {
      ...process,
      env: { ...process.env, PATH: '/usr/bin:/bin' },
      once: (ev, fn) => { if (ev === 'exit') exitHandler = fn; },
    },
  };
  const exports = vm.runInNewContext(source + '\n({ codexRepoMount, codexMounts });', ctx);
  const handle = exports.codexRepoMount(tmpRepo, { writable: true });
  t.after(() => {
    unmountShouldSucceed = true;
    try { handle.unmount(); } catch {}
  });

  // Extract stageDir created for writable mount (parent of upper/work).
  assert.equal(exports.codexMounts.has(handle), true);
  assert.equal(fs.existsSync(handle.mountDir), true);

  // First unmount fails: handle must stay registered and mountDir must NOT be removed.
  assert.equal(handle.unmount(), false);
  assert.ok(unmountCalls > 0);
  assert.equal(exports.codexMounts.has(handle), true, 'failed unmount must keep handle in codexMounts');
  assert.equal(fs.existsSync(handle.mountDir), true, 'mountDir must remain when unmount fails');

  // Verify stageDir was not deleted while still mounted by checking via another writable mount test below.
  // Now allow unmount to succeed and invoke the exit handler: it must retry and clean up.
  const callsBeforeRetry = unmountCalls;
  unmountShouldSucceed = true;
  assert.ok(exitHandler);
  exitHandler();
  assert.ok(unmountCalls > callsBeforeRetry, 'exit handler must retry failed unmount');
  assert.equal(exports.codexMounts.has(handle), false, 'handle removed after successful unmount');
  assert.equal(fs.existsSync(handle.mountDir), false, 'mountDir removed after successful unmount');
});

test('#396: writable Codex stageDir is preserved on unmount failure and removed on retry', (t) => {
  const source = fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8');
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-codex-stage-'));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));

  let stageDir = null;
  let unmountShouldSucceed = false;
  let rmdirFailOnce = true;
  let unmountCalls = 0;

  const ctx = {
    module: { exports: {} },
    Buffer, setTimeout, clearTimeout,
    require: (name) => {
      if (name === 'child_process') {
        return {
          spawn: require('node:child_process').spawn,
          spawnSync: (bin, args) => {
            if (bin.endsWith('fuse-overlayfs')) {
              const m = String(args[1]).match(/upperdir=([^,]+)\/u,/);
              if (m) stageDir = m[1];
              return { status: 0, stdout: '', stderr: '' };
            }
            unmountCalls++;
            return { status: unmountShouldSucceed ? 0 : 1, stdout: '', stderr: '' };
          },
        };
      }
      if (name === 'fs') {
        return {
          ...fs,
          accessSync: (p, mode) => {
            if (/\/(?:fuse-overlayfs|fusermount3|fusermount|umount)$/.test(p)) return;
            return fs.accessSync(p, mode);
          },
          statSync: (p, ...rest) => {
            if (/\/(?:fuse-overlayfs|fusermount3|fusermount|umount)$/.test(p)) return { isFile: () => true };
            return fs.statSync(p, ...rest);
          },
          rmdirSync: (p) => {
            if (rmdirFailOnce) {
              rmdirFailOnce = false;
              const err = new Error('EBUSY');
              err.code = 'EBUSY';
              throw err;
            }
            return fs.rmdirSync(p);
          },
        };
      }
      return runnerRequire(name);
    },
    process: { ...process, env: { ...process.env, PATH: '/usr/bin:/bin' }, once() {} },
  };
  const exports = vm.runInNewContext(source + '\n({ codexRepoMount, codexMounts });', ctx);
  const handle = exports.codexRepoMount(tmpRepo, { writable: true });
  t.after(() => {
    unmountShouldSucceed = true;
    rmdirFailOnce = false;
    try { handle.unmount(); } catch {}
    if (stageDir) fs.rmSync(stageDir, { recursive: true, force: true });
  });

  assert.ok(stageDir && fs.existsSync(path.join(stageDir, 'u')));
  assert.equal(handle.unmount(), false);
  assert.equal(fs.existsSync(path.join(stageDir, 'u')), true, 'backing upper dir must not be deleted while mounted');
  assert.equal(fs.existsSync(path.join(stageDir, 'w')), true, 'backing work dir must not be deleted while mounted');

  // Unmount now succeeds, but rmdirSync transiently fails once -> handle stays for retry, unmount helper not re-run.
  unmountShouldSucceed = true;
  assert.equal(handle.unmount(), false);
  const callsAfterUnmount = unmountCalls;
  assert.equal(exports.codexMounts.has(handle), true);
  assert.equal(fs.existsSync(stageDir), false, 'stageDir cleaned after unmount succeeded');

  // Second retry removes mountDir without re-calling unmount helpers.
  assert.equal(handle.unmount(), true);
  assert.equal(unmountCalls, callsAfterUnmount, 'already-unmounted dir should not re-run unmount helper');
  assert.equal(exports.codexMounts.has(handle), false);
  assert.equal(fs.existsSync(handle.mountDir), false);
});

// --- Finding #394: Hidden Linux boot ID makes live supervisors appear dead ---
test('#394: processIdentity falls back when /proc/sys/kernel/random/boot_id is absent on Linux', () => {
  const source = fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8');
  function evalIdentity(files) {
    const mod = { exports: {} };
    vm.runInNewContext(source, {
      module: mod,
      Buffer, setTimeout, clearTimeout,
      require: (name) => name === 'fs' ? {
        ...fs,
        readFileSync: (p, enc) => {
          if (Object.hasOwn(files, p)) {
            if (files[p] instanceof Error) throw files[p];
            return files[p];
          }
          const e = new Error(`ENOENT: ${p}`);
          e.code = 'ENOENT';
          throw e;
        },
      } : runnerRequire(name),
      process: { platform: 'linux', env: {}, once() {} },
    });
    return mod.exports.processIdentity;
  }

  const statLine = (state, start) => `42 (node) ${state} 1 42 42 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0`;
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

  // Normal Linux with boot_id preserves exact format.
  const idNormal = evalIdentity({
    '/proc/42/stat': statLine('S', '123456'),
    '/proc/sys/kernel/random/boot_id': 'boot-uuid-1\n',
  });
  assert.equal(idNormal(42), 'boot-uuid-1:123456');

  // Masked /proc/sys (no boot_id) falls back to /proc/stat btime.
  const idBtime = evalIdentity({
    '/proc/42/stat': statLine('S', '123456'),
    '/proc/sys/kernel/random/boot_id': enoent,
    '/proc/stat': 'cpu 1 2 3\nbtime 1700000000\nprocesses 99\n',
  });
  assert.equal(idBtime(42), 'btime:1700000000:123456');

  // PID-only procfs (neither boot_id nor /proc/stat) still yields stable non-null identity from starttime.
  const idPidOnly = evalIdentity({
    '/proc/42/stat': statLine('S', '123456'),
    '/proc/43/stat': statLine('S', '999999'),
    '/proc/44/stat': statLine('Z', '123456'),
    '/proc/sys/kernel/random/boot_id': enoent,
    '/proc/stat': enoent,
  });
  assert.equal(idPidOnly(42), 'proc:123456');
  assert.equal(idPidOnly(42), 'proc:123456');
  assert.notEqual(idPidOnly(42), idPidOnly(43));
  assert.equal(idPidOnly(44), null, 'zombie still returns null');
  assert.equal(idPidOnly(999), null, 'missing pid still returns null');
});

// --- Finding #395: Agent runner drops process group tracking on unexpected CLI close ---
test('#395: unexpected agent close cleans up surviving detached-stdio process group member and tracks stubborn survivors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-orphan-group-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function waitDead(pid, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!RN.processIdentity(pid)) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return !RN.processIdentity(pid);
  }

  // Case 1: survivor exits on SIGTERM after CLI unexpectedly exits with code 1.
  const pidFile1 = path.join(dir, 'survivor1.pid');
  const fake1 = path.join(dir, 'fake-cli-1');
  fs.writeFileSync(fake1, `#!${process.execPath}
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile1)}, String(child.pid));
    child.unref();
    process.exit(1);
  `, { mode: 0o755 });

  const prevBin = process.env.BUGSCAN_CLAUDE_BIN;
  process.env.BUGSCAN_CLAUDE_BIN = fake1;
  t.after(() => {
    if (prevBin === undefined) delete process.env.BUGSCAN_CLAUDE_BIN;
    else process.env.BUGSCAN_CLAUDE_BIN = prevBin;
  });

  const r1 = await RN.runAgent({ runner: 'claude', prompt: 'test', cwd: dir });
  assert.equal(r1.ok, false);
  const pid1 = Number(fs.readFileSync(pidFile1, 'utf8'));
  t.after(() => { try { process.kill(pid1, 'SIGKILL'); } catch {} });
  assert.equal(await waitDead(pid1), true, 'process group survivor must be terminated on unexpected close');

  // Case 2: stubborn survivor ignores SIGTERM; worker must remain tracked so killAll('SIGKILL') kills it.
  const pidFile2 = path.join(dir, 'survivor2.pid');
  const readyFile2 = path.join(dir, 'survivor2.ready');
  const fake2 = path.join(dir, 'fake-cli-2');
  fs.writeFileSync(fake2, `#!${process.execPath}
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(`
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      fs.writeFileSync(${JSON.stringify(readyFile2)}, 'ready');
      setInterval(() => {}, 1000);
    `)}], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile2)}, String(child.pid));
    child.unref();
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(${JSON.stringify(readyFile2)}) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    process.exit(1);
  `, { mode: 0o755 });

  process.env.BUGSCAN_CLAUDE_BIN = fake2;
  const r2 = await RN.runAgent({ runner: 'claude', prompt: 'test', cwd: dir });
  assert.equal(r2.ok, false);
  const pid2 = Number(fs.readFileSync(pidFile2, 'utf8'));
  t.after(() => { try { process.kill(pid2, 'SIGKILL'); } catch {} });
  // Stubborn survivor ignores SIGTERM, so it is still alive right after close.
  assert.ok(RN.processIdentity(pid2), 'stubborn survivor should still be running before SIGKILL');
  // killAll('SIGKILL') must still track child via terminating set and kill the survivor.
  RN.killAll('SIGKILL');
  assert.equal(await waitDead(pid2), true, 'killAll(SIGKILL) must terminate tracked stubborn survivor');
});

// --- Finding #435: Failed worker stream sizes measure parsed text and truncated stderr tail ---
test('#435: runner stream meters capture full raw stdout/stderr bytes and early signals', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-streams-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fake = path.join(dir, 'fake-codex');
  fs.writeFileSync(fake, `#!${process.execPath}
    // Emit Codex JSONL failure event with NO agent_message (so parsed text is empty).
    process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'submit_result failed' } }) + '\\n');
    // Emit rate limit and split "permission denied" early on stderr, followed by >4KB and >210 chunks of noise.
    process.stderr.write('HTTP 429 too many requests\\n');
    process.stderr.write('permiss');
    process.stderr.write('ion denied\\n');
    for (let i = 0; i < 220; i++) process.stderr.write('noise-chunk-' + String(i).padStart(4, '0') + '-' + 'x'.repeat(20) + '\\n');
    process.exit(1);
  `, { mode: 0o755 });

  const prevBin = process.env.BUGSCAN_CODEX_BIN;
  process.env.BUGSCAN_CODEX_BIN = fake;
  t.after(() => {
    if (prevBin === undefined) delete process.env.BUGSCAN_CODEX_BIN;
    else process.env.BUGSCAN_CODEX_BIN = prevBin;
  });

  const r = await RN.runAgent({ runner: 'codex', prompt: 'test', cwd: dir, mountCodexRepo: false });
  assert.equal(r.ok, false);
  assert.equal(r.text, '', 'Codex turn.failed without agent_message has empty parsed text');
  assert.ok(r.stderrTail.length <= 2000);
  assert.doesNotMatch(r.stderrTail, /429|permission denied/i, 'early signals pushed out of stderrTail');

  const diag = RECOVERY.diagnostics(r, { runner: 'codex', model: 'codex:m1' }, new Date().toISOString());
  assert.ok(diag.stdout.bytes > 40, `expected raw stdout bytes > 40, got ${diag.stdout.bytes}`);
  assert.deepEqual(diag.stdout.signals, ['submit_result']);
  assert.ok(diag.stderr.bytes > 6000, `expected full raw stderr bytes > 6000, got ${diag.stderr.bytes}`);
  assert.deepEqual(diag.stderr.signals, ['rate_limit', 'permission_denied']);

  // retryDelay should also detect the early stderr rate_limit signal even though stderrTail lost it.
  const delay = RECOVERY.retryDelay({
    ...r,
    error: 'exit 1: noise',
    submission: { tasks: [{ attempts: 0 }] },
  }, 1);
  assert.equal(delay, 1000);
});

// --- Finding #475: submitOne re-executes tasks after non-retryable failure ---
test('#475: submitOne refuses resubmission after a non-retryable failure on attempt 1 or 2', (t) => {
  for (const [failOnAttempt, errCode] of [[1, 'search_unavailable'], [2, 'not_found'], [1, 'ownership_lost']]) {
    const f = submissionFixture(t);
    let calls = 0;
    let owns = true;
    const s = f.open([{
      id: 'v1',
      owns: () => owns,
      submit: (payload) => {
        calls++;
        if (calls < failOnAttempt) {
          throw new S.SubmissionError('invalid_result', 'retryable error', 'result', true);
        }
        if (errCode !== 'ownership_lost' && payload.verdict === 'confirmed') {
          throw new S.SubmissionError(errCode, 'terminal failure', 'result', false);
        }
        f.d.prepare('INSERT INTO results VALUES(?,?)').run('v1', payload.verdict);
        return payload;
      },
    }]);

    if (failOnAttempt === 2) {
      const pre = f.service.request(s.id, s.token, 'submit_result', { result: { verdict: 'confirmed' } });
      assert.equal(pre.accepted, false);
      assert.equal(pre.outcomes[0].error.retryable, true);
    }
    if (errCode === 'ownership_lost') owns = false;

    const first = f.service.request(s.id, s.token, 'submit_result', { result: { verdict: 'confirmed' } });
    assert.equal(first.accepted, false);
    assert.equal(first.outcomes[0].error.code, errCode);
    assert.equal(first.outcomes[0].error.retryable, false);
    assert.equal(first.error.retryable, false);
    const expectedCalls = errCode === 'ownership_lost' ? 0 : failOnAttempt;
    assert.equal(calls, expectedCalls);

    // Even if ownership flips back or payload changes, terminal failure must NOT re-execute task.submit().
    owns = true;
    const second = f.service.request(s.id, s.token, 'submit_result', { result: { verdict: 'false_positive' } });
    assert.equal(second.accepted, false);
    assert.equal(second.outcomes[0].error.code, errCode);
    assert.equal(second.outcomes[0].error.retryable, false);
    assert.equal(second.error.retryable, false);
    assert.equal(calls, expectedCalls, `task.submit must not run again after ${errCode} on attempt ${failOnAttempt}`);
    assert.equal(f.service.status(s.id).tasks[0].attempts, failOnAttempt, 'attempts must not increment after terminal failure');
    assert.equal(f.d.prepare('SELECT COUNT(*) n FROM results').get().n, 0);
    assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_receipts').get().n, 0);
  }
});

test('#475: cross-session accepted_conflict still allows idempotent matching retry', (t) => {
  const f = submissionFixture(t);
  const expected = { verdict: 'false_positive' };
  const s = f.open([{
    id: 'v1',
    submit: (payload) => {
      if (S.canonical(payload) !== S.canonical(expected)) {
        throw new S.SubmissionError('accepted_conflict', 'accepted verification outcomes cannot be replaced', 'result', false);
      }
      return payload;
    },
  }]);
  const conflict = f.service.request(s.id, s.token, 'submit_result', { result: { verdict: 'confirmed' } });
  assert.equal(conflict.accepted, false);
  assert.equal(conflict.outcomes[0].error.code, 'accepted_conflict');
  assert.equal(conflict.outcomes[0].error.retryable, false);
  const idempotent = f.service.request(s.id, s.token, 'submit_result', { result: expected });
  assert.equal(idempotent.accepted, true);
});

// --- Finding #482: killTree locks out group-leader fallback when child is an unreaped zombie ---
test('#482: killTree signals surviving group members when child is an unreaped Linux zombie', () => {
  const source = fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8');
  const statLine = (pid, ppid, pgid, state, start) =>
    `${pid} (proc) ${state} ${ppid} ${pgid} ${pgid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0`;

  let procEntries = {
    '500': statLine(500, 1, 500, 'Z', '100'),
    '501': statLine(501, 1, 500, 'S', '105'),
    '502': statLine(502, 501, 502, 'S', '106'),
  };
  const signals = [];
  const child = { pid: 500, exitCode: null, signalCode: null, birthIdentity: 'boot-1:100' };

  const runner = vm.runInNewContext(source + '\n({ killTree });', {
    module: { exports: {} },
    Buffer, setTimeout, clearTimeout,
    require: (name) => {
      if (name === 'fs') {
        return {
          ...fs,
          readdirSync: (dir) => dir === '/proc' ? Object.keys(procEntries) : [],
          readFileSync: (p) => {
            if (p === '/proc/sys/kernel/random/boot_id') return 'boot-1\n';
            const m = String(p).match(/^\/proc\/(\d+)\/stat$/);
            if (m && Object.hasOwn(procEntries, m[1])) return procEntries[m[1]];
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
        };
      }
      return runnerRequire(name);
    },
    process: { platform: 'linux', env: {}, once() {}, kill: (pid, sig) => signals.push([pid, sig]) },
  });

  // First SIGTERM hits while 500 is an unreaped zombie: 501 (group member) and 502 (501's child in another group) must be signaled.
  const count1 = runner.killTree(child, 'SIGTERM');
  assert.equal(count1, 2);
  assert.ok(signals.some(([pid, sig]) => pid === 501 && sig === 'SIGTERM'), 'group survivor 501 must receive SIGTERM');
  assert.ok(signals.some(([pid, sig]) => pid === 502 && sig === 'SIGTERM'), 'child of group survivor 502 must receive SIGTERM');

  // After zombie 500 is reaped, SIGKILL escalation must still signal 501 and 502.
  signals.length = 0;
  delete procEntries['500'];
  child.exitCode = 1;
  const count2 = runner.killTree(child, 'SIGKILL');
  assert.equal(count2, 2);
  assert.ok(signals.some(([pid, sig]) => pid === 501 && sig === 'SIGKILL'), 'group survivor 501 must receive SIGKILL');
  assert.ok(signals.some(([pid, sig]) => pid === 502 && sig === 'SIGKILL'), 'child of group survivor 502 must receive SIGKILL');
});

// --- Finding #481: runAgent skips cleanup and rejects on errors during post-mount setup ---
test('#481: runAgent resolves (never rejects) and cleans up prompt dir on post-mount setup errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-setup-err-'));
  const tmpPromptBase = path.join(dir, 'prompts');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fake = path.join(dir, 'fake-opencode');
  fs.writeFileSync(fake, '#!/bin/sh\necho should-not-run\n', { mode: 0o755 });
  const prevBin = process.env.BUGSCAN_OPENCODE_BIN;
  const prevCfg = process.env.OPENCODE_CONFIG_CONTENT;
  process.env.BUGSCAN_OPENCODE_BIN = fake;
  t.after(() => {
    if (prevBin === undefined) delete process.env.BUGSCAN_OPENCODE_BIN;
    else process.env.BUGSCAN_OPENCODE_BIN = prevBin;
    if (prevCfg === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = prevCfg;
  });

  for (const badConfig of ['not-valid-json', 'null']) {
    process.env.OPENCODE_CONFIG_CONTENT = badConfig;
    const r = await RN.runAgent({
      runner: 'opencode',
      prompt: 'x'.repeat(100 * 1024), // triggers large prompt dir creation before r.env(o) throws
      cwd: dir,
      tmpDir: tmpPromptBase,
    });
    assert.equal(r.ok, false);
    assert.equal(r.exit, null);
    assert.ok(r.error && r.error.length > 0);
    const remaining = fs.existsSync(tmpPromptBase) ? fs.readdirSync(tmpPromptBase) : [];
    assert.deepEqual(remaining, [], `prompt directory leaked for OPENCODE_CONFIG_CONTENT=${badConfig}`);
  }
});

test('#481: runAgent unmounts codexMount and cleans submissionConfig when network scratch setup throws', async (t) => {
  const source = fs.readFileSync(path.join(ROOT, 'bin/lib/runners.js'), 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-codex-setup-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let unmounted = false;
  let submissionCleaned = false;
  const fakeCodex = path.join(dir, 'codex');
  fs.writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const mod = { exports: {} };
  vm.runInNewContext(source, {
    module: mod,
    Buffer, setTimeout, clearTimeout,
    require: (name) => {
      if (name === './submission-config') {
        return {
          NAME: 'bug_scan_submission',
          prepare: () => ({ args: [], env: {}, tools: ['submit_result'], cleanup: () => { submissionCleaned = true; } }),
          probe: async () => {},
        };
      }
      if (name === 'child_process') {
        return {
          spawn: require('node:child_process').spawn,
          spawnSync: (bin) => {
            if (bin.endsWith('fuse-overlayfs')) return { status: 0, stdout: '', stderr: '' };
            unmounted = true;
            return { status: 0, stdout: '', stderr: '' };
          },
        };
      }
      if (name === 'fs') {
        return {
          ...fs,
          accessSync: (p, mode) => {
            if (/\/(?:fuse-overlayfs|fusermount3|fusermount|umount)$/.test(p)) return;
            return fs.accessSync(p, mode);
          },
          statSync: (p, ...rest) => {
            if (/\/(?:fuse-overlayfs|fusermount3|fusermount|umount)$/.test(p)) return { isFile: () => true };
            return fs.statSync(p, ...rest);
          },
          mkdtempSync: (prefix) => {
            if (String(prefix).includes('bug-scan-net-')) throw new Error('simulated ENOSPC on scratch');
            return fs.mkdtempSync(prefix);
          },
        };
      }
      return runnerRequire(name);
    },
    process: { ...process, env: { ...process.env, PATH: '/usr/bin:/bin', BUGSCAN_CODEX_BIN: fakeCodex }, once() {} },
  });

  const r = await mod.exports.runAgent({
    runner: 'codex',
    prompt: 'test',
    cwd: dir,
    network: true,
    submission: { endpoint: '/unused.sock', id: 's1', token: 't1' },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /simulated ENOSPC on scratch/);
  assert.equal(unmounted, true, 'codexMount must be unmounted on post-mount setup error');
  assert.equal(submissionCleaned, true, 'submissionConfig must be cleaned on post-mount setup error');
});

// --- Finding #474: Missing child.stdin error listener in MCP probe ---
test('#474: submission-config.probe attaches child.stdin error listener and rejects cleanly on early exit / EPIPE', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-probe-epipe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case 1: Real submission-mcp.js exiting immediately due to missing credential file.
  await assert.rejects(
    CONFIG.probe({ server: { command: process.execPath, args: [path.join(ROOT, 'bin/submission-mcp.js'), path.join(dir, 'missing.json')] } }),
    /required submission MCP initialization failed/,
  );

  // Case 2: Child responds to initialize then closes stdin / exits before tools/list write completes.
  const responder = path.join(dir, 'exit-after-init.js');
  fs.writeFileSync(responder, `
    const readline = require('node:readline');
    readline.createInterface({ input: process.stdin }).once('line', () => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\\n');
      process.stderr.write('bridge crashed after init\\n');
      process.exit(1);
    });
  `);
  await assert.rejects(
    CONFIG.probe({ server: { command: process.execPath, args: [responder] } }),
    /bridge crashed after init|required submission MCP initialization failed/,
  );

  // Case 3: Direct synthetic stdin error event must NOT escape as uncaughtException.
  const { EventEmitter } = require('node:events');
  const source = fs.readFileSync(path.join(ROOT, 'bin/lib/submission-config.js'), 'utf8');
  for (const code of ['EPIPE', 'EIO']) {
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        write() {
          const err = Object.assign(new Error(`write ${code}`), { code });
          setImmediate(() => {
            fakeChild.stdin.emit('error', err);
            if (code === 'EPIPE') fakeChild.emit('exit', 1);
          });
        },
        end() {},
      }),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() {},
    });
    const mod = { exports: {} };
    vm.runInNewContext(source, {
      module: mod,
      setTimeout, clearTimeout,
      require: (name) => name === 'node:child_process' ? { spawn: () => fakeChild } : require(name),
      process, __dirname: path.join(ROOT, 'bin/lib'),
    });
    await assert.rejects(
      mod.exports.probe({ server: { command: 'fake', args: [] } }),
      code === 'EPIPE' ? /required submission MCP initialization failed/ : /write EIO/,
    );
  }
});

// --- Finding #476: startBroker re-dispatches first request on trailing data chunks ---
test('#476: startBroker dispatches only once even when trailing data chunks arrive before EOF', async (t) => {
  const f = submissionFixture(t);
  let submitCalls = 0;
  const s = f.open([{
    id: 'a',
    submit: () => {
      submitCalls++;
      throw new S.SubmissionError('invalid_result', 'rejected', 'result');
    },
  }]);
  const endpoint = await f.service.listen();

  const response = await new Promise((resolve, reject) => {
    const sock = net.createConnection(endpoint);
    let out = '';
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (c) => { out += c; });
    sock.on('end', () => resolve(out));
    sock.on('connect', () => {
      const frame = JSON.stringify({
        sessionId: s.id, token: s.token, method: 'submit_result', args: { result: { bad: 1 } },
      }) + '\n';
      sock.write(frame);
      // Send a trailing chunk on the same connection before closing write side.
      setTimeout(() => {
        if (!sock.destroyed) sock.write('trailing-garbage\n');
        setTimeout(() => { if (!sock.destroyed) sock.end(); }, 20);
      }, 15);
    });
    setTimeout(() => reject(new Error('timed out')), 3000).unref();
  });

  const parsed = JSON.parse(response.trim());
  assert.equal(parsed.accepted, false);
  assert.equal(submitCalls, 1, 'broker must not re-dispatch on trailing chunks');
  assert.equal(f.service.status(s.id).tasks[0].attempts, 1, 'only one attempt must be consumed');
  assert.equal(f.d.prepare('SELECT COUNT(*) n FROM submission_attempts WHERE session_id=?').get(s.id).n, 1);
});

// --- Finding #477: Malformed JSON-RPC sends rawResult and parseError ---
test('#477: submission-mcp sends rawResult and parseError so broker records invalid_json', async (t) => {
  const f = submissionFixture(t);
  const s = f.open([{ id: 'a', submit: (v) => v }]);
  const endpoint = await f.service.listen();

  const res = await runMcpBridge(t, endpoint, s, ['{not-valid-json']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.equal(res.responses.length, 1);
  assert.deepEqual(res.responses[0], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });

  const st = f.service.status(s.id);
  assert.equal(st.tasks[0].attempts, 1);
  assert.equal(st.tasks[0].error.code, 'invalid_json');
  assert.match(st.tasks[0].error.explanation, /^Malformed JSON:/);

  const attempt = f.d.prepare('SELECT payload_json FROM submission_attempts WHERE session_id=? AND task_id=?').get(s.id, 'a');
  const payload = JSON.parse(attempt.payload_json);
  assert.equal(payload.rawResult, '{not-valid-json');
  assert.equal(typeof payload.parseError, 'string');
  assert.equal(Object.hasOwn(payload, 'malformedRequest'), false);
});

// --- Finding #478: Oversized / high-expansion malformed requests fit within broker MAX_BYTES ---
test('#478: submission-mcp bounds oversized and heavily escaped malformed lines so broker records invalid_json', async (t) => {
  const f = submissionFixture(t);
  const s = f.open([{ id: 'a', submit: (v) => v }]);
  const endpoint = await f.service.listen();

  // Case 1: ASCII line strictly exceeding 16 MiB.
  const oversizedAscii = '{' + 'a'.repeat(S.MAX_BYTES + 2048);
  // Case 2: Under 16 MiB raw, but 6x expansion via JSON \u0000 escaping would exceed 16 MiB without bounding.
  const heavilyEscaped = '{' + '\u0000'.repeat(4 * 1024 * 1024);

  const res = await runMcpBridge(t, endpoint, s, [oversizedAscii, heavilyEscaped]);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.equal(res.responses.length, 2);
  for (const resp of res.responses) {
    assert.deepEqual(resp, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }

  const st = f.service.status(s.id);
  assert.equal(st.tasks[0].attempts, 2, 'both oversized/high-expansion malformed requests must be recorded by broker');
  assert.equal(st.tasks[0].error.code, 'invalid_json');
});

// --- Finding #479: Reading r.id without null check throws TypeError on JSON null / skips primitives & arrays ---
test('#479: submission-mcp handles JSON null, primitives, arrays, invalid objects, and notifications per JSON-RPC 2.0', async (t) => {
  const f = submissionFixture(t);
  const s = f.open([{ id: 'a', submit: (v) => v }]);
  const endpoint = await f.service.listen();

  const res = await runMcpBridge(t, endpoint, s, [
    'null',
    '123',
    '"hello"',
    'true',
    '[]',
    '{}',
    JSON.stringify({ jsonrpc: '1.0', id: 7, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), // valid notification -> no response
    JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }),
  ]);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.deepEqual(res.responses, [
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: 7, error: { code: -32600, message: 'Invalid Request' } },
    { jsonrpc: '2.0', id: 9, result: {} },
  ]);
});
