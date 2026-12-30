'use strict';
/**
 * Headless agent runners: one adapter per agentic coding CLI. Each starts one agent on one prompt,
 * non-interactive, in the repo root, and parses its machine-readable output into the final text,
 * token usage and (when the CLI reports it) cost. No dependencies.
 *
 * Agents started for review/triage/planning are read-only: bug-scan itself claims work and stores
 * results, so the agent only reads code (and, for triage, searches GitHub with `gh`). `full: true`
 * (verify) gives the agent the host's unattended full-access mode instead.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { envValue } = require('./identity');
const SUBMISSION_CONFIG = require('./submission-config');
const submissionConfigs = new Set();
function cleanupSubmission(config) {
  try {
    config.cleanup();
    submissionConfigs.delete(config);
  } catch { /* retain for the exit handler to retry */ }
}

// Read-only shell command prefixes reviewers may run; `gh` read subcommands for issue search during triage.
// Prefix rules cannot constrain flags, so every command listed must be safe with ANY arguments: no
// sed/awk/find/sort/uniq/file (write files or run commands), no rg (--pre runs a command), no git grep
// (--open-files-in-pager runs one), no git log/show/diff (--output writes any file); git/gh only through
// read subcommands. Prompt-injected code under review cannot modify the checkout, other files or remote
// state through the allowlist.
const RO_CMDS = ['git blame', 'git ls-files', 'git rev-parse', 'git cat-file',
  'grep', 'cat', 'head', 'tail', 'wc', 'ls', 'cut', 'tr', 'nl',
  'gh search', 'gh issue list', 'gh issue view', 'gh pr list', 'gh pr view', 'gh label list'];
const RO_NATIVE_TOOLS = {
  agy: ['read_file'],
  copilot: [],
};
/** Describe the same restricted command prefixes that the runner actually receives. */
function readOnlyPrompt(runner, prompt, full) {
  if (full || !Object.hasOwn(RO_NATIVE_TOOLS, runner)) return prompt;
  const tools = RO_NATIVE_TOOLS[runner];
  return `Read-only ${runner} worker permissions:\n`
    + 'These runner permission constraints take precedence over any task instructions below that suggest other commands, pipes, or batching shell searches in one call. Perform those searches in separate simple calls instead.\n'
    + (tools.length ? `Prefer these native read tools: ${tools.join(', ')}.\n` : '')
    + `Shell commands may use only these command prefixes: ${RO_CMDS.join(', ')}.\n`
    + 'Use one simple command per tool call, with literal paths and arguments. Do not use shell command substitution ($(...), backticks), process substitution (<(...), >(...)), arithmetic expansion ($((...))), brace expansion ({a,b}), pipes, command chaining, or redirects.\n'
    + 'Do not run sed, awk, rg, find, sort, uniq, file, git grep, git log, git show, git diff, or other commands outside the list. These can require approval and cancel a headless worker.\n'
    + (tools.includes('read_file') ? 'When a pinned-source directory is supplied, read pinned files there with read_file and absolute paths. Otherwise ' : 'For pinned source reads, ')
    + 'use git cat-file -p COMMIT:path instead of git show. '
    + 'Count source lines from that output without a pipe; do not substitute current checkout contents for the pinned version.\n'
    + 'Inspect code with grep, git ls-files, cat, head, tail, or the native read tools available above. If a lookup cannot be performed with permitted tools, state that limitation and continue with available evidence; do not request permission or retry the blocked command.\n\n'
    + prompt;
}
const ARG_PROMPT_MAX = 96 * 1024; // one argv string is capped at 128KB on Linux
const stdinDirs = new Set();

/**
 * A child's stdin as a file descriptor holding `data`, instead of a pipe. Under the Codex CLI sandbox
 * (seccomp) a child given stdin through a Node pipe (`input:` or `child.stdin.end()`) never sees EOF,
 * so `git check-attr --stdin` and agent CLIs reading their prompt from stdin hang forever. The file is
 * unlinked at once; the open fd keeps it readable until close().
 */
function stdinFd(data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-in-'));
  stdinDirs.add(dir);
  const f = path.join(dir, 'stdin');
  let fd;
  const remove = () => { fs.rmSync(dir, { recursive: true, force: true }); stdinDirs.delete(dir); };
  try {
    fs.writeFileSync(f, data ?? '', { mode: 0o600 });
    fd = fs.openSync(f, 'r');
    remove();
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (closeError) { /* best effort */ } }
    try { remove(); } catch (removeError) { /* retry at exit */ }
    throw e;
  }
  let open = true;
  return { fd, close() { if (open) { open = false; try { fs.closeSync(fd); } catch (e) { /* closed */ } } } };
}

/** spawnSync with `opts.input` delivered through stdinFd (see there). */
function spawnSyncIn(cmd, args, opts = {}) {
  const { input, ...rest } = opts;
  if (input === undefined) return spawnSync(cmd, args, rest);
  const s = stdinFd(input);
  try { return spawnSync(cmd, args, { ...rest, stdio: [s.fd, 'pipe', 'pipe'] }); } finally { s.close(); }
}

/**
 * Split a CLI argument string into an argv array, honoring POSIX-style single quotes,
 * double quotes (with \", \\, \$, \`, and \<newline> escapes), and unquoted backslash escapes.
 * Empty quoted strings ("" / '') are preserved as empty-string tokens.
 * Throws an Error on unterminated quotes or a trailing unescaped backslash.
 */
function splitShellArgs(input) {
  const s = String(input ?? '');
  const args = [];
  let cur = '';
  let hasToken = false;
  let quote = null; // null | "'" | '"'
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue; }
      if (ch === '\\' && i + 1 < s.length) {
        const next = s[i + 1];
        if (next === '\n') { i++; continue; }
        if (next === '"' || next === '\\' || next === '$' || next === '`') { cur += next; i++; continue; }
      }
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) { args.push(cur); cur = ''; hasToken = false; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= s.length) throw new Error('unterminated escape in runner arguments');
      const next = s[++i];
      if (next === '\n') continue;
      cur += next;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (quote) throw new Error(`unterminated ${quote === "'" ? 'single' : 'double'} quote in runner arguments`);
  if (hasToken) args.push(cur);
  return args;
}

/** Extra CLI arguments: the list a review profile froze (o.extra), else BUGSCAN_<RUNNER>_ARGS. */
function extraArgs(name, o) {
  if (o && Array.isArray(o.extra)) return o.extra;
  const v = envValue(`${name.toUpperCase()}_ARGS`, process.env);
  return v ? splitShellArgs(v) : [];
}

function jsonLines(s) {
  const res = [];
  for (const line of String(s).split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { res.push(JSON.parse(t)); } catch (e) { /* not an event */ }
  }
  return res;
}
function firstJson(s) {
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const t = String(s).trim();
  try { const parsed = JSON.parse(t); return isObj(parsed) ? parsed : null; } catch (e) { /* maybe banner text around it */ }
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  if (i >= 0 && j > i) { try { const parsed = JSON.parse(t.slice(i, j + 1)); if (isObj(parsed)) return parsed; } catch (e) { /* fall through */ } }
  return null;
}
const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);

/**
 * Reasoning effort per runner: the levels its CLI accepts (null = any string, passed through) and the
 * arguments that set it. Runners without an entry have no effort control.
 */
