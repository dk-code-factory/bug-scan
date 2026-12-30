'use strict';
/**
 * Code ingestion assessment subsystem: tracks which ingestion method (whole-file vs.
 * function-boundary chunks, isolated no-tools vs. repository tools) works best for each
 * (harness/runner, model[, effort]) pair.
 *
 * At the ingestion/discovery stage, the primary criterion is how many real findings (recall) a
 * delivery mode uncovers; false positives are secondary because independent triage filters them.
 */

const fs = require('node:fs');
const path = require('node:path');
const config = require('./user-config');
const RN = require('./runners');

const PROMPT_VERSION = 'minimal-3field-v3';
const MIN_CHUNK_KB = 8;
const DEFAULT_FUNC_CHUNK_KB = 24;
const DEFAULT_BENCHMARK_CHUNK_SIZES_KB = [24, 48];
const BENCHMARK_MODES = ['inline-isolated', 'inline-with-tools', 'func-chunks-no-tools', 'func-chunks-with-tools'];
const CORE_BENCHMARK_MODES = [
  'inline-isolated',
  'inline-with-tools',
  ...DEFAULT_BENCHMARK_CHUNK_SIZES_KB.map((kb) => `func-chunks-no-tools@${kb}kb`),
  ...DEFAULT_BENCHMARK_CHUNK_SIZES_KB.map((kb) => `func-chunks-with-tools@${kb}kb`),
];
const METHODS = [...BENCHMARK_MODES, 'default'];

const NO_TOOLS_METHODS = new Set(['inline-isolated', 'func-chunks-no-tools']);
const ISOLATED_METHODS = new Set(['inline-isolated', 'func-chunks-no-tools']);
const INLINE_METHODS = new Set(['inline-isolated', 'inline-with-tools', 'func-chunks-no-tools', 'func-chunks-with-tools']);
const CHUNKED_METHODS = new Set(['func-chunks-no-tools', 'func-chunks-with-tools']);
const HIDE_PATH_METHODS = new Set(['inline-isolated', 'func-chunks-no-tools']);

/** Default chunked execution method for unassessed (model, harness) pairs:
 * `agy` defaults to `func-chunks-no-tools` (its tool-enabled system prompt is too large);
 * all other harnesses default to `func-chunks-with-tools`, both at 24 KB. */
function defaultMethodForRunner(runner) {
  return runner === 'agy' ? 'func-chunks-no-tools' : 'func-chunks-with-tools';
}
function effectiveMethod(method, runner) {
  return !method || method === 'default' ? defaultMethodForRunner(runner) : method;
}

// Minimal reporting instruction for ingestion benchmarks: no detailed field definitions,
// only place (/path/to/file:line or /path/to/file:line1-line2), severity, and short description.
// Tooling attaches the canonical filepath from run metadata.
const BENCHMARK_REPORT_PROMPT = [
  'Report each finding on its own line in this format:',
  '<place> | <severity> | <short description>',
  'where <place> is /path/to/file:line or /path/to/file:line1-line2 (or line / line1-line2 if no file path is shown).',
  'Output only finding lines, or NONE if no problems are found.',
].join('\n');

const CHUNK_SPLIT_ERROR_INSTRUCTION = [
  'CHUNKING INTEGRITY CHECK: If this chunk starts or ends in the middle of a function/method body (a function was cut in half across the chunk boundary — note: being inside a namespace, class, struct, module, or #ifdef block is normal and NOT a mid-function split), STOP immediately and output ONLY a single line:',
  'CHUNK_SPLIT_ERROR | <start|end|both> | <brief syntax construct reason; do NOT include file paths, function names, or code identifiers>',
  'Do NOT report findings if a function was split across the chunk boundary.',
].join('\n');

function chunkSplitInstruction({ startMidFunc = false, endMidFunc = false } = {}) {
  if (!startMidFunc && !endMidFunc) return CHUNK_SPLIT_ERROR_INSTRUCTION;
  if (startMidFunc && endMidFunc) {
    return 'CHUNKING NOTE: This slice intentionally spans part of a single oversized function exceeding the maximum chunk budget, so both the start and end boundaries are inside that function. Review the shown lines normally.';
  }
  const intentional = startMidFunc ? 'start' : 'end';
  const checked = startMidFunc ? 'end' : 'start';
  return [
    `CHUNKING INTEGRITY CHECK: The ${intentional} boundary of this slice intentionally falls inside a single oversized function exceeding the maximum chunk budget — do NOT emit CHUNK_SPLIT_ERROR for the ${intentional} boundary.`,
    `However, if the ${checked} boundary splits a normal function/method body in half (note: being inside a namespace, class, struct, module, or #ifdef block is normal), STOP immediately and output ONLY a single line:`,
    `CHUNK_SPLIT_ERROR | ${checked} | <brief syntax construct reason; do NOT include file paths, function names, or code identifiers>`,
  ].join('\n');
}

const METHOD_INFO = {
  'inline-isolated': {
    inline: true,
    repoCwd: false,
    tools: false,
    chunked: false,
    label: 'inline-isolated: full code inline in empty dir, no filename/path, no tools (low-cost single-turn baseline; avoids keyword triggers and tool pruning)',
  },
  'inline-with-tools': {
    inline: true,
    repoCwd: true,
    tools: true,
    chunked: false,
    label: 'inline-with-tools: file path + full code inline in repo dir with read-only tools (single-turn 100% file coverage + external header/caller lookup)',
  },
  'func-chunks-no-tools': {
    inline: true,
    repoCwd: false,
    tools: false,
    chunked: true,
    label: 'func-chunks-no-tools: byte-budgeted (chunkKb, default 24 KB) function-boundary chunks in empty dir, no filename/path, no tools (multiplies per-turn attention budget without mid-function cuts, keyword triggers, or tool pruning)',
  },
  'func-chunks-with-tools': {
    inline: true,
    repoCwd: true,
    tools: true,
    chunked: true,
    label: 'func-chunks-with-tools: byte-budgeted (chunkKb, default 24 KB) function-boundary chunks in repo dir with file path and read-only tools for other parts of the file & headers (highest recall + lowest FPs on reasoning models)',
  },
  default: {
    inline: true,
    repoCwd: 'auto',
    tools: 'auto',
    chunked: true,
    label: 'default: unassessed fallback using 24 KB function-boundary chunks (func-chunks-no-tools@24kb on agy; func-chunks-with-tools@24kb on other harnesses; benchmarking is still recommended)',
  },
};

// Tie-break preference when two modes tie on real/distinct findings found.
const TIE_BREAK = [
  'func-chunks-with-tools',
  'func-chunks-no-tools',
  'inline-with-tools',
  'inline-isolated',
];

const REGISTRY_FILE = path.resolve(__dirname, '../../config/ingestion-defaults.json');

function loadBuiltinRegistry(file = REGISTRY_FILE) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = raw && typeof raw.entries === 'object' ? raw.entries : {};
    return Object.freeze(entries);
  } catch {
    return Object.freeze({});
  }
}

const BUILTIN = loadBuiltinRegistry();

const REPO_KEY_PREFIX = 'ingestion:';
const userFile = (env = process.env) => config.file('ingestion-assessments.json', env);

