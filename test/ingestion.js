'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin/bug-scan.js');
const FAKE = path.join(ROOT, 'test/fake-runners/fake-agent.js');
const INGESTION = require('../bin/lib/ingestion');
const RN = require('../bin/lib/runners');

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-ingestion-'));
  const repo = path.join(dir, 'repo');
  const bin = path.join(dir, 'bin');
  const store = path.join(dir, 'store');
  const xdg = path.join(dir, 'xdg');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });

  for (const r of ['claude', 'codex', 'agy', 'copilot', 'cursor-agent', 'opencode']) {
    const name = r === 'cursor-agent' ? 'cursor' : r;
    const p = path.join(bin, r);
    fs.writeFileSync(p, `#!/bin/sh\nexec node ${JSON.stringify(FAKE)} ${name} "$@"\n`, { mode: 0o755 });
  }

  fs.writeFileSync(path.join(repo, 'src/buf.c'), '#include "helper.h"\nvoid f(char *b) { free(b); b[0] = 1; }\n');
  fs.writeFileSync(path.join(repo, 'src/helper.h'), 'static inline int helper_fn(int v) { return v * 2; }\n');
  // Create a >24KB source file so default vs. inline/path-only behavior differs cleanly.
  const bigLines = ['#include "helper.h"'];
  for (let i = 1; i <= 1500; i++) {
    bigLines.push(`int func_${i}(int x) { return helper_fn(x) + ${i}; /* padding for large file ingestion test */ }`);
  }
  fs.writeFileSync(path.join(repo, 'src/large.c'), bigLines.join('\n') + '\n');

  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });

  const baseEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    BUGSCAN_HOME: store,
    XDG_CONFIG_HOME: xdg,
    BUGSCAN_DETECT: 'env',
  };
  for (const k of [
    'BUGSCAN_RUNNER', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX',
    'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID',
    'ANTIGRAVITY_CLI', 'ANTIGRAVITY_AGENT', 'COPILOT_CLI', 'COPILOT_AGENT',
    'CURSOR_AGENT', 'CURSOR_CLI', 'OPENCODE', 'BUGSCAN_DISABLE_BUILTIN_INGESTION',
  ]) delete baseEnv[k];

  const run = (args, extraEnv = {}, input = undefined) => {
    const res = spawnSync(process.execPath, [CLI, '-C', repo, ...args], {
      env: { ...baseEnv, ...extraEnv },
      encoding: 'utf8',
      ...(input !== undefined ? { input } : {}),
    });
    return res;
  };
  const runJson = (args, extraEnv = {}) => {
    const res = run(args, extraEnv);
    let json = null;
    try { json = JSON.parse(res.stdout); } catch { /* handled by caller */ }
    return { ...res, json };
  };

  return {
    dir,
    repo,
    bin,
    store,
    xdg,
    baseEnv,
    run,
    runJson,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('normalizeTarget handles runner+bare model, aliases, effort, and conflicts', () => {
  const a = INGESTION.normalizeTarget({ runner: 'codex', model: 'gpt-6.3-astra', effort: 'medium' });
  assert.equal(a.runner, 'codex');
  assert.equal(a.model, 'gpt-6.3-astra');
  assert.equal(a.baseKey, 'codex:gpt-6.3-astra');
  assert.equal(a.exactKey, 'codex:gpt-6.3-astra@medium');

  const b = INGESTION.normalizeTarget({ model: 'codex:gpt-6.3-astra' });
  assert.equal(b.runner, 'codex');
  assert.equal(b.model, 'gpt-6.3-astra');
  assert.equal(b.exactKey, 'codex:gpt-6.3-astra');

  const c = INGESTION.normalizeTarget({ model: 'opus' });
  assert.equal(c.runner, 'claude');
  assert.equal(c.model, 'claude-opus-5-5');
  assert.equal(c.exactKey, 'claude:claude-opus-5-5');

  assert.throws(
    () => INGESTION.normalizeTarget({ runner: 'codex', model: 'agy:gemini-helium-high' }),
    (err) => err.code === 'invalid_configuration' && /conflicts/.test(err.message),
  );
  assert.throws(
    () => INGESTION.normalizeTarget({ runner: 'gemini', model: 'gemini-3.1-pro-preview' }),
    (err) => err.code === 'invalid_configuration' && /removed/.test(err.message),
  );
  assert.throws(
    () => INGESTION.normalizeTarget({ model: 'gemini:gemini-3.1-pro-preview' }),
    (err) => err.code === 'invalid_configuration' && /removed/.test(err.message),
  );
  assert.throws(
    () => INGESTION.normalizeTarget({ runner: 'unknown-cli', model: 'm1' }),
    (err) => err.code === 'invalid_configuration' && /unknown runner/.test(err.message),
  );
});

test('pickBestMode prioritizes maximum real/distinct findings over FP rate', () => {
  // Mode A finds 12 real bugs out of 25 total (high FP), Mode C finds 6 real bugs out of 6 total (0 FP).
  // Ingestion stage selects Mode A because triage filters FPs later.
  const pick = INGESTION.pickBestMode({
    'inline-isolated': { ok: true, completedFiles: 2, realFindings: 12, distinctFindings: 25, totalFindings: 25 },
    'func-chunks-no-tools': { ok: true, completedFiles: 2, realFindings: 6, distinctFindings: 6, totalFindings: 6 },
    'inline-with-tools': { ok: false, completedFiles: 0, realFindings: 99, distinctFindings: 99, totalFindings: 99 },
  });
  assert.equal(pick.winner, 'inline-isolated');
  assert.equal(pick.criterion, 'max_real_findings');

  // When realFindings is absent (discovery-only benchmark), distinctFindings drives the winner.
  const pickDistinct = INGESTION.pickBestMode({
    'inline-isolated': { ok: true, completedFiles: 2, distinctFindings: 4, totalFindings: 10 },
    'inline-with-tools': { ok: true, completedFiles: 2, distinctFindings: 9, totalFindings: 9 },
  });
  assert.equal(pickDistinct.winner, 'inline-with-tools');

  // Deterministic tie-break favors func-chunks-with-tools > func-chunks-no-tools > inline-with-tools > inline-isolated.
  const pickTie = INGESTION.pickBestMode({
    'inline-isolated': { ok: true, completedFiles: 2, distinctFindings: 5 },
    'func-chunks-with-tools': { ok: true, completedFiles: 2, distinctFindings: 5 },
  });
  assert.equal(pickTie.winner, 'func-chunks-with-tools');
});

test('parseBenchmarkFindings parses minimal place|severity|description format and attaches metadata path', () => {
  const output = [
    '| Place | Severity | Short description |',
    '| --- | --- | --- |',
    '- `/abs/other/memory.cc:42` | **high** | Use-after-free in free_page',
    '2. memory.cc:100-115 | critical | Buffer overflow | with pipe inside text',
    '| :250 | med | Missing lock around page_list |',
  ].join('\n');
  const parsed = INGESTION.parseBenchmarkFindings(output, 'src/core/memory.cc', 500);
  assert.ok(parsed);
  assert.equal(parsed.format, 'lines');
  assert.equal(parsed.distinct, 3);
  assert.equal(parsed.findings[0].path, 'src/core/memory.cc');
  assert.equal(parsed.findings[0].line, 42);
  assert.equal(parsed.findings[0].end_line, 42);
  assert.equal(parsed.findings[0].severity, 'high');
  assert.equal(parsed.findings[1].path, 'src/core/memory.cc');
  assert.equal(parsed.findings[1].line, 100);
  assert.equal(parsed.findings[1].end_line, 115);
  assert.equal(parsed.findings[1].severity, 'critical');
  assert.match(parsed.findings[1].title, /with pipe inside text/);
  assert.equal(parsed.findings[2].path, 'src/core/memory.cc');
  assert.equal(parsed.findings[2].line, 250);
  assert.equal(parsed.findings[2].severity, 'medium');

  const empty = INGESTION.parseBenchmarkFindings('No findings found.', 'src/core/memory.cc', 500);
  assert.deepEqual(empty, { total: 0, distinct: 0, findings: [], format: 'empty' });
});

test('resolve precedence: explicit override > repo > user > builtin > unassessed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-ing-unit-'));
  try {
    const db = new DatabaseSync(path.join(dir, 'test.db'));
    db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const env = { XDG_CONFIG_HOME: path.join(dir, 'xdg') };
    const getDb = () => db;

    // 1. Built-in reference assessment resolves automatically.
    const builtin = INGESTION.resolve(getDb, { runner: 'codex', model: 'gpt-6.3-astra', env });
    assert.equal(builtin.status, 'assessed');
    assert.equal(builtin.assessed, true);
    assert.equal(builtin.assessment_required, false);
    assert.equal(builtin.method, 'func-chunks-no-tools');
    assert.equal(builtin.source, 'builtin');

    // 2. Unassessed model+harness returns assessment_required with choices & advisory.
    const unassessed = INGESTION.resolve(getDb, { runner: 'codex', model: 'unseen-model', env });
    assert.equal(unassessed.status, 'assessment_required');
    assert.equal(unassessed.assessed, false);
    assert.equal(unassessed.assessment_required, true);
    assert.equal(unassessed.method, 'default');
    assert.match(unassessed.advisory, /may be suboptimal/i);
    assert.equal(unassessed.choices.length, 2);
    assert.equal(unassessed.choices[0].id, 'run_benchmark');
    assert.equal(unassessed.choices[1].id, 'use_default');

    // 3. User store overrides builtin.
    INGESTION.save(getDb, { runner: 'codex', model: 'gpt-6.3-astra' }, { method: 'inline-with-tools' }, { user: true, env });
    const userRes = INGESTION.resolve(getDb, { runner: 'codex', model: 'gpt-6.3-astra', env });
    assert.equal(userRes.source, 'user');
    assert.equal(userRes.method, 'inline-with-tools');

    // 4. Repo store overrides user store.
    INGESTION.save(getDb, { runner: 'codex', model: 'gpt-6.3-astra' }, { method: 'func-chunks-with-tools' }, { user: false, env });
    const repoRes = INGESTION.resolve(getDb, { runner: 'codex', model: 'gpt-6.3-astra', env });
    assert.equal(repoRes.source, 'repo');
    assert.equal(repoRes.method, 'func-chunks-with-tools');

    // 5. Explicit --ingestion override wins over repo store.
    const override = INGESTION.resolve(getDb, { runner: 'codex', model: 'gpt-6.3-astra', flag: 'inline-isolated', env });
    assert.equal(override.source, 'override');
    assert.equal(override.method, 'inline-isolated');
    assert.equal(override.explicit, true);

    // 6. Saving default records default_accepted (still carries advisory, no longer blocks).
    INGESTION.save(getDb, { runner: 'codex', model: 'unseen-model' }, { method: 'default' }, { user: true, env });
    const defAccepted = INGESTION.resolve(getDb, { runner: 'codex', model: 'unseen-model', env });
    assert.equal(defAccepted.status, 'default_accepted');
    assert.equal(defAccepted.assessed, false);
    assert.equal(defAccepted.assessment_required, false);
    assert.equal(defAccepted.method, 'default');
    assert.match(defAccepted.advisory, /may be suboptimal/i);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI ingestion check/set/unset/list and scan --require-ingestion gate', () => {
  const fx = makeFixture();
  try {
    // Register a profile with an unassessed model+harness.
    const reg = fx.run(['profile', 'register', 'p-unassessed', '--prompt', 'default', '--model', 'codex:custom-m1', '--no-plan', '--chunk-kb', '64']);
    assert.equal(reg.status, 0, reg.stderr);

    // 1. ingestion check reports assessment_required.
    const chk = fx.runJson(['ingestion', 'check', '--profile', 'p-unassessed', '--json']);
    assert.equal(chk.status, 0, chk.stderr);
    assert.equal(chk.json.status, 'assessment_required');
    assert.equal(chk.json.assessment_required, true);
    assert.equal(chk.json.key, 'codex:custom-m1');
    assert.equal(chk.json.choices.length, 2);

    // 2. scan --require-ingestion refuses unassessed model+harness with choices & advisory.
    const blocked = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-unassessed', '--require-ingestion', '--json']);
    assert.notEqual(blocked.status, 0);
    assert.equal(blocked.json.error.code, 'ingestion_assessment_required');
    assert.match(blocked.json.error.message, /may be suboptimal/i);
    assert.equal(blocked.json.error.details.choices.length, 2);

    // 3. Passing --ingestion default explicitly satisfies --require-ingestion with advisory.
    const dryDefault = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-unassessed', '--require-ingestion', '--ingestion', 'default', '--dry-run', '--json']);
    assert.equal(dryDefault.status, 0, dryDefault.stderr);
    assert.equal(dryDefault.json.ingestion.method, 'default');
    assert.equal(dryDefault.json.ingestion.assessment_required, false);
    assert.match(dryDefault.json.ingestion.advisory, /may be suboptimal/i);

    // 4. Built-in assessed model (codex:gpt-6.3-astra) passes --require-ingestion automatically with func-chunks-no-tools.
    const regAstra = fx.run(['profile', 'register', 'p-astra', '--prompt', 'default', '--model', 'codex:gpt-6.3-astra', '--no-plan', '--chunk-kb', '64']);
    assert.equal(regAstra.status, 0, regAstra.stderr);
    const dryAstra = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-astra', '--require-ingestion', '--dry-run', '--json']);
    assert.equal(dryAstra.status, 0, dryAstra.stderr);
    assert.equal(dryAstra.json.ingestion.method, 'func-chunks-no-tools');
    assert.equal(dryAstra.json.ingestion.source, 'builtin');
    assert.equal(dryAstra.json.ingestion.assessed, true);

    // 5. ingestion set / list / unset work at user and repo scopes.
    const setUser = fx.runJson(['ingestion', 'set', 'inline-with-tools', '--runner', 'codex', '--model', 'custom-m1', '--user', '--json']);
    assert.equal(setUser.status, 0, setUser.stderr);
    assert.equal(setUser.json.method, 'inline-with-tools');
    assert.equal(setUser.json.scope, 'user');

    const chkAfterSet = fx.runJson(['ingestion', 'check', '--profile', 'p-unassessed', '--json']);
    assert.equal(chkAfterSet.status, 0, chkAfterSet.stderr);
    assert.equal(chkAfterSet.json.assessed, true);
    assert.equal(chkAfterSet.json.method, 'inline-with-tools');
    assert.equal(chkAfterSet.json.source, 'user');

    const listed = fx.runJson(['ingestion', 'list', '--json']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.ok(listed.json.results.some((r) => r.key === 'codex:custom-m1' && r.scope === 'user' && r.method === 'inline-with-tools'));
    assert.ok(listed.json.results.some((r) => r.key === 'codex:gpt-6.3-astra' && r.scope === 'builtin'));

    const unset = fx.runJson(['ingestion', 'unset', '--runner', 'codex', '--model', 'custom-m1', '--user', '--json']);
    assert.equal(unset.status, 0, unset.stderr);
    assert.equal(unset.json.removed, true);

    // 6. --repo works cleanly as a trailing boolean flag without consuming the next arg.
    const setRepoTrailing = fx.run(['ingestion', 'set', 'inline-isolated', '--runner', 'codex', '--model', 'repo-flag-m', '--repo']);
    assert.equal(setRepoTrailing.status, 0, setRepoTrailing.stderr);
    const chkRepo = fx.runJson(['ingestion', 'check', '--runner', 'codex', '--model', 'repo-flag-m', '--json']);
    assert.equal(chkRepo.status, 0, chkRepo.stderr);
    assert.equal(chkRepo.json.source, 'repo');
    assert.equal(chkRepo.json.method, 'inline-isolated');
  } finally {
    fx.cleanup();
  }
});

