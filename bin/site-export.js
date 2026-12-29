#!/usr/bin/env node
'use strict';
/**
 * Export aggregate model-performance data from local bug-scan stores for the GitHub Pages site.
 *
 *   node bin/site-export.js [--home ~/.cache/bug-scan] [--config config/site-export.json] [--out docs/data.json]
 *
 * Read-only for the stores: each codescan.db is snapshotted to a temp dir and bug-scan.js runs against the copy
 * (its schema migrations and spend caches touch only the copy). Only counts, sizes, models and dollars are
 * exported — never finding titles, paths or code. All projects use snapshot-local anonymous labels.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { repositoryKey } = require('./lib/repository');
const { anonymizeSiteData, validateSiteData } = require('./lib/site-data');
const { normalizeEnv, cacheRoots } = require('./lib/identity');
normalizeEnv();
// Both the sample probe and CLI reports read historic blobs from source checkouts.
process.env.GIT_NO_LAZY_FETCH = '1';

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(__dirname, 'bug-scan.js');

function args(argv) {
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([\w-]+)(?:=(.*))?$/);
    if (m) f[m[1]] = m[2] !== undefined ? m[2] : argv[++i];
  }
  return f;
}
const F = args(process.argv.slice(2));
const explicitHome = F.home || process.env.BUGSCAN_STORES;
const HOMES = explicitHome ? [path.resolve(explicitHome)] : cacheRoots();
const CONFIG = JSON.parse(fs.readFileSync(path.resolve(F.config || path.join(ROOT, 'config/site-export.json')), 'utf8'));
const OUT = path.resolve(F.out || path.join(ROOT, 'docs/data.json'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-site-'));
process.once('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));

const log = (s) => process.stderr.write(s + '\n');
const round = (v, n = 2) => (v === null || v === undefined || Number.isNaN(v) ? null : Number(v.toFixed(n)));

function git(cwd, a) {
  const r = spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', timeout: 30000 });
  return r.status === 0 ? r.stdout.trim() : null;
}
function repoKey(p) {
  return repositoryKey(p, false);
}

/** Copy a store so bug-scan.js can run on it; XDG layout keeps the spend-cache keys (repo|''|scan) valid. */
function stage(key, home) {
  const xdg = path.join(TMP, key);
  const dir = path.join(xdg, 'bug-scan', key);
  fs.mkdirSync(dir, { recursive: true });
  // SQLite reads one consistent snapshot, even if a writer checkpoints or resets its WAL.
  const source = new DatabaseSync(path.join(home, key, 'codescan.db'), { readOnly: true });
  const db = path.join(dir, 'codescan.db');
  try {
    source.exec('PRAGMA busy_timeout=30000');
    source.prepare('VACUUM INTO ?').run(db);
  } finally { source.close(); }
  const copy = new DatabaseSync(db);
  try {
    // Labels are not exported. Leave them out of the scratch copy so that
    // long labels cannot exhaust the scan-list subprocess output buffer.
    if (copy.prepare('PRAGMA table_info(scans)').all().some(c => c.name === 'label')) {
      copy.exec('UPDATE scans SET label=NULL WHERE label IS NOT NULL');
    }
    const origins = JSON.parse(q(copy, "SELECT value FROM config WHERE key='_upgrade_origins'")[0]?.value || '[]');
    const receipt = q(copy, "SELECT value FROM config WHERE key='_upgrade_import'")[0];
    const { source: importSource, linkedHome, linkedDatabase } = receipt && JSON.parse(receipt.value) || {};
    // For ordinary directories 2.9.0 omitted both link fields, but appended
    // the resolved database home and its scan boundary after any older origins.
    const linked = linkedHome ? origins.findLast((o) => o.home === linkedHome) : importSource && origins.at(-1);
    return { snapshot: { xdg, db, home, imported: origins.length > 0 }, linked, linkedDatabase };
  } finally { copy.close(); }
}

function cli(st, cwd, key, a) {
  // a 12-hex store dir is keyed by the repo's root commit: run inside the repo so the store resolves itself;
  // any other store (made with BUGSCAN_HOME) is pointed at directly
  const env = { ...process.env };
  env.BUGSCAN_READONLY_REPO = '1'; // subprocesses may migrate the snapshot, never the source Git directory
  delete env.BUGSCAN_HOME;
  delete env.BUGSCAN_SPEND_HOME;
  delete env.BUGSCAN_SPEND_DEFAULT_HOME;
  delete env.CODESCAN_HOME;
  delete env.CODESCAN_SPEND_HOME;
  delete env.CODESCAN_SPEND_DEFAULT_HOME;
  if (/^[0-9a-f]{12}$/.test(key) && cwd && repoKey(cwd) === key) {
    env.XDG_CACHE_HOME = st.xdg;
    env.BUGSCAN_SPEND_DEFAULT_HOME = path.join(st.home, key);
    if (st.imported) env.BUGSCAN_SPEND_HOME = path.join(st.home, key);
  }
  else {
    env.BUGSCAN_HOME = path.dirname(st.db);
    cwd = cwd || ROOT;
    // Match both cached and newly discovered transcripts to the original store. Writes still
    // go exclusively to the snapshot selected by BUGSCAN_HOME.
    env.BUGSCAN_SPEND_HOME = path.join(st.home, key);
  }
  const r = spawnSync(process.execPath, [CLI, '-C', cwd, ...a], { encoding: 'utf8', env, maxBuffer: 64 << 20, timeout: 300000 });
  if (r.error || r.status !== 0) {
    const detail = r.error?.message || (r.stderr || r.stdout || '').trim().split('\n').pop() || (r.signal ? `signal ${r.signal}` : `exit ${r.status}`);
    throw new Error(`CLI failed for store ${key} (${a.join(' ')}): ${detail}`);
  }
  return r.stdout;
}

function q(db, sql, ...p) { try { return db.prepare(sql).all(...p); } catch (e) { return []; } }

function tsv(text, header) {
  const lines = (text || '').split('\n');
  const h = lines.findIndex((l) => l.startsWith(header));
  if (h < 0) return [];
  const cols = lines[h].split('\t');
  const rows = [];
  for (const l of lines.slice(h + 1)) {
    const v = l.split('\t');
    if (v.length !== cols.length) break;
    rows.push(Object.fromEntries(cols.map((c, i) => [c, v[i]])));
  }
  return rows;
}
const num = (v) => (v === undefined || v === '-' || v === '' ? null : Number(v));

const SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1 };
const MIN_CHUNK_KB = 8;
const MAX_FILES_PER_CHUNK = 30;
const STOP = new Set(['the', 'and', 'for', 'with', 'when', 'not', 'can', 'may', 'from', 'into', 'without', 'missing',
  'possible', 'potential', 'could', 'this', 'that', 'are', 'was', 'has', 'have', 'use', 'via', 'after', 'before']);
const tokens = (s) => new Set(String(s || '').toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length > 2 && !STOP.has(t)));
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let i = 0;
  for (const x of a) if (b.has(x)) i++;
  return i / (a.size + b.size - i);
}
function linesNear(a, b, pad = 3) {
  if (!a.line || !b.line) return false;
  const a2 = Math.max(a.end_line || a.line, a.line), b2 = Math.max(b.end_line || b.line, b.line);
  return a.line - pad <= b2 && b.line - pad <= a2;
}
function sameBug(a, b, pad = 3) {
  if (a.path !== b.path) return false;
  const jt = jaccard(tokens(a.title), tokens(b.title));
  if (jt >= 0.5) return true;
  return linesNear(a, b, pad) && jt >= (a.category === b.category ? 0.2 : 0.35);
}
function clusterFindings(rows) {
  const parent = rows.map((_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const byPath = new Map();
  rows.forEach((r, i) => { if (!byPath.has(r.path)) byPath.set(r.path, []); byPath.get(r.path).push(i); });
  for (const idx of byPath.values()) {
    for (let x = 0; x < idx.length; x++) for (let y = x + 1; y < idx.length; y++) {
      const a = rows[idx[x]], b = rows[idx[y]];
      if ((a.type === 'performance') !== (b.type === 'performance')) continue;
      if (sameBug(a, b) || (a.snippet && a.snippet === b.snippet && a.category === b.category)) parent[find(idx[y])] = find(idx[x]);
    }
  }
  return rows.map((_, i) => find(i));
}
function defaultUnit(p) {
  const parts = p.split('/');
  if (parts.length <= 1) return '(root)';
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/');
}
function stemKey(p) {
  const name = p.split('/').pop().toLowerCase();
  const i = name.indexOf('.');
  let stem = i > 0 ? name.slice(0, i) : name;
  stem = stem.replace(/([_-](impl|inl|internal|linux|darwin|windows|win|unix|posix|bsd|amd64|arm64|x86|common|private|fwd|decl|defs?))+$/, '');
  return stem;
}
function aLayout(sampleA, sizeKb) {
  const files = sampleA.map((t) => ({ path: t.path, bytes: t.size, unit: defaultUnit(t.path) }))
    .sort((x, y) => x.path.localeCompare(y.path));
  const budget = Math.max(MIN_CHUNK_KB, sizeKb) * 1024;
  const atoms = new Map();
  const addAtom = (key, unit, dir, item) => {
    let a = atoms.get(key);
    if (!a) atoms.set(key, a = { unit, dir, items: [], bytes: 0 });
    a.items.push(item);
    a.bytes += item.bytes;
  };
  for (const f of files) {
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '.';
    if (f.bytes > budget) { addAtom(JSON.stringify(['whole', f.path]), f.unit, dir, { path: f.path, bytes: f.bytes }); continue; }
    addAtom(JSON.stringify(['stem', dir, stemKey(f.path), f.unit]), f.unit, dir, { path: f.path, bytes: f.bytes });
  }
  for (const [k, a] of [...atoms.entries()]) {
    if (a.items.length > 1 && (a.bytes > budget || a.items.length > MAX_FILES_PER_CHUNK)) {
      atoms.delete(k);
      for (const it of a.items) atoms.set(JSON.stringify(['split', k, it.path]), { unit: a.unit, dir: a.dir, items: [it], bytes: it.bytes });
    }
  }
  const list = [...atoms.values()].sort((a, b) =>
    String(a.unit).localeCompare(String(b.unit)) || a.dir.localeCompare(b.dir));
  const parent = (dir) => (dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '.');
  const chunks = [];
  let cur = null;
  for (const a of list) {
    if (cur) {
      const sameUnit = cur.unit === a.unit;
      const fits = cur.bytes + a.bytes <= budget && cur.items.length + a.items.length <= MAX_FILES_PER_CHUNK;
      const sameDir = cur.dir === a.dir;
      const nearDir = parent(cur.dir) === parent(a.dir) || parent(a.dir) === cur.dir || parent(cur.dir) === a.dir;
      if (!sameUnit || !fits || (!sameDir && !(nearDir && cur.bytes < budget / 2))) { chunks.push(cur); cur = null; }
    }
    if (!cur) cur = { unit: a.unit, dir: a.dir, items: [], bytes: 0 };
    cur.items.push(...a.items);
    cur.bytes += a.bytes;
    cur.dir = a.dir;
  }
  if (cur) chunks.push(cur);
  return chunks.map((c) => c.items.map((i) => i.path).join('+')).sort().join('|');
}
function initWeights(sample, sizeKb) {
  if (!sample.a.length) return { a: 0, b: 1 };
  if (!sample.b.length) return { a: 1, b: 0 };
  if (!sample.repo?.bytes) {
    const aBytes = sample.a.reduce((x, t) => x + (t.size || 0), 0);
    const bBytes = sample.b.reduce((x, t) => x + (t.size || 0), 0);
    const a = aBytes + bBytes ? aBytes / (aBytes + bBytes) : 0.5;
    return { a, b: 1 - a };
  }
  const over = (sample.repo.big || []).filter((n) => n > sizeKb * 1024).reduce((x, y) => x + y, 0);
  const a = Math.min(1, over / sample.repo.bytes);
  return { a, b: 1 - a };
}
// Score a two-batch init calibration curve by counting each effective batch
// once per measured size (reusing batch A by layout) within this model's own issue pool.
function batchedCurve(db, cal, conf) {
  let sample;
  try { sample = cal.sample_json && JSON.parse(cal.sample_json); } catch { return null; }
  if (!sample || Array.isArray(sample) || !Array.isArray(sample.a) || !Array.isArray(sample.b)) return null;
  const rounds = q(db, "SELECT id, options_json, status FROM scans WHERE kind='cal' AND cal_id=? ORDER BY id", cal.id).map((r) => {
    const o = JSON.parse(r.options_json || '{}');
    return { id: r.id, batch: o.batch, size: o.chunkKb, layout: o.layout || (o.batch === 'a' && o.chunkKb ? aLayout(sample.a, o.chunkKb) : null), status: r.status };
  });
  if (!rounds.some((r) => r.batch === 'a' || r.batch === 'b')) return null;
  const recordedSizes = JSON.parse(conf[`init_sizes:${cal.id}`] || '[]');
  const sizes = [...new Set([...rounds.map((r) => r.size), ...recordedSizes])]
    .filter((s) => Number.isFinite(s) && s > 0).sort((a, b) => a - b);
  const roundStats = new Map();
  for (const batch of ['a', 'b']) {
    const done = rounds.filter((r) => r.batch === batch && r.status === 'done');
    const all = [];
    for (const r of done) for (const f of q(db, 'SELECT * FROM cal_findings WHERE scan_id=?', r.id)) all.push({ ...f, rid: r.id });
    const cid = clusterFindings(all);
    const w = new Map();
    all.forEach((f, i) => w.set(cid[i], Math.max(w.get(cid[i]) || 0, SEV_RANK[f.severity] || 1)));
    const totalW = [...w.values()].reduce((x, y) => x + y, 0);
    for (const r of done) {
      const mine = new Set(all.map((f, i) => (f.rid === r.id ? cid[i] : null)).filter((x) => x !== null));
      const got = [...mine].reduce((x, c) => x + w.get(c), 0);
      roundStats.set(r.id, { q: totalW ? got / totalW : 1, findings: all.filter((f) => f.rid === r.id).length });
    }
  }
  const usedIds = new Set();
  const points = [];
  for (const sizeKb of sizes) {
    const w = initWeights(sample, sizeKb);
    const needs = [];
    if (sample.a.length && w.a > 0) needs.push({ batch: 'a', layout: aLayout(sample.a, sizeKb) });
    if (sample.b.length && w.b > 0) needs.push({ batch: 'b' });
    if (!needs.length) continue;
    const got = {};
    let complete = true;
    for (const n of needs) {
      const matched = rounds.filter((r) => r.status === 'done' && r.batch === n.batch
        && (n.batch === 'a' ? r.layout === n.layout : r.size === sizeKb));
      if (!matched.length) { complete = false; break; }
      got[n.batch] = matched[matched.length - 1];
    }
    if (!complete) continue;
    const effRounds = Object.values(got);
    for (const r of effRounds) usedIds.add(r.id);
    const qOf = (b) => (got[b] ? roundStats.get(got[b].id).q : 0);
    const score = round(w.a * qOf('a') + w.b * qOf('b'), 2);
    const findings = effRounds.reduce((x, r) => x + roundStats.get(r.id).findings, 0);
    points.push({ kb: sizeKb, score, findings });
  }
  const physicalFindings = [...usedIds].reduce((x, id) => x + roundStats.get(id).findings, 0);
  return { rounds: points, physicalFindings };
}

// init report derives LOC from Git blobs. An unrelated fallback checkout can still
// produce a report, but cannot supply that denominator.
function hasSample(cwd, calibration) {
  const sample = JSON.parse(calibration.sample_json);
  const files = Array.isArray(sample) ? sample : [...(sample.a || []), ...(sample.b || [])];
  if (!files.length || !files.every((f) => /^[a-f0-9]{40,64}$/.test(f.sha))) return false;
  const r = spawnSync('git', ['-C', cwd, 'cat-file', '--batch-check=%(objecttype)'], {
    input: files.map((f) => f.sha).join('\n') + '\n', encoding: 'utf8', timeout: 30000,
  });
  return r.status === 0 && r.stdout === 'blob\n'.repeat(files.length);
}

// The latest occurrence owns the mutable row, including any manual corrections.
// Older scans use their attached tasks (including reuse), ordered by task ID.
function scanVerdicts(db, scanId) {
  const results = new Map(db.prepare(`SELECT i.finding_id, t.scan_id, r.payload_json, snap.reopen_version
    FROM stage_jobs j JOIN stage_job_items i ON i.job_id=j.id
    JOIN stage_tasks t ON t.id=i.task_id JOIN stage_results r ON r.task_id=t.id
    LEFT JOIN stage_triage_snapshots snap ON snap.task_id=t.id
    WHERE j.scan_id=? AND i.stage='triage' ORDER BY i.task_id`).all(scanId)
    .map((x) => [x.finding_id, x]));
  const verdicts = new Map();
  // Like applyTriage, resolve the latest surviving observation. A removed scan
  // can leave last_scan dangling and cross-profile reports retain the old SHA.
  for (const f of db.prepare(`SELECT f.id, f.triage, f.confirmation, f.triage_reopen_version,
      latest.id latest_id, latest.commit_sha=s.commit_sha current, x.severity observed, f.severity, f.severity_locked
      FROM seen x JOIN findings f ON f.id=x.finding_id JOIN scans s ON s.id=x.scan_id
      JOIN scans latest ON latest.id=(SELECT y.scan_id FROM seen y JOIN scans z ON z.id=y.scan_id
        WHERE y.finding_id=x.finding_id AND z.status!='deleted' ORDER BY y.scan_id DESC LIMIT 1)
      WHERE x.scan_id=?`).all(scanId)) {
    const task = results.get(f.id);
    // Reusing an already completed task attaches it without updating findings.
    // Honor explicit decisions, including a reopening after that task.
    const reused = task && task.scan_id !== scanId && f.triage === 'open' && !f.confirmation
      && (task.reopen_version ?? 0) === f.triage_reopen_version;
    const useTask = task && !(f.current && f.triage === 'duplicate') && (f.latest_id !== scanId || reused);
    const result = useTask ? JSON.parse(task.payload_json) : null;
    const triage = result ? ({real:'confirmed',false_positive:'false_positive',wontfix:'wontfix',unsure:'open'})[result.verdict]
      : f.current ? f.triage : 'open';
    const confirmed = ['confirmed','fixed','wontfix'].includes(triage)
      || (!result && f.current && triage === 'open' && f.confirmation === 'confirmed');
    const severity = f.latest_id === scanId && f.severity_locked ? f.severity
      : result?.severity ?? (f.current && f.severity_locked ? f.severity : f.observed ?? f.severity);
    verdicts.set(f.id, { triage, confirmed, falsePositive: triage === 'false_positive', severity });
  }
  return verdicts;
}

function exportStore(key, home) {
  const cfg = (CONFIG.stores || {})[key] || {};
  const { snapshot: st, include, aliases, scanIdentity, storeKey } = home;
  const repeated = new Map();
  const byRepo = new Map();
  const db = new DatabaseSync(st.db, { readOnly: true });
  try {
  const conf = Object.fromEntries(q(db, 'SELECT key, value FROM config').map((r) => [r.key, r.value]));
  // The CLI caches transcript owners even when invoked outside their checkout.
  // Revisit newly discovered owners so the first export also prices their usage.
  const paths = [], seenPaths = new Set();
  const homes = new Set([path.join(st.home, key), ...JSON.parse(conf._upgrade_origins || '[]').map((o) => o.home)]);
  function discoverCheckouts() {
    for (const { scan_key } of q(db, "SELECT DISTINCT scan_key FROM spend_files2 WHERE scan_key LIKE '/%'")) {
      const [p, owner] = scan_key.split('|');
      if (owner && !homes.has(owner)) continue;
      if (seenPaths.has(p)) continue;
      seenPaths.add(p);
      if (fs.existsSync(p) && git(p, ['rev-parse', '--show-toplevel'])) paths.push(p);
    }
  }
  discoverCheckouts();

  // Refresh transcript caches from every checkout. Sum the shared cache afterwards so resumed
  // Workflow runs add up, while shared agent_runs costs are counted only once.
  const usd = new Map();
  let scanList = [];
  function refresh(p) {
    let o;
    try { o = cli(st, p, key, ['scans', '--json', '--status', 'done', '--limit', '-1']); }
    catch (e) { throw new Error(`cannot enumerate scans in store ${key}: ${e.message}`); }
    if (!o || !o.trim().startsWith('[')) throw new Error(`cannot enumerate scans in store ${key}`);
    scanList = JSON.parse(o);
  }
  const first = paths[0] || null;
  refresh(first);
  discoverCheckouts();
  for (const p of paths) if (p !== first) refresh(p);
  const cwd = paths[0] || null;
  for (const r of db.prepare("SELECT scan_id, SUM(usd) u, COUNT(*) n, COUNT(usd) priced FROM agent_runs WHERE kind IN ('plan','review','fix') GROUP BY scan_id").all()) {
    usd.set(r.scan_id, r.priced === r.n ? r.u : null);
  }
  // A transcript seen while pricing another scan is cached with a zero
  // placeholder before any usage has been read. It is not a measured price.
  for (const r of q(db, 'SELECT scan_key, SUM(usd) u FROM spend_files2 WHERE usd > 0 OR last_id IS NOT NULL GROUP BY scan_key')) {
    const parts = (r.scan_key || '').split('|');
    if (parts.length === 3 && /^\d+$/.test(parts[2])) {
      const id = Number(parts[2]);
      const previous = usd.get(id);
      usd.set(id, previous === null || r.u === null ? null : (previous ?? 0) + r.u);
    }
  }
  const specOf = (s) => {
    const p = s.profile_id && q(db, 'SELECT spec_json FROM review_profiles WHERE id=?', s.profile_id)[0];
    const sp = p ? JSON.parse(p.spec_json) : {};
    const o = JSON.parse(s.options_json || '{}');
    return { performance: !!sp.performance, model: sp.model || o.model || null, effort: sp.effort || o.effort || null, chunkKb: sp.chunkKb || sp.chunk_kb || o.chunkKb || null };
  };
  const repoOf = (id) => (cfg.scans && cfg.scans[id]) || cfg.repo || conf.code_repo || null;
  const langOf = (id) => (q(db, "SELECT lang, SUM(bytes) b FROM files WHERE scan_id=? AND state='reviewed' AND lang IS NOT NULL GROUP BY lang ORDER BY b DESC LIMIT 1", id)[0] || {}).lang || null;

  const bucket = (repo, lang) => {
    if (!byRepo.has(repo)) byRepo.set(repo, { repo, lang, scans: [], compares: [], inits: [], curves: [], triage: [] });
    return byRepo.get(repo);
  };

  const reviewedBytes = (id) => db.prepare("SELECT SUM(bytes) b FROM files WHERE scan_id=? AND state='reviewed'").get(id).b || 0;
  const verdicts = new Map();
  function verdictsFor(id) {
    if (!verdicts.has(id)) verdicts.set(id, scanVerdicts(db, id));
    return verdicts.get(id);
  }
  // Keep compare's clustering and pooled truth, but count only explicit
  // false-positive verdicts. An unsure result can also be marked not_confirmed.
  function comparison(ids) {
    const output = cli(st, cwd, key, ['compare', ...ids.map(String), '--json', '--list', 'none']);
    const c = output && JSON.parse(output);
    if (!c?.basis) return null;
    const rank = { critical: 4, high: 3, medium: 2, low: 1 };
    for (const k of c.clusters) {
      const observed = Object.keys(k.seenBy).flatMap((id) => k.findings.map((fid) => verdictsFor(Number(id)).get(fid))).filter(Boolean);
      const confirmed = observed.filter((v) => v.confirmed);
      k.confirmed = confirmed.length > 0;
      k.falsePositive = !k.confirmed && observed.some((v) => v.falsePositive);
      k.settled = confirmed.sort((a, b) => rank[b.severity] - rank[a.severity])[0]?.severity;
    }
    for (const x of c.scans) {
      const mine = c.clusters.filter((k) => k.seenBy[x.id]);
      x.confirmed = mine.filter((k) => k.confirmed).length;
      x.falsePositive = mine.filter((k) => k.falsePositive).length;
      const judged = x.confirmed + x.falsePositive;
      x.precision = judged ? x.confirmed / judged : null;
    }
    return c;
  }

  function chunkTiming(scanId) {
    // Releasing a failed attempt clears the chunk's claim time. Union the
    // recorded attempts with completed chunks, keeping chunk-only agent fallback.
    const iv = q(db, `SELECT claimed_at a, done_at b, 1 chunk FROM chunks WHERE scan_id=? AND state='done'
      UNION ALL SELECT started, ended, 0 FROM agent_runs WHERE scan_id=? AND kind='review'`, scanId, scanId)
      .map((x) => [Date.parse(x.a), Date.parse(x.b), x.chunk]).filter(([a, b]) => b >= a).sort((x, y) => x[0] - y[0]);
    let wall = 0, end = -Infinity, chunkMin = 0;
    for (const [a, b, chunk] of iv) {
      if (chunk) chunkMin += (b - a) / 60000;
      if (b > end) { wall += b - Math.max(a, end); end = b; }
    }
    return { wallMinutes: wall ? round(wall / 60000, 1) : null, chunkMin };
  }

  // full scans
  const excl = new Set((cfg.excludeScans || []).map(Number));
  for (const r of scanList.filter((x) => x.status === 'done' && !excl.has(x.id))) {
    const s = q(db, 'SELECT * FROM scans WHERE id=?', r.id)[0];
    const sp = specOf(s);
    if (sp.performance) continue; // Static performance impact is not a correctness benchmark score.
    const bytes = reviewedBytes(r.id);
    if (bytes < (CONFIG.minScanKb || 100) * 1024) continue;
    const sev = Object.fromEntries(q(db, 'SELECT COALESCE(x.severity, f.severity) s, COUNT(*) n FROM seen x JOIN findings f ON f.id=x.finding_id WHERE x.scan_id=? GROUP BY 1', r.id).map((x) => [x.s, x.n]));
    const tri = {}, confSev = {};
    let conf_ = 0, fp = 0;
    for (const v of verdictsFor(r.id).values()) {
      tri[v.triage] = (tri[v.triage] || 0) + 1;
      if (v.confirmed) {
        conf_++;
        confSev[v.severity] = (confSev[v.severity] || 0) + 1;
      } else if (v.falsePositive) fp++;
    }
    const runs = q(db, "SELECT runner FROM agent_runs WHERE scan_id=? AND kind='review' LIMIT 1", r.id);
    // noPrice: scans whose spend record is known to be incomplete (lost transcripts) show no price
    const u = (cfg.noPrice || []).map(Number).includes(r.id) ? null : usd.get(r.id) ?? null;
    const ms = Date.parse(s.updated) - Date.parse(s.created);
    const { wallMinutes, chunkMin } = chunkTiming(r.id);
    const procMin = (q(db, "SELECT SUM((julianday(ended) - julianday(started)) * 1440) m FROM agent_runs WHERE scan_id=? AND kind='review' AND ended IS NOT NULL", r.id)[0] || {}).m;
    const agentMin = procMin || chunkMin || null;
    const repo = repoOf(r.id);
    const lang = cfg.lang || langOf(r.id);
    const identity = scanIdentity(s);
    const prior = aliases.scans.get(identity);
    if (prior && prior.repo !== repo) continue;
    // Compare the entire eligible set in this copy. Only suppress duplicate
    // scan rows after collecting pairs and uniqueness from this snapshot.
    const rows = bucket(repo, lang).scans;
    rows.push({
      id: r.id, store: storeKey, profile: r.profile, model: sp.model, runner: (runs[0] && runs[0].runner) || (/^[a-z]+:/.test(sp.model || '') ? sp.model.split(':')[0] : 'claude'),
      effort: sp.effort, chunkKb: sp.chunkKb, commit: s.commit_sha, files: r.reviewed, kb: Math.round(bytes / 1024),
      findings: r.findings, severity: sev, triage: tri, triaged: conf_ + fp, precision: conf_ + fp ? round(conf_ / (conf_ + fp)) : null,
      usd: round(u), usdPer100Kb: u != null && bytes ? u / (bytes / 1024) * 100 : null, hours: ms > 0 ? round(ms / 3600000, 1) : null,
      confirmed: conf_, falsePositive: fp, untriaged: r.findings - conf_ - fp, confirmedSeverity: confSev,
      usdPerConfirmed: u != null && conf_ ? u / conf_ : null, agentMinutes: agentMin ? round(agentMin, 1) : null,
      agentMinPer100Kb: agentMin && bytes ? round(agentMin / (bytes / 1024) * 100, 1) : null, wallMinutes,
    });
    if (prior) repeated.set(s.id, prior.scan);
    else aliases.scans.set(identity, { repo, scan: rows.at(-1) });
  }

  // unique findings: what no other scan of the same repository (in this store) found, on files they all reviewed
  for (const b of byRepo.values()) {
    if (b.scans.length < 2) continue;
    const c = comparison(b.scans.map((x) => x.id));
    if (!c?.basis.files) continue; // No shared files or a lineage comparison.
    for (const sc of b.scans) {
      const mine = (c.clusters || []).filter((k) => k.seenBy[sc.id]);
      const only = mine.filter((k) => Object.keys(k.seenBy).length === 1);
      Object.assign(sc, { unique: only.length, uniqueConfirmed: only.filter((k) => k.confirmed).length, uniqueAgainst: b.scans.length - 1, uniqueBasisKb: Math.round(c.basis.bytes / 1024) });
    }
  }

  const studies = [];
  for (const sd of CONFIG.effortStudies || []) {
    if (sd.store !== key) continue;
    const scanIds = sd.scans.map(Number);
    if (new Set(scanIds).size < 2) continue;
    const scanRows = scanIds.map((id) => q(db, 'SELECT * FROM scans WHERE id=?', id)[0]);
    if (!scanRows.every((s, idx) => s?.status === 'done' && (s.kind || 'scan') === 'scan' && !excl.has(scanIds[idx]) && !specOf(s).performance)) continue;
    const c = comparison(scanIds);
    if (!c?.basis.files) continue;
    studies.push({ sd, scanIds, c });
    for (const s of scanRows) aliases.studyIdentities.add(scanIdentity(s));
  }
  const studyIds = new Set(studies.flatMap(({ scanIds }) => scanIds));
  const isStudyScan = (id) => {
    if (studyIds.has(id)) return true;
    const s = q(db, 'SELECT * FROM scans WHERE id=?', id)[0];
    return !!(s && aliases.studyIdentities.has(scanIdentity(s)));
  };

  // head-to-head: every pair of scans of one repo with different profiles
  for (const b of byRepo.values()) {
    for (let i = 0; i < b.scans.length; i++) for (let j = i + 1; j < b.scans.length; j++) {
      const A = b.scans[i], B = b.scans[j];
      if (A.model === B.model && A.effort === B.effort) continue;
      if (isStudyScan(A.id) || isStudyScan(B.id)) continue; // study scans are compared together below
      const c = comparison([A.id, B.id]);
      if (!c || c.basis.bytes < (CONFIG.minScanKb || 100) * 1024) continue;
      const clusters = c.clusters || [];
      const sevBy = (id) => { const o = {}; for (const k of clusters) { const v = k.seenBy[id]; if (v) o[v.severity] = (o[v.severity] || 0) + 1; } return o; };
      b.compares.push({
        store: key, basisKb: Math.round(c.basis.bytes / 1024), basisFiles: c.basis.files, both: clusters.filter((x) => Object.keys(x.seenBy).length > 1).length,
        scans: c.scans.map((x) => ({ id: x.id, model: x.model, findings: x.findings, severity: sevBy(x.id), unique: x.unique, share: round(x.share), confirmed: x.confirmed, falsePositive: x.falsePositive, precision: round(x.precision) })),
      });
    }
  }

  // init benchmarks (cross-model quality at each model's chunk size) and per-model calibration curves
  const inits = q(db, 'SELECT DISTINCT init_id i FROM calibrations WHERE init_id IS NOT NULL ORDER BY 1').map((r) => r.i);
  const calRepo = repoOf((q(db, "SELECT MIN(id) i FROM scans WHERE kind='scan'")[0] || {}).i);
  const calCommitRepo = (sha) => {
    const s = q(db, "SELECT id FROM scans WHERE kind='scan' AND commit_sha=? LIMIT 1", sha)[0];
    return s ? repoOf(s.id) : calRepo;
  };
  for (const id of inits) {
    const c0 = q(db, 'SELECT * FROM calibrations WHERE init_id=? ORDER BY id LIMIT 1', id)[0];
    const checkout = paths.filter(Boolean).concat(ROOT).find((p) => hasSample(p, c0));
    const o = cli(st, checkout || cwd, key, ['init', 'report', String(id)]);
    const rows = tsv(o, 'model\t').map((r) => ({ model: r.model, effort: r.effort === '-' ? null : r.effort, chunkKb: num((r.chunk || '').replace('KB', '')),
      quality: num(r.quality), qA: num(r.qA), qB: num(r.qB), usdPer100Kb: num(r['$/100KB']), usdPer1kLoc: checkout ? num(r['$/1kLOC']) : null, findings: num(r.findings), calibrationUsd: num(r['calibration $']), status: r.status }))
      .filter((r) => r.status !== 'abandoned' && r.status !== 'running');
    const head = ((o || '').split('\n')[0] || '');
    const issues = num((head.match(/(\d+) distinct issues/) || [])[1]) ?? [...head.matchAll(/(\d+) issues/g)].reduce((s, m) => s + Number(m[1]), 0);
    if (!rows.some((r) => r.status === 'done') || issues < (CONFIG.minInitIssues || 5)) continue;
    const repo = calCommitRepo(c0.commit_sha);
    if (!include('init', c0)) continue;
    bucket(repo, null).inits.push({ store: key, id, sampleKb: Math.round(c0.sample_bytes / 1024), issues, created: c0.created.slice(0, 10), rows });
  }
  for (const cal of q(db, "SELECT * FROM calibrations WHERE status IN ('done','failed') ORDER BY id")) {
    const batched = batchedCurve(db, cal, conf);
    const rounds = batched ? batched.rounds
      : tsv(cli(st, cwd, key, ['calibrate', 'report', String(cal.id)]), 'size\t')
        .filter((r) => /^[\d.]+$/.test(r.score)).map((r) => ({ kb: num(r.size.replace('KB', '')), score: num(r.score), findings: num(r.findings) }))
        .sort((x, y) => x.kb - y.kb);
    const totalFindings = batched ? batched.physicalFindings : rounds.reduce((x, r) => x + (r.findings || 0), 0);
    // one or two issues in the whole sample make a flat or 0/1 curve that says nothing about chunk size
    if (rounds.length < 2 || totalFindings < (CONFIG.minCurveFindings || 6) || new Set(rounds.map((r) => r.score)).size < 2) continue;
    if (!include('curve', cal)) continue;
    bucket(calCommitRepo(cal.commit_sha), null).curves.push({ store: key, id: cal.id, model: cal.model, effort: cal.effort || null, init: cal.init_id, resultKb: cal.result_kb, status: cal.status, decision: cal.decision, rounds });
  }

  // effort studies: the same code reviewed by each model at several effort levels, all compared at once
  const effortStudies = [];
  for (const { sd, c } of studies) {
    const all = [...byRepo.values()].flatMap((b) => b.scans);
    const clusters = c.clusters || [];
    const sevW = { critical: 4, high: 3, medium: 2, low: 1 };
    const rows = c.scans.map((x) => {
      const saved = q(db, 'SELECT * FROM scans WHERE id=?', x.id)[0];
      const sp = saved ? specOf(saved) : {};
      const u = (cfg.noPrice || []).map(Number).includes(x.id) ? null : usd.get(x.id) ?? null;
      const bytes = reviewedBytes(x.id);
      const sc = all.find((y) => y.id === x.id) || { model: sp.model, effort: sp.effort, wallMinutes: chunkTiming(x.id).wallMinutes,
        usdPer100Kb: u == null || !bytes ? null : u / (bytes / 1024) * 100 };
      const tok = q(db, `SELECT COUNT(*) agents, SUM(input_tokens) i, SUM(output_tokens) o, SUM(cache_read) cr, SUM(cache_write) cw,
        SUM(CASE WHEN submission_outcome IS NULL THEN 1 - ok ELSE submission_outcome != 'accepted' END) failed,
        SUM((julianday(ended) - julianday(started)) * 86400) secs FROM agent_runs WHERE scan_id=? AND kind='review'`, x.id)[0] || {};
      const mine = clusters.filter((k) => k.seenBy[x.id]);
      const severity = {};
      for (const k of mine) { const v = k.seenBy[x.id].severity; severity[v] = (severity[v] || 0) + 1; }
      // confirmed findings at the severity triage settled on (reviewers grade severity differently)
      const confirmedSeverity = {};
      for (const k of mine.filter((k) => k.confirmed)) {
        const settled = k.settled || k.severity;
        confirmedSeverity[settled] = (confirmedSeverity[settled] || 0) + 1;
      }
      // severity-weighted share of the confirmed issues any effort level found: recall against the pooled truth
      const realW = clusters.filter((k) => k.confirmed).reduce((s_, k) => s_ + (sevW[k.severity] || 1), 0);
      const gotW = mine.filter((k) => k.confirmed).reduce((s_, k) => s_ + (sevW[k.severity] || 1), 0);
      return {
        id: x.id, store: repeated.get(x.id)?.store ?? storeKey, model: sc.model || x.model, effort: sc.effort, kb: bytes / 1024, findings: x.findings, severity, confirmedSeverity, unique: x.unique, share: round(x.share),
        confirmed: x.confirmed, falsePositive: x.falsePositive, untriaged: x.findings - x.confirmed - x.falsePositive,
        precision: round(x.precision), confirmedRecall: realW ? gotW / realW : null,
        highPlus: mine.filter((k) => k.severity === 'critical' || k.severity === 'high').length,
        usd: u, usdPer100Kb: sc.usdPer100Kb, usdPerConfirmed: u != null && x.confirmed ? u / x.confirmed : null,
        agents: tok.agents || 0, failedAgents: tok.failed || 0, outputTokens: tok.o || null, inputTokens: (tok.i || 0) + (tok.cr || 0) + (tok.cw || 0) || null,
        agentMinutes: tok.secs ? round(tok.secs / 60, 1) : null, wallMinutes: sc.wallMinutes ?? null,
      };
    });
    // two or more runs together: recall of their union against the same pooled confirmed issues, and summed price
    const realW = clusters.filter((k) => k.confirmed).reduce((s_, k) => s_ + (sevW[k.severity] || 1), 0);
    const combos = (sd.combos || []).map((ids) => {
      const gotW = clusters.filter((k) => k.confirmed && ids.some((i) => k.seenBy[i])).reduce((s_, k) => s_ + (sevW[k.severity] || 1), 0);
      const parts = ids.map((i) => rows.find((r) => r.id === i)).filter(Boolean);
      const usd_ = parts.length === ids.length && parts.every((r) => r.usd != null) ? parts.reduce((s_, r) => s_ + r.usd, 0) : null;
      return { runs: parts.map((r) => ({ rowIndex: rows.indexOf(r), model: r.model, effort: r.effort })), recall: realW ? gotW / realW : null, usd: usd_ };
    });
    const repo = repoOf(sd.scans[0]);
    effortStudies.push({ store: key, combos, repo, title: sd.title || null, basisKb: Math.round(c.basis.bytes / 1024), basisFiles: c.basis.files, issues: clusters.length,
      confirmedIssues: clusters.filter((k) => k.confirmed).length, triagedBy: sd.triagedBy || null, rows });
  }
  for (const e of effortStudies) bucket(e.repo, null).efforts = (bucket(e.repo, null).efforts || []).concat(e);

  // auto-triage: verdict mix and price per finding, by triage model
  for (const t of q(db, 'SELECT * FROM triage_runs')) {
    const results = q(db, `SELECT r.*, f.first_scan FROM triage_results r JOIN findings f ON f.id=r.finding_id WHERE r.run_id=?`, t.id);
    const groups = new Map(q(db, 'SELECT gid, ids_json FROM triage_groups WHERE run_id=?', t.id)
      .map((g) => [String(g.gid), JSON.parse(g.ids_json)]));
    const parts = new Map(), repoById = new Map();
    for (const ids of groups.values()) for (const id of ids) {
      const f = q(db, 'SELECT first_scan FROM findings WHERE id=?', id)[0];
      if (f) repoById.set(id, repoOf(f.first_scan));
    }
    for (const r of results) {
      const repo = repoOf(r.first_scan);
      repoById.set(r.finding_id, repo);
      if (!parts.has(repo)) parts.set(repo, { n: 0, verdicts: {}, changed: 0, usd: null, unpriced: false });
      const p = parts.get(repo);
      p.n++; p.verdicts[r.verdict] = (p.verdicts[r.verdict] || 0) + 1;
      if (r.severity_old != null && r.severity_new != null && r.severity_old !== r.severity_new) p.changed++;
    }
    // Charge each agent to its group's repositories. A group spanning repositories shares its
    // price by finding count; older ungrouped spend uses the whole run's result counts.
    // A missing attempt price makes the recipient repository's total incomplete.
    for (const a of q(db, 'SELECT unit, usd FROM agent_runs WHERE triage_run_id=?', t.id)) {
      const ids = groups.get(a.unit);
      const recipients = (ids || results.map((r) => r.finding_id)).filter((id) => repoById.has(id));
      for (const id of recipients) {
        const repo = repoById.get(id);
        if (!parts.has(repo)) parts.set(repo, { n: 0, verdicts: {}, changed: 0, usd: null, unpriced: false });
        const p = parts.get(repo);
        if (a.usd == null) p.unpriced = true;
        else p.usd = (p.usd ?? 0) + a.usd / recipients.length;
      }
    }
    if (!parts.size || !include('triage', t)) continue;
    for (const [repo, p] of parts) bucket(repo, null).triage.push({ model: t.model, runner: t.runner || null, effort: t.effort || null,
      groupSize: t.group_size, findings: p.n, verdicts: p.verdicts, severityChanged: p.changed,
      usd: p.unpriced ? null : round(p.usd), usdPerFinding: !p.unpriced && p.usd != null && p.n ? round(p.usd / p.n, 3) : null });
  }
  // advance workflow triage jobs: count each completed triage task once under its owning job
  for (const j of q(db, 'SELECT * FROM stage_jobs ORDER BY id')) {
    const tasks = q(db, `SELECT t.id, t.scan_id, t.finding_id, t.config_json, r.payload_json,
      o.payload_json AS observation_json, x.severity AS seen_severity, f.severity AS finding_severity, snap.annotations_json
      FROM stage_tasks t JOIN stage_results r ON r.task_id=t.id
      LEFT JOIN finding_observations o ON o.scan_id=t.scan_id AND o.finding_id=t.finding_id
      LEFT JOIN seen x ON x.scan_id=t.scan_id AND x.finding_id=t.finding_id
      LEFT JOIN findings f ON f.id=t.finding_id
      LEFT JOIN stage_triage_snapshots snap ON snap.task_id=t.id
      WHERE t.job_id=? AND t.stage='triage' AND t.state='completed'`, j.id);
    const workers = q(db, "SELECT unit, usd, model, runner FROM agent_runs WHERE cost_operation=? AND cost_stage='triage' AND triage_run_id IS NULL", `job-${j.id}`);
    if (!tasks.length && !workers.length) continue;
    if (!include('stage-triage', j)) continue;
    const jobCfg = JSON.parse(j.config_json || '{}');
    const stageCfg = jobCfg.stages?.triage || (tasks[0] ? JSON.parse(tasks[0].config_json || '{}') : {});
    const verdictsMap = {};
    let changed = 0;
    for (const r of tasks) {
      const payload = JSON.parse(r.payload_json);
      if (payload.verdict) verdictsMap[payload.verdict] = (verdictsMap[payload.verdict] || 0) + 1;
      const obsSev = r.observation_json ? JSON.parse(r.observation_json).severity : null;
      const snapSev = r.annotations_json ? JSON.parse(r.annotations_json)[2] : null;
      const oldSev = obsSev ?? r.seen_severity ?? snapSev ?? r.finding_severity;
      if (oldSev != null && payload.severity != null && oldSev !== payload.severity) changed++;
    }
    const covered = new Set(workers.flatMap((a) => String(a.unit || '').split(',').filter((u) => /^\d+$/.test(u)).map(Number)));
    let jobUsd = null, unpriced = workers.length > 0 && tasks.some((t) => !covered.has(t.finding_id));
    for (const a of workers) {
      if (a.usd == null) unpriced = true;
      else jobUsd = (jobUsd ?? 0) + a.usd;
    }
    const n = tasks.length;
    const model = stageCfg.model || workers.find((a) => a.model)?.model || null;
    const runnerMatch = /^(claude|codex|gemini|agy|copilot|cursor|opencode):/i.exec(model || '');
    const runner = stageCfg.runner || workers.find((a) => a.runner)?.runner || (runnerMatch ? runnerMatch[1].toLowerCase() : null);
    bucket(repoOf(j.scan_id), null).triage.push({
      model, runner,
      effort: stageCfg.effort || null,
      groupSize: jobCfg.groupSize ?? null,
      findings: n, verdicts: verdictsMap, severityChanged: changed,
      usd: unpriced ? null : round(jobUsd),
      usdPerFinding: !unpriced && jobUsd != null && n ? round(jobUsd / n, 3) : null,
    });
  }
  } finally {
    db.close();
  }
  for (const b of byRepo.values()) {
    b.scans = b.scans.filter((scan) => {
      const preferred = repeated.get(scan.id);
      if (!preferred) return true;
      // Keep metrics from one real comparison, preferring the broadest
      // available comparison over the singleton or narrower live view.
      if (scan.uniqueAgainst > (preferred.uniqueAgainst || 0)) {
        for (const field of ['unique', 'uniqueConfirmed', 'uniqueAgainst', 'uniqueBasisKb']) preferred[field] = scan[field];
      }
      return false;
    });
    b.compares = b.compares.filter((pair) => {
      for (const member of pair.scans) member.store = repeated.get(member.id)?.store ?? storeKey;
      const ids = JSON.stringify(pair.scans.map((s) => JSON.stringify([s.store, s.id])).sort());
      if (aliases.pairs.has(ids)) return false;
      aliases.pairs.add(ids);
      return true;
    });
    for (const row of [...(b.efforts || []), ...b.inits, ...b.curves]) row.store = storeKey;
  }
  return [...byRepo.values()];
}

// Prefer the live store, then backups with the furthest import boundary.
// Only claim records when they pass export filters on the migrated snapshot.
function* orderedStores(stores) {
  const groups = new Map();
  for (const [key, st] of stores) {
    const physical = fs.realpathSync(path.join(st.snapshot.home, key, 'codescan.db'));
    const origin = st.linkedDatabase || st.linked && path.join(st.linked.home, 'codescan.db');
    const group = origin && fs.existsSync(origin) ? fs.realpathSync(origin) : origin || physical;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ key, st, physical, boundary: st.linked?.maxScanId ?? Infinity });
  }
  for (const [group, copies] of groups) {
    copies.sort((a, b) => b.boundary - a.boundary);
    const aliases = { key: copies[0].key, scans: new Map(), pairs: new Set(), studyIdentities: new Set() };
    const seen = new Set(), byDatabase = new Map();
    for (const { key, st, physical, boundary } of copies) {
      const include = (kind, row) => {
        if (copies.length === 1) return true;
        const identity = JSON.stringify([kind, row.id, row.created]);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      };
      // Independent scans can reuse a live ID and timestamp. Only rows within
      // the import boundary have the original database as their owner.
      const scanIdentity = (row) => JSON.stringify([row.id > boundary ? physical : group, row.id, row.created]);
      if (!byDatabase.has(physical)) byDatabase.set(physical, key);
      yield [key, { ...st, include, aliases, scanIdentity, storeKey: byDatabase.get(physical) }];
    }
  }
}