function fail(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

function migrate(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS ingestion_benchmarks (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      commit_sha     TEXT NOT NULL,
      runner         TEXT NOT NULL,
      runner_version TEXT,
      model          TEXT,
      effort         TEXT,
      prompt_version TEXT NOT NULL,
      modes_json     TEXT NOT NULL,
      files_json     TEXT NOT NULL,
      verify_mode    TEXT NOT NULL DEFAULT 'none',
      verifier_model TEXT,
      status         TEXT NOT NULL DEFAULT 'active',
      winner         TEXT,
      summary_json   TEXT,
      created        TEXT NOT NULL,
      updated        TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ingestion_trials (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      benchmark_id   INTEGER NOT NULL REFERENCES ingestion_benchmarks(id) ON DELETE CASCADE,
      mode           TEXT NOT NULL,
      file_path      TEXT NOT NULL,
      repeat_idx     INTEGER NOT NULL DEFAULT 1,
      state          TEXT NOT NULL DEFAULT 'pending',
      attempts       INTEGER NOT NULL DEFAULT 0,
      raw_text       TEXT,
      findings_json  TEXT,
      parse_ok       INTEGER,
      total_count    INTEGER DEFAULT 0,
      distinct_count INTEGER DEFAULT 0,
      ms             INTEGER DEFAULT 0,
      usage_json     TEXT,
      usd            REAL DEFAULT 0,
      error          TEXT,
      updated        TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ingestion_clusters (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      benchmark_id   INTEGER NOT NULL REFERENCES ingestion_benchmarks(id) ON DELETE CASCADE,
      file_path      TEXT NOT NULL,
      line           INTEGER,
      end_line       INTEGER,
      severity       TEXT,
      title          TEXT NOT NULL,
      modes_json     TEXT NOT NULL,
      members_json   TEXT NOT NULL,
      verdict        TEXT,
      verdict_note   TEXT,
      verified_by    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ing_trials_bench ON ingestion_trials(benchmark_id, mode, file_path);
    CREATE INDEX IF NOT EXISTS idx_ing_clusters_bench ON ingestion_clusters(benchmark_id, file_path);
  `);
}

function parseChunkSizes(value) {
  if (value === undefined || value === null || value === '' || value === false) return null;
  if (value === true) return [...DEFAULT_BENCHMARK_CHUNK_SIZES_KB];
  const parts = (Array.isArray(value) ? value : [value])
    .flatMap((v) => String(v).split(','))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) return null;
  const sizes = [];
  for (const p of parts) {
    const m = p.match(/^(\d+)(?:kb|k)?$/);
    const n = m ? Number(m[1]) : NaN;
    if (!Number.isInteger(n) || n < MIN_CHUNK_KB || n > 1024) {
      throw fail('invalid_configuration', `invalid chunk size '${p}'; expected integer KB between ${MIN_CHUNK_KB} and 1024 (e.g. 24,48)`);
    }
    if (!sizes.includes(n)) sizes.push(n);
  }
  return sizes;
}

function parseVariantSpec(value, { allowDefault = false } = {}) {
  const s = String(value || '').trim().toLowerCase();
  const m = s.match(/^([a-z0-9-]+)@(\d+)(?:kb|k)$/);
  if (m) {
    const mode = m[1];
    const chunkKb = Number(m[2]);
    if (!CHUNKED_METHODS.has(mode)) {
      throw fail('invalid_configuration', `chunk size suffix '@${m[2]}kb' is only valid on chunked modes (${[...CHUNKED_METHODS].join(', ')})`);
    }
    if (!Number.isInteger(chunkKb) || chunkKb < MIN_CHUNK_KB || chunkKb > 1024) {
      throw fail('invalid_configuration', `invalid chunk size '${m[2]}kb' in '${value}'; expected ${MIN_CHUNK_KB}..1024 KB`);
    }
    return { mode, chunkKb, label: `${mode}@${chunkKb}kb` };
  }
  const allowed = allowDefault ? METHODS : BENCHMARK_MODES;
  if (!allowed.includes(s)) {
    throw fail('invalid_configuration', `unknown ingestion method '${value}'; expected one of ${allowed.join(', ')}`);
  }
  return { mode: s, chunkKb: null, label: s };
}

function parseMethod(value, { allowUndefined = false } = {}) {
  if (value === undefined) {
    if (allowUndefined) return undefined;
    throw fail('invalid_configuration', `ingestion method must be one of ${METHODS.join(', ')}`);
  }
  return parseVariantSpec(value, { allowDefault: true }).mode;
}

function parseBenchmarkModes(value, { chunkSizes = null } = {}) {
  const sizes = parseChunkSizes(chunkSizes);
  let rawModes;
  if (!value) {
    if (sizes) {
      rawModes = [...BENCHMARK_MODES];
    } else {
      rawModes = [...CORE_BENCHMARK_MODES];
    }
  } else {
    const parts = (Array.isArray(value) ? value : [value])
      .flatMap((v) => String(v).split(','))
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    rawModes = [];
    for (const p of (parts.length ? parts : CORE_BENCHMARK_MODES)) {
      if (p === 'core' || p === 'all' || p === 'sizes') {
        if (sizes) {
          rawModes.push(...BENCHMARK_MODES);
        } else {
          rawModes.push(...CORE_BENCHMARK_MODES);
        }
      } else rawModes.push(p);
    }
  }
  const expanded = [];
  for (const item of rawModes) {
    const spec = parseVariantSpec(item, { allowDefault: false });
    if (sizes && CHUNKED_METHODS.has(spec.mode) && spec.chunkKb === null) {
      for (const kb of sizes) expanded.push(`${spec.mode}@${kb}kb`);
    } else {
      expanded.push(spec.label);
    }
  }
  return [...new Set(expanded)];
}

const CLAUDE_ALIASES = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
};

function normalizeTarget({ runner = null, model = null, effort = null } = {}) {
  const rawRunner = runner ? String(runner).trim() : null;
  if (rawRunner && RN.REMOVED_RUNNERS.has(rawRunner)) {
    throw fail('invalid_configuration', RN.removedRunnerError(rawRunner).message);
  }
  if (rawRunner && !RN.RUNNERS[rawRunner]) {
    throw fail('invalid_configuration', `unknown runner '${rawRunner}'`);
  }
  const rawModel = model ? String(model).trim() : null;
  const removedModelRunner = RN.removedRunnerOf(rawModel);
  if (removedModelRunner) {
    throw fail('invalid_configuration', RN.removedRunnerError(removedModelRunner).message);
  }
  let explicitPrefix = null;
  let bareModel = rawModel;
  if (rawModel) {
    const i = rawModel.indexOf(':');
    if (i > 0 && RN.RUNNERS[rawModel.slice(0, i)]) {
      explicitPrefix = rawModel.slice(0, i);
      bareModel = rawModel.slice(i + 1) || null;
    }
  }
  if (rawRunner && explicitPrefix && explicitPrefix !== rawRunner) {
    throw fail('invalid_configuration', `--runner ${rawRunner} conflicts with --model ${model}`);
  }
  const r = rawRunner || explicitPrefix || (bareModel ? 'claude' : null);
  if (r === 'claude' && bareModel && CLAUDE_ALIASES[bareModel]) {
    bareModel = CLAUDE_ALIASES[bareModel];
  }
  const eff = effort ? String(effort).trim() : null;
  const baseKey = r ? (bareModel ? `${r}:${bareModel}` : r) : (bareModel || null);
  const exactKey = baseKey && eff ? `${baseKey}@${eff}` : baseKey;
  return { runner: r, model: bareModel, effort: eff, baseKey, exactKey };
}

function targetArgs({ runner, model, effort }) {
  const args = [];
  if (runner) args.push('--runner', runner);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

function readUserStore(env = process.env) {
  const data = config.read(userFile(env));
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function writeUserStore(data, env = process.env) {
  config.write(userFile(env), data);
}

function readRepoEntry(db, key) {
  if (!db || !key) return null;
  const row = db().prepare('SELECT value FROM config WHERE key=?').get(REPO_KEY_PREFIX + key);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

function listRepoEntries(db) {
  if (!db) return {};
  const rows = db().prepare("SELECT key, value FROM config WHERE key LIKE 'ingestion:%' ORDER BY key").all();
  const out = {};
  for (const r of rows) {
    try { out[r.key.slice(REPO_KEY_PREFIX.length)] = JSON.parse(r.value); } catch { /* ignore */ }
  }
  return out;
}

function save(db, target, record, { user = true, env = process.env } = {}) {
  const t = normalizeTarget(target);
  if (!t.exactKey || !t.runner) {
    throw fail('invalid_configuration', 'ingestion assessment requires at least a runner (harness)');
  }
  const spec = parseVariantSpec(record.method, { allowDefault: true });
  const method = spec.mode;
  let chunkKb = spec.chunkKb ?? null;
  if (record.chunkKb !== undefined && record.chunkKb !== null) {
    if (!CHUNKED_METHODS.has(method)) {
      throw fail('invalid_configuration', `--chunk-kb is only valid on chunked modes (${[...CHUNKED_METHODS].join(', ')})`);
    }
    const rawKb = Number(record.chunkKb);
    if (!Number.isInteger(rawKb) || rawKb < MIN_CHUNK_KB || rawKb > 1024) {
      throw fail('invalid_configuration', `invalid chunk size '${record.chunkKb}'; expected integer KB between ${MIN_CHUNK_KB} and 1024`);
    }
    chunkKb = rawKb;
  }
  const entry = {
    runner: t.runner,
    model: t.model,
    effort: t.effort,
    method,
    ...(chunkKb !== null ? { chunkKb } : {}),
    status: record.status || (method === 'default' ? 'default_accepted' : 'assessed'),
    criterion: record.criterion || 'max_real_findings',
    promptVersion: record.promptVersion || PROMPT_VERSION,
    assessedAt: record.assessedAt || new Date().toISOString(),
    ...(record.runnerVersion ? { runnerVersion: record.runnerVersion } : {}),
    ...(record.commit ? { commit: record.commit } : {}),
    ...(record.benchmarkId ? { benchmarkId: record.benchmarkId } : {}),
    ...(record.summary ? { summary: record.summary } : {}),
    ...(record.note ? { note: String(record.note) } : {}),
  };
  if (user) {
    config.update(userFile(env), (raw) => {
      const store = raw && typeof raw === 'object' ? { ...raw } : {};
      store[t.exactKey] = entry;
      return store;
    });
  } else {
    if (!db) throw fail('invalid_configuration', 'repository store is required for --repo scope');
    db().prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').run(REPO_KEY_PREFIX + t.exactKey, JSON.stringify(entry));
  }
  return { key: t.exactKey, scope: user ? 'user' : 'repo', entry };
}

function remove(db, target, { user = true, env = process.env } = {}) {
  const t = normalizeTarget(target);
  if (!t.exactKey) throw fail('invalid_configuration', 'specify --runner/--model or --profile to unset');
  if (user) {
    let existed = false;
    config.update(userFile(env), (raw) => {
      const store = raw && typeof raw === 'object' ? { ...raw } : {};
      existed = Object.hasOwn(store, t.exactKey);
      delete store[t.exactKey];
      return store;
    });
    return { key: t.exactKey, scope: 'user', removed: existed };
  }
  if (!db) throw fail('invalid_configuration', 'repository store is required for --repo scope');
  const res = db().prepare('DELETE FROM config WHERE key=?').run(REPO_KEY_PREFIX + t.exactKey);
  return { key: t.exactKey, scope: 'repo', removed: res.changes > 0 };
}

function buildUnassessed(t, extraScanArgs = []) {
  const label = t.exactKey || t.runner || 'this model+harness';
  const tArgs = targetArgs(t);
  const defMethod = defaultMethodForRunner(t.runner);
  return {
    status: 'assessment_required',
    assessed: false,
    assessment_required: true,
    key: t.exactKey,
    runner: t.runner,
    model: t.model,
    effort: t.effort,
    method: 'default',
    effectiveMethod: defMethod,
    chunkKb: DEFAULT_FUNC_CHUNK_KB,
    source: 'default',
    assessment: null,
    advisory: `No ingestion benchmark assessment found for ${label}. Default fallback uses ${defMethod}@${DEFAULT_FUNC_CHUNK_KB}kb, which may be suboptimal for this model+harness. Run an ingestion benchmark for ${label} or explicitly proceed with default.`,
    choices: [
      {
        id: 'run_benchmark',
        label: `Run ingestion benchmark for ${label} (recommended)`,
        command: 'ingestion',
        args: ['benchmark', 'start', ...tArgs, '--json'],
      },
      {
        id: 'use_default',
        label: `Use default ingestion (${defMethod}@${DEFAULT_FUNC_CHUNK_KB}kb; may be suboptimal)`,
        command: 'scan',
        args: [...extraScanArgs, '--ingestion', 'default', '--json'],
      },
    ],
    nextActions: [
      { command: 'ingestion', args: ['benchmark', 'start', ...tArgs, '--json'] },
      { command: 'ingestion', args: ['set', 'default', ...tArgs, '--user', '--json'] },
    ],
  };
}

function stalenessInfo(rec, currentRunnerVersion = null) {
  const reasons = [];
  if (rec.promptVersion && rec.promptVersion !== PROMPT_VERSION) {
    reasons.push(`promptVersion changed (${rec.promptVersion} -> ${PROMPT_VERSION})`);
  }
  if (currentRunnerVersion && rec.runnerVersion && rec.runnerVersion !== currentRunnerVersion) {
    reasons.push(`runnerVersion changed (${rec.runnerVersion} -> ${currentRunnerVersion})`);
  }
  return reasons.length ? { stale: true, staleReason: reasons.join('; ') } : { stale: false, staleReason: null };
}

function resolve(db, { runner = null, model = null, effort = null, flag = undefined, env = process.env, includeBuiltin = true, extraScanArgs = [], currentRunnerVersion = null } = {}) {
  const t = normalizeTarget({ runner, model, effort });
  const explicitSpec = flag !== undefined ? parseVariantSpec(flag, { allowDefault: true }) : null;
  const explicit = explicitSpec ? explicitSpec.mode : undefined;
  if (explicit !== undefined) {
    const isDefault = explicit === 'default';
    return {
      status: isDefault ? 'default_override' : 'override',
      assessed: !isDefault,
      assessment_required: false,
      explicit: true,
      stale: false,
      staleReason: null,
      key: t.exactKey,
      runner: t.runner,
      model: t.model,
      effort: t.effort,
      method: explicit,
      effectiveMethod: effectiveMethod(explicit, t.runner),
      chunkKb: explicitSpec.chunkKb ?? (CHUNKED_METHODS.has(effectiveMethod(explicit, t.runner)) ? DEFAULT_FUNC_CHUNK_KB : null),
      source: 'override',
      assessment: null,
      advisory: isDefault
        ? `Using explicit default ingestion (${defaultMethodForRunner(t.runner)}@${DEFAULT_FUNC_CHUNK_KB}kb) for ${t.exactKey || 'this scan'} (unassessed; may be suboptimal on large files).`
        : null,
      choices: [],
      nextActions: [],
    };
  }
  const keys = [t.exactKey, t.baseKey].filter((k, i, arr) => k && arr.indexOf(k) === i);
  const lookup = (source, getter) => {
    for (const k of keys) {
      const rec = getter(k);
      if (rec && METHODS.includes(rec.method)) {
        const acceptedDefault = rec.status === 'default_accepted' || rec.method === 'default';
        const stale = acceptedDefault ? { stale: false, staleReason: null } : stalenessInfo(rec, currentRunnerVersion);
        return {
          status: acceptedDefault ? 'default_accepted' : 'assessed',
          assessed: !acceptedDefault,
          assessment_required: false,
          ...stale,
          key: k,
          requestedKey: t.exactKey,
          runner: t.runner || rec.runner,
          model: t.model || rec.model || null,
          effort: t.effort || rec.effort || null,
          method: rec.method,
          effectiveMethod: effectiveMethod(rec.method, t.runner || rec.runner),
          chunkKb: CHUNKED_METHODS.has(rec.method) && rec.chunkKb != null && Number.isFinite(Number(rec.chunkKb)) && Number(rec.chunkKb) >= MIN_CHUNK_KB
            ? Number(rec.chunkKb)
            : (acceptedDefault ? DEFAULT_FUNC_CHUNK_KB : null),
          source,
          assessment: rec,
          advisory: acceptedDefault
            ? `Using saved default ingestion (${defaultMethodForRunner(t.runner || rec.runner)}@${DEFAULT_FUNC_CHUNK_KB}kb) for ${k} (not benchmark-assessed; may be suboptimal). Run 'ingestion benchmark' to assess.`
            : stale.stale
              ? `Saved ingestion assessment for ${k} may be stale (${stale.staleReason}). Consider re-running 'ingestion benchmark'.`
              : null,
          choices: [],
          nextActions: acceptedDefault || stale.stale
            ? [{ command: 'ingestion', args: ['benchmark', 'start', ...targetArgs(t), '--json'] }]
            : [],
        };
      }
    }
    return null;
  };

  const repoHit = lookup('repo', (k) => readRepoEntry(db, k));
  if (repoHit) return repoHit;

  const userStore = readUserStore(env);
  const userHit = lookup('user', (k) => (Object.hasOwn(userStore, k) ? userStore[k] : null));
  if (userHit) return userHit;

  if (includeBuiltin && env.BUGSCAN_DISABLE_BUILTIN_INGESTION !== '1') {
    const builtinHit = lookup('builtin', (k) => (Object.hasOwn(BUILTIN, k) ? BUILTIN[k] : null));
    if (builtinHit) return builtinHit;
  }

  return buildUnassessed(t, extraScanArgs);
}

function listAll(db, { env = process.env, includeBuiltin = true } = {}) {
  const entries = [];
  const seen = new Set();
  const push = (scope, map) => {
    for (const [key, rec] of Object.entries(map || {})) {
      entries.push({ key, scope, shadowed: seen.has(key), ...rec });
      seen.add(key);
    }
  };
  push('repo', listRepoEntries(db));
  push('user', readUserStore(env));
  if (includeBuiltin && env.BUGSCAN_DISABLE_BUILTIN_INGESTION !== '1') push('builtin', BUILTIN);
  return entries;
}

const INDENT_LANG_EXT = new Set(['.py', '.pyi', '.rb', '.ex', '.exs', '.lua', '.coffee', '.nim', '.yaml', '.yml']);
const GRAMMAR_LANG_EXT = new Set(['.g', '.g4', '.y', '.yy']);
const CPP_LANG_EXT = new Set(['.c', '.h', '.cc', '.cpp', '.cxx', '.hh', '.hpp', '.hxx', '.m', '.mm']);
const CHAR_LITERAL_EXT = new Set([...CPP_LANG_EXT, '.rs', '.go', '.java', '.cs', '.kt', '.kts', '.swift', '.zig', '.d']);
const JS_LANG_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const BRACE_LANG_EXT = new Set([...CHAR_LITERAL_EXT, ...JS_LANG_EXT, '.php', '.scala', '.groovy', '.dart', '.sol', '.css', '.scss', '.less']);
const CONTAINER_KW_RE = /\b(?:namespace|class|struct|union|enum|interface|trait|impl|mod|module|package|extern\s+"[^"]*")\b/;
const FUNC_CLOSING_PAREN_RE = /\)\s*(?:(?:const|volatile|noexcept(?:\((?:[^()]|\([^()]*\))*\))?|override|final|mutable|async|try|&&?|throws\b[^{]*|->[^{]*|requires\b[^{]*|where\b[^{]*)\s*)*$/;
const CHAR_LIT_RE = /^'(?:[^'\\\r\n]|\\(?:x[0-9a-fA-F]{1,4}|u\{[0-9a-fA-F_]{1,6}\}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}|.))'/;
const JS_REGEX_PREFIX_RE = /(?:^|[(\[{,;:?=!&|^~*%<]|=>|\}[ \t]*\n|(?<!\+)\+|(?<!-)-|(?<![.$#\w])(?:return|throw|case|in|of|typeof|void|delete|yield|await|else|do|new|default))\s*$/;

function isJsRegexStart(codeTail, next = '') {
  if (codeTail.endsWith('<')) return false; // `</tag>` JSX closing tag in .js/.jsx/.ts/.tsx
  if (next === '>' && /\}[ \t]*\n\s*$/.test(codeTail)) return false; // multiline self-closing JSX `<C a={1}\n/>`
  return JS_REGEX_PREFIX_RE.test(codeTail);
}

function scanJsRegexEnd(raw, startIdx) {
  let inClass = false;
  let esc = false;
  for (let k = startIdx + 1; k < raw.length; k++) {
    const c = raw[k];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') { inClass = true; continue; }
    if (c === '/') {
      let end = k;
      while (end + 1 < raw.length && /[a-z]/i.test(raw[end + 1])) end++;
      return end;
    }
  }
  return -1;
}

function analyzeBraceBoundaries(lines, ext = '') {
  const n = lines.length;
  const funcDepthAfter = new Int32Array(n);
  const containerDepthAfter = new Int32Array(n);
  const closedBrace = new Uint8Array(n);
  const inBlockAfter = new Uint8Array(n);
  const isCommentLine = new Uint8Array(n);
  const isCpp = CPP_LANG_EXT.has(ext);
  const strictCharLit = CHAR_LITERAL_EXT.has(ext);
  const isJs = JS_LANG_EXT.has(ext);
  let frameStack = []; // 'container' | 'block'
  let funcDepth = 0;
  let containerDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inInitList = false; // C++ constructor member-initializer list (`Foo(...) : a(...), b{...} {`)
  let lastSigChar = '';
  let inBlockComment = false;
  let inBacktick = false; // multi-line JS/TS template literal or Go raw string
  const templateExprStack = []; // nested brace depth for each active JS/TS `${...}` interpolation
  let rawDelim = null; // C++ R"delim(...)delim" -> end token is `)${delim}"`
  let rustRawEnd = null; // Rust r#"..."# -> end token is `"${'#'.repeat(k)}`
  let headerBuf = '';
  let codeTail = ''; // recent non-comment code tokens for JS regex-vs-division disambiguation
  const pushCodeTail = (s) => {
    if (!isJs) return;
    if (s === '\n') {
      if (codeTail && !codeTail.endsWith('\n')) codeTail += '\n';
    } else if (/^\s+$/.test(s)) {
      if (codeTail && !/\s$/.test(codeTail)) codeTail += ' ';
    } else {
      codeTail += s;
    }
    if (codeTail.length > 120) codeTail = codeTail.slice(-64);
  };
  // Snapshot brace stack at C/C++ #if/#ifdef/#ifndef so imbalanced #ifdef/#else
  // opening braces restore cleanly instead of drifting funcDepth for the rest of the file.
  const preprocStack = [];
  const inMultiline = () => inBlockComment || inBacktick || templateExprStack.length > 0 || rawDelim !== null || rustRawEnd !== null;

  for (let i = 0; i < n; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!inMultiline()) {
      if (/^#\s*(?:if|ifdef|ifndef)\b/.test(trimmed)) {
        preprocStack.push({ frameStack: frameStack.slice(), funcDepth, containerDepth, parenDepth, bracketDepth, inInitList, lastSigChar });
      } else if (/^#\s*(?:else|elif)\b/.test(trimmed) && preprocStack.length) {
        const snap = preprocStack[preprocStack.length - 1];
        frameStack = snap.frameStack.slice();
        funcDepth = snap.funcDepth;
        containerDepth = snap.containerDepth;
        parenDepth = snap.parenDepth;
        bracketDepth = snap.bracketDepth;
        inInitList = snap.inInitList;
        lastSigChar = snap.lastSigChar;
        headerBuf = '';
      } else if (/^#\s*endif\b/.test(trimmed) && preprocStack.length) {
        preprocStack.pop();
      }
    }
    const startsComment = inBlockComment || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
    let codeSeen = false;
    let inStr = null; // '"' | "'" (single-line)
    let esc = false;

    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      const next = raw[j + 1];

      if (rawDelim !== null) {
        const endTok = `)${rawDelim}"`;
        if (raw.startsWith(endTok, j)) {
          rawDelim = null;
          j += endTok.length - 1;
        }
        continue;
      }
      if (rustRawEnd !== null) {
        if (raw.startsWith(rustRawEnd, j)) {
          j += rustRawEnd.length - 1;
          rustRawEnd = null;
        }
        continue;
      }
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; j++; if (codeTail && !/\s$/.test(codeTail)) pushCodeTail(' '); }
        continue;
      }
      if (inBacktick) {
        if (ext !== '.go' && esc) { esc = false; continue; }
        if (ext !== '.go' && ch === '\\') { esc = true; continue; }
        if (isJs && ch === '$' && next === '{') {
          inBacktick = false;
          templateExprStack.push(0);
          pushCodeTail(' {');
          j++;
          continue;
        }
        if (ch === '`') { inBacktick = false; pushCodeTail(' s'); }
        continue;
      }
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === inStr) { inStr = null; pushCodeTail(' s'); }
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { inBlockComment = true; j++; continue; }
      if (isJs && ch === '/' && next && isJsRegexStart(codeTail, next)) {
        const reEnd = scanJsRegexEnd(raw, j);
        if (reEnd > j) {
          j = reEnd;
          codeSeen = true;
          pushCodeTail(' r');
          continue;
        }
      }
      if (ch === 'R' && next === '"' && /(?:^|[^A-Za-z0-9_])(?:u8|[LuU])?$/.test(raw.slice(0, j))) {
        const m = raw.slice(j + 2).match(/^([^\s()\\]{0,16})\(/);
        if (m) {
          rawDelim = m[1];
          j += 2 + m[0].length - 1;
          codeSeen = true;
          continue;
        }
      }
      // Rust raw strings: r#"..."#, br##"..."##
      if (ch === 'r' && (next === '#' || next === '"') && (j === 0 || !/[A-Za-z0-9_]/.test(raw[j - 1]) || (raw[j - 1] === 'b' && (j === 1 || !/[A-Za-z0-9_]/.test(raw[j - 2]))))) {
        const m = raw.slice(j + 1).match(/^(#*)"/);
        if (m && m[1].length > 0) {
          rustRawEnd = `"${m[1]}`;
          j += 1 + m[0].length - 1;
          codeSeen = true;
          continue;
        }
      }
      if (ch === '`') {
        inBacktick = true;
        esc = false;
        codeSeen = true;
        headerBuf += ch;
        continue;
      }
      if (ch === '"') {
        inStr = ch;
        codeSeen = true;
        headerBuf += ch;
        continue;
      }
      if (ch === "'") {
        // In C/C++/Rust/Go/Java/etc., `'` is a char literal, C++14 digit separator (1'000),
        // or Rust lifetime (&'static str / <'a>) — never a multi-char string.
        if (strictCharLit) {
          const prevCh = j > 0 ? raw[j - 1] : '';
          if (/[0-9a-fA-F]/.test(prevCh) && /[0-9a-fA-F]/.test(next || '')) {
            codeSeen = true;
            continue;
          }
          const cm = raw.slice(j).match(CHAR_LIT_RE);
          if (cm) {
            j += cm[0].length - 1;
            codeSeen = true;
            continue;
          }
          // Otherwise Rust lifetime ('a, 'static) or label: treat as ordinary token char.
          codeSeen = true;
          headerBuf += ch;
          continue;
        }
        inStr = ch;
        codeSeen = true;
        headerBuf += ch;
        continue;
      }
      if (!/\s/.test(ch)) codeSeen = true;
      pushCodeTail(ch);

      if (ch === '{') {
        if (templateExprStack.length) {
          templateExprStack[templateExprStack.length - 1]++;
          continue;
        }
        if (inInitList) {
          if (funcDepth === 0 && parenDepth === 0 && bracketDepth === 0 && (lastSigChar === ')' || lastSigChar === '}' || lastSigChar === '.')) {
            inInitList = false;
          }
          frameStack.push('block');
          funcDepth++;
          headerBuf = '';
        } else if (parenDepth > 0 || bracketDepth > 0) {
          frameStack.push('block');
          funcDepth++;
          headerBuf = '';
        } else {
          const hdr = headerBuf.trim();
          const isContainer = funcDepth === 0 && CONTAINER_KW_RE.test(hdr) && !FUNC_CLOSING_PAREN_RE.test(hdr);
          if (isContainer) {
            frameStack.push('container');
            containerDepth++;
          } else {
            frameStack.push('block');
            funcDepth++;
          }
          headerBuf = '';
        }
      } else if (ch === '}') {
        if (templateExprStack.length) {
          const top = templateExprStack[templateExprStack.length - 1];
          if (top === 0) {
            templateExprStack.pop();
            inBacktick = true;
            esc = false;
          } else {
            templateExprStack[templateExprStack.length - 1] = top - 1;
          }
          continue;
        }
        const popped = frameStack.pop();
        if (popped === 'container') containerDepth = Math.max(0, containerDepth - 1);
        else if (popped === 'block') funcDepth = Math.max(0, funcDepth - 1);
        if (parenDepth === 0 && bracketDepth === 0 && !inInitList) {
          closedBrace[i] = 1;
        }
        if (funcDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          lastSigChar = '}';
        }
        headerBuf = '';
      } else if (ch === ';') {
        if (!templateExprStack.length && funcDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          inInitList = false;
          lastSigChar = ';';
        }
        headerBuf = '';
      } else {
        if (!templateExprStack.length) {
          if (ch === '(') parenDepth++;
          else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
          else if (ch === '[') bracketDepth++;
          else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);

          if (isCpp && !inInitList && funcDepth === 0 && parenDepth === 0 && bracketDepth === 0 && ch === ':' && next !== ':' && (j === 0 || raw[j - 1] !== ':')) {
            const hdr = headerBuf.trim();
            if (FUNC_CLOSING_PAREN_RE.test(hdr) && !CONTAINER_KW_RE.test(hdr) && !hdr.includes('?')) {
              inInitList = true;
              lastSigChar = ':';
              headerBuf = '';
              continue;
            }
          }
          if (funcDepth === 0 && parenDepth === 0 && bracketDepth === 0 && !/\s/.test(ch)) {
            lastSigChar = ch;
          }
        }
        headerBuf += ch;
        if (headerBuf.length > 400) headerBuf = headerBuf.slice(-240);
      }
    }
    if (headerBuf.length && !headerBuf.endsWith(' ')) headerBuf += ' ';
    if (!inBlockComment && !inBacktick) pushCodeTail('\n');
    isCommentLine[i] = (!codeSeen && startsComment) ? 1 : 0;
    if (inInitList) closedBrace[i] = 0;
    funcDepthAfter[i] = inInitList ? Math.max(1, funcDepth) : funcDepth;
    containerDepthAfter[i] = containerDepth;
    inBlockAfter[i] = (inMultiline() || parenDepth > 0 || bracketDepth > 0) ? 1 : 0;
  }

  return { funcDepthAfter, containerDepthAfter, closedBrace, inBlockAfter, isCommentLine };
}

function analyzeIndentBoundaries(lines) {
  const n = lines.length;
  const funcDepthAfter = new Int32Array(n);
  const containerDepthAfter = new Int32Array(n);
  const closedBrace = new Uint8Array(n);
  const inBlockAfter = new Uint8Array(n);
  const isCommentLine = new Uint8Array(n);
  let triple = null;
  // Track open container (class/module) vs function (def/function) blocks by indentation
  // so nested `def` / `@decorator` inside a function body never appears as funcDepth = 0.
  const blockStack = []; // { kind: 'container' | 'func', indent: number }

  const indentOf = (s) => {
    const m = s.match(/^[ \t]*/);
    return m ? m[0].replace(/\t/g, '    ').length : 0;
  };
  const CONTAINER_DECL_RE = /^(?:class|module|defmodule)\b/;
  const FUNC_DECL_RE = /^(?:async\s+def|def|defp|local\s+function|function)\b/;
  const ANY_DECL_RE = /^(?:async\s+def\s+|def\s+|defp\s+|defmodule\s+|class\s+|module\s+|local\s+function\s+|function\s+|@)/;

  const isFStringPrefix = (raw, quoteIdx) => {
    const k = quoteIdx - 1;
    if (k < 0) return false;
    const c1 = raw[k];
    if (!/[fFrRbBuU]/.test(c1)) return false;
    let start = k;
    let hasF = c1 === 'f' || c1 === 'F';
    if (k > 0 && /[fFrRbBuU]/.test(raw[k - 1])) {
      start = k - 1;
      if (raw[k - 1] === 'f' || raw[k - 1] === 'F') hasF = true;
    }
    if (!hasF) return false;
    return start === 0 || !/[A-Za-z0-9_]/.test(raw[start - 1]);
  };

  const scanLineState = (raw, curTriple, curParen, curOpenStr) => {
    let t = curTriple;
    let p = curParen;
    // Track nested f-string `{...}` scopes so Python 3.12+ `f"...{fn(a='"')}..."` never mis-closes the outer quote.
    let inStr = curOpenStr ? curOpenStr.quote : null;
    let inStrIsF = curOpenStr ? curOpenStr.isF : false;
    const fExprStack = []; // { quote, isF, braceDepth }
    let esc = false;
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      if (t) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (raw.startsWith(t, j)) { t = null; j += 2; }
        continue;
      }
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (inStrIsF && ch === '{') {
          if (raw[j + 1] === '{') { j++; continue; }
          fExprStack.push({ quote: inStr, isF: true, braceDepth: 0 });
          inStr = null;
          inStrIsF = false;
          continue;
        }
        if (inStrIsF && ch === '}' && raw[j + 1] === '}') { j++; continue; }
        if (ch === inStr) { inStr = null; inStrIsF = false; }
        continue;
      }
      if (ch === '#') break;
      if ((ch === '"' || ch === "'") && raw[j + 1] === ch && raw[j + 2] === ch) {
        t = ch + ch + ch;
        j += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        inStrIsF = isFStringPrefix(raw, j);
        continue;
      }
      if (fExprStack.length) {
        const top = fExprStack[fExprStack.length - 1];
        if (ch === '{') { top.braceDepth++; continue; }
        if (ch === '}') {
          if (top.braceDepth === 0) {
            fExprStack.pop();
            inStr = top.quote;
            inStrIsF = top.isF;
            continue;
          }
          top.braceDepth--;
          continue;
        }
      }
      if (ch === '(' || ch === '[' || ch === '{') p++;
      else if (ch === ')' || ch === ']' || ch === '}') p = Math.max(0, p - 1);
    }
    const nextOpenStr = inStr && esc ? { quote: inStr, isF: inStrIsF } : null;
    return { triple: t, paren: p, openStr: nextOpenStr };
  };

  let parenDepth = 0;
  let openStr = null;
  let pendingDecoratorIndent = null;
  for (let i = 0; i < n; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const wasInTriple = triple !== null;
    const wasInParen = parenDepth > 0;
    const wasInOpenStr = openStr !== null;
    const scanned = scanLineState(raw, triple, parenDepth, openStr);
    triple = scanned.triple;
    parenDepth = scanned.paren;
    openStr = scanned.openStr;
    isCommentLine[i] = !wasInTriple && !wasInParen && !wasInOpenStr && trimmed.startsWith('#') ? 1 : 0;
    inBlockAfter[i] = triple !== null || parenDepth > 0 || openStr !== null ? 1 : 0;

    if (!wasInTriple && !wasInParen && !wasInOpenStr && trimmed !== '' && !trimmed.startsWith('#')) {
      const ind = indentOf(raw);
      while (blockStack.length && blockStack[blockStack.length - 1].indent >= ind) blockStack.pop();
      if (trimmed.startsWith('@')) {
        if (pendingDecoratorIndent === null || ind < pendingDecoratorIndent) pendingDecoratorIndent = ind;
      } else {
        pendingDecoratorIndent = null;
        if (CONTAINER_DECL_RE.test(trimmed)) blockStack.push({ kind: 'container', indent: ind });
        else if (FUNC_DECL_RE.test(trimmed)) blockStack.push({ kind: 'func', indent: ind });
      }
    }

    if (triple !== null || parenDepth > 0 || openStr !== null) {
      funcDepthAfter[i] = Math.max(1, blockStack.filter((b) => b.kind === 'func').length);
      containerDepthAfter[i] = blockStack.filter((b) => b.kind === 'container').length;
      continue;
    }

    // Look ahead to the next non-blank line to compute the active block stack at the boundary.
    let nextIdx = i + 1;
    while (nextIdx < n && lines[nextIdx].trim() === '') nextIdx++;
    if (nextIdx >= n) {
      funcDepthAfter[i] = 0;
      containerDepthAfter[i] = 0;
      closedBrace[i] = 1;
      continue;
    }
    const nextRaw = lines[nextIdx];
    const nextTrim = nextRaw.trim();
    const nextIndent = indentOf(nextRaw);
    const active = blockStack.filter((b) => b.indent < nextIndent);
    const activeFuncs = active.filter((b) => b.kind === 'func').length;
    const activeContainers = active.filter((b) => b.kind === 'container').length;
    const isDecl = ANY_DECL_RE.test(nextTrim);

    // Never split between a `@decorator` (or stacked decorators / intervening comments/blanks)
    // and the `def`/`class` declaration it decorates.
    if (pendingDecoratorIndent !== null && nextIndent >= pendingDecoratorIndent) {
      inBlockAfter[i] = 1;
      funcDepthAfter[i] = Math.max(1, activeFuncs);
      containerDepthAfter[i] = activeContainers;
      closedBrace[i] = 0;
      continue;
    }

    // Never split immediately after a `class Foo:` / `module` header line before its body.
    if (!wasInTriple && !wasInParen && !wasInOpenStr && CONTAINER_DECL_RE.test(trimmed) && nextIndent > indentOf(raw)) {
      inBlockAfter[i] = 1;
      funcDepthAfter[i] = activeFuncs;
      containerDepthAfter[i] = activeContainers;
      closedBrace[i] = 0;
      continue;
    }

    funcDepthAfter[i] = activeFuncs;
    containerDepthAfter[i] = activeContainers;
    closedBrace[i] = activeFuncs === 0 && isDecl ? 1 : 0;
  }

  return { funcDepthAfter, containerDepthAfter, closedBrace, inBlockAfter, isCommentLine };
}