const EFFORT = Object.assign(Object.create(null), {
  claude: { levels: ['low', 'medium', 'high', 'xhigh', 'max'], args: (e) => ['--effort', e] },
  codex: { levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], args: (e) => ['-c', `model_reasoning_effort="${e}"`] },
  opencode: { levels: null, args: (e, o) => (o?.model ? ['-m', `${String(o.model).split('#')[0]}#${e}`] : []) },
});
/** Effort levels a codex model supports, from the CLI's own model catalog; null when it is not listed. */
function codexModelLevels(model) {
  if (!model) return null;
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const cat = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    const m = (cat.models || cat || []).find((x) => (x.slug || x.id) === model);
    const lv = m && (m.supported_reasoning_levels || []).map((x) => x.effort || x).filter((x) => typeof x === 'string');
    return lv && lv.length ? lv : null;
  } catch (e) { return null; }
}
/** Effort levels `runner` accepts, narrowed to what `model` supports when the CLI says (null = any string). */
function effortLevels(runner, model) {
  const e = Object.hasOwn(EFFORT, runner) ? EFFORT[runner] : null;
  if (!e || !e.levels) return null;
  const bare = model ? splitModel(model).model : null;
  return (runner === 'codex' && codexModelLevels(bare)) || e.levels;
}
/** Error text when `effort` is not usable with `runner` (and `model`, when given), else null. */
function effortError(runner, effort, model) {
  if (effort === undefined || effort === null || effort === '') return null;
  const e = Object.hasOwn(EFFORT, runner) ? EFFORT[runner] : null;
  if (!e) return `the ${runner} runner has no reasoning-effort setting (supported: ${Object.keys(EFFORT).join(', ')})`;
  if (!/^[\w-]+$/.test(String(effort))) return `--effort ${effort}: not a level name`;
  if (runner === 'opencode') {
    const bare = splitModel(model).model;
    const base = bare ? bare.split('#')[0] : '';
    if (!/^[^/\s#]+(?:\/[^/\s#]+)+$/.test(base)) return 'OpenCode --effort requires an explicit --model provider/model';
  }
  const lv = effortLevels(runner, model);
  if (lv && !lv.includes(String(effort))) return `--effort ${effort}: ${model ? splitModel(model).model || runner : runner} accepts ${lv.join(', ')}`;
  return null;
}
const effortArgs = (runner, o) => (o.effort && Object.hasOwn(EFFORT, runner) ? EFFORT[runner].args(String(o.effort), o) : []);
const reportedTokens = (...values) => values.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);

const RUNNERS = Object.assign(Object.create(null), {
  claude: {
    bins: ['claude'], vendor: 'anthropic', stdin: true,
    argv: (o) => {
      const extra = extraArgs('claude', o);
      const hasFlag = (f) => extra.some((x) => x === f || x.startsWith(`${f}=`));
      return ['-p', '--output-format', 'json', ...(o.model ? ['--model', o.model] : []), ...effortArgs('claude', o),
        ...(o.full ? ['--dangerously-skip-permissions']
          : o.noTools
            ? ['--system-prompt', 'You are a code reviewer. Follow the instructions concisely.', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', '',
              ...(o.submissionTools && o.submissionTools.length ? ['--allowedTools', '', '--disallowedTools', 'Edit,Write,NotebookEdit,Read,Grep,Glob,Bash'] : [])]
          : [
            ...(hasFlag('--system-prompt') || hasFlag('--system-prompt-file') ? [] : ['--system-prompt', 'You are a read-only code analysis worker. Follow the instructions concisely.']),
            ...(hasFlag('--tools') ? [] : ['--tools', 'Read,Grep,Glob,Bash']),
            ...(hasFlag('--strict-mcp-config') ? [] : ['--strict-mcp-config']),
            ...(hasFlag('--disable-slash-commands') ? [] : ['--disable-slash-commands']),
            ...(hasFlag('--setting-sources') ? [] : ['--setting-sources', '']),
            '--allowedTools', ['Read', 'Grep', 'Glob', ...RO_CMDS.map((c) => `Bash(${c}:*)`)].join(','),
            '--disallowedTools', 'Edit,Write,NotebookEdit',
          ]),
        ...extra];
    },
    parse(stdout) {
      const j = firstJson(stdout);
      if (!j) return { text: stdout };
      const u = j.usage || {};
      const models = Object.keys(j.modelUsage || {});
      return {
        text: typeof j.structured_output === 'object' && j.structured_output ? JSON.stringify(j.structured_output) : String(j.result ?? ''),
        error: j.is_error ? String(j.result || j.subtype || 'error') : null,
        usage: reportedTokens(u.input_tokens,u.output_tokens) ? { input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens) } : null,
        costUsd: Number.isFinite(j.total_cost_usd) ? j.total_cost_usd : null,
        model: models[0] || null,
      };
    },
  },
  codex: {
    bins: ['codex'], vendor: 'openai', stdin: true, networkScratchCwd: true,
    argv: (o) => {
      const extra = extraArgs('codex', o);
      // codex rejects a repeated --sandbox: a sandbox given in the extra args replaces the read-only default
      const ownSandbox = extra.some((x) => /^(-s(?:$|=?(?:read-only|workspace-write|danger-full-access))|--sandbox(?:=.*)?|--dangerously-bypass-approvals-and-sandbox|--yolo)$/.test(x));
      // isolate headless workers from user MCP servers, built-in Codex apps, and plugins while preserving auth routing
      const ownConfig = extra.some((x) => /^(-p.*|--profile(?:=.*)?|--ignore-user-config)$/.test(x));
      const hasFeatureFlag = (feat) => extra.some((x, i) => (x === '--enable' || x === '--disable') && extra[i + 1] === feat)
        || extra.some((x) => x === `--enable=${feat}` || x === `--disable=${feat}`);
      const hasConfigKey = (key) => extra.some((x, i) => (x === '-c' || x === '--config') && String(extra[i + 1] || '').startsWith(`${key}=`))
        || extra.some((x) => x.startsWith(`--config=${key}=`) || x.startsWith(`-c${key}=`) || x.startsWith(`-c=${key}=`));
      const roDisabledFeatures = !o.full
        ? ['browser_use', 'code_mode', 'view_image', 'image_generation', 'multi_agent', 'sleep_tool', 'goals', 'hooks', 'workflows',
          ...(o.noTools ? ['shell_tool', 'unified_exec'] : [])]
        : [];
      const minimalFeatures = [
        ...(!o.full && !hasConfigKey('model_instructions_file') && o.codexMinInstrFile ? ['-c', `model_instructions_file=${JSON.stringify(o.codexMinInstrFile)}`] : []),
        ...roDisabledFeatures.flatMap((feat) => (hasFeatureFlag(feat) ? [] : ['--disable', feat])),
      ];
      const cleanProfile = [
        ...(ownConfig ? [] : ['--ignore-user-config']),
        ...(hasFeatureFlag('apps') ? [] : ['--disable', 'apps']),
        ...(hasFeatureFlag('plugins') ? [] : ['--disable', 'plugins']),
        ...minimalFeatures,
      ];
      // read-only has no network; agents that must search issues (o.network) get workspace-write with network on,
      // run from scratch (runAgent), excluding other configured/temp roots so even /tmp checkouts stay read-only
      return ['exec', '--json', '--skip-git-repo-check', '--ephemeral', ...cleanProfile, '-C', o.cwd,
        ...(o.full ? ['--dangerously-bypass-approvals-and-sandbox'] : ownSandbox ? []
          : o.network ? ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true',
            '-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
            '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true'] : ['--sandbox', 'read-only']),
        ...(o.model ? ['-m', o.model] : []), ...effortArgs('codex', o), ...extra, '-'];
    },
    parse(stdout) {
      let text = '', turnFailed = null, trailingErr = null;
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      let sawUsage = false, missingUsage = false;
      const validCount = (v) => Number.isSafeInteger(v) && v >= 0;
      for (const e of jsonLines(stdout)) {
        const it = e.item || {};
        if (e.type === 'item.completed' && (it.type === 'agent_message' || it.item_type === 'agent_message') && it.text) {
          text = it.text;
          if (it.phase !== 'commentary') trailingErr = null;
        }
        if (e.type === 'turn.completed') {
          trailingErr = null;
          const u = e.usage;
          if (!u || !validCount(u.input_tokens) || !validCount(u.output_tokens)
            || (u.cached_input_tokens !== undefined && !validCount(u.cached_input_tokens))
            || (u.cached_input_tokens || 0) > u.input_tokens) {
            missingUsage = true;
            continue;
          }
          sawUsage = true;
          // input_tokens includes the cached part
          const cached = u.cached_input_tokens || 0;
          usage.input += u.input_tokens - cached;
          usage.cacheRead += cached;
          usage.output += u.output_tokens;
        }
        if (e.type === 'turn.failed' || e.type === 'error') {
          const message = e.error?.message || e.message || 'error';
          if (e.type === 'turn.failed') turnFailed = message;
          else trailingErr = message;
        }
      }
      // Interrupted streams can contain useful text without any terminal usage. Keep cost unknown;
      // an explicit all-zero usage event remains a reported zero, distinct from missing accounting.
      return { text, error: turnFailed || trailingErr, usage: sawUsage && !missingUsage ? usage : null, costUsd: null, model: null };
    },
  },
  agy: {
    bins: ['agy'], vendor: 'google', stdin: false,
    argv: (o) => ['-p', o.prompt, '--output-format', 'json', ...(o.full ? ['--dangerously-skip-permissions']
      : ['--settings', JSON.stringify({ agentMode: '', toolPermission: 'request-review', permissions: {
        allow: [
          ...(o.noTools ? (o.allowPromptFileRead ? ['read_file(*)'] : []) : [...RO_NATIVE_TOOLS.agy.map((tool) => `${tool}(*)`), ...RO_CMDS.map((c) => `command(${c})`)]),
          ...(o.submissionTools || []).map((tool) => `mcp(${SUBMISSION_CONFIG.NAME}/${tool})`),
        ], deny: ['write_file(*)'],
      } })]),
      ...(o.model ? ['--model', o.model] : []), ...extraArgs('agy', o)],
    parse(stdout) {
      const j = firstJson(stdout);
      if (!j) return { text: stdout };
      const u = j.usage || {};
      return {
        text: typeof j.structured_output === 'object' && j.structured_output ? JSON.stringify(j.structured_output) : String(j.response ?? ''),
        error: j.status && !/^(ok|success|completed?)$/i.test(j.status) ? String((typeof j.error === 'string' ? j.error : j.error?.message) || j.status) : null,
        usage: reportedTokens(u.input_tokens,u.output_tokens) ? { input: Math.max(0, num(u.input_tokens) - num(u.cache_read_tokens)), output: num(u.output_tokens) + num(u.thinking_tokens), cacheRead: num(u.cache_read_tokens), cacheWrite: 0 } : null,
        costUsd: null, model: null,
      };
    },
  },
  copilot: {
    bins: ['copilot'], vendor: null, stdin: false,
    argv: (o) => ['-p', o.prompt, '-s', '--no-ask-user', '--output-format=json',
      ...(o.full ? ['--allow-all-tools']
        : o.noTools ? ['--deny-tool', 'write']
        : [...RO_CMDS.flatMap((c) => ['--allow-tool', `shell(${c}:*)`]), '--deny-tool', 'write']),
      ...(o.model ? [`--model=${o.model}`] : []), ...extraArgs('copilot', o)],
    parse(stdout) {
      let text = '', terminalErr = null, trailingErr = null;
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      let sawUsage = false, missingUsage = false;
      const evs = jsonLines(stdout);
      for (const e of evs) {
        const d = e.data || e;
        if (e.type === 'assistant.message' && (d.content || d.text)) {
          text = String(d.content || d.text);
          trailingErr = null;
        }
        if (e.type === 'error' || e.type === 'session.error' || e.type === 'turn.failed') {
          const msg = String(d.message || (typeof d.error === 'string' ? d.error : d.error?.message) || e.message || (typeof e.error === 'string' ? e.error : e.error?.message) || 'error');
          if (e.type === 'error') trailingErr = msg;
          else terminalErr = msg;
        }
        const u = d.usage || e.usage;
        if (u && typeof u === 'object') {
          sawUsage = true;
          missingUsage ||= !reportedTokens(u.input_tokens ?? u.inputTokens,u.output_tokens ?? u.outputTokens);
          usage.input += num(u.input_tokens ?? u.inputTokens);
          usage.output += num(u.output_tokens ?? u.outputTokens);
          usage.cacheRead += num(u.cache_read_tokens ?? u.cacheReadTokens);
        }
      }
      if (!evs.length) text = stdout;
      return { text, error: terminalErr || trailingErr, usage: sawUsage && !missingUsage ? usage : null, costUsd: null, model: null };
    },
  },
  cursor: {
    bins: ['cursor-agent', 'agent'], vendor: null, stdin: false,
    argv: (o) => ['-p', o.prompt, '--output-format', 'json', '--workspace', o.cwd, '--trust', ...(o.full ? ['-f'] : []),
      ...(o.model ? ['--model', o.model] : []), ...extraArgs('cursor', o)],
    parse(stdout) {
      const j = firstJson(stdout);
      if (!j) return { text: stdout };
      const u = j.usage;
      return {
        text: String(j.result ?? ''), error: j.is_error ? String(j.result || j.subtype || 'error') : null,
        usage: u && reportedTokens(u.inputTokens ?? u.input_tokens,u.outputTokens ?? u.output_tokens) ? { input: num(u.inputTokens ?? u.input_tokens), output: num(u.outputTokens ?? u.output_tokens), cacheRead: num(u.cacheReadTokens ?? u.cache_read_tokens), cacheWrite: num(u.cacheWriteTokens ?? u.cache_write_tokens) } : null,
        costUsd: null, model: null,
      };
    },
  },
  opencode: {
    bins: ['opencode'], vendor: null, stdin: false,
    // Explicit titles avoid an auxiliary title-generation model request.
    argv: (o) => ['run', '--format', 'json', '--title', 'bug-scan',
      ...(o.effort ? effortArgs('opencode', o) : o.model ? ['-m', o.model] : []), ...extraArgs('opencode', o),
      ...(!o.full ? ['--standalone', '--agent', 'bug-scan-review'] : []), '--', o.prompt],
    env: (o) => {
      if (o.full) return {};
      // Shell prefix permissions also allow redirections and command substitution.
      const permission = o.noTools
        ? (o.allowPromptFileRead ? { '*': 'deny', read: 'allow', external_directory: 'allow', bash: 'deny' } : { '*': 'deny', bash: 'deny' })
        : { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow', external_directory: 'allow', bash: 'deny' };
      // Project agents override global permissions. Skip project config/plugins and select a
      // dedicated agent whose own permissions are supplied after all file-based configuration.
      const config = SUBMISSION_CONFIG.parseOpenCodeConfig(process.env.OPENCODE_CONFIG_CONTENT);
      return { OPENCODE_DISABLE_PROJECT_CONFIG: 'true', OPENCODE_PERMISSION: JSON.stringify(permission),
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, lsp: false, agent: { ...config.agent,
          'bug-scan-review': { mode: 'primary', permission } } }) };
    },
    parse(stdout) {
      let text = '', cost = 0, missingCost = false, err = null, sawUsage = false, missingUsage = false;
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const e of jsonLines(stdout)) {
        const p = e.part || {};
        if (e.type === 'text' && p.text) text = p.text;
        if (e.type === 'step_finish') {
          const t = p.tokens || {};
          sawUsage = true; missingUsage ||= !reportedTokens(t.input,t.output);
          usage.input += num(t.input);
          usage.output += num(t.output) + num(t.reasoning);
          usage.cacheRead += num(t.cache && t.cache.read);
          usage.cacheWrite += num(t.cache && t.cache.write);
          if (Number.isFinite(p.cost)) cost += p.cost; else missingCost = true;
        }
        if (e.type === 'error') err = (e.error && ((e.error.data && e.error.data.message) || e.error.message || e.error.name)) || 'error';
      }
      return { text, error: err, usage: sawUsage && !missingUsage ? usage : null, costUsd: sawUsage && !missingCost ? cost : null, model: null };
    },
  },
});
const ORDER = ['claude', 'codex', 'agy', 'copilot', 'cursor', 'opencode'];
const REMOVED_RUNNERS = new Map([['gemini', 'use agy:<model> (Antigravity CLI) instead']]);
function removedRunnerOf(id) {
  if (!id) return null;
  const s = String(id), i = s.indexOf(':');
  const prefix = i > 0 ? s.slice(0, i) : null;
  return prefix && REMOVED_RUNNERS.has(prefix) ? prefix : null;
}
function removedRunnerError(name) {
  return new Error(`runner '${name}' has been removed (${REMOVED_RUNNERS.get(name)}; supported runners: ${ORDER.join(', ')})`);
}

