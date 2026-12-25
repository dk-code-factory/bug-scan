'use strict';
// Forecasts are admission notices, never runtime spending limits. No runner dependency.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DEFAULT_THRESHOLD = 50;
const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const EMPIRICAL = require('./cost-rates.json');
function threshold(value, inherit = false) {
  if (value === 'off' || value === null) return null;
  if (value === 'inherit' && inherit) return undefined;
  if (String(value).trim() === '' || typeof value === 'boolean' || !Number.isFinite(Number(value)) || Number(value) < 0) throw Error('threshold-usd must be a nonnegative number, off, or inherit');
  return Number(value);
}
function userFile(env = process.env) { return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'bug-scan', 'cost.json'); }
function readUser(env) {
  try { const c = JSON.parse(fs.readFileSync(userFile(env), 'utf8')); return c.thresholdUsd === undefined ? undefined : threshold(c.thresholdUsd); }
  catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
}
function writeUser(value, env) {
  const file = userFile(env); fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value === undefined ? {} : { thresholdUsd: value }) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function effective(run, repo, user) {
  for (const [source, value] of [['run', run], ['repo', repo], ['user', user], ['default', DEFAULT_THRESHOLD]]) {
    if (value !== undefined) return { thresholdUsd: value, source };
  }
}
function migrate(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS cost_stages(operation TEXT NOT NULL, stage TEXT NOT NULL,
    status TEXT NOT NULL, estimate_json TEXT NOT NULL, threshold_json TEXT NOT NULL,
    created TEXT NOT NULL, approved TEXT, started TEXT, PRIMARY KEY(operation,stage));
    CREATE TABLE IF NOT EXISTS cost_loc(blob TEXT PRIMARY KEY, loc INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS cost_observations(operation TEXT NOT NULL, stage TEXT NOT NULL,
    signature TEXT NOT NULL, units REAL NOT NULL, usage_json TEXT NOT NULL, usd REAL,
    missing INTEGER NOT NULL, ended TEXT NOT NULL, PRIMARY KEY(operation,stage));`);
  if (!d.prepare('PRAGMA table_info(cost_observations)').all().some((c) => c.name === 'production_loc')) {
    try { d.exec('ALTER TABLE cost_observations ADD COLUMN production_loc REAL'); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
  }
  for (const [name,def] of [['started','TEXT'],['sample_only','INTEGER NOT NULL DEFAULT 0'],['payload_json','TEXT']]) {
    if (!d.prepare('PRAGMA table_info(cost_observations)').all().some((c) => c.name === name)) {
      try { d.exec(`ALTER TABLE cost_observations ADD COLUMN ${name} ${def}`); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
    }
  }
  const cols = d.prepare('PRAGMA table_info(agent_runs)').all().map((c) => c.name);
  for (const name of ['cost_operation', 'cost_stage', 'usd_source']) if (!cols.includes(name)) {
    try { d.exec(`ALTER TABLE agent_runs ADD COLUMN ${name} TEXT`); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
  }
}
function median(xs) { const x = xs.slice().sort((a,b) => a-b); return x.length % 2 ? x[(x.length-1)/2] : (x[x.length/2-1]+x[x.length/2])/2; }
function verificationProtocol(validated) {
  return validated ? 'isolated-receipt-v2' : 'isolated-plain-v2';
}
function signature(spec) {
  return JSON.stringify({ stage: spec.stage, model: spec.model || null, runner: spec.runner || null,
    effort: spec.effort || null, mode: spec.mode || 'bug', strategy: spec.strategy || null, protocol: spec.protocol || null });
}
function estimate(spec, local = [], shared = [], price) {
  const key = signature(spec);
  const match = (xs) => xs.filter((x) => x.signature === key && x.units > 0 && x.missing === 0 && Number.isFinite(x.usd));
  let history = match(local), basis = 'comparable repository history';
  if (!history.length) { history = match(shared); basis = 'compatible other-repository history'; }
  const units = Math.max(0, spec.units);
  let usage, usd, range;
  if (history.length) {
    usage = Object.fromEntries(TOKEN_KEYS.map((k) => [k, Math.round(median(history.map((h) => JSON.parse(h.usage_json)[k] / h.units)) * units)]));
    const costs = history.map((h) => h.usd / h.units * units);
    usd = median(costs); range = [Math.min(...costs) * 0.6, Math.max(...costs) * 1.8];
  } else {
    const proxy=spec.stage === 'verification';
    const candidateStage = spec.mode === 'perf' && ['review','alternatives'].includes(spec.stage) && (spec.operation === 'preview' || spec.operation?.startsWith('job-'));
    const prior=EMPIRICAL.rates[`${spec.mode || 'bug'}:${candidateStage ? 'assessment' : proxy ? 'triage' : spec.stage}`] || EMPIRICAL.rates['bug:review'];
    basis = `bundled empirical token rates (${prior.observations} observations) scaled by production LOC/candidates${proxy ? '; triage proxy for uncalibrated isolated verification' : ''}`;
    usage = Object.fromEntries(TOKEN_KEYS.map((k) => [k,Math.round(units*prior.usage[k])]));
    // These adapters report cache reads but no separately billed cache creation. Preserve
    // the pooled prompt volume by charging those tokens as ordinary uncached input.
    const runner=spec.runner || String(spec.model || '').split(':')[0];
    if (['codex','gemini','agy','copilot'].includes(runner)) {
      usage.input+=usage.cacheWrite; usage.cacheWrite=0;
    }
    basis+='; pooled cold-start rates, no comparable model/effort history; output includes thinking when reported by the runner';
    const priced=price(spec.model,spec.runner,usage);
    if (candidateStage) basis+='; legacy combined-assessment proxy until separate-stage history is available';
    if (priced.source) basis+='; estimated list-price equivalent, not a vendor-reported charge';
    if (priced.fallback ?? priced.estimated) basis+='; fallback list pricing for unresolved model';
    usd = priced.usd; range = [usd * .25, usd * 4];
  }
  return { ...spec, signature: key, usage, tokens: TOKEN_KEYS.reduce((n,k) => n + usage[k], 0), usd, range,
    basis, observations: history.length, missingObservations: [...local, ...shared].filter((x) => x.signature === key && x.missing > 0).length };
}
// Input order is ledger order. Repeated calls for the same chunk and validator repair
// calls are retry spend, a subset of the successful/failed totals, never added twice.
function summarizeAttempts(rows) {
  const result={usage:{input:0,output:0,cacheRead:0,cacheWrite:0},knownUsd:0,missingUsage:0,missingUsd:0,
    successfulUsd:0,failedUsd:0,unclassifiedUsd:0,retryUsd:0,sources:{reported:0,list:0,fallback:0,legacy:0},sourceCounts:{reported:0,list:0,fallback:0,legacy:0}};
  const seen=new Set(), incomplete=new Set();
  for (const r of rows) {
    const isFix=r.kind === 'fix' || r.kind === 'discovery-fix';
    const key=r.unit == null ? null : JSON.stringify([r.scan_id ?? null,r.triage_run_id ?? null,r.cost_operation ?? null,r.cost_stage ?? null,r.kind ?? null,String(r.unit)]);
    const retry=isFix || key !== null && seen.has(key);
    if (key !== null && !isFix) seen.add(key);
    const category=r.ok === 1 ? 'successfulUsd' : r.ok === 0 ? 'failedUsd' : 'unclassifiedUsd';
    const counts={input:r.input_tokens,output:r.output_tokens,cacheRead:r.cache_read,cacheWrite:r.cache_write};
    if (TOKEN_KEYS.some((k) => counts[k] == null)) result.missingUsage++;
    for (const k of TOKEN_KEYS) result.usage[k]+=(k === 'input' ? counts[k] ?? r.known_input_tokens : counts[k]) || 0;
    if (r.usd == null) {
      result.missingUsd++; incomplete.add(category); if (retry) incomplete.add('retryUsd');
    }
    const amount=r.usd ?? r.known_usd;
    if (amount == null) continue;
    result.knownUsd+=amount; result[category]+=amount;
    if (retry) result.retryUsd+=amount;
    const source=r.usd_source || (r.usd_estimated ? 'fallback' : 'legacy');
    const resolved=Object.hasOwn(result.sources,source) ? source : 'legacy';
    result.sources[resolved]+=amount; result.sourceCounts[resolved]++;
  }
  for (const category of incomplete) result[category]=null;
  return {...result,usd:result.missingUsd ? null : result.knownUsd};
}
class ApprovalRequired extends Error {
  constructor(operation, stage) { super(`cost approval required: run cost approve ${operation} ${stage}, then resume the original command`); this.code = 'COST_APPROVAL'; this.operation=operation; this.stage=stage; }
}
function notice(e, config) {
  return `COST ${e.operation} / ${e.stage}: ${e.workload}; ~${Math.round(e.tokens).toLocaleString('en-US')} tokens ` +
    `(uncached ${e.usage.input}, cached ${e.usage.cacheRead}, cache write ${e.usage.cacheWrite}, output ${e.usage.output}); ` +
    `best $${e.usd.toFixed(4)}, range $${e.range[0].toFixed(4)}–$${e.range[1].toFixed(4)}; ${e.basis}; ` +
    `threshold ${config.thresholdUsd === null ? 'off' : '$' + config.thresholdUsd} (${config.source})`;
}
function sameWorkload(a,b) {
  return signature(a)===signature(b) && a.units===b.units &&
    JSON.stringify(a.candidates)===JSON.stringify(b.candidates);
}
// Caller holds BEGIN IMMEDIATE. Recheck the saved workload before honoring approval.
function admit(d, e, config, emit, start = true) {
  const row = d.prepare('SELECT * FROM cost_stages WHERE operation=? AND stage=?').get(e.operation, e.stage);
  if (row?.status==='started') return true;
  const saved=row && JSON.parse(row.estimate_json);
  const reuse=saved && sameWorkload(saved,e);
  if (reuse) e=saved;
  const approved=reuse && row.approved || null;
  const pending=!approved && config.thresholdUsd!==null && e.usd>config.thresholdUsd;
  const status=pending?'pending':'approved';
  const threshold=JSON.stringify(config);
  if (!reuse) {
    d.prepare('INSERT OR REPLACE INTO cost_stages(operation,stage,status,estimate_json,threshold_json,created) VALUES(?,?,?,?,?,?)')
      .run(e.operation,e.stage,status,JSON.stringify(e),threshold,new Date().toISOString());
  } else if (row.status!==status || row.threshold_json!==threshold) {
    d.prepare('UPDATE cost_stages SET status=?,threshold_json=? WHERE operation=? AND stage=?').run(status,threshold,e.operation,e.stage);
  }
  if (config.thresholdUsd!==null && (!reuse || JSON.parse(row.threshold_json).thresholdUsd===null || pending && row.status!=='pending')) {
    emit(notice(e,config) + (pending ? `\nAPPROVAL run cost approve ${e.operation} ${e.stage}, then resume the original command` : ''));
  }
  if (pending) return false;
  if (start) d.prepare("UPDATE cost_stages SET status='started',started=COALESCE(started,?) WHERE operation=? AND stage=?")
    .run(new Date().toISOString(), e.operation, e.stage);
  return true;
}
function assessmentDensity(eligible, sig) {
  const samples = [], seen = new Set();
  for (const h of eligible) {
    if (h.signature === sig) {
      if (h.operation != null) seen.add(JSON.stringify([h.repo ?? null, h.operation]));
      if (h.production_loc > 0 && Number.isFinite(h.units) && h.units >= 0) {
        samples.push({ units: h.units, loc: h.production_loc });
      }
    }
  }
  for (const h of eligible) {
    if (!h.payload_json) continue;
    let payload;
    try { payload = JSON.parse(h.payload_json); } catch { continue; }
    if (!Array.isArray(payload?.candidates)) continue;
    for (const cand of payload.candidates) {
      if (cand?.stage !== 'assessment' || cand.units !== 0 || !(cand.productionLoc > 0)) continue;
      if (signature(cand) !== sig) continue;
      const key = cand.operation != null ? JSON.stringify([h.repo ?? null, cand.operation]) : null;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      samples.push({ units: 0, loc: cand.productionLoc });
    }
  }
  return samples.length
    ? samples.reduce((n, x) => n + x.units, 0) / samples.reduce((n, x) => n + x.loc, 0)
    : EMPIRICAL.assessmentCandidatesPerLoc;
}
function replay(observations, price, limit = DEFAULT_THRESHOLD, options = {}) {
  const earlier = [], result = { stages: 0, approvals: 0, missedExpensive: 0, promptsBelowThreshold: 0, calibrationStages:0, skippedMissing:0, rows: [] };
  for (const o of observations.slice().sort((a,b) => (a.started || a.ended).localeCompare(b.started || b.ended))) {
    if (o.sample_only) { earlier.push(o); continue; }
    if (options.startAfter && (o.started || o.ended) <= options.startAfter) { earlier.push(o); result.calibrationStages++; continue; }
    if (o.missing > 0 || !Number.isFinite(o.usd)) { result.skippedMissing++; earlier.push(o); continue; }
    const eligible=earlier.filter((h) => h.ended <= (o.started || o.ended));
    const local=eligible.filter((h) => h.repo === o.repo), shared=eligible.filter((h) => h.repo !== o.repo);
    const s = JSON.parse(o.signature);
    let units=o.units;
    if (s.stage === 'assessment' && o.production_loc != null) {
      const density=assessmentDensity(local, o.signature);
      units=Math.max(o.units > 0 ? 1 : 0,o.production_loc*density);
    }
    const payload=o.payload_json ? JSON.parse(o.payload_json) : null;
    if (s.stage==='alternatives' && payload?.admissionUnits!=null) units=payload.admissionUnits;
    const component=(c) => {
      let count=c.units;
      if (c.scopeLoc !== undefined) {
        count=c.scopeLoc*(c.passes ?? 1);
        if (c.stage === 'assessment') {
          const rate=assessmentDensity(local, signature(c));
          count=c.scopeLoc*rate;
        }
      }
      return estimate({...c,units:count},local,shared,price).usd;
    };
    const e = payload?.candidates ? { usd:payload.candidates.reduce((n,c) => n+component(c),0) }
      : estimate({ ...s, operation:o.operation, units },local,shared,price);
    const ask = e.usd > limit, expensive = o.usd > limit;
    result.stages++; result.approvals += +ask; result.missedExpensive += +(!ask && expensive); result.promptsBelowThreshold += +(ask && !expensive);
    result.rows.push({ operation: o.operation, stage: o.stage, forecast: e.usd, actual: o.usd, approval: ask }); earlier.push(o);
  }
  return result;
}
module.exports = { verificationProtocol, EMPIRICAL, DEFAULT_THRESHOLD, threshold, userFile, readUser, writeUser, effective, migrate, signature, sameWorkload, estimate, summarizeAttempts, admit, notice, ApprovalRequired, replay };