function analyzeGrammarBoundaries(lines) {
  const n = lines.length;
  const funcDepthAfter = new Int32Array(n);
  const containerDepthAfter = new Int32Array(n);
  const closedBrace = new Uint8Array(n);
  const inBlockAfter = new Uint8Array(n);
  const isCommentLine = new Uint8Array(n);

  const TOP_BLOCK_HDR_RE = /^(?:@[A-Za-z_]|options\b|tokens\b|channels\b|scope\b|%[A-Za-z_])/;
  let inBlockComment = false;
  let inYaccCode = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let inRule = false;
  let inTopHeader = false;
  let inTopBlock = false;
  let headerBuf = '';

  for (let i = 0; i < n; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    let codeSeen = false;
    let startsComment = false;
    let inStr = null;
    let esc = false;

    if (!inBlockComment && !inYaccCode && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && trimmed === '%%') {
      inRule = false;
      inTopHeader = false;
      inTopBlock = false;
      headerBuf = '';
      closedBrace[i] = 1;
      funcDepthAfter[i] = 0;
      containerDepthAfter[i] = 0;
      inBlockAfter[i] = 0;
      isCommentLine[i] = 0;
      continue;
    }

    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      const next = raw[j + 1] || '';

      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; j++; }
        continue;
      }
      if (inYaccCode) {
        if (inStr) {
          if (esc) { esc = false; continue; }
          if (ch === '\\') { esc = true; continue; }
          if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === '/' && next === '/') break;
        if (ch === '/' && next === '*') { inBlockComment = true; j++; continue; }
        if (ch === '"' || ch === "'") {
          if (ch === "'" && j > 0 && /\d/.test(raw[j - 1]) && /\d/.test(next)) continue;
          inStr = ch;
          continue;
        }
        if (ch === '%' && next === '}') {
          inYaccCode = false;
          closedBrace[i] = 1;
          j++;
        }
        continue;
      }
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }

      if (ch === '/' && next === '/') {
        if (!codeSeen) startsComment = true;
        break;
      }
      if (ch === '/' && next === '*') {
        if (!codeSeen) startsComment = true;
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        if (ch === "'" && j > 0 && /\d/.test(raw[j - 1]) && /\d/.test(next)) {
          codeSeen = true;
          continue;
        }
        codeSeen = true;
        inStr = ch;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        if (!inRule && !inTopBlock && braceDepth === 0 && headerBuf.length && !headerBuf.endsWith(' ')) headerBuf += ' ';
        continue;
      }

      codeSeen = true;
      if (!inRule && !inTopBlock && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && ch === '%' && next === '{') {
        inYaccCode = true;
        inTopHeader = false;
        headerBuf = '';
        j++;
        continue;
      }

      if (ch === '{') {
        if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && !inRule) {
          if (inTopHeader || TOP_BLOCK_HDR_RE.test(headerBuf.trim())) {
            inTopBlock = true;
            inTopHeader = false;
          } else {
            inRule = true;
          }
          headerBuf = '';
        }
        braceDepth++;
        continue;
      }
      if (ch === '}') {
        if (braceDepth > 0) braceDepth--;
        if (braceDepth === 0 && inTopBlock) {
          inTopBlock = false;
          headerBuf = '';
          closedBrace[i] = 1;
        }
        continue;
      }
      if (ch === '[') { bracketDepth++; continue; }
      if (ch === ']') { if (bracketDepth > 0) bracketDepth--; continue; }
      if (ch === '(') { parenDepth++; continue; }
      if (ch === ')') { if (parenDepth > 0) parenDepth--; continue; }

      if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
        if (ch === ';') {
          inRule = false;
          inTopHeader = false;
          inTopBlock = false;
          headerBuf = '';
          closedBrace[i] = 1;
          continue;
        }
        if (!inRule && !inTopBlock) {
          headerBuf += ch;
          const ht = headerBuf.trim();
          if (TOP_BLOCK_HDR_RE.test(ht)) {
            inTopHeader = true;
          } else if (ht.length >= 10 || (ht.length > 0 && /[\s:]/.test(ch))) {
            // Once a non-header token is complete (not `@...`, `options`, `tokens`, etc.), we're in a rule/stmt.
            inTopHeader = false;
            inRule = true;
          }
        }
      }
    }

    if (!inRule && !inTopBlock && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && headerBuf.trim()) {
      const ht = headerBuf.trim();
      if (TOP_BLOCK_HDR_RE.test(ht)) inTopHeader = true;
      else inRule = true;
    }

    isCommentLine[i] = (!codeSeen && startsComment) ? 1 : 0;
    const nested = inBlockComment || inYaccCode || braceDepth > 0 || bracketDepth > 0 || parenDepth > 0;
    inBlockAfter[i] = nested ? 1 : 0;
    funcDepthAfter[i] = (inRule || inTopHeader || inTopBlock || nested) ? (1 + braceDepth) : 0;
    containerDepthAfter[i] = 0;
  }

  return { funcDepthAfter, containerDepthAfter, closedBrace, inBlockAfter, isCommentLine };
}

