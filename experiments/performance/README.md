# Performance discovery comparison

This experiment compares **entry-points**, **cost-centers**, and **bidirectional** discovery. Each
uses a separate versioned profile. Reviewer, combined independent assessment, model, runner settings,
40KB chunk size and pinned source commit stay the same. The experiment changes discovery procedures;
it does not compare alternative implementations of target optimizations.

The work is in progress. [Results](results.md) include four completed cycles with independent assessments and consistent
edge/root audits; the fifth and final Rust cycle is running. ScyllaDB discovery has not started. Do not interpret this
checkpoint as a final winner.

## Testing strategy

1. Run all selected production files through the existing ownership and whole-file review machinery.
   Confirm every candidate and evaluate alternatives in one independent combined worker run.
2. Validate discovery syntax, ranges and literal edge quotes before review. Independently audit
   actual dispatch, root operations and every edge. Preserve unresolved branches, counting supported
   reachable core functions separately from complete paths.
3. Reconcile duplicate bottlenecks from source evidence after assessment. Preserve original finding
   IDs, scan observations and alternatives. Do not seed discovery with those findings.
4. Review the preceding cycle's coverage, findings and failure modes; freeze a new procedure for
   each strategy before rerunning. Use up to five cycles, stopping earlier only under the saturation
   rule in [protocol.json](protocol.json).
5. Select each strategy's strongest **single** revision. Freeze that procedure before transferring
   to the separately pinned `scylladb/scylladb` checkout. Report cumulative unions separately.

The quality ordering is confirmed potential impact, distinct confirmations, false positives,
source-validated coverage and alternative quality, with cost used last. Coverage refers to the
validated union of observed results, never absolute recall. One stochastic trial per revision
cannot establish statistical superiority or isolate prompt effects from model variance.

The scanner regression suite exercises current-commit selection, preserved older scans, invalid and
empty discovery, ownership, recovery, compatible sharing, strategy invalidation, historical
assessment states, provisional suggestions, unknown/symbolic benefits, default bug separation and
incomplete reports. Fake execution covers all seven runners and the Workflow path. The full suite passes both end-to-end suites, 134 regressions and 79 Node tests, including
all 52 performance tests.

## Evidence and reproduction

- [protocol.json](protocol.json): commits, fixed settings, cycle admission and holdout protocol.
- [revision-2.json](revision-2.json), [revision-3.json](revision-3.json) and
  [revision-4.json](revision-4.json) and [revision-5.json](revision-5.json): procedures, rationale and final-cycle repeat/correction decisions.
- [rust-identities.json](rust-identities.json): post-assessment identity reconciliation.
- [assessment-review.json](assessment-review.json): substantive disagreements and interpretation limits.
- [rust-baseline-legacy-audits.json](rust-baseline-legacy-audits.json): retained old whole-path
  dispositions, excluded from the new edge/root coverage scores.

For each completed cycle, save its report, then export its discovery, assessments and audit history
with the read-only exporter:

```sh
BUGSCAN_HOME=/path/to/store bug-scan -C /path/to/target perf benchmark report 1 --json > report.json
node experiments/performance/export-results.js /path/to/store report.json results.json.gz
```

From cycle four, discovery runs concurrently across strategies (at most three calls), followed by
sequential review/assessment pools and concurrent path audits (at most three calls). The phase width
is capped by the smallest trial concurrency budget. The first two cycles used sequential strategy execution. Cycle three kept sequential main
trials, then used overlapping assessment recovery and two path audits after the scheduling fix. This scheduling change affects wall time and cache conditions; it does not change discovery
prompts, the per-trial review budget or validation. Advanced orchestration can use
`run <scan> --discovery-only` to persist a plan while leaving review pending.

Recorded costs include failed replies, corrections and recovery. Timing uses the union of completed
agent intervals within each trial, excluding pauses; wall intervals remain available separately.
The initial cycle includes pipeline repair and must not be used to attribute every later cost
reduction to discovery improvement.

No target source changes, optimization implementations or profiling workloads are part of this
experiment. Source confirmation, assessed alternatives, and measured benefit remain separate.
