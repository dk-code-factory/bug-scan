'use strict';

const wordingInstructions = 'If final severity changes, rewrite revised_title (neutral single line, no severity prefix) and revised_detail (trigger, verified impact, limits; drop disproven claims) — both must differ from the original text.';

function validateWording(candidate, result, fail) {
  const changed = (candidate.severity && candidate.severity !== result.severity) ||
    (result.original_severity && result.original_severity !== result.severity);
  if (!changed && result.revised_title === undefined && result.revised_detail === undefined) return;
  const label = /^(?:\[(?:critical|high|medium|low)\]|(?:critical|high|medium|low)(?:\s*[:–—]|\s+-|-\s+))\s*/i;
  const normalize = text => String(text || '').trim().replace(label,'').replace(/\s+/g,' ').toLowerCase();
  for (const field of ['title','detail']) {
    const key = 'revised_'+field;
    const value = result[key];
    if (typeof value !== 'string' || !value.trim() || normalize(value) === normalize(candidate[field]))
      fail('invalid_result',key+' must be a new, nonempty text. '+wordingInstructions);
    result[key] = value.trim();
  }
  if (label.test(result.revised_title)) fail('invalid_result','omit the severity label from revised_title');
  if (/[\r\n]/.test(result.revised_title))
    fail('invalid_result','revised_title must be a single line');
}

const questions = {
  low: [],
  medium: [
    'Is there an actual production caller that can trigger this defect?',
    'Can the actual producer generate the triggering input or state under upstream contracts and storage constraints? For identifiers, verify the issuing system can allocate a valid affected ID. Receiving types, manual entry and downstream storage capacity alone are insufficient.',
    'Can the trigger pass existing validation and guards?',
    'Does the defect produce an observable incorrect result or operation failure?',
    'Does the impact extend beyond cosmetic behavior or diagnostic inaccuracies?',
  ],
  high: [
    'Can the defect occur during normal supported production operations?',
    'Does it cause significant customer, financial, security or operational harm?',
    'Can the impact survive existing retries, reconciliation, redundancy or recovery mechanisms?',
    'Can it occur without an exceptional combination of unlikely conditions?',
    'Is the claimed impact supported by the actual downstream implementation?',
  ],
  critical: [
    'Can the defect cause catastrophic or widespread consequences?',
    'Can it affect multiple customers, tenants or a critical shared service, or cause comparably severe isolated harm?',
    'Can it cause irreversible damage or require substantial manual recovery?',
    'Can it bypass existing containment mechanisms?',
    'Does it warrant immediate intervention ahead of normal release scheduling?',
  ],
};
const levels = Object.keys(questions);
const levelPrefix = { medium: 'M', high: 'H', critical: 'C' };
const rank = severity => levels.indexOf(severity);
const checklist = severity => levels.slice(0, rank(severity)+1).flatMap(level => questions[level]);
const checklistIds = severity => levels.slice(0, rank(severity)+1).flatMap(level =>
  questions[level].map((question, i) => ({ id: `${levelPrefix[level]}${i+1}`, question })));
const questionLookup = new Map();
for (const level of levels) {
  questions[level].forEach((q, i) => {
    const id = `${levelPrefix[level]}${i+1}`;
    questionLookup.set(id, q);
    questionLookup.set(id.toLowerCase(), q);
    questionLookup.set(q, q);
  });
}
function resolveQuestion(item) {
  if (!item || typeof item !== 'object') return null;
  for (const raw of [item.id, item.question]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (questionLookup.has(trimmed)) return questionLookup.get(trimmed);
    const idMatch = trimmed.match(/^([MHC][1-5])(?:\s*[:.)\-]\s*|\s+)/i);
    if (idMatch && questionLookup.has(idMatch[1].toUpperCase())) return questionLookup.get(idMatch[1].toUpperCase());
    if (questionLookup.has(trimmed.toLowerCase())) return questionLookup.get(trimmed.toLowerCase());
  }
  return null;
}

function challenge(taskId, severity) {
  return {
    taskId, status:'reassessment_required', severity, checklist:checklist(severity), checklist_ids:checklistIds(severity),
    instructions:[
      'Check each question against pinned source (seek counterevidence).',
      'Resubmit the full result with reassessment: [{"question":"M1","answer":"yes","explanation":"evidence"}] or {"question":"M1","answer":"no"} — use the short ID (from checklist_ids) or full question text for every item.',
      'Use no for unknown/unverified conditions. M1-M5 gate Medium, H1-H5 High, C1-C5 Critical; any no caps severity below that level.',
      'Include all answers even when downgrading.',
      wordingInstructions,
      'Include severity_justification.',
    ].join(' '),
  };
}

function assess(severity, answers) {
  const expected = new Set(checklist(severity));
  if (!Array.isArray(answers)) return {error:'reassessment must be an array'};
  const negative = new Set();
  for (const item of answers) {
    const canonical = resolveQuestion(item);
    if (!canonical || !expected.delete(canonical)) return {error:'unknown or duplicate reassessment question'};
    item.question = canonical;
    if (item.answer === 'no') negative.add(canonical);
    else if (item.answer !== 'yes' || typeof item.explanation !== 'string' || !item.explanation.trim())
      return {error:'answer no or yes with a nonempty explanation for '+canonical};
  }
  if (expected.size) return {error:'missing reassessment questions: '+[...expected].join(' ')};
  const failed = levels.find(level => questions[level].some(q => negative.has(q)));
  return {ceiling:failed ? levels[rank(failed)-1] : severity};
}

// Keep the pending challenge across CLI calls and worker restarts. Never trust a
// client-supplied original severity, even when the new submission is Low.
function check(db, taskId, result, fail) {
  const pending = db.prepare('SELECT original, requested FROM stage_triage_checks WHERE task_id=?').get(taskId);
  const severity = result.severity;
  if (!pending && severity !== 'low') {
    db.prepare('INSERT INTO stage_triage_checks(task_id,original,requested) VALUES(?,?,?)').run(taskId,severity,severity);
    return challenge(taskId,severity);
  }
  if (pending && rank(severity)>rank(pending.requested)) {
    db.prepare('UPDATE stage_triage_checks SET requested=? WHERE task_id=?').run(severity,taskId);
    return challenge(taskId,severity);
  }
  if (pending && result.reassessment === undefined) return challenge(taskId,pending.requested);
  if (typeof result.severity_justification !== 'string' || !result.severity_justification.trim())
    fail('invalid_result','every final severity requires a nonempty severity_justification explaining trigger and impact');
  if (!pending) {
    if (result.reassessment !== undefined) fail('invalid_result','unexpected reassessment');
    return;
  }
  const {error,ceiling} = assess(pending.requested,result.reassessment);
  if (error) fail('invalid_result',error);
  if (rank(severity)>rank(ceiling)) fail('invalid_result','reassessment supports at most '+ceiling+' severity');
  result.original_severity = pending.original;
}

module.exports = {rank, check, challenge, assess, wordingInstructions, validateWording};
