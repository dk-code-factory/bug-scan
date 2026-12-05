# Performance discovery comparison

The implementation and experiments are finalized. The [completed whole-file coverage trial](coverage.md)
records the latest execution, historical rediscovery, costs and limits. [Token research](token-results.md)
is closed without adopting an optimization. Final scanner checks are in [finalization.json](finalization.json).

This experiment compares **entry-points**, **cost-centers**, and **bidirectional** discovery. Each
uses a separate versioned profile. Reviewer, combined independent assessment, model, runner settings,
40KB chunk size and pinned source commit stay the same. The experiment changes discovery procedures;
it does not compare alternative implementations of target optimizations.

[Results](results.md) include all five completed Rust cycles, independent combined assessments,
edge/root audits, repeatability checks, price, active and elapsed time. The exact strongest procedures
were frozen before the now-completed ScyllaDB holdout: entry points leads Rust yield, while cost
centers leads ScyllaDB narrowly. No universal winner or measured speedup is established.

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

New ordinary profiles use the exact evaluated procedure snapshots; existing explicit profiles and
their repeats retain their original snapshots. The packaged resource is included in `npm pack`.
Explicit benchmark revision recipes replace the advanced procedure instead of stacking on a
promoted default.

The scanner regression suite exercises current-commit selection, preserved older scans, invalid and
empty discovery, ownership, recovery, compatible sharing, strategy invalidation, historical
assessment states, provisional suggestions, unknown/symbolic benefits, default bug separation and
incomplete reports. Fake execution covers all seven runners and the Workflow path. At original completion, the full suite passed both end-to-end suites, 134 regressions and 83 Node
tests, including 56 performance tests. The [ensemble follow-up](ensemble.md) extends this to
95 Node tests including 68 performance cases. Its completed fresh source-only trial confirms 110
families (77 old + 33 new); retaining all historical confirmations produces a 128-family observed
union. The fresh run misses 18 earlier families; see its explicit recovery/retention distinction.

## Evidence and reproduction

- [protocol.json](protocol.json): commits, fixed settings, cycle admission and holdout protocol.
- [revision-2.json](revision-2.json), [revision-3.json](revision-3.json) and
  [revision-4.json](revision-4.json) and [revision-5.json](revision-5.json): procedures, rationale and final-cycle repeat/correction decisions.
- [best-rust-procedures.json](best-rust-procedures.json): immutable transfer recipe with source hashes and trial limitations.
- [rust-cycle-5.json.gz](rust-cycle-5.json.gz): final evidence for all fifteen Rust trials, including reconciled identities.
- [scylladb-holdout.json.gz](scylladb-holdout.json.gz): complete frozen holdout evidence.
- [scylladb-identities.json](scylladb-identities.json) and [scylladb-assessment-review.json](scylladb-assessment-review.json): holdout reconciliation and correctness limits.
- [completion-audit.md](completion-audit.md) and [verification.json](verification.json): requirement and final verification evidence.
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
prompts, the per-trial review budget or validation. The ScyllaDB holdout shares one aggregate
review/assessment budget across trials, retaining per-trial limits; all work settles before auditing.
This uses capacity that sequential pools left idle, and is another timing-comparability limit. Advanced orchestration can use
`run <scan> --discovery-only` to persist a plan while leaving review pending.

Recorded costs include failed replies, corrections and recovery. Timing uses the union of completed
agent intervals within each trial, excluding pauses; wall intervals remain available separately.
The initial cycle includes pipeline repair and must not be used to attribute every later cost
reduction to discovery improvement.

No target source changes, optimization implementations or profiling workloads are part of this
experiment. Source confirmation, assessed alternatives, and measured benefit remain separate.
