# Ensemble discovery and independent review

The three ScyllaDB trials produced 95 observed bottleneck families. Only four appeared in all
three methods. Entry and cost-center trials share six: cost adds 33 families absent from entry,
while entry adds 32 absent from cost. Bidirectional contributes 24 absent from both. Totals alone
therefore hide substantial complementary coverage.

The new `ensemble` strategy retains that diversity rather than selecting one winning prompt.

1. Freeze complete entry-point, cost-center and bidirectional procedure snapshots in one profile.
2. Run discoveries independently at the same pinned commit and scope, reusing a component only
   when its commit/scope/frozen instructions match. Validate every component before review.
3. Deduplicate exact source regions while preserving all qualified labels, hotness/confidence
   observations, selected flags and originating components. Retain every full call path and edge,
   including branches and unresolved dispatch. No consensus pruning.
4. Own each selected file in one ordinary chunk, but retain an independent review call for every
   component selecting a file in that chunk. Pass only that component's path context. No other
   pass's candidate findings are supplied. This addresses both discovery omissions and reviewer
   misses inside already-selected files.
5. Union candidate outputs, reject unowned output, and submit through the existing ownership and
   finding-identity gates. Shared candidates receive one independent combined confirmation and
   alternatives assessment. Exact duplicate candidate replies are removed before submission.
6. Persist completed component replies privately. Continuation reuses them after chunk repacking
   when profile, source context, owned items and dismissed-finding context match. Failed components
   block completion. All model calls share the existing concurrency and spending controls.

Every worker receives an explicit source-only policy. No target tests, test binaries, builds,
benchmarks, profiling, application execution, repository scripts or reproduction scripts. Missing
runtime evidence remains unknown. Agents retain read-only runner defaults. Local scanner regression
checks are separate from finding-agent activity and do not run target workloads.

## Validation

Archive replay preserves all selected source regions, all 52 complete recorded path structures,
and all 95 previously observed ScyllaDB finding families. This is a losslessness check against known
results, not a fresh discovery result or an absolute-recall claim. Existing unsupported/unresolved
path dispositions remain visible; unioning does not magically validate them.

Integration checks cover independent perspectives, shared-candidate assessment once, failed
component discovery, retained review replies through continuation/repacking, unowned findings,
partial/pruned externally submitted discovery, compatible component reuse, concurrency and spending.
Source-only prompt checks cover all seven runner paths. The full scanner suite passed both
end-to-end suites, 134 regressions and 95 Node tests, including 68 performance cases.

## Fresh ScyllaDB review trial

Prepared scan 4 at `30e234b09ee5ab6e4a2779680ae1ec81bc856cc8`, profile `perf-ensemble@1`,
model `codex:gpt-6.1-sol`, unchanged inherited high effort, 40KB whole-file chunks and ten shared lanes.
All three component discoveries match their saved frozen source contexts and were reused from
scans 1, 2 and 3. No previous findings or proposed fixes are supplied to reviewers. The retained
union contains **52 files, 114 selected regions and 52 paths**; prior semantic audits support 112
of those exact source regions. Two regions belong to the previously documented unsupported branch.

Packing creates 45 ownership chunks and 61 independent review calls (19 entry, 24 cost, 18 bidi),
the same review-call count as the original three trials. Shared candidate assessment can avoid
reassessing duplicates. Fresh independent reviews and combined assessments are running. The
95-family baseline is used only after execution to reconcile coverage, missed findings and new
findings. A fresh run can still miss known findings because model output varies; report that
honestly rather than relabeling historical results as new detections.

A reference allowance is $33.19–66.38 for review/assessment, using 0.75–1.5 times the three original
trials' $44.25 review/assessment usage. Reused discovery costs no additional model call. This is
not a cap, guaranteed saving or calibrated confidence interval. No target source changes or
workloads are part of this experiment.
