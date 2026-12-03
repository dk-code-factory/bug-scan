#!/usr/bin/env node
'use strict';
// Read-only comparison against a frozen observed baseline. No baseline findings enter worker prompts.
const fs = require('node:fs');
const path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const RN = require('../../bin/lib/runners');
const [store, baselineFile, scanRef, destination] = process.argv.slice(2);
if (!destination || !/^\d+$/.test(scanRef || '')) throw new Error('usage: evaluate-ensemble.js STORE BASELINE.json.gz SCAN DEST.json[.gz]');
const baseline = JSON.parse(baselineFile.endsWith('.gz') ? gunzipSync(fs.readFileSync(baselineFile)) : fs.readFileSync(baselineFile, 'utf8'));
const db = new DatabaseSync(path.join(store, 'codescan.db'), { readOnly: true });
const scanId = Number(scanRef);
function unionSeconds(intervals) {
  const spans = intervals.filter((x) => x.started && x.ended).map((x) => [Date.parse(x.started), Date.parse(x.ended)]).sort((a,b) => a[0]-b[0]);
  let total=0, start=null, end=null;
  for (const [a,b] of spans) {
    if (start !== null && a > end) { total += end-start; start=a; end=b; }
    else { start ??= a; end=Math.max(end ?? b,b); }
  }
  return (total + (start === null ? 0 : end-start))/1000;
}
try {
  db.exec('BEGIN');
  const scan = db.prepare('SELECT * FROM scans WHERE id=?').get(scanId);
  if (!scan || scan.commit_sha !== baseline.report.commit) throw new Error('ensemble and baseline must use the same pinned commit');
  const profile = JSON.parse(db.prepare('SELECT spec_json FROM review_profiles WHERE id=?').get(scan.profile_id).spec_json);
  if (profile.performance?.strategy !== 'ensemble') throw new Error('selected scan is not an ensemble');
  const mapping = new Map(db.prepare('SELECT g.finding_id,p.finding_id primary_id FROM dupe_groups g JOIN dupe_groups p ON p.group_id=g.group_id AND p.is_primary=1').all().map((r) => [r.finding_id,r.primary_id]));
  const canonical = (id) => mapping.get(id) ?? id;
  const findings = db.prepare(`SELECT d.finding_id,d.state,d.confirmation,d.error,d.candidate_json,d.provisional_json,d.assessment_json,
    f.path,x.line,x.end_line,x.title FROM perf_details d JOIN findings f ON f.id=d.finding_id
    JOIN seen x ON x.finding_id=d.finding_id AND x.scan_id=d.scan_id WHERE d.scan_id=? ORDER BY d.finding_id`).all(scanId)
    .map(({ candidate_json, provisional_json, assessment_json, ...r }) => ({ ...r, canonical: canonical(r.finding_id),
      candidate: candidate_json ? JSON.parse(candidate_json) : null, provisional: JSON.parse(provisional_json), assessment: assessment_json ? JSON.parse(assessment_json) : null }));
  const expected = new Set(baseline.report.trials.flatMap((t) => t.confirmed.map(canonical)));
  const confirmed = new Set(findings.filter((f) => f.state==='done' && f.confirmation==='confirmed').map((f) => f.canonical));
  const historicalScans = [...new Set(baseline.report.trials.map((t) => t.scan))];
  if (!historicalScans.length || historicalScans.some((id) => !Number.isInteger(id))) throw new Error('baseline scan ids must be integers');
  const retained = new Set(db.prepare(`SELECT d.finding_id FROM perf_details d JOIN scans s ON s.id=d.scan_id
    WHERE d.scan_id IN (${historicalScans.map(() => '?')}) AND s.commit_sha=? AND d.state='done' AND d.confirmation='confirmed'`)
    .all(...historicalScans,scan.commit_sha).map((r) => canonical(r.finding_id)).filter((id) => expected.has(id)));
  const intervals = db.prepare(`SELECT kind,unit,runner,model,started,ended,input_tokens,output_tokens,cache_read,cache_write,
    usd,usd_estimated,exit_code,ok,error FROM agent_runs WHERE scan_id=? ORDER BY id`).all(scanId);
  const complete = scan.status==='done' && !scan.workflow_task && findings.every((f) => f.state==='done');
  const usageComplete = complete && intervals.every((i) => i.usd !== null);
  const summary = {
    scan:scan.id,commit:scan.commit_sha,profile:scan.profile_name,profile_hash:scan.profile_hash,status:scan.status,complete,
    basis:'Previously observed source-confirmed union; no absolute recall or measured speedup claim. Fresh reviewers receive no baseline findings.',
    baseline_original_families:baseline.report.union.confirmed_findings,baseline_current_families:expected.size,
    historical_baseline_retained:retained.size,cumulative_confirmed:new Set([...retained,...confirmed]).size,
    cumulative_basis:'Retained historical confirmations plus fresh confirmations; historical findings are not counted as freshly rediscovered.',
    confirmed:confirmed.size,matched:[...expected].filter((id) => confirmed.has(id)),
    missed:complete ? [...expected].filter((id) => !confirmed.has(id)) : null,
    new_findings:[...confirmed].filter((id) => !expected.has(id)),pending:findings.filter((f) => f.state!=='done').length,
    rejected:findings.filter((f) => f.confirmation==='rejected').length,
    recorded_cost:intervals.reduce((n,i) => n+(i.usd ?? 0),0),usage_complete:usageComplete,
    active_seconds:unionSeconds(intervals),elapsed_seconds:intervals.length ? (Math.max(...intervals.map((i) => Date.parse(i.ended)))-Math.min(...intervals.map((i) => Date.parse(i.started))))/1000 : null,
    file_states:db.prepare('SELECT state,COUNT(*) count FROM files WHERE scan_id=? GROUP BY state').all(scanId),
    usage_by_phase:db.prepare(`SELECT kind,COUNT(*) calls,SUM(usd) cost,SUM(usd IS NULL) unknown,
      SUM(input_tokens) input_tokens,SUM(output_tokens) output_tokens,SUM(cache_read) cache_read,SUM(cache_write) cache_write,
      SUM(usd_estimated) estimated_price_calls FROM agent_runs WHERE scan_id=? GROUP BY kind`).all(scanId),
  };
  const plan = scan.plan_json ? JSON.parse(scan.plan_json) : null;
  const replies = [], reviewAttempts=[], base = path.join(store,'scans',String(scanId),'ensemble-reviews');
  if (fs.existsSync(base)) for (const chunk of fs.readdirSync(base)) {
    const dir=path.join(base,chunk); if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const r=JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));
      replies.push({ context:chunk,key:r.key,strategy:r.strategy,saved:r.saved,response:RN.extractJson(r.text),
        ...(r.coverage_units ? {coverage_units:r.coverage_units,coverage_checks:r.coverage_checks,validated_coverage:r.validated_coverage} : {}) });
    }
    const attempts=path.join(dir,'attempts');
    if (fs.existsSync(attempts)) for (const file of fs.readdirSync(attempts).filter((f) => f.endsWith('.json'))) {
      const r=JSON.parse(fs.readFileSync(path.join(attempts,file),'utf8')), record={context:chunk,artifact:file,key:r.key,strategy:r.strategy,saved:r.saved,
        validation_error:r.validation_error ?? null,...(r.coverage_units ? {coverage_units:r.coverage_units,coverage_checks:r.coverage_checks} : {})};
      try { record.response=RN.extractJson(r.text); } catch(e) { record.parse_error=e.message; record.text=r.text; }
      reviewAttempts.push(record);
    }
  }
  const assessments = [], assessmentBase = path.join(store,'scans',String(scanId),'assessments');
  if (fs.existsSync(assessmentBase)) for (const file of fs.readdirSync(assessmentBase).filter((f) => f.endsWith('.json'))) {
    const r=JSON.parse(fs.readFileSync(path.join(assessmentBase,file),'utf8'));
    const record={ artifact:file,context_key:r.context_key,finding:r.finding,saved:r.saved };
    try { record.response=RN.extractJson(r.text); }
    catch (e) { record.parse_error=e.message; record.text=r.text; }
    assessments.push(record);
  }
  db.exec('COMMIT');
  const relevant = new Set([...expected,...findings.map((f) => f.finding_id),...confirmed]);
  const identities=[...mapping].filter(([id,p]) => relevant.has(id) || relevant.has(p)).map(([finding_id,primary_id]) => ({finding_id,primary_id}));
  const output=JSON.stringify({ exported_at:new Date().toISOString(),summary,profile,discovery:plan,findings,identities,execution_intervals:intervals,independent_review_replies:replies,independent_review_attempts:reviewAttempts,independent_assessment_replies:assessments },null,2)+'\n';
  fs.writeFileSync(destination,destination.endsWith('.gz') ? gzipSync(output,{level:9}) : output);
  console.log(JSON.stringify(summary));
} finally { db.close(); }
