'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RN = require('../bin/lib/runners');
const SUB_CFG = require('../bin/lib/submission-config');

test('#514 firstJson ignores JSON primitives, arrays, and object-containing non-object JSON', () => {
  for (const runner of ['claude', 'agy', 'cursor']) {
    for (const raw of ['42', '"hello"', 'true', '[1,2,3]', '[{"a":1}]', '"{}"']) {
      const parsed = RN.RUNNERS[runner].parse(raw);
      assert.equal(parsed.text, raw, `${runner}.parse(${raw}) should fall back to raw stdout`);
    }
  }
});

test('#515 EFFORT.opencode.args handles missing o.model without throwing', () => {
  assert.deepEqual(RN.EFFORT.opencode.args('high', {}), []);
  assert.deepEqual(RN.EFFORT.opencode.args('high', { model: 'anthropic/claude-sonnet' }), ['-m', 'anthropic/claude-sonnet#high']);
});

test('#516 #530 EFFORT and RUNNERS are null-prototype and reject Object.prototype keys', () => {
  for (const protoKey of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(RN.RUNNERS[protoKey], undefined);
    assert.equal(RN.EFFORT[protoKey], undefined);
    assert.equal(RN.effortLevels(protoKey), null);
    assert.match(RN.effortError(protoKey, 'high') || '', /has no reasoning-effort setting/);
    assert.deepEqual(RN.splitModel(`${protoKey}:foo`), { runner: 'claude', model: `${protoKey}:foo` });
    assert.equal(RN.binOf(protoKey), null);
    assert.throws(() => RN.resolve({ flagRunner: protoKey }), /unknown runner/);
    assert.throws(() => RN.resolve({ storedRunner: protoKey }), /unknown stored runner/);
  }
});

test('#517 effortError validates OpenCode provider/model format including multi-segment IDs', () => {
  for (const bad of [null, '', 'claude-3', 'opencode:claude-3', 'opencode:provider/', 'opencode:/model', 'opencode:#foo']) {
    assert.match(RN.effortError('opencode', 'high', bad) || '', /provider\/model/, `expected error for ${bad}`);
  }
  assert.equal(RN.effortError('opencode', 'high', 'opencode:anthropic/claude-sonnet'), null);
  assert.equal(RN.effortError('opencode', 'high', 'opencode:openrouter/anthropic/claude-sonnet'), null);
  assert.equal(RN.effortError('opencode', 'high', 'anthropic/claude-sonnet#medium'), null);
});

test('#518 claude.argv preserves tool-stripping flags when noTools is combined with submissionTools', () => {
  const cArgs = RN.RUNNERS.claude.argv({ prompt: 'p', noTools: true, submissionTools: ['submit_result'] });
  assert.ok(cArgs.includes('--tools'));
  assert.ok(cArgs.includes('--strict-mcp-config'));
  assert.ok(cArgs.includes('--disable-slash-commands'));
  assert.ok(cArgs.includes('--allowedTools'));

  const roArgs = RN.RUNNERS.claude.argv({ prompt: 'p', extra: [] });
  assert.equal(roArgs[roArgs.indexOf('--tools') + 1], 'Read,Grep,Glob,Bash');
  assert.ok(roArgs.includes('--strict-mcp-config'));
  assert.ok(roArgs.includes('--disable-slash-commands'));
  assert.equal(roArgs[roArgs.indexOf('--setting-sources') + 1], '');
  assert.ok(roArgs.includes('--system-prompt'));

  const customRo = RN.RUNNERS.claude.argv({ prompt: 'p', extra: ['--tools', 'Read', '--system-prompt', 'custom'] });
  assert.equal(customRo.filter((x) => x === '--tools').length, 1);
  assert.equal(customRo.filter((x) => x === '--system-prompt').length, 1);
});

test('#519 claude.parse rejects non-finite total_cost_usd', () => {
  const cParsed = RN.RUNNERS.claude.parse('{"result":"ok","total_cost_usd":1e309}');
  assert.equal(cParsed.costUsd, null);
});

test('#520 codex.argv recognizes attached -s<mode> and -c/-c= flags without false positives on -show', () => {
  const xArgs = RN.RUNNERS.codex.argv({ prompt: 'p', cwd: '/tmp', noTools: true, codexMinInstrFile: '/tmp/min.txt', extra: ['-sread-only', '-c=model_instructions_file="/tmp/custom.txt"'] });
  assert.ok(!xArgs.includes('--sandbox'), `duplicate --sandbox emitted: ${xArgs}`);
  assert.equal(xArgs.filter((x) => x.includes('model_instructions_file')).length, 1);

  const nonSandbox = RN.RUNNERS.codex.argv({ prompt: 'p', cwd: '/tmp', extra: ['-show'] });
  assert.ok(nonSandbox.includes('--sandbox'), `unrelated -show should not drop --sandbox: ${nonSandbox}`);
});

test('#521 codex.argv preserves noToolsFeatures when noTools is combined with submissionTools', () => {
  const xSubArgs = RN.RUNNERS.codex.argv({ prompt: 'p', cwd: '/tmp', noTools: true, codexMinInstrFile: '/tmp/min.txt', submissionTools: ['submit_result'] });
  assert.ok(xSubArgs.includes('--disable') && xSubArgs.includes('shell_tool'));
  assert.ok(xSubArgs.some((x) => x.includes('model_instructions_file')));
});

