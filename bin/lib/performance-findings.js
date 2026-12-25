'use strict';
const {retentionIssue} = require('./performance-scoring');

// Presentation derives actions from the assessed proposal or investigation request. It never
// promotes provisional suggestions or backfills missing historical analysis.
const inline = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const location = (r) => `${r.path}:${r.line || '?'}${r.end_line && r.end_line !== r.line ? `–${r.end_line}` : ''}`;
const locRange = (r) => r ? `${r.min}–${r.max} production LOC` : 'production LOC unknown';
// Older review payloads could carry decisions reserved for the alternatives stage.
function stageAssessment(review, alternatives) {
  const {retained_current, measurement, ...verdict} = review;
  return {...verdict, ...alternatives};
}
function recommendation(p) {
  const a = p?.assessment;
  if (!a || !['done','reviewed'].includes(p?.state)) return { status: 'pending', action: 'await independent assessment; suggestions remain provisional', alternative_id: null };
  if (p.confirmation === 'rejected') return { status: 'rejected', action: 'no fix recommended: finding rejected', alternative_id: null };
  if (p.confirmation === 'inconclusive') return {status:'investigate',action:a.rationale,alternative_id:null};
  if (a.retained_current != null) {
    const issue = retentionIssue(a.retained_current);
    if (issue) return {status:'investigate',action:`Check the saved assessment: ${issue}`,alternative_id:null};
    const {decision, reason} = a.retained_current;
    const plan = decision !== 'unresolved' ? '' : typeof a.measurement === 'string' && a.measurement.trim()
      ? ' ' + a.measurement : ' Investigation plan missing from saved assessment.';
    return { status: decision === 'lost' ? 'retained' : 'investigate',
      action: `Retain current (${decision}): ${reason}${plan}`, alternative_id: null };
  }
  const alt = p.alternatives.find((x) => x.id === a.preferred && x.status === 'assessed' && !x.questions.length);
  if (p.confirmation === 'confirmed' && alt) return { status: 'assessed', action: alt.change, alternative_id: alt.id };
  return { status: 'investigate', action: a.measurement || 'further source investigation required', alternative_id: null };
}
function stageFailure(r) {
  const review = r.stages?.review;
  if (review?.status === 'failed' && !review.result) return { stage: 'review', error: review.error || null };
  const alt = r.stages?.alternatives;
  if (review?.status === 'completed' && review.result?.confirmation === 'confirmed' && alt?.status === 'failed' && !alt.result) {
    return { stage: 'alternatives', error: alt.error || null };
  }
  return null;
}
function status(r) {
  const failure = stageFailure(r);
  if (failure?.stage === 'review') return 'Review failed; confirmation pending';
  if (r.recommendation.status === 'pending') return r.performance?.state === 'failed' ? 'Assessment failed; confirmation pending' : 'Assessment pending';
  if (r.confirmation === 'rejected') return 'Rejected';
  if (r.confirmation === 'inconclusive') return 'Inconclusive; further investigation needed';
  if (r.recommendation.status === 'retained') return 'Source-confirmed; current implementation retained';
  if (r.recommendation.status === 'assessed') return 'Source-confirmed; proposal assessed (not runtime-tested)';
  if (failure?.stage === 'alternatives' || (r.performance?.state === 'reviewed' && r.performance?.error)) return 'Source-confirmed; alternatives assessment failed';
  return 'Source-confirmed; further investigation needed';
}
function action(r) {
  return `${r.recommendation.status === 'assessed' ? 'Recommended proposal' : 'Next action'}: ${inline(r.recommendation.action)} · ${locRange(r.estimated_loc)}`;
}
function describe(r) {
  return r.confirmation === 'rejected' ? `Rejection: ${inline(r.performance?.assessment?.rationale)}`
    : inline(r.impact_description) || 'Impact description unavailable for this assessment';
}
function csv(rows) {
  const cols = ['score','baseline_score','score_status','scoring_type','area_ids','areas','components','trigger','hot_path_relationship','production_loc','scoring','performance','id', 'title', 'path', 'line', 'end_line', 'scan_id', 'commit_sha', 'triage', 'confirmation', 'impact_description', 'recommendation_status', 'proposal_id', 'proposed_change', 'next_action', 'loc_min', 'loc_max', 'benefit_evidence', 'source_evidence', 'alternatives', 'stale'];
  const quote = (v) => v == null ? '' : `"${String(v).replace(/"/g, '""')}"`;
  return [cols.join(','), ...rows.map((r) => {
    const flat = { ...r, recommendation_status: r.recommendation.status, proposal_id: r.recommendation.alternative_id,
      proposed_change: r.recommendation.status === 'assessed' ? r.recommendation.action : null,
      loc_min: r.estimated_loc?.min, loc_max: r.estimated_loc?.max, benefit_evidence: r.benefit.evidence,
      source_evidence: JSON.stringify(r.performance?.assessment?.evidence || []), alternatives: JSON.stringify(r.performance?.alternatives || []) };
    return cols.map((c) => quote(flat[c] !== null && typeof flat[c] === 'object' ? JSON.stringify(flat[c]) : flat[c])).join(',');
  })].join('\n');
}
function list(rows, format) {
  if (format === 'json') return JSON.stringify(rows,null,2);
  if (format === 'csv') return csv(rows);
  const escape=(v)=>inline(v).replace(/\|/g,'\\|');
  if (format === 'md') return [`| ${columns.join(' | ')} |`,`| ${columns.map(()=> '---').join(' | ')} |`,...rows.map((r)=>`| ${cells(r).map(escape).join(' | ')} |`)].join('\n');
  return [columns.join(' | '),...rows.map((r)=>cells(r).join(' | '))].join('\n');
}
function observation(r, label) {
  const p = r.performance, a = p.assessment;
  const failure = stageFailure(r);
  const altFailed = failure?.stage === 'alternatives' || (!failure && p.state === 'reviewed' && Boolean(p.error));
  const lines = [`${label}: scan ${r.scan_id}, commit ${r.commit_sha}`, `Location: ${location(r)}`, describe(r), status(r)];
  if (r.trigger) lines.push(`Area: ${r.areas.map((a)=>a.name).join('; ')}; scoring type: ${r.scoring_type}`, `Trigger: ${r.trigger}; ${r.hot_path_relationship}`);
  lines.push(`Existing code baseline: 0; best evaluated fix score: ${r.score ?? 'unavailable'} (${r.score_status})`);
  if (r.scoring) lines.push(`Scoring inputs, assumptions and breakdown: ${JSON.stringify(r.scoring)}`);
  if (a?.current) lines.push(`Current implementation: ${JSON.stringify(a.current)}`);
  if (a) {
    if (r.confirmation !== 'rejected') lines.push(`Evidence: ${a.rationale}`);
    for (const e of a.evidence) lines.push(`  ${location(e)}: ${e.quote}`);
    if (r.confirmation === 'confirmed') {
      if (!altFailed) lines.push(action(r));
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
  if (failure) lines.push(`${failure.stage === 'review' ? 'Review' : 'Alternatives'} failure: ${failure.error || 'stage failed'}`);
  else if (p.error) lines.push(`${p.state === 'reviewed' ? 'Alternatives' : 'Assessment'} failure: ${p.error}`);
  if (!a && p.provisional.length) lines.push(`Provisional suggestions (unassessed): ${p.provisional.map(inline).join('; ')}`);
  return lines.join('\n');
}
module.exports = { stageAssessment, recommendation, list, observation, select };

// Both public command families use these projection filters, ordering and table columns.
function select(rows, f = {}) {
  const values=(v)=>v == null ? [] : [].concat(v).flatMap((x)=>String(x).split(',')).map((x)=>x.trim());
  const types=values(f['scoring-type']);
  if (types.some((t)=>!['Hot','Warm','Cold'].includes(t))) throw Error('scoring-type must be Hot|Warm|Cold');
  if (f['group-by'] && f['group-by']!=='component') throw Error('group-by must be component');
  const sorts=values(f.sort), scoreSort=!sorts.length || sorts.length===1 && /^score(?::(?:asc|desc))?$/.test(sorts[0]);
  if (sorts.some((s)=>s.startsWith('score')) && !scoreSort) throw Error('sort must be score:asc|desc');
  let data=rows.filter((r)=>(!types.length || types.includes(r.scoring_type))
    && (!f.area || values(f.area).some((a)=>r.area_ids?.includes(a)))
    && (!f.component || values(f.component).some((c)=>r.components?.includes(c))));
  if (scoreSort) data.sort((x,z)=>x.score==null ? z.score==null ? x.id-z.id : 1 : z.score==null ? -1
    : (x.score-z.score)*(sorts[0]==='score:asc'?1:-1) || x.id-z.id);
  if (f['group-by']==='component') data.sort((x,z)=>(x.components?.join(', ') || 'unavailable').localeCompare(z.components?.join(', ') || 'unavailable'));
  return data;
}
function locCell(r) {
  const loc = r.production_loc;
  if (!loc) return 'unavailable';
  const currentBasis = r.performance?.assessment?.current?.basis || null;
  const fixBasis = loc.basis || null;
  if (currentBasis && fixBasis && currentBasis !== fixBasis) {
    return `${loc.current ?? '?'} (${currentBasis})→${loc.proposed ?? '?'} (${fixBasis})`;
  }
  const basis = fixBasis || currentBasis;
  return basis ? `${loc.current ?? '?'}→${loc.proposed ?? '?'} (${basis})` : `${loc.current ?? '?'}→${loc.proposed ?? '?'}`;
}
const columns=['Score','Score state','Finding','Hot-path type','Area','Trigger relative to hot path','Total production LOC current→fix','Changed LOC'];
function cells(r) {
  const loc=r.production_loc;
  const evaluated=r.scoring?.alternatives.find((a)=>a.alternative_id===r.scoring.selected_fix);
  const retained=r.scoring?.retained_current;
  const decision=retained && !retentionIssue(retained) ? `; retain current 0 (${retained.decision}: ${inline(retained.reason)})` : '';
  return [(r.score==null ? `unavailable (${r.score_status || 'unavailable'})` : `${r.score.toFixed(2)}${evaluated?.estimated?' (estimated)':''}; current 0`)+decision,
    r.score_status || 'unavailable',`#${r.id} ${inline(r.title)} [${r.confirmation || 'pending'}; ${r.recommendation?.status || 'pending'}; ${location(r)}]${r.impact_description ? ' '+inline(r.impact_description) : ''}`,r.scoring_type || 'unavailable',
    r.areas?.map((a)=>`${a.component}: ${a.name}`).join('; ') || 'unavailable',
    r.trigger ? `${r.trigger}; ${r.hot_path_relationship}` : 'unavailable',
    locCell(r),loc?.changed ?? 'unavailable'];
}
