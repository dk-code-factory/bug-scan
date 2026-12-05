#!/usr/bin/env node
'use strict';
// Revalidate stored results without changing the store or executing target code.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { validateAssessment } = require('../../bin/lib/performance');

const [store, scanRef, repository, destination] = process.argv.slice(2);
if (!destination || !/^\d+$/.test(scanRef || '')) {
  throw new Error('usage: validate-assessments.js STORE SCAN TARGET_REPOSITORY DEST.json');
}
const scanId = Number(scanRef);
const db = new DatabaseSync(path.join(store, 'codescan.db'), { readOnly: true });
let scan, rows, pending, assessmentVersion;
try {
  db.exec('BEGIN');
  scan = db.prepare('SELECT commit_sha,status,workflow_task FROM scans WHERE id=?').get(scanId);
  if (!scan) throw new Error('scan not found');
  const profile = db.prepare('SELECT p.spec_json FROM review_profiles p JOIN scans s ON s.profile_id=p.id WHERE s.id=?').get(scanId);
  assessmentVersion = profile ? JSON.parse(profile.spec_json).performance?.assessmentVersion : undefined;
  rows = db.prepare(`SELECT finding_id,confirmation,assessment_json FROM perf_details
    WHERE scan_id=? AND state='done' ORDER BY finding_id`).all(scanId);
  pending = db.prepare("SELECT COUNT(*) n FROM perf_details WHERE scan_id=? AND state!='done'").get(scanId).n;
  db.exec('COMMIT');
} finally { db.close(); }

const cache = new Map();
function read(file) {
  if (!cache.has(file)) {
    const result = spawnSync('git', ['show', `${scan.commit_sha}:${file}`], {
      cwd: repository, encoding: 'utf8', maxBuffer: 40 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error(`pinned source unavailable: ${file}`);
    const lines = result.stdout.split('\n');
    if (lines.at(-1) === '') lines.pop();
    cache.set(file, lines);
  }
  return cache.get(file);
}
const result = {
  recorded_at: new Date().toISOString(), scan: scanId, commit: scan.commit_sha,
  execution_complete: scan.status === 'done' && !scan.workflow_task && pending === 0,
  pending, assessments: rows.length, confirmed: 0, rejected: 0,
  alternatives: 0, preferred: 0, measurement_next: 0, statuses: {}, benefit_evidence: {},
  unresolved_questions: 0, source_files: 0, validation_errors: [],
  measured_cases: [], assessed_with_questions: [],
  basis: 'Native schema/state validation and literal evidence checks against pinned Git blobs; no independent semantic proof, target execution, or measured-speedup verification.',
};
for (const row of rows) {
  let assessment;
  try {
    assessment = JSON.parse(row.assessment_json);
    validateAssessment(assessment, read, assessmentVersion);
    if (assessment.confirmation !== row.confirmation) throw new Error('stored confirmation differs from assessment');
  } catch (error) {
    result.validation_errors.push({ finding: row.finding_id, error: error.message });
    continue;
  }
  result[assessment.confirmation]++;
  if (assessment.preferred != null) result.preferred++;
  else if (assessment.confirmation === 'confirmed') result.measurement_next++;
  for (const alternative of assessment.alternatives) {
    result.alternatives++;
    result.statuses[alternative.status] = (result.statuses[alternative.status] || 0) + 1;
    const evidence = alternative.benefit.evidence;
    result.benefit_evidence[evidence] = (result.benefit_evidence[evidence] || 0) + 1;
    result.unresolved_questions += alternative.questions.length;
    if (alternative.status === 'assessed' && alternative.questions.length) {
      result.assessed_with_questions.push({ finding: row.finding_id, alternative: alternative.id });
    }
    if (evidence === 'measured') {
      result.measured_cases.push({ finding: row.finding_id, alternative: alternative.id, artifact: alternative.benefit.artifact });
    }
  }
}
result.source_files = cache.size;
result.validation_ok = result.validation_errors.length === 0;
fs.writeFileSync(destination, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
if (result.validation_errors.length) process.exitCode = 1;