/**
 * Split file lines into non-overlapping 1-based chunks aligned on function/class boundaries so
 * chunks never cut through the middle of a function body (unless a single function exceeds the
 * widened budget). Supports byte-budget targeting (`chunkKb`, inline with `bug-scan`'s chunkKb)
 * as well as explicit line-budget targeting (`targetLines`/`minLines`/`maxLines`).
 * Works for brace-delimited languages (C/C++, Rust, Go, JS/TS, Java, etc.) and indentation/
 * keyword-block languages (Python, Ruby, Elixir, Lua, etc.).
 */
function chunkFileByFunctions(lines, { chunkKb = null, targetLines = null, minLines = 350, maxLines = 1000, filePath = '' } = {}) {
  const total = lines.length;
  const cumBytes = new Float64Array(total + 1);
  for (let i = 0; i < total; i++) {
    cumBytes[i + 1] = cumBytes[i] + Buffer.byteLength(lines[i], 'utf8') + 1;
  }
  const totalBytes = cumBytes[total];
  const sliceBytes = (start1, end1) => Math.round(cumBytes[end1] - cumBytes[start1 - 1]);

  const useBytes = chunkKb !== null && chunkKb !== undefined || (targetLines === null || targetLines === undefined);
  const kb = useBytes ? Math.max(MIN_CHUNK_KB, Number(chunkKb || DEFAULT_FUNC_CHUNK_KB)) : null;
  const targetBytes = useBytes ? kb * 1024 : 0;
  const minBytes = useBytes ? Math.round(targetBytes * 0.5) : 0;
  const maxBytes = useBytes ? Math.round(targetBytes * 1.35) : 0;
  const wideMaxBytes = useBytes ? Math.round(targetBytes * 1.85) : 0;

  if (useBytes ? totalBytes <= maxBytes : total <= maxLines) {
    return [{ index: 0, start: 1, end: total, bytes: totalBytes, lines }];
  }

  const ext = path.extname(String(filePath || '')).toLowerCase();
  const sample = lines.slice(0, Math.min(total, 400)).join('\n');
  const hasBraces = (sample.match(/[{}]/g) || []).length >= 4;
  const useGrammar = GRAMMAR_LANG_EXT.has(ext);
  const useIndent = !useGrammar && (INDENT_LANG_EXT.has(ext) || (!BRACE_LANG_EXT.has(ext) && !hasBraces));
  const info = useGrammar ? analyzeGrammarBoundaries(lines) : useIndent ? analyzeIndentBoundaries(lines) : analyzeBraceBoundaries(lines, ext);

  const CONT_NEXT_RE = /^(?:\}|else\b|catch\b|while\b|finally\b|;|,|\.|->|\)|\]|#else\b|#elif\b|#endif\b)/;
  const SIG_CONT_NEXT_RE = /^(?:\{|:(?!:)|where\b|requires\b|throws\b)/;
  const HEADER_ONLY_CUR_RE = /^(?:template\s*<.*>|\[\[.*\]\]|#\[.*\])$/;

  const scoreCut = (cut, idealCut) => {
    const idx = cut - 1;
    const fDepth = info.funcDepthAfter[idx];
    const cDepth = info.containerDepthAfter[idx];
    const inBlk = info.inBlockAfter[idx];
    const curTrim = lines[idx].trim();
    const prevTrim = idx > 0 ? lines[idx - 1].trim() : '';
    const nextTrim = cut < total ? lines[cut].trim() : '';

    // Look past blank and single-line comment lines to catch Allman `{`, `: init_list`, `where`, etc.
    let nextCodeTrim = nextTrim;
    if (!useIndent && cut < total) {
      let ni = cut;
      while (ni < total && (lines[ni].trim() === '' || info.isCommentLine[ni] === 1)) ni++;
      nextCodeTrim = ni < total ? lines[ni].trim() : '';
    }

    // Never split mid-comment/raw-string or right before a closing/continuation token.
    const badNext = CONT_NEXT_RE.test(nextTrim);
    const sigContNext = !useIndent && SIG_CONT_NEXT_RE.test(nextCodeTrim);
    const headerOnlyCur = !useIndent && HEADER_ONLY_CUR_RE.test(curTrim);
    const curIsBlank = curTrim === '';
    const afterClose = info.closedBrace[idx] === 1 || (curIsBlank && idx > 0 && info.closedBrace[idx - 1] === 1);
    const leavesOrphanComment = info.isCommentLine[idx] === 1 || (curIsBlank && idx > 0 && info.isCommentLine[idx - 1] === 1);
    const nextIsPreproc = nextTrim.startsWith('#') && !/^#(?:if|ifdef|ifndef|define|include)\b/.test(nextTrim);
    const prevEndsBackslash = curTrim.endsWith('\\');

    let penalty = Math.abs(cut - idealCut);
    if (inBlk || prevEndsBackslash) penalty += 1000000;
    if (fDepth > 0) penalty += 100000 * fDepth;
    if (sigContNext) penalty += 100000;
    if (badNext || nextIsPreproc || headerOnlyCur) penalty += 50000;
    if (leavesOrphanComment) penalty += 2000;
    if (!afterClose) penalty += curIsBlank ? 600 : 1800;
    if (!curIsBlank && !info.closedBrace[idx]) penalty += 1200;
    if (curIsBlank && prevTrim === '') penalty += 50;
    penalty += cDepth * 80;
    return penalty;
  };

  const findLineForBytes = (fromStart1, byteOffset, maxLine = total) => {
    const goal = cumBytes[fromStart1 - 1] + byteOffset;
    let lo = fromStart1, hi = maxLine;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumBytes[mid] < goal) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const chunks = [];
  let curStart = 1;
  let index = 0;
  while (useBytes ? sliceBytes(curStart, total) > maxBytes : (total - curStart + 1) > maxLines) {
    let searchMin, searchMax, idealCut, wideMax;
    if (useBytes) {
      const remBytes = sliceBytes(curStart, total);
      const estCount = Math.max(2, Math.round(remBytes / targetBytes));
      const idealBytes = Math.round(remBytes / estCount);
      const tailMinLine = Math.max(curStart, findLineForBytes(1, totalBytes - minBytes, total) - 1);
      searchMin = Math.min(tailMinLine, findLineForBytes(curStart, minBytes, total));
      searchMax = Math.min(tailMinLine, findLineForBytes(curStart, maxBytes, total));
      idealCut = Math.max(searchMin, Math.min(searchMax, findLineForBytes(curStart, idealBytes, total)));
      const tailHalfLine = Math.max(curStart, findLineForBytes(1, totalBytes - Math.round(minBytes / 2), total) - 1);
      wideMax = Math.min(tailHalfLine, findLineForBytes(curStart, wideMaxBytes, total));
    } else {
      const remaining = total - curStart + 1;
      const tLines = Number(targetLines || 700);
      const estCount = Math.max(2, Math.round(remaining / tLines));
      const idealLen = Math.round(remaining / estCount);
      idealCut = Math.min(total - minLines, curStart + idealLen - 1);
      searchMin = curStart + minLines - 1;
      searchMax = Math.min(total - minLines, curStart + maxLines - 1);
      wideMax = Math.min(total - Math.floor(minLines / 2), curStart + Math.round(maxLines * 1.4) - 1);
    }

    if (searchMin >= total) break;
    if (searchMax < searchMin) searchMax = searchMin;

    let bestCut = Math.max(searchMin, Math.min(searchMax, idealCut));
    let bestScore = Infinity;
    for (let c = searchMin; c <= searchMax; c++) {
      const sc = scoreCut(c, idealCut);
      if (sc < bestScore) { bestScore = sc; bestCut = c; }
    }

    // If every point in the normal window was still inside a function, widen so a large function
    // stays intact instead of getting sliced in half.
    if (bestScore >= 100000 && wideMax > searchMax) {
      for (let c = searchMax + 1; c <= wideMax; c++) {
        const sc = scoreCut(c, idealCut);
        if (sc < bestScore) { bestScore = sc; bestCut = c; }
      }
    }

    // If still inside a function, prefer ending cleanly right BEFORE the oversized function
    // (searching backwards below minBytes/minLines) rather than slicing into its top half.
    if (bestScore >= 100000 && searchMin > curStart) {
      for (let c = searchMin - 1; c >= curStart; c--) {
        const sc = scoreCut(c, idealCut);
        if (sc < 100000) { bestScore = sc; bestCut = c; break; }
      }
    }

    // If curStart itself is at/inside an oversized single function, widen further (up to 3.5x
    // target, capped at 96KB) so moderately large functions (e.g., 50-80KB) remain whole.
    if (bestScore >= 100000 && useBytes) {
      const hardMaxBytes = Math.max(wideMaxBytes, Math.min(96 * 1024, Math.round(targetBytes * 3.5)));
      const hardMax = Math.min(total - 1, findLineForBytes(curStart, hardMaxBytes, total));
      if (hardMax > wideMax) {
        for (let c = wideMax + 1; c <= hardMax; c++) {
          const sc = scoreCut(c, idealCut);
          if (sc < 100000) { bestScore = sc; bestCut = c; break; }
        }
      }
    }

    const startMidFunc = curStart > 1 && info.funcDepthAfter[curStart - 2] > 0;
    const endMidFunc = bestCut < total && info.funcDepthAfter[bestCut - 1] > 0;
    chunks.push({
      index,
      start: curStart,
      end: bestCut,
      bytes: sliceBytes(curStart, bestCut),
      lines: lines.slice(curStart - 1, bestCut),
      ...(startMidFunc ? { startMidFunc: true } : {}),
      ...(endMidFunc ? { endMidFunc: true } : {}),
    });
    curStart = bestCut + 1;
    index++;
  }
  const tailStartMidFunc = curStart > 1 && info.funcDepthAfter[curStart - 2] > 0;
  chunks.push({
    index,
    start: curStart,
    end: total,
    bytes: sliceBytes(curStart, total),
    lines: lines.slice(curStart - 1, total),
    ...(tailStartMidFunc ? { startMidFunc: true } : {}),
  });
  return chunks;
}

/**
 * Pick the winning ingestion mode from benchmark results.
 * Primary criterion: maximum real (or distinct discovered) findings uncovered.
 * False positives are secondary at the ingestion stage because triage filters them later.
 */
function pickBestMode(modeResults) {
  const rows = Object.entries(modeResults || {}).map(([mode, m]) => ({
    mode,
    ok: !!m.ok && (m.completedFiles || 0) > 0,
    completedFiles: m.completedFiles || 0,
    failedFiles: m.failedFiles || 0,
    realFindings: m.realFindings !== undefined ? m.realFindings : null,
    distinctFindings: m.distinctFindings || 0,
    totalFindings: m.totalFindings || 0,
    score: m.realFindings !== undefined && m.realFindings !== null ? m.realFindings : (m.distinctFindings || 0),
    ms: m.ms || 0,
    usd: m.usd || 0,
  }));
  const eligible = rows.filter((r) => r.ok);
  const rankIdx = (mode) => {
    const base = parseVariantSpec(mode, { allowDefault: true }).mode;
    const i = TIE_BREAK.indexOf(base);
    return i >= 0 ? i : TIE_BREAK.length;
  };
  const sizeKb = (mode) => {
    const kb = parseVariantSpec(mode, { allowDefault: true }).chunkKb;
    return kb || 0;
  };
  const compare = (a, b) => (
    Number(b.ok) - Number(a.ok)
    || b.score - a.score
    || b.completedFiles - a.completedFiles
    || rankIdx(a.mode) - rankIdx(b.mode)
    || sizeKb(b.mode) - sizeKb(a.mode)
  );
  rows.sort(compare);
  eligible.sort(compare);
  if (!eligible.length) {
    return {
      winner: null,
      ranking: rows,
      criterion: 'max_real_findings',
      reason: 'no ingestion mode completed successfully',
    };
  }
  const best = eligible[0];
  const metricName = best.realFindings !== null ? 'verified real findings' : 'distinct findings';
  return {
    winner: best.mode,
    ranking: rows,
    criterion: 'max_real_findings',
    reason: `${best.mode} uncovered the most ${metricName} (${best.score}; ${best.completedFiles} file(s) completed)`,
  };
}

function methodInfo(method) {
  return METHOD_INFO[method] || METHOD_INFO.default;
}

const SEVERITY_MAP = {
  critical: 'critical', crit: 'critical', p0: 'critical', sev0: 'critical', blocker: 'critical',
  high: 'high', p1: 'high', sev1: 'high', major: 'high', error: 'high', severe: 'high',
  medium: 'medium', med: 'medium', moderate: 'medium', p2: 'medium', sev2: 'medium', warning: 'medium', warn: 'medium',
  low: 'low', minor: 'low', info: 'low', informational: 'low', p3: 'low', sev3: 'low', nit: 'low', trivial: 'low',
};

function normalizeSeverity(raw) {
  if (!raw) return 'medium';
  const cleaned = String(raw).toLowerCase().replace(/[`*_[\]()]/g, '').trim();
  if (SEVERITY_MAP[cleaned]) return SEVERITY_MAP[cleaned];
  for (const [k, v] of Object.entries(SEVERITY_MAP)) {
    if (cleaned.startsWith(k + ' ') || cleaned.startsWith(k + '/') || cleaned.startsWith(k + '-')) return v;
  }
  return null;
}

function parsePlace(raw, lineCount = null) {
  if (raw === null || raw === undefined) return { line: null, end_line: null, raw: null };
  const s = String(raw).replace(/[`*_[\]()]/g, '').trim();
  if (!s) return { line: null, end_line: null, raw: null };
  const m = s.match(/(?::|lines?\s*|L)?(\d+)(?:\s*[-–—]\s*(?:L)?(\d+))?\s*$/i);
  if (!m) return { line: null, end_line: null, raw: s };
  const start = Number(m[1]);
  const end = m[2] !== undefined ? Number(m[2]) : start;
  const maxLine = Number.isInteger(lineCount) && lineCount > 0 ? lineCount : Infinity;
  const validStart = Number.isInteger(start) && start >= 1 && start <= maxLine ? start : null;
  const validEnd = validStart && Number.isInteger(end) && end >= validStart && end <= maxLine ? end : validStart;
  return { line: validStart, end_line: validEnd, raw: s };
}

function parseChunkSplitError(text) {
  if (!text || typeof text !== 'string') return null;
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine.trim().replace(/^[`>*\-\s]+/, '').replace(/[`\s]+$/, '');
    const m = cleaned.match(/^CHUNK_SPLIT_ERROR\s*\|\s*(start|end|both)\s*\|\s*(.+)$/i);
    if (m) {
      return {
        boundary: m[1].toLowerCase(),
        reason: m[2].trim(),
        raw: cleaned,
      };
    }
  }
  return null;
}