test('#522 codex.parse ignores non-completed item.* events', () => {
  const xStream = [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'final' } }),
    JSON.stringify({ type: 'item.updated', item: { type: 'agent_message', text: 'partial' } }),
  ].join('\n');
  assert.equal(RN.RUNNERS.codex.parse(xStream).text, 'final');
});

test('#523 agy.parse preserves non-ok status errors and unwraps object error.message', () => {
  const agyErr = RN.RUNNERS.agy.parse(JSON.stringify({ status: 'failed', response: 'partial text' }));
  assert.equal(agyErr.error, 'failed');
  assert.equal(agyErr.text, 'partial text');

  const agyObjErr = RN.RUNNERS.agy.parse(JSON.stringify({ status: 'error', error: { message: 'quota hit' }, response: 'hi' }));
  assert.equal(agyObjErr.error, 'quota hit');
  assert.equal(RN.RUNNERS.agy.parse(JSON.stringify({ status: 'completed', response: 'ok' })).error, null);
});

test('#525 #526 copilot.parse matches exact assistant.message and preserves sticky terminal errors', () => {
  const copStream = [
    JSON.stringify({ type: 'turn.failed', data: { error: 'fatal quota' } }),
    JSON.stringify({ type: 'assistant.message', data: { content: 'final answer' } }),
    JSON.stringify({ type: 'assistant.message_delta', data: { content: 'delta noise' } }),
  ].join('\n');
  const copParsed = RN.RUNNERS.copilot.parse(copStream);
  assert.equal(copParsed.text, 'final answer');
  assert.equal(copParsed.error, 'fatal quota');

  const recovered = RN.RUNNERS.copilot.parse([
    JSON.stringify({ type: 'error', data: { message: 'transient' } }),
    JSON.stringify({ type: 'assistant.message', data: { content: 'recovered' } }),
  ].join('\n'));
  assert.equal(recovered.text, 'recovered');
  assert.equal(recovered.error, null);
});

test('#528 opencode.argv terminates options with `--` before positional prompt', () => {
  const oArgs = RN.RUNNERS.opencode.argv({ prompt: '---leading-dashes---', model: 'anthropic/claude-sonnet' });
  assert.equal(oArgs[oArgs.length - 2], '--');
  assert.equal(oArgs[oArgs.length - 1], '---leading-dashes---');
});

test('#529 OPENCODE_CONFIG_CONTENT trims whitespace and rejects non-object JSON in both runners and submission-config', (t) => {
  const prev = process.env.OPENCODE_CONFIG_CONTENT;
  t.after(() => {
    if (prev === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = prev;
  });
  process.env.OPENCODE_CONFIG_CONTENT = '   \n\t ';
  const envOk = RN.RUNNERS.opencode.env({ full: false });
  assert.ok(JSON.parse(envOk.OPENCODE_CONFIG_CONTENT).agent['bug-scan-review']);
  const subOk = SUB_CFG.prepare('opencode', { endpoint: '/tmp/x', id: '1', token: 't' });
  t.after(() => subOk.cleanup());
  assert.ok(JSON.parse(subOk.env.OPENCODE_CONFIG_CONTENT).mcp.bug_scan_submission);

  for (const bad of ['[]', '42', '"str"', 'null', '{bad']) {
    process.env.OPENCODE_CONFIG_CONTENT = bad;
    assert.throws(() => RN.RUNNERS.opencode.env({ full: false }), /OPENCODE_CONFIG_CONTENT/);
    assert.throws(() => SUB_CFG.prepare('opencode', { endpoint: '/tmp/x', id: '1', token: 't' }), /OPENCODE_CONFIG_CONTENT/);
  }
});

test('#531 onPath / binOf rejects directories and non-executable files when path contains `/`', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bugscan-onpath-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nonExec = path.join(dir, 'nonexec');
  const execFile = path.join(dir, 'exec');
  fs.writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 });
  fs.writeFileSync(execFile, '#!/bin/sh\n', { mode: 0o755 });
  const prevBin = process.env.BUGSCAN_CODEX_BIN;
  t.after(() => {
    if (prevBin === undefined) delete process.env.BUGSCAN_CODEX_BIN;
    else process.env.BUGSCAN_CODEX_BIN = prevBin;
  });
  process.env.BUGSCAN_CODEX_BIN = dir;
  assert.equal(RN.binOf('codex'), null);
  process.env.BUGSCAN_CODEX_BIN = nonExec;
  assert.equal(RN.binOf('codex'), null);
  process.env.BUGSCAN_CODEX_BIN = execFile;
  assert.equal(RN.binOf('codex'), path.resolve(execFile));
});

test('#532 resolve storedRunner drops mismatched storedModel from another runner', () => {
  const res = RN.resolve({ storedRunner: 'claude', storedModel: 'codex:gpt-5' });
  assert.equal(res.runner, 'claude');
  assert.equal(res.model, null);
  const resMatch = RN.resolve({ storedRunner: 'codex', storedModel: 'codex:gpt-5' });
  assert.equal(resMatch.model, 'codex:gpt-5');
});