/** `codex:gpt-6.2-sol` → {runner:'codex', model:'gpt-6.2-sol'}; a bare id is a claude model. */
function splitModel(id) {
  if (!id) return { runner: null, model: null };
  const s = String(id);
  const i = s.indexOf(':');
  const prefix = i > 0 ? s.slice(0, i) : null;
  if (prefix && (RUNNERS[prefix] || REMOVED_RUNNERS.has(prefix))) return { runner: prefix, model: s.slice(i + 1) || null };
  return { runner: 'claude', model: s };
}
/** Stored model id: claude models stay bare (existing configs), others carry their runner. */
function joinModel(runner, model) {
  if (!model) return null;
  return runner === 'claude' || !runner ? model : `${runner}:${model}`;
}

function executableFile(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile() ? p : null; } catch (e) { return null; }
}
function onPath(bin) {
  if (bin.includes('/')) return executableFile(path.resolve(bin));
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    if (!d) continue;
    const found = executableFile(path.resolve(d, bin));
    if (found) return found;
  }
  return null;
}
/** Absolute path of the runner's binary, or null. BUGSCAN_<RUNNER>_BIN overrides. */
function binOf(name) {
  const r = RUNNERS[name];
  if (!r) return null;
  const o = envValue(`${name.toUpperCase()}_BIN`, process.env);
  if (o) return onPath(o);
  for (const b of r.bins) { const p = onPath(b); if (p) return p; }
  return null;
}
function installed() { return ORDER.filter((n) => binOf(n)); }