/**
 * Parse minimal ingestion-benchmark findings (`<place> | <severity> | <short description>`)
 * with JSON fallback. Always attaches `path: filePath` from run metadata.
 */
function parseBenchmarkFindings(text, filePath, lineCount, { dedupe } = {}) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const clean = [];
  const pushFinding = (placeVal, sevVal, descVal, explicitLine = null, explicitEnd = null) => {
    const desc = String(descVal || '').trim().replace(/\s+/g, ' ').slice(0, 300);
    if (!desc) return;
    let line = null, endLine = null;
    if (explicitLine !== null && explicitLine !== undefined && Number.isInteger(Number(explicitLine))) {
      const n = Number(explicitLine);
      const maxLine = Number.isInteger(lineCount) && lineCount > 0 ? lineCount : Infinity;
      if (n >= 1 && n <= maxLine) {
        line = n;
        const e = explicitEnd !== null && explicitEnd !== undefined ? Number(explicitEnd) : n;
        endLine = Number.isInteger(e) && e >= n && e <= maxLine ? e : n;
      }
    } else {
      const p = parsePlace(placeVal, lineCount);
      line = p.line;
      endLine = p.end_line;
    }
    const sev = normalizeSeverity(sevVal) || 'medium';
    clean.push({
      path: filePath,
      line,
      end_line: endLine,
      severity: sev,
      category: 'correctness',
      title: desc,
      type: 'logic',
    });
  };

  let format = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('```')) continue;
    line = line.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
    if (line.startsWith('|') && line.endsWith('|')) line = line.slice(1, -1).trim();
    const firstPipe = line.indexOf('|');
    if (firstPipe < 0) continue;
    const secondPipe = line.indexOf('|', firstPipe + 1);
    if (secondPipe < 0) continue;
    const placePart = line.slice(0, firstPipe).trim();
    const sevPart = line.slice(firstPipe + 1, secondPipe).trim();
    const descPart = line.slice(secondPipe + 1).trim();
    if (/^[-:\s]+$/.test(placePart) && /^[-:\s]+$/.test(sevPart)) continue;
    const lp = placePart.toLowerCase().replace(/[`*_<>]/g, '').trim();
    const ls = sevPart.toLowerCase().replace(/[`*_<>]/g, '').trim();
    if (['place', 'location', 'file', 'file:line'].includes(lp) && ['severity', 'sev'].includes(ls)) continue;
    const parsedPlace = parsePlace(placePart, lineCount);
    const parsedSev = normalizeSeverity(sevPart);
    if (parsedPlace.line === null && parsedSev === null) continue;
    if (!descPart) continue;
    pushFinding(placePart, sevPart, descPart);
    format = 'lines';
  }

  if (!clean.length) {
    let parsed = null;
    try { parsed = RN.extractJson(raw); } catch { parsed = null; }
    let arr = null;
    if (Array.isArray(parsed)) arr = parsed;
    else if (parsed && typeof parsed === 'object') {
      arr = parsed[filePath] || parsed['./' + filePath] || (Array.isArray(parsed.findings) ? parsed.findings : null);
      if (!arr) {
        const vals = Object.values(parsed).filter(Array.isArray);
        if (vals.length === 1) arr = vals[0];
      }
    }
    if (Array.isArray(arr)) {
      format = 'json';
      for (const x of arr) {
        if (!x || typeof x !== 'object') continue;
        const desc = x.description || x.short_description || x.title || x.detail;
        if (!desc) continue;
        pushFinding(x.place || x.location, x.severity, desc, x.line, x.end_line);
      }
    }
  }

  if (!format && /^(?:none|no\s+(?:findings|bugs|issues|problems)(?:\s+found)?\.?|\[\]|\{\})$/i.test(raw)) {
    return { total: 0, distinct: 0, findings: [], format: 'empty' };
  }
  if (!format) return null;

  const deduped = [];
  for (const f of clean) {
    const isDup = typeof dedupe === 'function'
      ? deduped.some((existing) => dedupe(existing, f))
      : deduped.some((existing) => existing.line === f.line && existing.title.toLowerCase() === f.title.toLowerCase());
    if (!isDup) deduped.push(f);
  }
  return { total: clean.length, distinct: deduped.length, findings: deduped, format };
}