async function main() {
  const stores = new Map();
  for (const home of HOMES) {
    if (!explicitHome && !fs.existsSync(home)) continue;
    const keys = fs.readdirSync(home).filter((k) => fs.existsSync(path.join(home, k, 'codescan.db')));
    for (const key of keys) if (!stores.has(key) && !CONFIG.stores?.[key]?.skip) stores.set(key, stage(key, home));
  }
  const merged = new Map();
  for (const [key, st] of orderedStores(stores)) {
    log(`store ${key}`);
    for (const b of exportStore(key, st)) {
      if (!b.scans.length && !b.compares.length && !(b.efforts || []).length && !b.inits.length && !b.curves.length && !b.triage.length) continue;
      const k = b.repo || `?${st.aliases.key}`;
      if (!merged.has(k)) merged.set(k, { repo: b.repo, lang: b.lang, scans: [], compares: [], inits: [], curves: [], triage: [] });
      const m = merged.get(k);
      m.lang = m.lang || b.lang;
      for (const f of ['scans', 'compares', 'inits', 'curves', 'triage']) m[f].push(...b[f]);
      if (b.efforts) m.efforts = (m.efforts || []).concat(b.efforts);
    }
  }
  for (const m of merged.values()) {
    const studyMembers = new Set((m.efforts || []).flatMap((e) => e.rows.map((r) => JSON.stringify([r.store, r.id]))));
    if (studyMembers.size) {
      m.compares = m.compares.filter((pair) => !pair.scans.some((s) => studyMembers.has(JSON.stringify([s.store, s.id]))));
    }
  }
  const data = anonymizeSiteData({ generated: new Date().toISOString().slice(0, 10), bench: CONFIG.bench || null, repos: [...merged.values()] });
  validateSiteData(data);
  const repos = data.repos;
  // Synchronous SQLite/child calls can defer signal callbacks. Honor cancellation before
  // publishing the output, while the exit handler still owns all staged snapshots.
  await new Promise((resolve) => setImmediate(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(OUT), '.site-export-'));
  try {
    const file = path.join(staging, 'data.json');
    fs.writeFileSync(file, JSON.stringify(data, null, 1) + '\n');
    fs.renameSync(file, OUT);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  log(`wrote ${path.relative(process.cwd(), OUT)}: ${repos.length} repos, ${repos.reduce((s, r) => s + r.scans.length, 0)} scans, ${repos.reduce((s, r) => s + r.inits.length, 0)} inits, ${repos.reduce((s, r) => s + r.curves.length, 0)} curves`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