const versionCache = new Map();
function version(name) {
  if (versionCache.has(name)) return versionCache.get(name);
  const bin = binOf(name);
  let v = null;
  if (bin) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 8000 });
    v = r.status === 0 ? String(r.stdout || r.stderr).trim().split('\n')[0].slice(0, 80) || '?' : null;
  }
  versionCache.set(name, v);
  return v;
}

// Which agent CLI is running us: ancestors first (an exported variable can be stale), then variables
// the hosts set for their shell tools.
const ANCESTOR_PATS = [
  ['claude', /(^|\/)claude(\.exe)?$|@anthropic-ai\/claude-code/],
  ['codex', /(^|\/)codex(\.exe)?$|@openai\/codex/],
  ['agy', /(^|\/)agy$|antigravity-cli/],
  ['copilot', /(^|\/)copilot$|@github\/copilot/],
  ['cursor', /(^|\/)cursor-agent$|cursor-agent\/|\.cursor\/.*\/agent$/],
  ['opencode', /(^|\/)opencode$|opencode-ai/],
];
const ENV_HINTS = [
  ['claude', ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']],
  ['codex', ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID']],
  ['agy', ['ANTIGRAVITY_CLI', 'ANTIGRAVITY_AGENT']],
  ['copilot', ['COPILOT_CLI', 'COPILOT_AGENT']],
  ['cursor', ['CURSOR_AGENT', 'CURSOR_CLI']],
  ['opencode', ['OPENCODE']],
];
function ancestors() {
  const res = [];
  let pid = process.ppid;
  for (let i = 0; i < 12 && pid > 1; i++) {
    let argv = null, ppid = null;
    if (process.platform === 'linux') {
      try { argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch (e) { break; }
      try { ppid = Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\)\s+\S+\s+/, '').split(' ')[0]); } catch (e) { ppid = null; }
    } else {
      const r = spawnSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], { encoding: 'utf8' });
      const m = String(r.stdout || '').trim().match(/^(\d+)\s+(.*)$/);
      if (!m) break;
      ppid = Number(m[1]);
      argv = m[2].split(/\s+/);
    }
    res.push(argv.slice(0, 2));
    if (!ppid || ppid === pid) break;
    pid = ppid;
  }
  return res;
}
function detectHost(env = process.env) {
  // BUGSCAN_DETECT=env skips the process walk (tests run inside some agent CLI themselves)
  for (const argv of envValue('DETECT', env) === 'env' ? [] : ancestors()) {
    for (const [name, re] of ANCESTOR_PATS) {
      if (argv.some((a) => re.test(a))) return { runner: name, why: `running inside ${name} (${path.basename(argv[0])} process)` };
    }
  }
  for (const [name, vars] of ENV_HINTS) {
    const v = vars.find((k) => env[k]);
    if (v) return { runner: name, why: `running inside ${name} ($${v} is set)` };
  }
  return null;
}

/** Explicit runner preference, else the CLI hosting this invocation; no PATH fallback. */
function preferredRunner() {
  const pref = envValue('RUNNER', process.env);
  if (pref) {
    if (REMOVED_RUNNERS.has(pref)) throw removedRunnerError(pref);
    if (!RUNNERS[pref]) throw new Error(`BUGSCAN_RUNNER=${pref} is not a runner (one of ${ORDER.join(', ')})`);
    return { runner: pref, why: '$BUGSCAN_RUNNER' };
  }
  return detectHost();
}

/**
 * Pick the runner: explicit flag / model → frozen run → runner preference / host → stored model
 * → first installed CLI. Only reuse a stored default model when it belongs to the chosen host.
 * Returns {runner, model (stored form), why}.
 */
function resolve({ flagRunner, flagModel, storedModel, storedRunner }) {
  if (flagRunner && REMOVED_RUNNERS.has(flagRunner)) throw removedRunnerError(flagRunner);
  if (flagRunner && !RUNNERS[flagRunner]) throw new Error(`unknown runner '${flagRunner}' (one of ${ORDER.join(', ')})`);
  const removedFlag = removedRunnerOf(flagModel);
  if (removedFlag) throw removedRunnerError(removedFlag);
  const prefixed = !!flagModel && splitModel(flagModel).runner !== 'claude' || /^claude:/.test(String(flagModel || ''));
  if (flagRunner || prefixed) {
    let runner = flagRunner, model = null;
    if (flagModel) {
      const fm = prefixed ? splitModel(flagModel) : { runner: flagRunner, model: String(flagModel) };
      if (flagRunner && fm.runner !== flagRunner) throw new Error(`--runner ${flagRunner} conflicts with --model ${flagModel}`);
      runner = fm.runner;
      model = fm.model;
    } else if (storedModel && !removedRunnerOf(storedModel) && splitModel(storedModel).runner === runner) {
      // `--runner codex` alone keeps the stored model only if it belongs to that runner
      model = splitModel(storedModel).model;
    }
    return { runner, model: joinModel(runner, model), why: flagRunner ? '--runner' : `--model ${flagModel}` };
  }
  if (flagModel) return { runner: 'claude', model: String(flagModel), why: `--model ${flagModel}` };
  if (storedRunner) {
    if (REMOVED_RUNNERS.has(storedRunner)) throw removedRunnerError(storedRunner);
    if (!RUNNERS[storedRunner]) throw new Error(`unknown stored runner '${storedRunner}' (one of ${ORDER.join(', ')})`);
    const removedStored = removedRunnerOf(storedModel);
    if (removedStored) throw removedRunnerError(removedStored);
    return { runner: storedRunner, model: storedModel && splitModel(storedModel).runner === storedRunner ? storedModel : null, why: 'chosen when the scan started' };
  }
  const removedStored = removedRunnerOf(storedModel);
  if (removedStored) throw removedRunnerError(removedStored);
  const h = preferredRunner();
  if (h) return { runner: h.runner, model: storedModel && splitModel(storedModel).runner === h.runner ? storedModel : null, why: h.why };
  if (storedModel) return { runner: splitModel(storedModel).runner, model: storedModel, why: `model ${storedModel}` };
  const inst = installed();
  if (inst.length) return { runner: inst[0], model: null, why: `first agent CLI found on PATH (${inst.join(', ')})` };
  return { runner: null, model: null, why: `no agent CLI found on PATH (looked for ${ORDER.map((n) => RUNNERS[n].bins.join('/')).join(', ')})` };
}