/**
 * Pool and deduplicate findings across all modes per file into canonical candidate clusters.
 */
function clusterTrialFindings(trials, { sameBug }) {
  const clusters = [];
  for (const tr of trials) {
    const list = Array.isArray(tr.findings) ? tr.findings : [];
    for (let idx = 0; idx < list.length; idx++) {
      const f = list[idx];
      const hit = clusters.find((c) => c.file_path === f.path && sameBug(
        { path: c.file_path, line: c.line, end_line: c.end_line, title: c.title, category: 'correctness', type: 'logic' },
        f,
      ));
      if (hit) {
        if (!hit.modes.includes(tr.mode)) hit.modes.push(tr.mode);
        hit.members.push({ mode: tr.mode, trialId: tr.id || null, idx, line: f.line, title: f.title });
      } else {
        clusters.push({
          file_path: f.path,
          line: f.line,
          end_line: f.end_line,
          severity: f.severity,
          title: f.title,
          modes: [tr.mode],
          members: [{ mode: tr.mode, trialId: tr.id || null, idx, line: f.line, title: f.title }],
          verdict: null,
          verdict_note: null,
          verified_by: null,
        });
      }
    }
  }
  return clusters;
}

/**
 * Match pooled clusters against a truth catalog (array of {path, line, end_line?, title}).
 */