test('end-to-end ingestion benchmark picks highest-recall mode, persists it, and scan uses it', () => {
  const fx = makeFixture();
  try {
    const reg = fx.run(['profile', 'register', 'p-bench', '--prompt', 'default', '--model', 'codex:bench-model', '--no-plan', '--chunk-kb', '64']);
    assert.equal(reg.status, 0, reg.stderr);

    // Dry-run preview returns large sample file and criterion.
    const dry = fx.runJson(['ingestion', 'benchmark', '--profile', 'p-bench', '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(dry.json.status, 'preview');
    assert.equal(dry.json.criterion, 'max_real_findings');
    assert.equal(dry.json.sampleFiles[0].path, 'src/large.c');

    // Run actual benchmark across the default matrix (whole-file + 24KB & 48KB function chunks)
    // with inline-isolated uncovering the most findings.
    const cwdLog = path.join(fx.dir, 'cwds.log');
    const argvLog = path.join(fx.dir, 'argv.log');
    const bench = fx.runJson(
      ['ingestion', 'benchmark', '--profile', 'p-bench', '--files', 'src/large.c', '--user', '--json'],
      {
        FAKE_INGESTION_MODE_COUNTS: JSON.stringify({
          'inline-isolated': 9,
          'inline-with-tools': 4,
          'func-chunks-no-tools': 1,
          'func-chunks-with-tools': 1,
        }),
        FAKE_CWD_LOG: cwdLog,
        FAKE_LOG: argvLog,
      },
    );
    assert.equal(bench.status, 0, bench.stderr);
    assert.equal(bench.json.status, 'assessed');
    assert.equal(bench.json.winner, 'inline-isolated');
    assert.equal(bench.json.modes['inline-isolated'].distinctFindings, 9);
    assert.equal(bench.json.modes['func-chunks-with-tools@24kb'].distinctFindings, 6); // 1 per ~24KB chunk * 6 chunks
    assert.equal(bench.json.modes['func-chunks-with-tools@48kb'].distinctFindings, 3); // 1 per ~48KB chunk * 3 chunks

    // Verify isolated modes (1 inline-isolated + 6+3 func-chunks-no-tools) ran in empty bug-scan-iso-* dirs
    // and were cleaned up, while repo modes (1 inline-with-tools + 6+3 func-chunks-with-tools) ran in the repo.
    const cwds = fs.readFileSync(cwdLog, 'utf8').trim().split('\n').map((l) => l.split('\t')[1]);
    assert.equal(cwds.length, 20); // 1 + 1 + (6+3) + (6+3)
    const isoCwds = cwds.filter((d) => /^bug-scan-iso-/.test(path.basename(d)));
    const repoCwds = cwds.filter((d) => !/^bug-scan-iso-/.test(path.basename(d)));
    assert.equal(isoCwds.length, 10);
    assert.equal(repoCwds.length, 10);
    for (const d of isoCwds) {
      assert.equal(fs.existsSync(d), false, 'isolated temp dir must be cleaned up after run');
    }

    // Now scan --require-ingestion succeeds automatically and persists the picked ingestion method.
    const scanRes = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-bench', '--require-ingestion', '--json']);
    assert.equal(scanRes.status, 0, scanRes.stderr);
    assert.equal(scanRes.json.status, 'done');
    assert.equal(scanRes.json.ingestion.method, 'inline-isolated');
    assert.equal(scanRes.json.ingestion.source, 'user');
    assert.equal(scanRes.json.ingestion.assessed, true);
  } finally {
    fx.cleanup();
  }
});

test('claim --inline honors ingestion modes on large (>24KB) and small files', () => {
  const fx = makeFixture();
  try {
    const reg = fx.run(['profile', 'register', 'p-claim', '--prompt', 'default', '--model', 'codex:claim-model', '--no-plan', '--chunk-kb', '128']);
    assert.equal(reg.status, 0, reg.stderr);
    const prep = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-claim', '--prepare', '--json']);
    assert.equal(prep.status, 0, prep.stderr);
    const scanId = String(prep.json.scanId);

    const checkClaim = (mode, expectInline) => {
      const claim = fx.run(['claim', scanId, '--inline', '--rules', '--reply', '--owner', `w-${mode}`, '--ingestion', mode]);
      assert.equal(claim.status, 0, claim.stderr);
      if (expectInline) {
        assert.match(claim.stdout, /== CODE TO REVIEW/);
        assert.match(claim.stdout, /int func_1200/);
      } else {
        assert.match(claim.stdout, /== FILES TO REVIEW/);
        assert.doesNotMatch(claim.stdout, /int func_1200/);
      }
      const rel = fx.run(['release', scanId, '--owner', `w-${mode}`]);
      assert.equal(rel.status, 0, rel.stderr);
    };

    // Total chunk is >24KB (src/large.c is ~155KB):
    // Unassessed `default` now defaults to func-chunks-with-tools (inline function-boundary chunks)
    // for non-agy harnesses and func-chunks-no-tools (inline, hidden path) for agy.
    checkClaim('default', true);
    checkClaim('inline-isolated', true);
    checkClaim('inline-with-tools', true);
    checkClaim('func-chunks-no-tools', true);
    checkClaim('func-chunks-with-tools', true);
  } finally {
    fx.cleanup();
  }
});

test('runners.js enforces no-tools restrictions and stripping for inline-isolated and func-chunks-no-tools across CLIs', async () => {
  const fx = makeFixture();
  const prevPath = process.env.PATH;
  const prevLog = process.env.FAKE_LOG;
  const prevCwdLog = process.env.FAKE_CWD_LOG;
  const argvLog = path.join(fx.dir, 'runner-argv.log');
  const cwdLog = path.join(fx.dir, 'runner-cwd.log');
  process.env.PATH = `${fx.bin}:${prevPath}`;
  process.env.FAKE_LOG = argvLog;
  process.env.FAKE_CWD_LOG = cwdLog;
  try {
    // Claude: func-chunks-no-tools strips system prompt and all built-in tools in an empty isolated dir.
    const rClaude = await RN.runAgent({
      runner: 'claude',
      model: 'claude-sonnet-5-5',
      prompt: 'PING',
      cwd: fx.repo,
      ingestion: 'func-chunks-no-tools',
      tmpDir: path.join(fx.dir, 'tmp'),
    });
    assert.equal(rClaude.ok, true, rClaude.error);
    assert.equal(rClaude.text.trim(), 'PONG');

    // Antigravity (agy): inline-isolated runs in empty isolated dir with empty tool allowlist.
    const rAgy = await RN.runAgent({
      runner: 'agy',
      model: 'gemini-helium-high',
      prompt: 'PING',
      cwd: fx.repo,
      ingestion: 'inline-isolated',
      tmpDir: path.join(fx.dir, 'tmp'),
    });
    assert.equal(rAgy.ok, true, rAgy.error);
    assert.equal(rAgy.text.trim(), 'PONG');

    const lines = fs.readFileSync(argvLog, 'utf8').trim().split('\n');
    const claudeLine = lines.find((l) => l.startsWith('claude '));
    const agyLine = lines.find((l) => l.startsWith('agy '));
    assert.ok(claudeLine && claudeLine.includes('--system-prompt') && claudeLine.includes('--tools'), claudeLine);
    assert.ok(!claudeLine.includes('Read,Glob,Grep'), `expected file tools stripped: ${claudeLine}`);
    assert.ok(agyLine && agyLine.includes('--settings'), agyLine);
    assert.ok(!agyLine.includes('read_file(*)'), `expected agy read_file stripped: ${agyLine}`);

    // Codex zero-tool mode strips model_instructions_file, shell_tool & unified_exec at schema level.
    const rCodex = await RN.runAgent({
      runner: 'codex',
      model: 'gpt-6.2-sol',
      prompt: 'PING',
      cwd: fx.repo,
      ingestion: 'inline-isolated',
      mountCodexRepo: false,
      tmpDir: path.join(fx.dir, 'tmp'),
    });
    assert.equal(rCodex.ok, true, rCodex.error);
    const codexLine = fs.readFileSync(argvLog, 'utf8').trim().split('\n').find((l) => l.startsWith('codex '));
    assert.ok(codexLine && codexLine.includes('--disable shell_tool') && codexLine.includes('--disable unified_exec'), codexLine);
    const instrMatch = codexLine.match(/model_instructions_file="([^"]+)"/);
    assert.ok(instrMatch, `expected model_instructions_file in codex argv: ${codexLine}`);
    assert.equal(fs.existsSync(instrMatch[1]), false, 'temp model_instructions_file should be cleaned up after run');

    const cwds = fs.readFileSync(cwdLog, 'utf8').trim().split('\n').map((l) => l.split('\t'));
    for (const [, dir] of cwds) {
      assert.notEqual(path.resolve(dir), path.resolve(fx.repo));
      assert.equal(fs.existsSync(dir), false, 'isolated temp dir should be deleted');
    }
  } finally {
    process.env.PATH = prevPath;
    if (prevLog === undefined) delete process.env.FAKE_LOG; else process.env.FAKE_LOG = prevLog;
    if (prevCwdLog === undefined) delete process.env.FAKE_CWD_LOG; else process.env.FAKE_CWD_LOG = prevCwdLog;
    fx.cleanup();
  }
});

test('config/ingestion-defaults.json registry, staleness detection, and function-boundary chunker', () => {
  assert.ok(INGESTION.BUILTIN['codex:gpt-6.3-astra']);
  assert.equal(INGESTION.BUILTIN['codex:gpt-6.3-astra'].method, 'func-chunks-no-tools');
  assert.equal(INGESTION.BUILTIN['codex:gpt-6.2-sol'].method, 'func-chunks-with-tools');
  assert.equal(INGESTION.BUILTIN['agy:gemini-helium-high'].method, 'func-chunks-no-tools');
  assert.equal(INGESTION.BUILTIN['claude:claude-opus-5-6'].method, 'func-chunks-with-tools');
  assert.equal(INGESTION.BUILTIN['claude:claude-fable-5-2'].method, 'func-chunks-with-tools');

  const st1 = INGESTION.stalenessInfo({ promptVersion: 'old-v0', runnerVersion: '1.0' }, '2.0');
  assert.equal(st1.stale, true);
  assert.match(st1.staleReason, /promptVersion/);
  assert.match(st1.staleReason, /runnerVersion/);

  // C++ file with namespace + class + multi-line functions: chunker must never split mid-function!
  const cpp = ['namespace ns {', 'class Engine {'];
  const fnRanges = [];
  for (let f = 0; f < 40; f++) {
    const start = cpp.length + 1;
    cpp.push(`  int method_${f}(int x) {`);
    for (let k = 0; k < 45; k++) cpp.push(`    x += ${k};`);
    cpp.push('    return x;');
    cpp.push('  }');
    const end = cpp.length;
    fnRanges.push([start, end]);
    cpp.push('');
  }
  cpp.push('};', '}');
  const cppChunks = INGESTION.chunkFileByFunctions(cpp, { chunkKb: 10, filePath: 'src/engine.cc' });
  assert.ok(cppChunks.length >= 2 && cppChunks.length <= 4, `expected 2-4 chunks, got ${cppChunks.length}`);
  assert.equal(cppChunks[0].start, 1);
  assert.equal(cppChunks[cppChunks.length - 1].end, cpp.length);
  for (let i = 1; i < cppChunks.length; i++) {
    assert.equal(cppChunks[i].start, cppChunks[i - 1].end + 1, 'chunks must be contiguous and non-overlapping');
    const cut = cppChunks[i - 1].end;
    for (const [s, e] of fnRanges) {
      assert.ok(!(cut >= s && cut < e), `cut at line ${cut} must not split method [${s}, ${e}]`);
    }
  }

  // Python indentation-delimited file: chunker must never split mid-function!
  const py = ['import os', ''];
  const pyRanges = [];
  for (let f = 0; f < 40; f++) {
    const start = py.length + 1;
    py.push(`def func_${f}(x):`);
    for (let k = 0; k < 45; k++) py.push(`    x += ${k}`);
    py.push('    return x');
    const end = py.length;
    pyRanges.push([start, end]);
    py.push('');
  }
  const pyChunks = INGESTION.chunkFileByFunctions(py, { chunkKb: 10, filePath: 'app/worker.py' });
  assert.ok(pyChunks.length >= 2);
  for (let i = 1; i < pyChunks.length; i++) {
    const cut = pyChunks[i - 1].end;
    for (const [s, e] of pyRanges) {
      assert.ok(!(cut >= s && cut < e), `python cut at line ${cut} must not split def [${s}, ${e}]`);
    }
  }

  // C++ imbalanced #ifdef/#else opening braces must not drift funcDepth for subsequent functions.
  const ifdefCpp = [
    '#ifdef FOO',
    'int branch_fn(int a) {',
    '#else',
    'int branch_fn(long a) {',
    '#endif',
    '  return int(a) + 1;',
    '}',
    '',
  ];
  const ifdefRanges = [];
  for (let f = 0; f < 30; f++) {
    const start = ifdefCpp.length + 1;
    ifdefCpp.push(`int after_ifdef_${f}(int x) {`);
    for (let k = 0; k < 45; k++) ifdefCpp.push(`  x += ${k};`);
    ifdefCpp.push('  return x;', '}');
    ifdefRanges.push([start, ifdefCpp.length]);
    ifdefCpp.push('');
  }
  const ifdefChunks = INGESTION.chunkFileByFunctions(ifdefCpp, { chunkKb: 8, filePath: 'src/ifdef.cc' });
  assert.ok(ifdefChunks.length >= 2);
  for (let i = 1; i < ifdefChunks.length; i++) {
    const cut = ifdefChunks[i - 1].end;
    for (const [s, e] of ifdefRanges) {
      assert.ok(!(cut >= s && cut < e), `ifdef cut at line ${cut} must not split function [${s}, ${e}]`);
    }
  }

  // Rust raw strings r#" { { "# with unbalanced braces must not confuse brace depth.
  const rs = ['mod engine {'];
  const rsRanges = [];
  for (let f = 0; f < 30; f++) {
    const start = rs.length + 1;
    rs.push(`  pub fn handler_${f}() -> &'static str {`);
    rs.push('    let s = r#" { { unbalanced raw braces "#;');
    for (let k = 0; k < 45; k++) rs.push(`    let _v${k} = ${k};`);
    rs.push('    s', '  }');
    rsRanges.push([start, rs.length]);
    rs.push('');
  }
  rs.push('}');
  const rsChunks = INGESTION.chunkFileByFunctions(rs, { chunkKb: 8, filePath: 'src/engine.rs' });
  assert.ok(rsChunks.length >= 2);
  for (let i = 1; i < rsChunks.length; i++) {
    const cut = rsChunks[i - 1].end;
    for (const [s, e] of rsRanges) {
      assert.ok(!(cut >= s && cut < e), `rust cut at line ${cut} must not split fn [${s}, ${e}]`);
    }
  }

  // Oversized single function (~1150 lines, between maxLines=1000 and 1.4*maxLines=1400) stays intact.
  const bigFn = ['int small_head() {', '  return 1;', '}', ''];
  const bigStart = bigFn.length + 1;
  bigFn.push('int giant_fn(int x) {');
  for (let k = 0; k < 1150; k++) bigFn.push(`  x += ${k};`);
  bigFn.push('  return x;', '}');
  const bigEnd = bigFn.length;
  bigFn.push('');
  for (let f = 0; f < 10; f++) {
    bigFn.push(`int tail_${f}(int x) {`);
    for (let k = 0; k < 40; k++) bigFn.push(`  x += ${k};`);
    bigFn.push('  return x;', '}', '');
  }
  const bigChunks = INGESTION.chunkFileByFunctions(bigFn, { targetLines: 700, minLines: 350, maxLines: 1000, filePath: 'src/giant.cc' });
  assert.ok(bigChunks.length >= 2);
  for (let i = 1; i < bigChunks.length; i++) {
    const cut = bigChunks[i - 1].end;
    assert.ok(!(cut >= bigStart && cut < bigEnd), `widening should keep giant_fn [${bigStart}, ${bigEnd}] intact (cut=${cut})`);
  }
});

test('resumable benchmark lifecycle (prepare -> status -> resume --verify -> report --truth -> pick -> export)', () => {
  const fx = makeFixture();
  try {
    const reg = fx.run(['profile', 'register', 'p-full', '--prompt', 'default', '--model', 'codex:full-m', '--no-plan', '--chunk-kb', '64']);
    assert.equal(reg.status, 0, reg.stderr);

    // 1. Prepare benchmark across all 4 orthogonal modes with --verify.
    const prep = fx.runJson(['ingestion', 'benchmark', 'start', '--profile', 'p-full', '--files', 'src/large.c', '--modes', 'all', '--verify', '--prepare', '--json']);
    assert.equal(prep.status, 0, prep.stderr);
    assert.equal(prep.json.status, 'prepared');
    const bid = String(prep.json.benchmarkId);

    // 2. Status shows pending trials.
    const st0 = fx.runJson(['ingestion', 'benchmark', 'status', bid, '--json']);
    assert.equal(st0.status, 0, st0.stderr);
    assert.equal(st0.json.modes['inline-isolated'].pendingFiles, 1);

    // 3. Resume with blinded verification: inline-with-tools emits 6 FPs ("fptools_..."),
    //    while func-chunks-with-tools emits 4 REAL bugs (2 per chunk, "realbug_...") -> func-chunks-with-tools MUST win!
    const res = fx.runJson(['ingestion', 'benchmark', 'resume', bid, '--user', '--json'], {
      FAKE_INGESTION_MODE_COUNTS: JSON.stringify({
        'inline-isolated': 2,
        'inline-with-tools': 6,
        'func-chunks-no-tools': 1,
        'func-chunks-with-tools': 2,
      }),
      FAKE_INGESTION_MODE_PREFIXES: JSON.stringify({
        'inline-isolated': 'fpiso',
        'inline-with-tools': 'fptools',
        'func-chunks-no-tools': 'fpchunk',
        'func-chunks-with-tools': 'realbug',
      }),
      FAKE_INGESTION_MODE_OFFSETS: JSON.stringify({
        'inline-isolated': 0,
        'inline-with-tools': 200,
        'func-chunks-no-tools': 10,
        'func-chunks-with-tools': 80,
      }),
      FAKE_INGESTION_VERIFY_REAL: 'realbug_',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.verified, true);
    assert.equal(res.json.winner, 'func-chunks-with-tools@24kb');
    assert.equal(res.json.method, 'func-chunks-with-tools');
    assert.equal(res.json.chunkKb, 24);
    assert.equal(res.json.modes['func-chunks-with-tools@24kb'].realFindings, 12); // 2 per ~24KB chunk * 6 chunks
    assert.equal(res.json.modes['func-chunks-with-tools@48kb'].realFindings, 6); // 2 per ~48KB chunk * 3 chunks
    assert.equal(res.json.modes['inline-with-tools'].realFindings, 0);
    assert.equal(res.json.modes['inline-with-tools'].totalFindings, 6);

    // 4. Report with --truth overrides verdicts deterministically.
    const truthFile = path.join(fx.dir, 'truth.json');
    fs.writeFileSync(truthFile, JSON.stringify([
      { path: 'src/large.c', line: 1, title: 'fpiso_overflow_uaf at line 1' },
      { path: 'src/large.c', line: 21, title: 'fpiso_overflow_race at line 21' },
    ]));
    const rep = fx.runJson(['ingestion', 'benchmark', 'report', bid, '--truth', truthFile, '--json']);
    assert.equal(rep.status, 0, rep.stderr);
    assert.equal(rep.json.verified, true);
    assert.ok(rep.json.modes['inline-isolated'].realFindings >= 2);

    // 5. Pick saves chosen method and export produces registry-ready JSON.
    const picked = fx.runJson(['ingestion', 'benchmark', 'pick', bid, 'inline-isolated', '--repo', '--json']);
    assert.equal(picked.status, 0, picked.stderr);
    assert.equal(picked.json.method, 'inline-isolated');
    assert.equal(picked.json.scope, 'repo');

    const exp = fx.runJson(['ingestion', 'benchmark', 'export', bid, '--json']);
    assert.equal(exp.status, 0, exp.stderr);
    assert.equal(exp.json.key, 'codex:full-m');
    assert.ok(exp.json.entry.metrics['inline-isolated']);

    // 6. Mode-aware stage-1 claim prompts: zero path/filename in inline-isolated,
    //    Target file + no re-read rule in inline-with-tools & func-chunks-with-tools.
    const prepScan = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-full', '--prepare', '--json']);
    assert.equal(prepScan.status, 0, prepScan.stderr);
    const sid = String(prepScan.json.scanId);

    const clIso = fx.run(['claim', sid, '--inline', '--rules', '--reply', '--owner', 'm-iso', '--ingestion', 'inline-isolated']);
    assert.equal(clIso.status, 0, clIso.stderr);
    assert.doesNotMatch(clIso.stdout, /grep -rn/);
    assert.match(clIso.stdout, /downstream triage verifies cross-file/);
    assert.match(clIso.stdout, /=== CODE \(/);
    assert.doesNotMatch(clIso.stdout, /=== src\/large\.c/);
    fx.run(['release', sid, '--owner', 'm-iso']);

    const clTools = fx.run(['claim', sid, '--inline', '--rules', '--reply', '--owner', 'm-tls', '--ingestion', 'inline-with-tools']);
    assert.equal(clTools.status, 0, clTools.stderr);
    assert.match(clTools.stdout, /Target file: .*src\/large\.c/);
    assert.match(clTools.stdout, /do NOT re-read, cat, head, tail, or sed it/);
    fx.run(['release', sid, '--owner', 'm-tls']);

    const clChunks = fx.run(['claim', sid, '--inline', '--rules', '--reply', '--owner', 'm-chk', '--ingestion', 'func-chunks-with-tools']);
    assert.equal(clChunks.status, 0, clChunks.stderr);
    assert.match(clChunks.stdout, /Target file: .*src\/large\.c/);
    assert.match(clChunks.stdout, /== INGESTION MODE: func-chunks-with-tools ==/);
    fx.run(['release', sid, '--owner', 'm-chk']);
  } finally {
    fx.cleanup();
  }
});

test('benchmark and production scan execute all 4 orthogonal ingestion variants identically (zero filename/path in inline-isolated)', () => {
  const fx = makeFixture();
  try {
    const reg = fx.run(['profile', 'register', 'p-parity', '--prompt', 'default', '--model', 'claude:claude-sonnet-5-5', '--no-plan', '--only', 'src/large.c', '--chunk-kb', '256']);
    assert.equal(reg.status, 0, reg.stderr);

    for (const mode of ['inline-isolated', 'inline-with-tools', 'func-chunks-no-tools', 'func-chunks-with-tools']) {
      const benchPrompts = path.join(fx.dir, `bench-p-${mode}`);
      const scanPrompts = path.join(fx.dir, `scan-p-${mode}`);
      const benchArgv = path.join(fx.dir, `bench-a-${mode}.log`);
      const scanArgv = path.join(fx.dir, `scan-a-${mode}.log`);

      // 1. Run via ingestion benchmark
      const b = fx.runJson(
        ['ingestion', 'benchmark', 'start', '--profile', 'p-parity', '--files', 'src/large.c', '--modes', mode, '--user', '--json'],
        { FAKE_PROMPT_DIR: benchPrompts, FAKE_LOG: benchArgv },
      );
      assert.equal(b.status, 0, b.stderr);

      // 2. Run real production scan with the exact same mode
      const s = fx.runJson(
        ['scan', '--type', 'bugs', '--profile', 'p-parity', '--force', '--ingestion', mode, '--json'],
        { FAKE_PROMPT_DIR: scanPrompts, FAKE_LOG: scanArgv },
      );
      assert.equal(s.status, 0, s.stderr);
      assert.equal(s.json.status, 'done');
      assert.ok(s.json.findings >= 1, `expected prod scan findings for ${mode}`);

      // Prompts sent to the CLI must be byte-for-byte identical between benchmark and prod!
      // Sort prompt contents since parallel chunk workers may finish in any order.
      const readSorted = (dir) => fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).sort();
      const bPrompts = readSorted(benchPrompts);
      const sPrompts = readSorted(scanPrompts);
      assert.equal(sPrompts.length, bPrompts.length, `same call count for ${mode}`);
      for (let i = 0; i < bPrompts.length; i++) {
        assert.equal(sPrompts[i], bPrompts[i], `prompt mismatch between benchmark and prod scan for ${mode} call #${i}`);
        if (INGESTION.HIDE_PATH_METHODS.has(mode)) {
          assert.doesNotMatch(sPrompts[i], /src\/large\.c/, `no relative path allowed in ${mode}`);
          assert.doesNotMatch(sPrompts[i], /large\.c/, `no filename keyword allowed in ${mode}`);
          if (mode === 'func-chunks-no-tools') {
            assert.match(sPrompts[i], /=== CODE \(lines \d+-\d+ of \d+\) ===/);
          }
        } else if (mode === 'func-chunks-with-tools') {
          assert.match(sPrompts[i], /Target file: .*src\/large\.c \(focus on lines \d+-\d+ of \d+\)/);
        }
      }

      // CLI argv flags must also match identically (excluding ephemeral temp model_instructions_file path if present).
      const normArgs = (raw) => raw.trim().split('\n').map((l) => l.replace(/codex-min-instr-[^"]+\.txt/g, 'codex-min-instr.txt')).sort().join('\n');
      const bArgs = normArgs(fs.readFileSync(benchArgv, 'utf8'));
      const sArgs = normArgs(fs.readFileSync(scanArgv, 'utf8'));
      assert.equal(sArgs, bArgs, `argv mismatch between benchmark and prod scan for ${mode}`);
    }
  } finally {
    fx.cleanup();
  }
});

test('ingestion benchmark --chunk-sizes sweeps chunkKb inline with pack() and saves winning chunkKb', () => {
  const fx = makeFixture();
  try {
    const reg = fx.run(['profile', 'register', 'p-sz', '--prompt', 'default', '--model', 'claude:claude-sonnet-5-5', '--no-plan', '--only', 'src/large.c', '--chunk-kb', '256']);
    assert.equal(reg.status, 0, reg.stderr);

    // Benchmark sweeps 24KB (6 chunks on ~155KB src/large.c) vs 48KB (3 chunks) for func-chunks-no-tools.
    const bench = fx.runJson(
      ['ingestion', 'benchmark', 'start', '--profile', 'p-sz', '--files', 'src/large.c', '--modes', 'func-chunks-no-tools', '--chunk-sizes', '24,48', '--user', '--json'],
      { FAKE_INGESTION_MODE_COUNTS: JSON.stringify({ 'func-chunks-no-tools': 2 }) },
    );
    assert.equal(bench.status, 0, bench.stderr);
    assert.equal(bench.json.status, 'assessed');
    assert.equal(bench.json.modes['func-chunks-no-tools@24kb'].distinctFindings, 12); // 6 chunks * 2
    assert.equal(bench.json.modes['func-chunks-no-tools@48kb'].distinctFindings, 6); // 3 chunks * 2
    assert.equal(bench.json.winner, 'func-chunks-no-tools@24kb');
    assert.equal(bench.json.method, 'func-chunks-no-tools');
    assert.equal(bench.json.chunkKb, 24);
    assert.equal(bench.json.assessment.chunkKb, 24);

    // Pick 48KB explicitly, verify export + check + prod pack() honor 48KB (3 DB chunks!).
    const picked = fx.runJson(['ingestion', 'benchmark', 'pick', String(bench.json.benchmarkId), 'func-chunks-no-tools@48kb', '--repo', '--json']);
    assert.equal(picked.status, 0, picked.stderr);
    assert.equal(picked.json.method, 'func-chunks-no-tools');
    assert.equal(picked.json.chunkKb, 48);

    const chk = fx.runJson(['ingestion', 'check', '--profile', 'p-sz', '--json']);
    assert.equal(chk.status, 0, chk.stderr);
    assert.equal(chk.json.method, 'func-chunks-no-tools');
    assert.equal(chk.json.chunkKb, 48);

    const prep = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-sz', '--prepare', '--json']);
    assert.equal(prep.status, 0, prep.stderr);
    assert.equal(prep.json.ingestion.method, 'func-chunks-no-tools');
    assert.equal(prep.json.ingestion.chunkKb, 48);

    // Prod scan executes those exact 3 pre-packed 48KB function chunks identically to benchmark!
    const scanPrompts = path.join(fx.dir, 'scan-48kb');
    const res = fx.runJson(['resume', '--scan', String(prep.json.scanId), '--json'], { FAKE_PROMPT_DIR: scanPrompts });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.status, 'done');
    assert.equal(fs.readdirSync(scanPrompts).length, 3, '48KB chunkKb must produce 3 function-boundary chunks in pack()');
  } finally {
    fx.cleanup();
  }
});

test('mid-function chunk split fails scan, checks dk-code-factory/bug-scan for duplicates, and asks user to file bug', () => {
  // 1. Unit check for CHUNK_SPLIT_ERROR parser
  const parsedErr = INGESTION.parseChunkSplitError('```text\nCHUNK_SPLIT_ERROR | end | func_700() body cut at line 705\n```');
  assert.deepEqual(parsedErr, {
    boundary: 'end',
    reason: 'func_700() body cut at line 705',
    raw: 'CHUNK_SPLIT_ERROR | end | func_700() body cut at line 705',
  });
  assert.equal(INGESTION.parseChunkSplitError('src/a.c:10 | high | normal finding'), null);

  const fx = makeFixture();
  try {
    // Install fake `gh` CLI that serves search/issues and issue creation for dk-code-factory/bug-scan
    const ghLog = path.join(fx.dir, 'gh.log');
    const ghCreated = path.join(fx.dir, 'gh-created.json');
    const ghScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, args.join(' ') + '\\n');
if (args.includes('search/issues')) {
  const dup = process.env.FAKE_GH_EXISTING ? JSON.parse(process.env.FAKE_GH_EXISTING) : [];
  console.log(JSON.stringify([{ incomplete_results: false, items: dup }]));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'repos/dk-code-factory/bug-scan/issues') {
  const inputFile = args[args.indexOf('--input') + 1];
  const payload = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
  fs.writeFileSync(${JSON.stringify(ghCreated)}, JSON.stringify(payload, null, 2));
  console.log(JSON.stringify({
    html_url: 'https://github.com/dk-code-factory/bug-scan/issues/999',
    title: payload.title,
    body: payload.body,
    state: 'open',
  }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] && args[1].startsWith('repos/dk-code-factory/bug-scan/releases')) {
  console.log(JSON.stringify([]));
  process.exit(0);
}
console.error('unexpected gh args:', args);
process.exit(1);
`;
    fs.writeFileSync(path.join(fx.bin, 'gh'), ghScript, { mode: 0o755 });

    const reg = fx.run(['profile', 'register', 'p-split', '--prompt', 'default', '--model', 'claude:claude-sonnet-5-5', '--no-plan', '--only', 'src/large.c', '--chunk-kb', '256']);
    assert.equal(reg.status, 0, reg.stderr);

    // Case A: No duplicate exists -> scan MUST fail with chunk_split_mid_function, askUserToFileBug=true,
    // sanitized draft, and executing the returned diagnostics resolve nextAction creates the issue.
    const noDup = fx.runJson(
      ['scan', '--type', 'bugs', '--profile', 'p-split', '--ingestion', 'func-chunks-no-tools@48kb', '--json'],
      { FAKE_CHUNK_SPLIT_ERROR: 'end | func_500() split mid-body in src/large.c' },
    );
    assert.notEqual(noDup.status, 0, 'scan must fail when agent reports mid-function split');
    assert.equal(noDup.json.error.code, 'chunk_split_mid_function');
    const det = noDup.json.error.details;
    assert.equal(det.destination, 'dk-code-factory/bug-scan');
    assert.equal(det.searchStatus, 'searched');
    assert.equal(det.duplicateFound, false);
    assert.equal(det.askUserToFileBug, true);
    assert.deepEqual(det.existingIssues, []);
    assert.ok(det.signature && det.searchId);
    assert.doesNotMatch(det.draft.body, /src\/large\.c/, 'sanitized bug report must not leak private repo paths');
    assert.doesNotMatch(det.draft.body, /large\.c/, 'sanitized bug report must not leak basenames');
    assert.doesNotMatch(det.draft.body, /func_500/, 'sanitized bug report must not leak function identifiers');
    assert.equal(fs.existsSync(ghCreated), false, 'must NOT auto-file without user authorization');

    // Unapproved nextAction must NOT pre-embed --authorized true; user approval adds it.
    const fileAction = det.nextActions.find((a) => a.command === 'diagnostics' && a.args[0] === 'resolve');
    assert.ok(fileAction, 'expected diagnostics resolve nextAction');
    assert.ok(!fileAction.args.includes('--authorized'), 'unapproved nextAction must not pre-set --authorized');
    const filed = fx.runJson(['diagnostics', ...fileAction.args, '--authorized', 'true']);
    assert.equal(filed.status, 0, filed.stderr);
    assert.equal(filed.json.results.issue, 'https://github.com/dk-code-factory/bug-scan/issues/999');
    assert.equal(fs.existsSync(ghCreated), true, 'authorized resolve should file issue in dk-code-factory/bug-scan');

    // Case B: Existing duplicate issue on dk-code-factory/bug-scan -> fail, duplicateFound=true,
    // askUserToFileBug=false, surface existing URL, and never create a duplicate.
    fs.rmSync(ghCreated, { force: true });
    const existingIssue = [{
      html_url: 'https://github.com/dk-code-factory/bug-scan/issues/420',
      title: 'chunkFileByFunctions split mid-function on .c file (end boundary)',
      body: 'Existing report for .c split',
      state: 'open',
    }];
    const withDup = fx.runJson(
      ['ingestion', 'benchmark', 'start', '--profile', 'p-split', '--files', 'src/large.c', '--modes', 'func-chunks-no-tools@48kb', '--json'],
      {
        FAKE_CHUNK_SPLIT_ERROR: 'end | func_500() split mid-body',
        FAKE_GH_EXISTING: JSON.stringify(existingIssue),
      },
    );
    assert.notEqual(withDup.status, 0, 'benchmark must also fail on mid-function split');
    assert.equal(withDup.json.error.code, 'chunk_split_mid_function');
    assert.equal(withDup.json.error.details.duplicateFound, true);
    assert.equal(withDup.json.error.details.askUserToFileBug, false);
    assert.equal(withDup.json.error.details.existingIssues[0].url, 'https://github.com/dk-code-factory/bug-scan/issues/420');
    assert.equal(fs.existsSync(ghCreated), false, 'must NOT file duplicate when existing issue matches');
  } finally {
    fx.cleanup();
  }
});

test('non-Claude production scan strips runner prefix, default ingestion chunks per runner, chunker handles tricky syntax, and partial slices + running trials survive resume', () => {
  // 1. Default unassessed ingestion method: agy -> func-chunks-no-tools@24kb, others -> func-chunks-with-tools@24kb
  assert.equal(INGESTION.defaultMethodForRunner('agy'), 'func-chunks-no-tools');
  assert.equal(INGESTION.defaultMethodForRunner('codex'), 'func-chunks-with-tools');
  assert.equal(INGESTION.defaultMethodForRunner('claude'), 'func-chunks-with-tools');

  // 2. Hardened chunkFileByFunctions() on tricky C++14/Rust/JS/Python syntax: never split mid-function!
  // C++14 digit separators (1'000) + multi-qualifier `const noexcept` methods
  const trickyCpp = [];
  for (let i = 0; i < 200; i++) {
    trickyCpp.push(`int Foo::calc_${i}(const struct Bar& x) const noexcept {`);
    trickyCpp.push(`  int v = 1'000'000 + ${i};`);
    trickyCpp.push(`  if (v > 0) { return v + x.val; }`);
    trickyCpp.push(`  return 0;`);
    trickyCpp.push(`}`);
    trickyCpp.push('');
  }
  const cppCuts = INGESTION.chunkFileByFunctions(trickyCpp, { chunkKb: 8, filePath: 'src/tricky.cc' });
  assert.ok(cppCuts.length >= 2);
  for (let i = 0; i < cppCuts.length - 1; i++) {
    const endLine = trickyCpp[cppCuts[i].end - 1].trim();
    assert.ok(endLine === '' || endLine === '}', `tricky C++ cut mid-function at line ${cppCuts[i].end}: ${endLine}`);
  }

  // Rust lifetimes (&'static str) with inner braces
  const trickyRs = [];
  for (let i = 0; i < 200; i++) {
    trickyRs.push(`pub fn get_${i}<'a>(s: &'static str, x: &'a str) -> usize {`);
    trickyRs.push(`    if s.len() > 0 {`);
    trickyRs.push(`        return s.len() + x.len() + ${i};`);
    trickyRs.push(`    }`);
    trickyRs.push(`    0`);
    trickyRs.push(`}`);
    trickyRs.push('');
  }
  const rsCuts = INGESTION.chunkFileByFunctions(trickyRs, { chunkKb: 8, filePath: 'src/tricky.rs' });
  assert.ok(rsCuts.length >= 2);
  for (let i = 0; i < rsCuts.length - 1; i++) {
    const endLine = trickyRs[rsCuts[i].end - 1].trim();
    assert.ok(endLine === '' || endLine === '}', `tricky Rust cut mid-function at line ${rsCuts[i].end}: ${endLine}`);
  }

  // Multi-line JS backtick template containing unmatched braces
  const trickyJs = [];
  for (let i = 0; i < 180; i++) {
    trickyJs.push(`function render_${i}(x) {`);
    trickyJs.push('  const tpl = `');
    trickyJs.push('    } } } fake closes inside template literal');
    trickyJs.push('    { { { fake opens inside template literal');
    trickyJs.push('  `;');
    trickyJs.push('  return tpl + x;');
    trickyJs.push('}');
    trickyJs.push('');
  }
  const jsCuts = INGESTION.chunkFileByFunctions(trickyJs, { chunkKb: 8, filePath: 'src/tricky.js' });
  assert.ok(jsCuts.length >= 2);
  for (let i = 0; i < jsCuts.length - 1; i++) {
    const endLine = trickyJs[jsCuts[i].end - 1].trim();
    assert.ok(endLine === '' || endLine === '}', `tricky JS cut mid-function at line ${jsCuts[i].end}: ${endLine}`);
  }

  // Python mid-line triple quotes (`x = """...`) and nested `def inner()` inside a function
  const trickyPy = [];
  for (let i = 0; i < 160; i++) {
    trickyPy.push(`def outer_${i}(x):`);
    trickyPy.push('    msg = """');
    trickyPy.push('def fake_top_level_inside_string():');
    trickyPy.push('    pass');
    trickyPy.push('"""');
    trickyPy.push('    def inner(y):');
    trickyPy.push('        return y + 1');
    trickyPy.push('    return inner(x) + len(msg)');
    trickyPy.push('');
  }
  const pyCuts = INGESTION.chunkFileByFunctions(trickyPy, { chunkKb: 8, filePath: 'src/tricky.py' });
  assert.ok(pyCuts.length >= 2);
  for (let i = 0; i < pyCuts.length - 1; i++) {
    let nextIdx = pyCuts[i].end;
    while (nextIdx < trickyPy.length && trickyPy[nextIdx].trim() === '') nextIdx++;
    assert.match(trickyPy[nextIdx], /^def outer_\d+\(/, `tricky Python cut mid-function before: ${trickyPy[nextIdx]}`);
  }

  // Python PEP 8/Black multi-line signatures (`def foo(\n    a,\n) -> int:`) must not pop blockStack.
  const multiSigPy = [];
  for (let i = 0; i < 160; i++) {
    multiSigPy.push(`def multi_${i}(`);
    multiSigPy.push('    a: int,');
    multiSigPy.push('    b: int,');
    multiSigPy.push(') -> int:');
    multiSigPy.push('    total = a + b');
    multiSigPy.push('    if total > 0:');
    multiSigPy.push('        return total');
    multiSigPy.push('    return 0');
    multiSigPy.push('');
  }
  const multiPyCuts = INGESTION.chunkFileByFunctions(multiSigPy, { chunkKb: 8, filePath: 'src/multisig.py' });
  assert.ok(multiPyCuts.length >= 2);
  for (let i = 0; i < multiPyCuts.length - 1; i++) {
    let nextIdx = multiPyCuts[i].end;
    while (nextIdx < multiSigPy.length && multiSigPy[nextIdx].trim() === '') nextIdx++;
    assert.match(multiSigPy[nextIdx], /^def multi_\d+\(/, `multi-line Python sig cut mid-function before: ${multiSigPy[nextIdx]}`);
  }

  // C++ macro ending in R before `"("` + nested noexcept + Rust `where` clause
  const macroCpp = [];
  for (let i = 0; i < 180; i++) {
    macroCpp.push(`int Foo::m_${i}(const struct Bar& x) const noexcept(noexcept(x.v)) {`);
    macroCpp.push('  printf("addr=%" PRIxPTR "(val=%d)\\n", (uintptr_t)&x, x.v);');
    macroCpp.push('  if (x.v > 0) { return x.v + 1; }');
    macroCpp.push('  return 0;');
    macroCpp.push('}');
    macroCpp.push('');
  }
  const macroCuts = INGESTION.chunkFileByFunctions(macroCpp, { chunkKb: 8, filePath: 'src/macro.cc' });
  assert.ok(macroCuts.length >= 2);
  for (let i = 0; i < macroCuts.length - 1; i++) {
    const endLine = macroCpp[macroCuts[i].end - 1].trim();
    assert.ok(endLine === '' || endLine === '}', `macro C++ cut mid-function at line ${macroCuts[i].end}: ${endLine}`);
  }

  // 3. Non-Claude production scan strips `codex:` prefix before invoking CLI, AND partial slices + stuck 'running' trials resume cleanly.
  const fx = makeFixture();
  try {
    const argvLog = path.join(fx.dir, 'codex-prod.log');
    const reg = fx.run(['profile', 'register', 'p-codex', '--prompt', 'default', '--model', 'codex:gpt-6.3-astra', '--no-plan', '--only', 'src/large.c', '--chunk-kb', '48']);
    assert.equal(reg.status, 0, reg.stderr);
    const s = fx.runJson(
      ['scan', '--type', 'bugs', '--profile', 'p-codex', '--ingestion', 'func-chunks-no-tools@48kb', '--json'],
      { FAKE_LOG: argvLog },
    );
    assert.equal(s.status, 0, s.stderr);
    assert.equal(s.json.status, 'done');
    const lines = fs.readFileSync(argvLog, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 1);
    for (const l of lines) {
      assert.match(l, /-m gpt-6\.3-astra\b/, `codex CLI must receive bare model id, got: ${l}`);
      assert.doesNotMatch(l, /codex:gpt-6\.3-astra/, `codex CLI must NOT receive prefixed runner:model, got: ${l}`);
      assert.doesNotMatch(l, new RegExp(path.basename(fx.store)), 'isolated codex invocation must not leak stateDir/repo name');
    }

    // Partial slice progress survives continue/pack when slice boundaries are unchanged
    const prep = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-codex', '--force', '--ingestion', 'func-chunks-no-tools@48kb', '--prepare', '--json']);
    assert.equal(prep.status, 0, prep.stderr);
    const sid = prep.json.scanId;
    const cl = fx.run(['claim', String(sid), '--owner', 'w1']);
    const cid = cl.stdout.match(/^CHUNK (\d+)/m)[1];
    const sub = fx.run(['submit', String(sid), cid, '--owner', 'w1', '--file', 'src/large.c', '--slice', '0'], {}, '[]');
    assert.equal(sub.status, 0, sub.stderr);
    const cont = fx.run(['continue', String(sid), '--reclaim']);
    assert.equal(cont.status, 0, cont.stderr);
    const d = new DatabaseSync(path.join(fx.store, 'codescan.db'));
    try {
      const doneSlices = JSON.parse(d.prepare("SELECT slices_done FROM files WHERE scan_id=? AND path='src/large.c'").get(sid).slices_done);
      assert.deepEqual(doneSlices, [0], 'pack()/requeueClaims must preserve already-completed slices');
      const pending = d.prepare("SELECT COUNT(*) n FROM chunks WHERE scan_id=? AND state='pending'").get(sid).n;
      assert.equal(pending, 2, 'only remaining 2 of 3 slices should be re-queued');
    } finally {
      d.close();
    }

    // Dry-run nextActions emits boolean --verify (no stray positional 'triage')
    const dry = fx.runJson(['ingestion', 'benchmark', 'start', '--profile', 'p-codex', '--files', 'src/large.c', '--modes', 'inline-isolated', '--verify', '--dry-run', '--json']);
    assert.equal(dry.status, 0, dry.stderr);
    const nextArgs = dry.json.nextActions[0].args;
    assert.ok(nextArgs.includes('--verify'));
    assert.ok(!nextArgs.includes('triage'), `dry-run --verify must be boolean flag, got: ${JSON.stringify(nextArgs)}`);

    // Restart/repeat on a scan created with `--ingestion default` must not crash with `default@24kb`
    fx.run(['stop', '--all', '--close']);
    const defScan = fx.runJson(['scan', '--type', 'bugs', '--profile', 'p-codex', '--force', '--ingestion', 'default', '--prepare', '--json']);
    assert.equal(defScan.status, 0, defScan.stderr || defScan.stdout);
    fx.run(['stop', '--scan', String(defScan.json.scanId), '--now']);
    const repScan = fx.runJson(['repeat', '--scan', String(defScan.json.scanId), '--prepare', '--json']);
    assert.equal(repScan.status, 0, repScan.stderr || repScan.stdout);
    assert.equal(repScan.json.ingestion.method, 'default');

    // Invalid --chunk-kb on save/set must fail validation
    const badKb = fx.runJson(['ingestion', 'set', 'func-chunks-no-tools', '--chunk-kb', '2', '--runner', 'codex', '--model', 'gpt-6.3-astra', '--user', '--json']);
    assert.notEqual(badKb.status, 0);
    const badModeKb = fx.runJson(['ingestion', 'set', 'inline-isolated', '--chunk-kb', '24', '--runner', 'codex', '--model', 'gpt-6.3-astra', '--user', '--json']);
    assert.notEqual(badModeKb.status, 0);

    // Perf scans must NOT inherit bug-scan no-tools/path-hiding ingestion modes (even on assessed codex:gpt-6.3-astra)
    const regPerf = fx.run(['profile', 'register', 'p-perf-codex', '--type', 'perf', '--prompt', 'performance', '--model', 'codex:gpt-6.3-astra']);
    assert.equal(regPerf.status, 0, regPerf.stderr);
    const perfPrev = fx.runJson(['scan', '--type', 'perf', '--profile', 'p-perf-codex', '--dry-run', '--json']);
    assert.equal(perfPrev.status, 0, perfPrev.stderr);
    assert.equal(perfPrev.json.ingestion, undefined, 'perf scans must not attach bug-scan ingestion assessment');

    // Interrupted benchmark trial left in state='running' resumes and finishes
    const bPrep = fx.runJson(['ingestion', 'benchmark', 'start', '--profile', 'p-codex', '--files', 'src/large.c', '--modes', 'inline-isolated', '--prepare', '--json']);
    assert.equal(bPrep.status, 0, bPrep.stderr);
    const d2 = new DatabaseSync(path.join(fx.store, 'codescan.db'));
    try {
      d2.prepare("UPDATE ingestion_trials SET state='running' WHERE benchmark_id=?").run(bPrep.json.benchmarkId);
    } finally {
      d2.close();
    }
    const bRes = fx.runJson(['ingestion', 'benchmark', 'resume', String(bPrep.json.benchmarkId), '--user', '--json']);
    assert.equal(bRes.status, 0, bRes.stderr);
    assert.equal(bRes.json.status, 'assessed');
  } finally {
    fx.cleanup();
  }
});

test('chunkFileByFunctions handles JS/TS nested template literals, regex literals, and Go raw strings', () => {
  const assertNoBlockSplit = (lines, filePath, blocks, label) => {
    const chunks = INGESTION.chunkFileByFunctions(lines, { chunkKb: 24, filePath });
    assert.ok(chunks.length >= 2, `${label}: expected multiple chunks`);
    for (const { start, end } of blocks) {
      for (const c of chunks) {
        assert.ok(!(c.end >= start && c.end < end), `${label}: chunk ${c.index} split block ${start}-${end} at line ${c.end}`);
        assert.ok(!(c.start > start && c.start <= end), `${label}: chunk ${c.index} started inside block ${start}-${end} at line ${c.start}`);
      }
    }
  };
  const makeBlocks = (prefixLines, count, fnBuilder) => {
    const lines = [...prefixLines];
    const blocks = [];
    for (let i = 0; i < count; i++) {
      const start = lines.length + 1;
      lines.push(...fnBuilder(i));
      blocks.push({ start, end: lines.length });
    }
    return { lines, blocks };
  };

  // 1) JS nested template literal inside ${...} and object braces inside ${...}
  const jsLines = [];
  for (let i = 0; i < 420; i++) jsLines.push(`function helper${i}(x) { return x + ${i}; } // ${'a'.repeat(50)}`);
  const tmplStart = jsLines.length + 1;
  jsLines.push('const buildMsg = (flag, name) => `');
  jsLines.push('Header line');
  jsLines.push('${flag ? ({ a: 1, b: 2 }).a : `nested \\`${name}\\` ${flag ? `deep` : "ok"}`}');
  for (let i = 0; i < 100; i++) jsLines.push(`body line ${i} ${'b'.repeat(50)}`);
  jsLines.push('`;');
  const tmplEnd = jsLines.length;
  for (let i = 0; i < 300; i++) jsLines.push(`function after${i}(x) { return x * ${i}; } // ${'c'.repeat(50)}`);
  assertNoBlockSplit(jsLines, 'sample.js', [{ start: tmplStart, end: tmplEnd }], 'JS nested template');

  // 2) JS regex literal containing backtick/quotes/braces must not invert template tracking
  const reLines = [];
  for (let i = 0; i < 360; i++) reLines.push(`function pre${i}(x) { return x / 2 / 3 + ${i}; } // ${'a'.repeat(50)}`);
  reLines.push("function normTitle(t) { return String(t).replace(/[`'\"{}]/g, '').trim(); }");
  const afterReStart = reLines.length + 1;
  reLines.push('function buildSql(v) {');
  reLines.push('  const q = `SELECT *');
  for (let i = 0; i < 60; i++) reLines.push(`  -- line ${i} ${'d'.repeat(50)}`);
  reLines.push('  FROM tbl`;');
  reLines.push('  return q + v;');
  reLines.push('}');
  const afterReEnd = reLines.length;
  for (let i = 0; i < 350; i++) reLines.push(`function post${i}(x) { return x + ${i}; } // ${'e'.repeat(50)}`);
  assertNoBlockSplit(reLines, 'sample.js', [{ start: afterReStart, end: afterReEnd }], 'JS regex backtick');

  // 3) Direct boundary lexer assertions for each isolated edge case (exact depth, non-vacuous)
  const checkCleanDepth = (lines, ext, insideLine1Based, expectedDepth, label) => {
    const info = INGESTION.analyzeBraceBoundaries(lines, ext);
    assert.equal(info.funcDepthAfter[insideLine1Based - 1], expectedDepth, `${label}: expected funcDepth=${expectedDepth} at line ${insideLine1Based}, got ${info.funcDepthAfter[insideLine1Based - 1]}`);
    assert.equal(info.inBlockAfter[lines.length - 1], 0, `${label}: multiline state leaked at EOF`);
    assert.equal(info.funcDepthAfter[lines.length - 1], 0, `${label}: funcDepth leaked at EOF`);
  };

  // Regex after `}`, `export default`, multi-line block comment, and string containing `/*`
  for (const [label, lines] of [
    ['regex after }', ['if (ok) { f(); }', '/[`\'"{}]/g.test(s);', 'function f() {', '  return 1;', '}']],
    ['export default regex', ['export default /[`\'"{}]/g;', 'function f() {', '  return 1;', '}']],
    ['regex after multiline block comment', ['function f(s) {', '  return /*', '    strip', '  */ /[`\'"]/g.test(s);', '}']],
    ['regex after string containing /*', ['function f(s) {', '  const a = "/*"; return /* c */ /[`\'"]/g.test(s);', '}']],
    ['multiline ${...} regex after } and unindented return', ['const s = `${(() => {', 'if (ok) { f(); }', '/[`\'"]/g.test(x);', 'x', 'return /[`\'"]/g.test(x);', '})()}`;']],
  ]) {
    const info = INGESTION.analyzeBraceBoundaries(lines, '.js');
    assert.equal(info.inBlockAfter[lines.length - 1], 0, `${label}: backtick/block state leaked at EOF`);
    assert.equal(info.funcDepthAfter[lines.length - 1], 0, `${label}: funcDepth leaked at EOF`);
  }

  // Divisions & JSX that must NOT swallow `{` up to trailing `//`
  checkCleanDepth(['function f(a, b) {', '  if (', '    a', '    / b > 1) { // div', '    return 1;', '  }', '}'], '.js', 4, 2, 'multiline division');
  checkCleanDepth(['function f(a, b) {', '  if (a', '                                        // indented comment 1', '                                        // indented comment 2', '    / b > 1) { // div after 80+ spaces', '    return 1;', '  }', '}'], '.js', 5, 2, 'multiline division after heavy indentation');
  checkCleanDepth(['function f(n) {', '  if (n++ / 2 > 1) { // postfix', '    return 1;', '  }', '}'], '.js', 2, 2, 'postfix ++ division');
  checkCleanDepth(['function f(m) {', '  if (m.in / 1000 > 1) { // prop', '    return 1;', '  }', '}'], '.js', 2, 2, 'property .in division');
  checkCleanDepth(['class C { #in = 2; f() {', '  if (this.#in / 2 > 1) { // priv', '    return 1;', '  }', '} }'], '.js', 2, 2, 'private #in division');
  checkCleanDepth(['function View(items) {', '  return <div><span>T</span>{items.map((x) => { // render', '    return x;', '  })}</div>;', '}'], '.js', 2, 3, 'JSX </span> in .js');
  checkCleanDepth(['function View(items) {', '  return <div>/{items.map((x) => { // render', '    return x;', '  })}</div>;', '}'], '.js', 2, 3, 'JSX <div>/ in .js');
  checkCleanDepth(['function View(a, b) {', '  return <div>{a}/{b && (', '    <span>x</span>', '  )}</div>;', '}'], '.jsx', 2, 2, 'JSX {a}/{b} in .jsx');
  checkCleanDepth(['function View(items) {', '  return <div><Icon', '    size={16}', '  />{items.map((x) => { // render', '    return x;', '  })}</div>;', '}'], '.jsx', 4, 3, 'multiline self-closing JSX /> after }');
  checkCleanDepth(['function View(items) {', '  return <div><span>T</span>{items.map((x) => { // render', '    return x;', '  })}</div>;', '}'], '.jsx', 2, 3, 'JSX </span> in .jsx');
  checkCleanDepth(['<?php', 'function f($a) {', '  ?><div><span>x</span><?php if ($a) { // ok', '    return $a;', '  }', '}'], '.php', 3, 2, 'PHP closing tag');
  checkCleanDepth(['.icon { background: url(/a.png); } /* note */', '.panel {', '  color: red;', '}'], '.css', 2, 1, 'CSS url(/path)');

  // 4) Go raw strings do not treat `${` as interpolation
  const go = makeBlocks(
    ['func rawTemplate() string {', '  return `literal ${notAnExpr` + "`still ok`"', '}'],
    45,
    (i) => [`func after${i}(x int) int {`, ...Array.from({ length: 12 }, (_, k) => `  x += ${k} // ${'b'.repeat(60)}`), '  return x', '}'],
  );
  assertNoBlockSplit(go.lines, 'sample.go', go.blocks, 'Go raw string');

  // 5) Smoke check on bug-scan's own CLI file: every chunk boundary stays outside function bodies
  const cliLines = fs.readFileSync(CLI, 'utf8').split('\n');
  const cliChunks = INGESTION.chunkFileByFunctions(cliLines, { chunkKb: 24, filePath: 'bin/bug-scan.js' });
  assert.ok(cliChunks.length >= 10);
  for (const c of cliChunks.slice(0, -1)) {
    const endLine = cliLines[c.end - 1].trim();
    assert.ok(
      endLine === '' || endLine.endsWith('}') || endLine.endsWith('});') || endLine.endsWith(';') || endLine.startsWith('//'),
      `bin/bug-scan.js chunk ${c.index} ended mid-statement at line ${c.end}: ${endLine}`,
    );
  }

  // 6) Python @decorator lines (including stacked decorators and intervening comments) must stay attached to def/class
  for (let pad = 1; pad <= 20; pad++) {
    const pyLines = ['class Example:'];
    for (let p = 0; p < pad; p++) pyLines.push('    # header padding ' + 'x'.repeat(40));
    for (let i = 0; i < 60; i++) {
      pyLines.push('');
      pyLines.push('    @staticmethod');
      pyLines.push('    @custom_wrap(flag=True)');
      pyLines.push(`    def method_${i}(arg):`);
      for (let j = 0; j < 10; j++) pyLines.push(`        x_${j} = arg + ${j}  # padding text to reach chunk byte budget`);
      pyLines.push('        return x_0');
    }
    const pyChunks = INGESTION.chunkFileByFunctions(pyLines, { chunkKb: 24, filePath: 'example.py' });
    assert.ok(pyChunks.length >= 2);
    for (const c of pyChunks.slice(0, -1)) {
      const lastNonBlank = [...c.lines].reverse().find((l) => l.trim() !== '') || '';
      assert.ok(!lastNonBlank.trim().startsWith('@'), `pad=${pad} chunk ${c.index} split after decorator: ${lastNonBlank}`);
    }
  }
  const pyInfo = INGESTION.analyzeIndentBoundaries([
    'class C:',
    '    def a(self):',
    '        return 1',
    '',
    '    @property',
    '    # note between decorator and def',
    '    def b(self):',
    '        return 2',
  ]);
  assert.equal(pyInfo.closedBrace[2], 1, 'boundary before @property should be valid');
  assert.equal(pyInfo.closedBrace[4], 0, 'must not split immediately after @property');
  assert.equal(pyInfo.inBlockAfter[4], 1, 'inBlockAfter must protect @property boundary');
  assert.equal(pyInfo.closedBrace[5], 0, 'must not split on comment between @property and def');
  assert.equal(pyInfo.inBlockAfter[5], 1, 'inBlockAfter must protect comment between @property and def');

  // 7) Grammar files (.g, .g4, .y, .yy) must split only at rule-terminating ';' or top-level blocks, not inline action '}'
  const gLines = [
    'grammar Example;',
    '',
    'options { language = Cpp; }',
    '',
    '@parser::includes {',
    '#include <vector>',
    '}',
    '',
  ];
  const gRuleRanges = [];
  for (let r = 0; r < 30; r++) {
    const start = gLines.length + 1;
    gLines.push(`rule_${r} returns [int val]`);
    gLines.push('    @init { int acc = 0; }');
    for (let a = 0; a < 20; a++) {
      const sep = a === 0 ? ':' : '|';
      gLines.push(`    ${sep} TOKEN_${r}_${a} { acc += ${a}; /* padding text to fill 24kb chunk budget for grammar rule */ }`);
    }
    gLines.push('    ;');
    const end = gLines.length;
    gRuleRanges.push({ start, end });
    gLines.push('');
  }
  assertNoBlockSplit(gLines, 'Example.g', gRuleRanges, 'ANTLR .g grammar rules');
  assertNoBlockSplit(gLines, 'Example.g4', gRuleRanges, 'ANTLR .g4 grammar rules');

  // 8) Oversized single functions: ~60KB stays whole via backward+hardMax widening; >96KB flags startMidFunc/endMidFunc
  const bigFnLines = [];
  for (let i = 0; i < 6; i++) {
    bigFnLines.push(`void pre_${i}() {`);
    for (let j = 0; j < 15; j++) bigFnLines.push(`    work(${j}); // ${'p'.repeat(60)}`);
    bigFnLines.push('}');
  }
  const big60Start = bigFnLines.length + 1;
  bigFnLines.push('void sixty_kb_func() {');
  for (let j = 0; j < 800; j++) bigFnLines.push(`    step(${j}); // ${'q'.repeat(65)}`);
  bigFnLines.push('}');
  const big60End = bigFnLines.length;
  for (let i = 0; i < 8; i++) {
    bigFnLines.push(`void post_${i}() {`);
    for (let j = 0; j < 15; j++) bigFnLines.push(`    done(${j}); // ${'r'.repeat(60)}`);
    bigFnLines.push('}');
  }
  assertNoBlockSplit(bigFnLines, 'oversized.cc', [{ start: big60Start, end: big60End }], '60KB single C++ function kept intact');

  const hugeFnLines = ['void intro() { return; }', 'void huge_130kb_func() {'];
  for (let j = 0; j < 1700; j++) hugeFnLines.push(`    op(${j}); // ${'z'.repeat(68)}`);
  hugeFnLines.push('}');
  hugeFnLines.push('void outro() { return; }');
  const hugeChunks = INGESTION.chunkFileByFunctions(hugeFnLines, { chunkKb: 24, filePath: 'huge.cc' });
  assert.ok(hugeChunks.length >= 2, '130KB single function must split into multiple chunks');
  assert.ok(hugeChunks.some((c) => c.endMidFunc), 'first slice of 130KB function should flag endMidFunc');
  assert.ok(hugeChunks.some((c) => c.startMidFunc), 'subsequent slice of 130KB function should flag startMidFunc');
  assert.doesNotMatch(INGESTION.chunkSplitInstruction({ startMidFunc: true, endMidFunc: true }), /CHUNK_SPLIT_ERROR/);
  assert.match(INGESTION.chunkSplitInstruction({ startMidFunc: true, endMidFunc: true }), /intentionally spans part of a single oversized function/);
  assert.match(INGESTION.chunkSplitInstruction({ startMidFunc: true, endMidFunc: false }), /CHUNK_SPLIT_ERROR \| end \|/);
  assert.match(INGESTION.chunkSplitInstruction({ startMidFunc: false, endMidFunc: true }), /CHUNK_SPLIT_ERROR \| start \|/);
  assert.equal(INGESTION.chunkSplitInstruction({}), INGESTION.CHUNK_SPLIT_ERROR_INSTRUCTION);

  // 9) C++ constructor initializer lists (delegating with brace-init inside parens, brace-init members,
  //    and Allman `{` bodies) must never split between signature/init-list and `{}` body.
  for (let pad = 0; pad < 25; pad++) {
    const cppLines = ['class Sample {'];
    for (let p = 0; p < pad; p++) cppLines.push(`    // padding line ${p} ${'x'.repeat(55)}`);
    for (let i = 0; i < 70; i++) {
      cppLines.push(`    Sample(int a_${i}, int b_${i}, int c_${i})`);
      cppLines.push(`        : Sample(a_${i}, {std::nullopt}, b_${i}, c_${i})`);
      cppLines.push('    {');
      cppLines.push('    }');
      cppLines.push(`    Sample(double d_${i})`);
      cppLines.push(`        : _x{d_${i}}`);
      cppLines.push(`        , _y{0}`);
      cppLines.push('    {');
      for (let j = 0; j < 6; j++) cppLines.push(`        step(${i}, ${j}); // ${'y'.repeat(50)}`);
      cppLines.push('    }');
    }
    cppLines.push('};');
    const cppChunks = INGESTION.chunkFileByFunctions(cppLines, { chunkKb: 24, filePath: 'sample.cc' });
    assert.ok(cppChunks.length >= 2);
    for (const c of cppChunks.slice(0, -1)) {
      const nextTrim = (cppLines[c.end] || '').trim();
      assert.ok(!/^\{/.test(nextTrim), `pad=${pad} chunk ${c.index} split right before '{' at line ${c.end}: ${cppLines[c.end - 1]}`);
      assert.ok(!/^:(?!:)/.test(nextTrim), `pad=${pad} chunk ${c.index} split right before ':' init-list at line ${c.end}: ${cppLines[c.end - 1]}`);
    }
  }

  // Oversized (>96KB) C++ constructor initializer list splits cleanly between member initializers (never mid-paren) and flags midFunc
  const bigCtorLines = ['BigConfig::BigConfig(int ctx)', '    : base_cfg()'];
  for (let i = 0; i < 900; i++) {
    bigCtorLines.push(`    , opt_${i}(this, "opt_${i}", {},`);
    bigCtorLines.push(`        "Long description text for option ${i} ${'d'.repeat(70)}")`);
  }
  bigCtorLines.push('{');
  bigCtorLines.push('}');
  const bigCtorChunks = INGESTION.chunkFileByFunctions(bigCtorLines, { chunkKb: 24, filePath: 'big_config.cc' });
  assert.ok(bigCtorChunks.length >= 2, 'oversized C++ constructor init-list must split into multiple chunks');
  assert.ok(bigCtorChunks.some((c) => c.endMidFunc), 'oversized init-list slice should flag endMidFunc');
  assert.ok(bigCtorChunks.some((c) => c.startMidFunc), 'subsequent init-list slice should flag startMidFunc');
  for (const c of bigCtorChunks.slice(0, -1)) {
    assert.ok(bigCtorLines[c.end - 1].trim().endsWith(')'), `init-list split mid-call at line ${c.end}: ${bigCtorLines[c.end - 1]}`);
  }

  // 10) Python backslash-continued strings, Python 3.12 nested f-string quotes, and `class Foo:` headers
  const pyEdgeLines = [
    'def first_fn():',
    '    run(f"SELECT * FROM t WHERE a = 1 \\',
    '        AND b = 2")',
    '    run(f"DROP ROLE {make_id(role, q=\'"\')}")',
    '    return True',
    '',
    'class Holder:',
    '    def second_fn(self):',
    '        return 2',
  ];
  const pyEdgeInfo = INGESTION.analyzeIndentBoundaries(pyEdgeLines);
  assert.equal(pyEdgeInfo.inBlockAfter[4], 0, 'backslash-continued & nested f-string quotes must not leak parenDepth');
  assert.equal(pyEdgeInfo.funcDepthAfter[5], 0, 'funcDepth must return to 0 after first_fn');
  assert.equal(pyEdgeInfo.closedBrace[6], 0, 'must not treat `class Holder:` header as a closed boundary');
  assert.equal(pyEdgeInfo.inBlockAfter[6], 1, 'must protect `class Holder:` header from splitting before its body');
});