/** Last top-level JSON object or array in an agent's reply. */
function extractJson(text) {
  const s = String(text || '').trim();
  try { return JSON.parse(s); } catch (e) { /* search */ }
  const scan = (inStr) => {
    const stack = [], candidates = [];
    // Completed outer spans replace their children, keeping candidates disjoint within this pass.
    for (let i = s.length - 1; i >= 0; i--) {
      const ch = s[i];
      if (ch === '"') {
        let backslashes = 0;
        while (i > 0 && s[i - 1] === '\\') { backslashes++; i--; }
        if (backslashes % 2 === 0) inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === '}' || ch === ']') stack.push({ ch, end: i + 1, children: candidates.length });
      else if (ch === '{' || ch === '[') {
        const close = stack.pop();
        if (!close || close.ch !== (ch === '{' ? '}' : ']')) { stack.length = 0; continue; }
        candidates.length = close.children;
        candidates.push([i, close.end]);
      }
    }
    return candidates;
  };
  // Prose can end inside or outside quotes. Try both states, merging candidates by their end.
  const first = scan(false), second = scan(true);
  let a = 0, b = 0;
  while (a < first.length || b < second.length) {
    const left = first[a], right = second[b];
    const takeFirst = !right || (left && (left[1] > right[1] || (left[1] === right[1] && left[0] <= right[0])));
    const [start, end] = takeFirst ? first[a++] : second[b++];
    try { return JSON.parse(s.slice(start, end)); } catch (e) { /* earlier complete span */ }
  }
  return null;
}

const live = new Set();
const terminating = new Set();
const codexMounts = new Set();
const networkScratchDirs = new Set();
const promptDirs = new Set();
// The runner exits synchronously on stop signals, before child close callbacks can clean up.
process.once('exit', () => {
  // An early synchronous exit (including EPIPE) bypasses the ordinary stop path.
  killAll('SIGKILL');
  for (const config of submissionConfigs) { try { config.cleanup(); } catch (e) { /* best effort */ } }
  for (const m of [...codexMounts]) { try { m.unmount(); } catch (e) { /* best effort */ } }
  for (const dir of [...networkScratchDirs, ...promptDirs, ...stdinDirs]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ } }
});

function escRe(s) { return String(s).replace(/[.+^$()|[\]\\{}*?]/g, '\\$&'); }

function findSystemBin(name) {
  const hit = onPath(name);
  if (hit) return hit;
  for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
    const found = executableFile(path.join(dir, name));
    if (found) return found;
  }
  return null;
}

function codexTmpBase() {
  try { if (fs.statSync('/tmp').isDirectory()) return '/tmp'; } catch (e) { /* fallback */ }
  return os.tmpdir();
}

function randomTmpDir() {
  const base = codexTmpBase();
  for (let i = 0; i < 16; i++) {
    const dir = path.join(base, crypto.randomBytes(12).toString('hex'));
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      return dir;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  throw new Error(`failed to create random mount directory in ${base}`);
}

function unmountDir(dir) {
  const attempts = [];
  const fm3 = findSystemBin('fusermount3');
  const fm = findSystemBin('fusermount');
  const um = findSystemBin('umount');
  if (fm3) attempts.push([fm3, ['-u', dir]], [fm3, ['-uz', dir]]);
  if (fm) attempts.push([fm, ['-u', dir]], [fm, ['-uz', dir]]);
  if (um) attempts.push([um, [dir]], [um, ['-l', dir]]);
  for (const [bin, args] of attempts) {
    const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 10000 });
    if (r.status === 0) return true;
  }
  return false;
}

/**
 * Mount `origCwd` at a fresh random directory directly under `/tmp/` using fuse-overlayfs so Codex
 * never sees the original repository path. Fails closed if mounting is unavailable.
 */
