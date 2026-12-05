#!/usr/bin/env node
'use strict';

// Read-only usage inventory. Includes unsuccessful attempts and keeps cached input separate.
// Dollar values come from the scanner ledger; this script does not reprice calls or infer an invoice.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const [store, scanText, destination] = process.argv.slice(2);
if (!store || !/^\d+$/.test(scanText || '') || !destination) {
  throw new Error('usage: node token-consumption.js STORE SCAN OUTPUT.json');
}
const db = new DatabaseSync(path.join(store, 'codescan.db'), { readOnly: true });
db.exec('BEGIN');
const scan = db.prepare('SELECT id,commit_sha,profile_hash,status,workflow_task FROM scans WHERE id=?').get(Number(scanText));
if (!scan) throw new Error(`scan ${scanText} not found`);
const runs = db.prepare('SELECT * FROM agent_runs WHERE scan_id=? ORDER BY id').all(scan.id);
const states = db.prepare('SELECT state,confirmation,COUNT(*) count FROM perf_details WHERE scan_id=? GROUP BY state,confirmation').all(scan.id);
db.exec('COMMIT');
db.close();

const sum = (rows, field) => rows.reduce((n, r) => n + (r[field] ?? 0), 0);
const quantiles = (values) => {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const at = (q) => values[Math.floor((values.length - 1) * q)];
  return { min: values[0], p25: at(.25), median: at(.5), p75: at(.75), max: values.at(-1) };
};
const summarize = (rows) => {
  const fields = ['input_tokens', 'cache_read', 'cache_write', 'output_tokens', 'usd'];
  const totals = Object.fromEntries(fields.map((k) => [k, sum(rows, k)]));
  return {
    calls: rows.length,
    runner_successful: rows.filter((r) => r.ok === 1).length,
    runner_unsuccessful: rows.filter((r) => r.ok !== 1).length,
    ...totals,
    total_reported_tokens: fields.slice(0, 4).reduce((n, k) => n + totals[k], 0),
    calls_without_token_usage: rows.filter((r) => fields.slice(0, 4).every((k) => r[k] == null)).length,
    calls_with_zero_reported_tokens: rows.filter((r) => fields.slice(0, 4).some((k) => r[k] != null)
      && fields.slice(0, 4).every((k) => r[k] == null || r[k] === 0)).map((r) => r.id),
    calls_without_cost: rows.filter((r) => r.usd == null).length,
    calls_with_estimated_cost: rows.filter((r) => r.usd_estimated === 1).length,
    per_call: {
      ...Object.fromEntries(fields.map((k) => [k, quantiles(rows.map((r) => r[k]).filter((v) => v != null))])),
      elapsed_ms: quantiles(rows.filter((r) => r.started && r.ended).map((r) => Date.parse(r.ended) - Date.parse(r.started))),
    },
  };
};
const result = {
  recorded_at: new Date().toISOString(),
  scan,
  execution_complete: scan.status === 'done' && !scan.workflow_task && states.every((r) => r.state === 'done'),
  basis: 'Recorded agent runs only, including failed attempts. Runner success means response delivery, not assessment/schema acceptance. Input excludes separately reported cache reads/writes. Scanner dollar estimates are API-equivalent usage, not an invoice. Running calls and provider work without emitted usage remain unknown. Some runner adapters represent missing usage as zeros; all-zero calls are flagged and do not prove zero provider work. Concurrent call durations are not summed into wall-clock duration.',
  assessment_states: states,
  totals: summarize(runs),
  phases: Object.fromEntries([...new Set(runs.map((r) => r.kind))].map((kind) => [kind, summarize(runs.filter((r) => r.kind === kind))])),
};
fs.writeFileSync(destination, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ output: destination, complete: result.execution_complete, calls: runs.length, usd: result.totals.usd, tokens: result.totals.total_reported_tokens }));