function applyTruthVerdicts(clusters, truthRows, { sameBug }) {
  const truth = Array.isArray(truthRows) ? truthRows : [];
  for (const c of clusters) {
    const matched = truth.find((t) => t.path === c.file_path && (
      (c.line && t.line && Math.abs(c.line - t.line) <= 5)
      || (t.title && sameBug({ path: c.file_path, line: c.line, end_line: c.end_line, title: c.title, category: 'correctness', type: 'logic' }, { path: t.path, line: t.line, end_line: t.end_line || t.line, title: t.title, category: 'correctness', type: 'logic' }))
    ));
    if (matched) {
      c.verdict = 'real';
      c.verdict_note = `matched truth: ${matched.title || `${matched.path}:${matched.line}`}`;
      c.verified_by = 'truth';
    } else {
      c.verdict = 'false_positive';
      c.verdict_note = 'not present in truth catalog';
      c.verified_by = 'truth';
    }
  }
  return clusters;
}

/**
 * Build a blinded independent verification prompt for pooled candidate clusters on one file.
 */
function buildBlindedVerifyPrompt(filePath, lines, clusters) {
  const list = clusters.map((c, i) => {
    const loc = c.end_line && c.end_line !== c.line ? `${c.line}-${c.end_line}` : `${c.line || '?'}`;
    return `C${i + 1} | ${filePath}:${loc} | ${c.severity || 'medium'} | ${c.title}`;
  }).join('\n');
  const numbered = lines.map((l, i) => `${i + 1}: ${l}`).join('\n');
  return [
    `INGESTION BENCHMARK VERIFY for ${filePath}`,
    'Verify each candidate bug below against the source code (and other repository files if needed).',
    'Mark "real" for genuine bugs (memory safety, UB, OOB, overflow, race, leak, security, crash, contract/logic defect) and "false_positive" for safe/guarded/intentional/misread code or style nits.',
    '== CANDIDATES ==',
    list,
    `== SOURCE (${filePath}) ==`,
    numbered,
    'Reply one line per candidate in this format:',
    '<candidate_id> | <real|false_positive|inconclusive> | <short reason>',
  ].join('\n\n');
}