function codexRepoMount(origCwd, { writable = false } = {}) {
  const resolved = path.resolve(origCwd || process.cwd());
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch (e) {
    throw new Error(`codex repo mount source is inaccessible: ${e.message}`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error('codex repo mount source is not a directory');
  const fuseOverlay = findSystemBin('fuse-overlayfs');
  if (!fuseOverlay) throw new Error('codex repo isolation requires fuse-overlayfs on PATH');

  const mountDir = randomTmpDir();
  let stageDir = null;
  const needLink = /[:,]/.test(real);
  let mounted = false;
  try {
    if (writable || needLink) stageDir = randomTmpDir();
    let lower = real;
    if (needLink) {
      lower = path.join(stageDir, 'l');
      fs.symlinkSync(real, lower);
    }
    let opts;
    if (writable) {
      const upper = path.join(stageDir, 'u');
      const work = path.join(stageDir, 'w');
      fs.mkdirSync(upper, { mode: 0o700 });
      fs.mkdirSync(work, { mode: 0o700 });
      opts = `lowerdir=${lower},upperdir=${upper},workdir=${work}`;
    } else {
      opts = `lowerdir=${lower},ro`;
    }
    const r = spawnSync(fuseOverlay, ['-o', opts, mountDir], { encoding: 'utf8', timeout: 15000 });
    if (r.status !== 0) {
      const msg = (r.stderr || r.stdout || (r.error && r.error.message) || `exit ${r.status}`).trim();
      throw new Error(`codex repo mount failed: ${msg}`);
    }
    mounted = true;
  } catch (e) {
    let unmounted = !mounted;
    if (mounted) unmounted = unmountDir(mountDir);
    if (unmounted) {
      try { fs.rmdirSync(mountDir); } catch (e2) { /* best effort */ }
      if (stageDir) { try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (e2) { /* best effort */ } }
    }
    throw e;
  }

  const variants = new Set();
  for (const p of [resolved, real]) {
    if (!p || p === '/' || p === path.parse(p).root) continue;
    variants.add(p);
    if (p.includes("'")) variants.add(p.replace(/'/g, "'\\''"));
  }
  const origPaths = [...variants].sort((a, b) => b.length - a.length);

  let unmounted = false, cleaned = false;
  const handle = {
    mountDir,
    origResolved: resolved,
    origPaths,
    unmount() {
      if (cleaned) return true;
      if (!unmounted) {
        if (!unmountDir(mountDir)) return false;
        unmounted = true;
      }
      let allRemoved = true;
      try { fs.rmdirSync(mountDir); } catch (e) { if (e.code !== 'ENOENT') allRemoved = false; }
      if (stageDir) {
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (e) { allRemoved = false; }
      }
      if (allRemoved) {
        cleaned = true;
        codexMounts.delete(handle);
      }
      return allRemoved;
    },
  };
  codexMounts.add(handle);
  return handle;
}

function replacePathVariants(text, paths, replacement) {
  let s = String(text);
  for (const p of paths) {
    if (!p || !s.includes(p)) continue;
    const re = new RegExp(`(^|[^A-Za-z0-9._/-])${escRe(p)}(?=$|[/\\s'"\`\\)\\]},;:!?]|\\.(?:[\\s'"\`\\)\\]},;:]|$))`, 'g');
    s = s.replace(re, (_, pre) => `${pre}${replacement}`);
  }
  return s;
}

const CODEX_PROTECTED_ENV = new Set(['HOME', 'CODEX_HOME', 'USER', 'LOGNAME', 'SHELL']);
function scrubCodexEnv(baseEnv, origPaths, mountDir, spawnCwd) {
  const env = { ...baseEnv };
  env.PWD = spawnCwd;
  delete env.OLDPWD;
  delete env.INIT_CWD;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || k === 'PWD' || CODEX_PROTECTED_ENV.has(k)) continue;
    if (!origPaths.some((p) => v.includes(p))) continue;
    if (k === 'TMPDIR') { env[k] = codexTmpBase(); continue; }
    env[k] = replacePathVariants(v, origPaths, mountDir);
  }
  return env;
}

function linuxProcessFields(pid) {
  const stat = fs.readFileSync(`/proc/${Number(pid)}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
}

function linuxBootIdentity() {
  try {
    const id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (id) return id;
  } catch (e) { /* procfs may hide /proc/sys */ }
  try {
    const m = fs.readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)\b/m);
    if (m) return `btime:${m[1]}`;
  } catch (e) { /* PID-only procfs may hide /proc/stat */ }
  return 'proc';
}

/** Process birth identity, independent of a reusable numeric PID. */
function processIdentity(pid) {
  if (!(Number(pid) > 0)) return null;
  try {
    if (process.platform === 'linux') {
      const fields = linuxProcessFields(pid);
      if (fields[0] === 'Z' || !fields[19]) return null;
      return `${linuxBootIdentity()}:${fields[19]}`;
    }
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  } catch (e) { return null; }
}
/** Kill every agent still running (on SIGTERM/SIGINT of the runner). */
function killAll(sig = 'SIGTERM') {
  for (const c of new Set([...live, ...terminating])) {
    killTree(c, sig);
    if (sig === 'SIGKILL') { clearTimeout(c.killTimer); terminating.delete(c); }
  }
}

function needsSourceMirror(runner) { return ['agy','opencode','cursor'].includes(runner); }

function processRows() {
  // Read the same process table used to match inherited pipes, even in images without ps.
  if (process.platform === 'linux') {
    try {
      const rows = [];
      for (const pid of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        try {
          const fields = linuxProcessFields(pid);
          rows.push({ pid: Number(pid), parent: Number(fields[1]), group: Number(fields[2]), start: fields[19], state: fields[0] });
        } catch (e) { /* exited or inaccessible */ }
      }
      if (rows.length) return rows;
    } catch (e) { /* fall through to ps */ }
  }
  const ps = spawnSync('ps', ['-eo', 'pid=,ppid=,pgid=,lstart='], { encoding: 'utf8', timeout: 5000 });
  if (ps.status !== 0) return null;
  return ps.stdout.split('\n').map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/)).filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), start: m[4] }));
}

// On Darwin libuv uses a UNIX socket pair for each child output stream.
// lsof reports the local socket as d and the peer as n->0x... . Match only
// peers of our still-open descriptors, even when the original CLI has exited.
function darwinOutputOwners(child) {
  const descriptors = new Set([child.stdout, child.stderr].map(stream => stream?._handle?.fd).filter(fd => fd >= 0));
  if (!descriptors.size) return [];
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-U', '-Fpfdn'], { encoding:'utf8', timeout:5000, maxBuffer:16<<20 });
  if (result.error || !result.stdout) return [];
  const peers = new Set(), sockets = [];
  let pid, fd;
  for (const field of result.stdout.split('\n')) {
    const value = field.slice(1);
    if (field[0] === 'p') pid = Number(value);
    if (field[0] === 'f') fd = Number(value);
    if (pid === process.pid && descriptors.has(fd) && /^n->0x[0-9a-f]+$/i.test(field))
      peers.add(BigInt(value.slice(2)));
    if (pid !== process.pid && /^d0x[0-9a-f]+$/i.test(field))
      sockets.push([pid,BigInt(value)]);
  }
  peers.delete(0n);
  return sockets.filter(([,device]) => peers.has(device)).map(([pid]) => pid);
}

/** Include descendants that created their own process groups (notably OpenCode's bash tool). */
function killTree(child, sig) {
  const pids = child.killPids || (child.killPids = new Map());
  const rows = processRows();
  if (rows) {
    const current = new Map(rows.map((r) => [r.pid, r.start]));
    const leader = rows.find((r) => r.pid === child.pid);
    let captured = !!child.killCaptured;
    if (!captured) {
      const unreaped = child.exitCode === null && child.signalCode === null;
      const identity = unreaped && child.birthIdentity ? processIdentity(child.pid) : null;
      const aliveLeader = unreaped && !!child.birthIdentity && identity === child.birthIdentity && current.has(child.pid);
      const exitedUnreaped = unreaped && !!leader && (
        (leader.state === 'Z' && (!child.birthIdentity || child.birthIdentity.endsWith(`:${leader.start}`))) ||
        (!!child.birthIdentity && identity === null && child.birthIdentity.endsWith(`:${leader.start}`))
      );
      if (aliveLeader) {
        pids.set(child.pid, current.get(child.pid));
        for (const r of rows) if (r.group === child.pid) pids.set(r.pid, r.start);
        captured = true;
      } else if (exitedUnreaped || (!unreaped && !current.has(child.pid))) {
        // An exited or unreaped-zombie group leader can leave descendants holding its process group.
        for (const r of rows) if (r.group === child.pid && r.pid !== child.pid) pids.set(r.pid, r.start);
        captured = true;
      }
    }
    // Detached descendants can also outlive their parent in a different process group.
    // Match the inherited output endpoints captured at spawn, even after reparenting.
    if (process.platform === 'linux' && child.outputPipes && child.outputPipes.size) {
      for (const r of rows) {
        try {
          const dir = `/proc/${r.pid}/fd`;
          if (fs.readdirSync(dir).some((fd) => {
            try { return child.outputPipes.has(fs.readlinkSync(`${dir}/${fd}`)); } catch (e) { return false; }
          })) pids.set(r.pid, r.start);
        } catch (e) { /* exited or inaccessible */ }
      }
    }
    if (process.platform === 'darwin') {
      for (const pid of darwinOutputOwners(child)) if (current.has(pid)) pids.set(pid, current.get(pid));
    }
    if (captured) child.killCaptured = true;
    // An escalation can run after the CLI exits. Never signal an unrelated reused PID.
    for (const [pid, start] of pids) if (current.get(pid) !== start) pids.delete(pid);
    let changed;
    do {
      changed = false;
      for (const r of rows) if (pids.has(r.parent) && !pids.has(r.pid)) { pids.set(r.pid, r.start); changed = true; }
    } while (changed);
  } else if (child.exitCode === null && child.signalCode === null && child.birthIdentity && processIdentity(child.pid) === child.birthIdentity) {
    try { process.kill(-child.pid, sig); return 1; } catch (e) { try { child.kill(sig); return 1; } catch (e2) { /* gone */ } }
    return 0;
  }
  if (!rows) return 0; // No fresh identities to validate a previous termination attempt.
  for (const pid of [...pids.keys()].reverse()) {
    if (!(pid > 0)) continue;
    try { process.kill(-pid, sig); } catch (e) { /* not a group leader */ }
    try { process.kill(pid, sig); } catch (e) { /* gone */ }
  }
  return pids.size;
}

const STREAM_SIGNALS = [
  ['rate_limit', /rate[ _-]?limit|too many requests|HTTP 429/i],
  ['submit_result', /submit_result/i],
  ['permission_denied', /permission denied/i],
];
function streamMeter() {
  let bytes = 0, tail = '';
  const found = new Set();
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      bytes += buf.length;
      if (found.size < STREAM_SIGNALS.length) {
        const text = tail + buf.toString('utf8');
        for (const [name, re] of STREAM_SIGNALS) if (!found.has(name) && re.test(text)) found.add(name);
        tail = text.slice(-64);
      }
    },
    summary() {
      return { bytes, signals: STREAM_SIGNALS.map(([name]) => name).filter((name) => found.has(name)) };
    },
  };
}

/**
 * Run one agent. Resolves (never rejects) with {ok, text, usage, costUsd, model, exit, error, ms, pid}.
 * Submission workers initialize their required bridge before the final admission check and spawn.
 * Optional spawnTransaction synchronously wraps that check and fork in the executor's lock.
 */
async function runAgent({ runner, model, effort, prompt, cwd, sourceDirectories = [], mountCodexRepo = true, full = false, network = false, ingestion = null, extra, timeoutMs = 45 * 60 * 1000, maxOutputBytes = 64 * 1024 * 1024, tmpDir, onSpawn, onOutput, beforeSpawn, spawnTransaction, submission }) {
  const r = RUNNERS[runner];
  if (!r) return Promise.resolve({ ok: false, error: REMOVED_RUNNERS.has(runner) ? removedRunnerError(runner).message : `unknown runner '${runner}' (one of ${ORDER.join(', ')})`, exit: null, ms: 0 });
  const bin = binOf(runner);
  if (!bin) return Promise.resolve({ ok: false, error: `${runner} CLI not found`, exit: null, ms: 0 });
  const baseIngestion = typeof ingestion === 'string' ? ingestion.replace(/@\d+k(?:b)?$/i, '') : ingestion;
  const noTools = !full && ['inline-isolated', 'func-chunks-no-tools'].includes(baseIngestion);
  const isolated = !full && ['inline-isolated', 'func-chunks-no-tools'].includes(baseIngestion);
  const origCwd = cwd;
  let isolatedDir = null;
  let submissionConfig=null;
  let codexMount = null, promptFile = null, ownDir = null, scratch = null, codexMinInstrFile = null;
  const cleanup = () => {
    if (submissionConfig) { cleanupSubmission(submissionConfig); }
    if (codexMount) { try { codexMount.unmount(); } catch (e) { /* best effort */ } }
    if (isolatedDir) { try { fs.rmSync(isolatedDir, { recursive: true, force: true }); networkScratchDirs.delete(isolatedDir); } catch (e) { /* retry at exit */ } }
    if (scratch) { try { fs.rmSync(scratch, { recursive: true, force: true }); networkScratchDirs.delete(scratch); } catch (e) { /* retry at exit */ } }
    if (codexMinInstrFile) { try { fs.unlinkSync(codexMinInstrFile); } catch (e) { /* already gone */ } }
    if (promptFile) { try { fs.unlinkSync(promptFile); } catch (e) { /* already gone */ } }
    if (ownDir) { try { fs.rmSync(ownDir, { recursive: true, force: true }); promptDirs.delete(ownDir); } catch (e) { /* retry at exit */ } }
  };
  if (isolated) {
    try {
      isolatedDir = fs.mkdtempSync(path.join(runner === 'codex' ? codexTmpBase() : os.tmpdir(), 'bug-scan-iso-'));
      networkScratchDirs.add(isolatedDir);
      cwd = isolatedDir;
      sourceDirectories = [];
      mountCodexRepo = false;
    } catch (e) {
      cleanup();
      return { ok: false, error: `isolated workspace setup failed: ${e.message}`, exit: null, ms: 0 };
    }
  }
  try { if (submission) { submissionConfig=SUBMISSION_CONFIG.prepare(runner,submission); submissionConfigs.add(submissionConfig); await SUBMISSION_CONFIG.probe(submissionConfig); } }
  catch(e) { cleanup(); return {ok:false,submissionProbe:{status:'failed'},error:`required submission MCP initialization failed: ${e.message}`,exit:null,ms:0}; }
  let args, env;
  try {
    if (!noTools && runner==='opencode' && sourceDirectories.length) {
      prompt+='\nPinned-source directories supplied by the supervisor: '+JSON.stringify(sourceDirectories)+'. Use native read/glob/grep there. The repository checkout may have moved.';
    }
    if(submissionConfig?.cwd) {
      if (!noTools) {
        prompt+=`\nSource repository (absolute): ${cwd}\nYou are running in a private scratch workspace; do not inspect scratch as source. Use native file tools with absolute paths under the included source directories.${sourceDirectories.length ? ` Pinned-source directories supplied by the supervisor: ${JSON.stringify(sourceDirectories)}. Read pinned target source there; the repository checkout may have moved.` : ''} Shell/Git execution is unnecessary for source reads.`;
      }
      cwd=submissionConfig.cwd;
    }
    if (!noTools) prompt = readOnlyPrompt(runner, prompt, full);
    if (runner === 'codex' && mountCodexRepo) {
      codexMount = codexRepoMount(cwd, { writable: !!full });
      cwd = codexMount.mountDir;
      prompt = replacePathVariants(prompt, codexMount.origPaths, codexMount.mountDir);
    }
    let p = prompt;
    if (!r.stdin && Buffer.byteLength(p) > ARG_PROMPT_MAX) {
      // too long for one argv string: hand it over as a file the agent reads first.
      // In isolated modes, never place the prompt file under stateDir() (which embeds the repo name).
      const base = isolated ? (isolatedDir || os.tmpdir()) : path.resolve(tmpDir || os.tmpdir());
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      const dir = ownDir = fs.mkdtempSync(path.join(base, 'bug-scan-prompt-'));
      promptDirs.add(dir);
      const f = path.join(dir, `prompt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`);
      fs.writeFileSync(f, prompt, { mode: 0o600 });
      promptFile = f;
      p = `Read the file ${f} completely (it is long; read all of it) and follow the instructions in it exactly. Your final reply is what that file asks for.`;
    }
    if (network && !full && r.networkScratchCwd) {
      scratch = fs.mkdtempSync(path.join(runner === 'codex' ? codexTmpBase() : os.tmpdir(), 'bug-scan-net-'));
      networkScratchDirs.add(scratch);
      cwd = scratch;
    }
    if (runner === 'codex' && !full) {
      // Write under isolatedDir (already tracked in networkScratchDirs for exit cleanup) or codexTmpBase()
      // so the path never leaks the repository name and is cleaned up on SIGINT/SIGTERM.
      const base = isolatedDir || codexTmpBase();
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      codexMinInstrFile = path.join(base, `codex-min-instr-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
      fs.writeFileSync(codexMinInstrFile, noTools
        ? 'You are a code reviewer. Follow the instructions concisely.\n'
        : 'You are a read-only code analysis worker. Follow the instructions concisely.\n', { mode: 0o600 });
    }
    const o = { prompt: p, model, effort, cwd, full, network, noTools, allowPromptFileRead: !!promptFile, codexMinInstrFile, extra, submissionTools: submissionConfig?.tools };
    args = r.argv(o);
    if (runner === 'codex' && !model) model = codexArgumentModel(extraArgs(runner, o));
    if(submissionConfig) {
      // Keep the positional prompt last for Codex and OpenCode (before `--` for OpenCode).
      const inject=[...submissionConfig.args];
      if(runner==='claude' && !full) {
        const existing=args.indexOf('--allowedTools'),added=inject.indexOf('--allowedTools');
        if(existing>=0 && added>=0){args[existing+1]=args[existing+1] ? `${args[existing+1]},${inject[added+1]}` : inject[added+1];inject.splice(added,2);}
      }
      args.splice(runner==='codex' ? args.length-1 : runner==='opencode' ? args.length-2 : args.length,0,...inject);
    }
    env = { ...process.env, ...(r.env ? r.env(o) : {}) };
    if(submissionConfig) {
      // OpenCode permissions must include both its established read tools and the new tools.
      if(runner==='opencode') {
        const base=SUBMISSION_CONFIG.parseOpenCodeConfig(env.OPENCODE_CONFIG_CONTENT), added=JSON.parse(submissionConfig.env.OPENCODE_CONFIG_CONTENT);
        const permission={...base.agent?.['bug-scan-review']?.permission,...added.agent['bug-scan-review'].permission};
        Object.assign(env,submissionConfig.env,{OPENCODE_CONFIG_CONTENT:JSON.stringify({...base,mcp:added.mcp,agent:{...base.agent,'bug-scan-review':{...base.agent?.['bug-scan-review'],permission}}}),OPENCODE_PERMISSION:JSON.stringify(permission)});
      } else Object.assign(env,submissionConfig.env);
    }
    if (codexMount) {
      args = args.map((arg) => replacePathVariants(arg, codexMount.origPaths, codexMount.mountDir));
      env = scrubCodexEnv(env, codexMount.origPaths, codexMount.mountDir, cwd);
    } else if (isolated) {
      const origPaths = [];
      if (origCwd) {
        const resolvedOrig = path.resolve(origCwd);
        origPaths.push(resolvedOrig);
        try { const realOrig = fs.realpathSync(resolvedOrig); if (realOrig !== resolvedOrig) origPaths.push(realOrig); } catch { /* ignore */ }
      }
      env = origPaths.length ? scrubCodexEnv(env, origPaths, cwd, cwd) : { ...env, PWD: cwd };
      delete env.OLDPWD;
      delete env.INIT_CWD;
    }
  } catch (e) {
    cleanup();
    return { ok: false, error: e?.message || String(e), exit: null, ms: 0 };
  }
  const t0 = Date.now();
  return new Promise((res) => {
    let child, sin = null;
    try {
      // The executor may hold its ownership lock through the synchronous fork.
      // Required MCP initialization above must finish before entering that lock.
      const launch = () => {
        const denied=beforeSpawn?.();
        if(denied) return denied;
        sin = r.stdin ? stdinFd(prompt) : null;
        child = spawn(bin, args, { cwd, env, detached: true, stdio: [sin ? sin.fd : 'ignore', 'pipe', 'pipe'] });
        return null;
      };
      const denied=spawnTransaction ? spawnTransaction(launch) : launch();
      // Commit admission-side stop records even when no worker may launch.
      if(denied) throw Error(denied);
      child.birthIdentity = processIdentity(child.pid);
      if (process.platform === 'linux') {
        child.outputPipes = new Set();
        for (const fd of [1, 2]) {
          try {
            const target = fs.readlinkSync(`/proc/${child.pid}/fd/${fd}`);
            if (/^(?:pipe|socket):\[\d+\]$/.test(target)) child.outputPipes.add(target);
          } catch (e) { /* already exited */ }
        }
      }
    } catch (e) {
      if (sin) sin.close();
      cleanup();
      res({ ok: false, error: e.message, exit: null, ms: 0 });
      return;
    }
    live.add(child);
    if (onSpawn) onSpawn(child.pid);
    const so = [], se = [];
    const stdoutMeter = streamMeter(), stderrMeter = streamMeter();
    let progressTail = '', outputBytes = 0, failure = null;
    child.stdout.on('data', (b) => {
      stdoutMeter.push(b);
      if (failure) return;
      if (b.length > maxOutputBytes - outputBytes) { stop('agent stdout exceeded output limit'); return; }
      outputBytes += b.length;
      so.push(b);
      if (onOutput) {
        progressTail = (progressTail + b.toString('utf8')).slice(-4096);
        try { onOutput(progressTail); } catch (e) { stop(`progress callback failed: ${e?.message || String(e)}`); }
      }
    });
    child.stderr.on('data', (b) => { stderrMeter.push(b); se.push(b); if (se.length > 200) se.splice(0, se.length - 200); });
    if (sin) sin.close(); // the child has its own copy of the fd
    const kill = (sig) => killTree(child, sig);
    let killTimer = null;
    // SIGTERM, then SIGKILL if the group (or a child holding our pipes) ignores it
    const stop = (reason) => {
      if (failure) return;
      failure = reason;
      terminating.add(child);
      kill('SIGTERM');
      child.killTimer = killTimer = setTimeout(() => {
        kill('SIGKILL'); terminating.delete(child);
        child.stdout.destroy(); child.stderr.destroy();
        done(-1, failure); // output pipes must not keep the promise pending forever
      }, 10000);
    };
    const cleanupGroup = () => {
      if (!(child.pid > 0) || (child.exitCode === null && child.signalCode === null)) return;
      let hasGroup = !!(child.killPids && child.killPids.size);
      if (!hasGroup) {
        try { process.kill(-child.pid, 0); hasGroup = true; } catch (e) { if (e.code !== 'ESRCH' && e.code !== 'EINVAL') hasGroup = true; }
      }
      if (!hasGroup) return;
      if (kill('SIGTERM') > 0) {
        terminating.add(child);
        const escalation = setTimeout(() => {
          kill('SIGKILL');
          terminating.delete(child);
        }, 10000);
        escalation.unref();
        child.killTimer = escalation;
      }
    };
    const timer = setTimeout(() => stop('agent timed out'), timeoutMs);
    let finished = false;
    const done = (code, errMsg) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (!failure) {
        clearTimeout(killTimer);
        cleanupGroup();
      }
      cleanup();
      live.delete(child);
      const stdout = Buffer.concat(so).toString('utf8');
      const stderr = Buffer.concat(se).toString('utf8');
      let parsed = {};
      try { parsed = r.parse(stdout) || {}; } catch (e) { parsed = { text: stdout }; }
      const rawText = parsed.text || '';
      const text = codexMount ? replacePathVariants(rawText, [codexMount.mountDir], codexMount.origResolved) : rawText;
      const error = failure || errMsg || parsed.error || (code !== 0 ? `exit ${code}: ${stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 400)}` : null);
      res({ ok: code === 0 && (!!submission || !!text) && !error, processOk: code === 0 && !error, text, usage: parsed.usage === undefined ? null : parsed.usage, costUsd: parsed.costUsd ?? null,
        model: parsed.model || model || null, exit: code, error, ms: Date.now() - t0, pid: child.pid, stderrTail: stderr.slice(-2000),
        streams: { stdout: stdoutMeter.summary(), stderr: stderrMeter.summary() },
        submissionProbe:submissionConfig ? {status:'ready',tools:submissionConfig.tools} : undefined });
    };
    child.on('error', (e) => done(null, e.message));
    child.on('close', (code, sig) => done(code === null ? -1 : code, sig ? `killed by ${sig}` : null));
  });
}

