'use strict';

const wordingInstructions = [
  'If final severity differs from the candidate or your first submission, rewrite both revised_title and revised_detail.',
  'Use a neutral single-line title naming the observed behavior and its scope. Omit severity labels and alarmist language.',
  'In revised_detail state the trigger, verified consequence and limiting safeguards. Qualify uncertain effects and remove disproven claims.',
  'Keep real risks explicit. Do not just change a severity label or repeat the original text.',
].join(' ');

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
const rank = severity => levels.indexOf(severity);
const checklist = severity => levels.slice(0, rank(severity)+1).flatMap(level => questions[level]);

function challenge(taskId, severity) {
  return {
    taskId, status:'reassessment_required', severity, checklist:checklist(severity),
    instructions:[
      'Investigate each question against the pinned source. Seek counterevidence.',
      'Resubmit the full result with reassessment: [{question,answer:"yes",explanation},{question,answer:"no"}].',
      'Copy every question exactly once. Explain each yes with concrete evidence.',
      'Use no for unknown or unverified conditions, including missing upstream source.',
      'Evaluate the specific claimed harm throughout.',
      'Each group of five questions supports Medium, then High, then Critical. A no rules out that level and higher.',
      'Reconsider verdict and severity. Do not omit answers when downgrading.',
      wordingInstructions,
      'Include severity_justification explaining the final severity using the trigger, impact and limiting factors.',
    ].join(' '),
  };
}

function assess(severity, answers) {
  const expected = new Set(checklist(severity));
  if (!Array.isArray(answers)) return {error:'reassessment must be an array'};
  const negative = new Set();
  for (const item of answers) {
    if (!expected.delete(item?.question)) return {error:'unknown or duplicate reassessment question'};
    if (item.answer === 'no') negative.add(item.question);
    else if (item.answer !== 'yes' || typeof item.explanation !== 'string' || !item.explanation.trim())
      return {error:'answer no or yes with a nonempty explanation for '+item.question};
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