function parseVerifyVerdicts(text) {
  const verdicts = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('```')) continue;
    line = line.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
    if (line.startsWith('|') && line.endsWith('|')) line = line.slice(1, -1).trim();
    const p1 = line.indexOf('|');
    if (p1 < 0) continue;
    const p2 = line.indexOf('|', p1 + 1);
    const idRaw = line.slice(0, p1).replace(/[`*_[\]()]/g, '').trim().toUpperCase();
    const vRaw = (p2 >= 0 ? line.slice(p1 + 1, p2) : line.slice(p1 + 1)).replace(/[`*_[\]()]/g, '').trim().toLowerCase();
    const note = p2 >= 0 ? line.slice(p2 + 1).trim() : '';
    if (!/^C\d+$/.test(idRaw)) continue;
    let verdict = null;
    if (/^(real|true|confirmed|bug|valid|yes)/.test(vRaw)) verdict = 'real';
    else if (/^(false[_\s-]?positive|fp|false|no|nit|invalid|rejected)/.test(vRaw)) verdict = 'false_positive';
    else if (/^(inconclusive|uncertain|unknown)/.test(vRaw)) verdict = 'inconclusive';
    if (verdict) verdicts.set(idRaw, { verdict, note });
  }
  return verdicts;
}

module.exports = {
  PROMPT_VERSION,
  MIN_CHUNK_KB,
  DEFAULT_FUNC_CHUNK_KB,
  DEFAULT_BENCHMARK_CHUNK_SIZES_KB,
  METHODS,
  CORE_BENCHMARK_MODES,
  BENCHMARK_MODES,
  NO_TOOLS_METHODS,
  ISOLATED_METHODS,
  INLINE_METHODS,
  CHUNKED_METHODS,
  HIDE_PATH_METHODS,
  BENCHMARK_REPORT_PROMPT,
  CHUNK_SPLIT_ERROR_INSTRUCTION,
  chunkSplitInstruction,
  METHOD_INFO,
  BUILTIN,
  REGISTRY_FILE,
  TIE_BREAK,
  defaultMethodForRunner,
  effectiveMethod,
  loadBuiltinRegistry,
  migrate,
  userFile,
  parseMethod,
  parseVariantSpec,
  parseChunkSizes,
  parseBenchmarkModes,
  normalizeTarget,
  targetArgs,
  methodInfo,
  normalizeSeverity,
  parsePlace,
  parseChunkSplitError,
  parseBenchmarkFindings,
  analyzeBraceBoundaries,
  analyzeIndentBoundaries,
  analyzeGrammarBoundaries,
  chunkFileByFunctions,
  clusterTrialFindings,
  applyTruthVerdicts,
  buildBlindedVerifyPrompt,
  parseVerifyVerdicts,
  stalenessInfo,
  save,
  remove,
  resolve,
  listAll,
  pickBestMode,
};
