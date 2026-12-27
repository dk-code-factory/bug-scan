'use strict';

const {DEFAULT_STAGE_FAILURES} = require('./failure-limits');
const RATE_LIMIT = /rate[ _-]?limit|too many requests|HTTP 429/i;

// Only fixed signals and lengths may leave the runner. Streams can contain
// private source, credentials or arbitrary model output.
function streamSummary(text = '') {
  const signals = [];
  if (RATE_LIMIT.test(text)) signals.push('rate_limit');
  if (/submit_result/i.test(text)) signals.push('submit_result');
  if (/permission denied/i.test(text)) signals.push('permission_denied');
  return { bytes:Buffer.byteLength(text), signals };
}

function diagnostics(r, ctx, started) {
  return {
    runner:ctx.runner, model:ctx.model, durationMs:r.ms ?? Date.now()-Date.parse(started),
    mcp:r.submissionProbe || {status:'unknown'},
    stdout:r.streams?.stdout ? {bytes:r.streams.stdout.bytes, signals:[...r.streams.stdout.signals]} : streamSummary(r.text),
    stderr:r.streams?.stderr ? {bytes:r.streams.stderr.bytes, signals:[...r.streams.stderr.signals]} : streamSummary(r.stderrTail),
  };
}

function retryDelay(result, attempt) {
  if (attempt >= 3 || !result.submission) return null;
  const missing = result.submission.tasks.filter(t => !t.accepted);
  // Validation retries belong to the original session. Never reset that
  // allowance or resubmit a rejected payload in a new worker.
  if (!missing.length || missing.some(t => t.attempts || t.error)) return null;
  if (result.submissionProbe?.status === 'failed') return 0;
  if (RATE_LIMIT.test(result.error) || RATE_LIMIT.test(result.stderrTail) || result.streams?.stderr?.signals?.includes('rate_limit')) return 1000 * 2 ** (attempt-1);
  return result.processOk ? 0 : null;
}

// Shared by all lanes of one invocation. A manual resume starts a new window.
function failureWindow(limit = DEFAULT_STAGE_FAILURES) {
  const recent = [];
  let tripped = false;
  return {
    record(ok) {
      if (limit === null) return;
      recent.push(ok);
      if (recent.length > 10) recent.shift();
      if (recent.length === 10 && recent.filter(value => !value).length > limit) tripped = true;
    },
    get tripped() { return tripped; },
  };
}

module.exports = { diagnostics, retryDelay, failureWindow };
