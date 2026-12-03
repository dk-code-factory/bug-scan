#!/usr/bin/env node
'use strict';

// Export only the selected benchmark's performance evidence, never unrelated bug-store contents.
// The input report is produced by `perf benchmark report ID --json` for the same store.
const fs = require('node:fs');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const [store, reportFile, destination] = process.argv.slice(2);
if (!store || !reportFile || !destination) throw new Error('usage: export-results.js STORE REPORT.json DESTINATION.json');
const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
const db = new DatabaseSync(path.join(store, 'codescan.db'), { readOnly: true });
try {
  db.exec('BEGIN');
  const benchmark = db.prepare('SELECT * FROM perf_benchmarks WHERE id=?').get(report.benchmark);
  if (!benchmark || benchmark.commit_sha !== report.commit) throw new Error('report does not match the selected store');
  const trials = report.trials.map((trial) => {
    const membership = db.prepare('SELECT scan_id FROM perf_trials WHERE benchmark_id=? AND strategy=? AND round=?')
      .get(report.benchmark, trial.strategy, trial.round);
    if (membership?.scan_id !== trial.scan) throw new Error('report trial does not match the selected store');
    const scan = db.prepare('SELECT plan_json FROM scans WHERE id=?').get(trial.scan);
    const findings = db.prepare(`SELECT d.finding_id,d.state,d.confirmation,d.error,d.candidate_json,d.provisional_json,d.assessment_json,
      f.path,x.line,x.end_line,x.title FROM perf_details d JOIN findings f ON f.id=d.finding_id
      JOIN seen x ON x.finding_id=d.finding_id AND x.scan_id=d.scan_id WHERE d.scan_id=? ORDER BY d.finding_id`).all(trial.scan)
      .map(({ candidate_json, provisional_json, assessment_json, ...finding }) => ({ ...finding,
        candidate: candidate_json ? JSON.parse(candidate_json) : null,
        provisional: JSON.parse(provisional_json), assessment: assessment_json ? JSON.parse(assessment_json) : null }));
    return { scan: trial.scan, discovery: scan.plan_json ? JSON.parse(scan.plan_json) : null, findings,
      execution_intervals: db.prepare('SELECT kind,started,ended FROM agent_runs WHERE scan_id=? ORDER BY started').all(trial.scan),
      audits: db.prepare('SELECT protocol_version,plan_hash,response_json,created FROM perf_audit_history WHERE scan_id=? ORDER BY id')
        .all(trial.scan).map(({ response_json, ...audit }) => ({ ...audit, response: JSON.parse(response_json) })) };
  });
  db.exec('COMMIT');
  fs.mkdirSync(path.dirname(path.resolve(destination)), { recursive: true });
  const output = JSON.stringify({ exported_at: new Date().toISOString(),
    scope: 'Static source analysis only. Confirmed does not mean measured speedup or runtime-tested optimization.',
    report, evidence: trials }, null, 2) + '\n';
  fs.writeFileSync(destination, destination.endsWith('.gz') ? gzipSync(output, { level: 9 }) : output);
} finally { db.close(); }