// Codex exec ignores user configuration by default. Do not price that run from config.toml.
function codexArgumentModel(flags) {
  let model = null;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === '-m' || flag === '--model') model = flags[++i];
    else if (/^(?:--model=|-m=?).+/.test(flag)) model = flag.replace(/^(?:--model=|-m=?)/, '');
    else if (flag === '-c' || flag === '--config' || flag.startsWith('--config=')) {
      const config = flag.startsWith('--config=') ? flag.slice(9) : flags[++i];
      const match = config?.match(/^model=["']?([^"']+)["']?$/);
      if (match) model = match[1];
    }
  }
  return model;
}

/** Model a runner uses when none is given, if its config says (for pricing); else null. */
function defaultModel(name) {
  if (name === 'codex') {
    const f = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
    try {
      const top = fs.readFileSync(f, 'utf8').split(/^\s*\[/m)[0];
      const m = top.match(/^\s*model\s*=\s*"([^"]+)"/m);
      return m ? m[1] : null;
    } catch (e) { return null; }
  }
  return null;
}

module.exports = { needsSourceMirror, EFFORT, effortLevels, effortError, stdinFd, spawnSyncIn, splitShellArgs, extraArgs, defaultModel, RUNNERS, ORDER, REMOVED_RUNNERS, removedRunnerOf, removedRunnerError, splitModel, joinModel, binOf, installed, version, detectHost, preferredRunner, resolve, extractJson, runAgent, killAll, processIdentity };
