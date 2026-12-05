'use strict';

// Presentation derives actions from the assessed proposal or investigation request. It never
// promotes provisional suggestions or backfills missing historical analysis.
const inline = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const location = (r) => `${r.path}:${r.line || '?'}${r.end_line && r.end_line !== r.line ? `–${r.end_line}` : ''}`;
const locRange = (r) => r ? `${r.min}–${r.max} production LOC` : 'production LOC unknown';
function recommendation(p) {
  const a = p?.assessment;
  if (p?.state !== 'done' || !a) return { status: 'pending', action: 'await independent assessment; suggestions remain provisional', alternative_id: null };
  if (p.confirmation === 'rejected') return { status: 'rejected', action: 'no fix recommended: finding rejected', alternative_id: null };
  const alt = p.alternatives.find((x) => x.id === a.preferred && x.status === 'assessed' && !x.questions.length);
  if (p.confirmation === 'confirmed' && alt) return { status: 'assessed', action: alt.change, alternative_id: alt.id };
  return { status: 'investigate', action: a.measurement || 'further source investigation required', alternative_id: null };
}
function status(r) {
  if (r.recommendation.status === 'pending') return r.performance?.state === 'failed' ? 'Assessment failed; confirmation pending' : 'Assessment pending';
  if (r.confirmation === 'rejected') return 'Rejected';
  return r.recommendation.status === 'assessed' ? 'Source-confirmed; proposal assessed (not runtime-tested)' : 'Source-confirmed; further investigation needed';
}
function action(r) {
  return `${r.recommendation.status === 'assessed' ? 'Recommended proposal' : 'Next action'}: ${inline(r.recommendation.action)} · ${locRange(r.estimated_loc)}`;
}
function describe(r) {
  return r.confirmation === 'rejected' ? `Rejection: ${inline(r.performance?.assessment?.rationale)}`
    : inline(r.impact_description) || 'Impact description unavailable for this assessment';
}
function card(r) {
  return `#${r.id}  ${inline(r.title)}  (${location(r)}; scan ${r.scan_id}, commit ${r.commit_sha?.slice(0, 12) || 'unknown'})\n${describe(r)}\n${status(r)} · ${action(r)}${r.stale ? ' · Source changed since observation' : ''}`;
}
function csv(rows) {
  const cols = ['id', 'title', 'path', 'line', 'end_line', 'scan_id', 'commit_sha', 'triage', 'confirmation', 'impact_description', 'recommendation_status', 'proposal_id', 'proposed_change', 'next_action', 'loc_min', 'loc_max', 'benefit_evidence', 'source_evidence', 'alternatives', 'stale'];
  const quote = (v) => v == null ? '' : `"${String(v).replace(/"/g, '""')}"`;
  return [cols.join(','), ...rows.map((r) => {
    const flat = { ...r, recommendation_status: r.recommendation.status, proposal_id: r.recommendation.alternative_id,
      proposed_change: r.recommendation.status === 'assessed' ? r.recommendation.action : null,
      loc_min: r.estimated_loc?.min, loc_max: r.estimated_loc?.max, benefit_evidence: r.benefit.evidence,
      source_evidence: JSON.stringify(r.performance?.assessment?.evidence || []), alternatives: JSON.stringify(r.performance?.alternatives || []) };
    return cols.map((c) => quote(flat[c])).join(',');
  })].join('\n');
}
function list(rows, format) {
  if (format === 'json') return JSON.stringify(rows, null, 2);
  if (format === 'csv') return csv(rows);
  if (format === 'md') return rows.map((r) => `### #${r.id} ${inline(r.title)}\n\nTriage: ${r.triage}\n\n${observation(r, 'Assessment').replace(/\n/g, '\n\n')}`).join('\n\n');
  return rows.map(card).join('\n\n');
}
function observation(r, label) {
  const p = r.performance, a = p.assessment;
  const lines = [`${label}: scan ${r.scan_id}, commit ${r.commit_sha}`, `Location: ${location(r)}`, describe(r), status(r)];
  if (a) {
    if (r.confirmation !== 'rejected') lines.push(`Evidence: ${a.rationale}`);
    for (const e of a.evidence) lines.push(`  ${location(e)}: ${e.quote}`);
    if (r.confirmation === 'confirmed') {
      lines.push(action(r));
      if (a.preferred && a.selection_rationale) lines.push(`Selection rationale: ${a.selection_rationale}`);
    }
    for (const alt of p.alternatives) {
      const b = alt.benefit;
      lines.push(`\nProposal ${alt.id}${alt.id === r.recommendation.alternative_id ? ' (recommended)' : ''}: ${alt.change}`,
        `Assessment: ${alt.status} (source only); confidence ${alt.confidence}; ${locRange(alt.loc)}`);
      for (const [key, label] of [['correctness', 'Correctness constraints'], ['questions', 'Unresolved questions'], ['assumptions', 'Assumptions'], ['tradeoffs', 'Tradeoffs']]) {
        if (alt[key]?.length) lines.push(`${label}: ${alt[key].join('; ')}`);
      }
      lines.push(`Benefit evidence: ${b.evidence}; metric: ${b.metric}; scope: ${b.scope}; workload: ${b.workload}`,
        b.before != null ? `Supported estimate: ${b.before} → ${b.after} ${b.unit}` : 'Numerical benefit: unknown', `Support: ${b.support}`);
      if (b.artifact) lines.push(`Existing measurement artifact: ${location(b.artifact)}: ${b.artifact.quote}`);
    }
  }
  if (p.error) lines.push(`Assessment failure: ${p.error}`);
  if (!a && p.provisional.length) lines.push(`Provisional suggestions (unassessed): ${p.provisional.map(inline).join('; ')}`);
  return lines.join('\n');
}
module.exports = { recommendation, list, observation };
