# Discovery experiment results

**In progress: cycle two is running. ScyllaDB comparison has not started.**

Bidirectional is the strongest observed Rust baseline on confirmed impact and distinct bottlenecks.
This is a provisional quality lead: unresolved dispatch prevents an unqualified recommendation,
and each strategy found source-supported work the others missed. Up to five improvement cycles
will be considered before transferring each strategy's strongest single revision to ScyllaDB.

## Rust baseline, cycle one

Pinned commit: `edcbab6d4835cdbf35822cf360a93d009d8798c8`. All profiles use
`codex:gpt-6.1-sol`, the existing host effort default, no extra runner arguments, 40KB chunks,
all selected production files, and no spending cap. Every candidate received an independent
combined confirmation and alternatives assessment. All three plans received the same edge/root audit.

| Discovery | Candidates | Distinct confirmed | Impact score | Validated functions | Complete / unresolved paths | Cost | Active time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Entry points | 12 | 10 | 17 | 47 | 0 / 5 | $10.16 | 59.2 min |
| Cost centers | 9 | 9 | 17 | 22 | 2 / 7 | $6.73 | 52.6 min |
| Bidirectional | 13 | 13 | 23 | 30 | 5 / 6 | $9.19 | 93.5 min |

Impact score weights high=3, medium=2 and low=1; it is not a speedup estimate. No baseline finding
was rated high. Assessors rejected no candidates; this is not a measured production false-positive
rate. Source-backed duplicate reconciliation prevents caller/callee reports of the same bottleneck
from inflating confirmed counts. All discovered edges remain either supported or explicitly unresolved;
the independent audits found no unsupported paths. Supported core functions remain countable even
when an external or generic side branch leaves a complete path unresolved.

The validated union contains **19 bottlenecks, 62 function regions and 7 complete paths**. This denominator
describes these observed trials, not repository-wide recall. Bidirectional has four exclusive
bottlenecks, cost centers two, and entry points four. Shared findings account for the rest.

Function overlap uses exact pinned source regions (path, start, end), retaining qualified labels
in the plans. This corrects two Rust trait-label aliases previously counted as distinct, reducing
the original label-based union of 64 to 62. Different range bounds remain distinct; the count is
not a claim of absolute semantic coverage. The evidence archive contains the corrected report and
unchanged source plans and assessments.
Path granularity also differs across strategies: a fully validated declared callback-root path
does not establish every upstream product route. Read complete-path counts alongside root/dispatch
evidence and confirmed bottlenecks, rather than treating shorter paths as better coverage.

Total recorded cost: **$26.08**. Total active trial time: **3.42 hours**, summing each trial's union
of completed agent intervals. Pauses are excluded; concurrent workers within a trial count once.
Costs retain rejected replies, corrections, recoveries and both legacy and current path audits.
They use recorded tokens at scanner prices where runner USD is absent, not a billing statement.

| Phase | Agent calls | Recorded cost |
| --- | ---: | ---: |
| Discovery, including corrections/recovery | 8 | $4.46 |
| Whole-file review | 30 | $5.31 |
| Combined independent assessment, including recovery | 56 | $14.69 |
| Legacy and current path audits | 5 | $1.62 |

There were 34 candidate observations, including duplicates, but 56 assessment calls. Thus the
baseline contains 22 additional assessment calls and five discovery calls beyond one per trial.
Validator/schema repair and recovery are material costs. Later cost reductions cannot all be
attributed to discovery improvements.

The next Rust cycle's starting projection was **$19.56–39.12 and 2.57–5.13 active hours**, using
0.75–1.5 times this baseline. Broader discovery can exceed that allowance; it is not a cap or a
calibration for the larger ScyllaDB repository.

## Improvements under retest

Cycle two freezes separate improved procedures in [revision-2.json](revision-2.json):

- Entry points: cover an explicit operation matrix, including buffered/unpaged and streaming result
  consumption, before committing to one prepared-request path; resolve actual callback and receiver bindings.
- Cost centers: inventory production subsystems across cost families, including repeated timers and
  coalescing delays; trace callers and reject one-time or unavoidable work with source reasons.
- Bidirectional: keep two separate inventories, reconcile unmatched operations and costs, and retain
  supported discoveries found by only one pass.

These procedures receive no known finding IDs or source locations. Execution, review and assessment
settings stay fixed. The next cycle's results must show whether breadth improved or merely added cost.

### Cycle-two checkpoint

Bidirectional and cost-center trials are complete; entry-point discovery is running.
This is not a completed three-way cycle comparison.

| Completed trial | Candidates | Distinct confirmed | Impact score | Validated function regions | Complete / unresolved paths | Cost | Active time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Bidirectional, revision 2 | 20 | 19 | 36 | 37 | 6 / 8 | $8.99 | 32.9 min |
| Cost centers, revision 2 | 29 | 29 | 56 | 34 | 15 / 6 | $11.57 | 32.8 min |

Relative to its own baseline, this trial gains ten confirmations and loses four; nine confirmations
are new to the cross-strategy baseline union. Added areas include schema-only locator rebuilding,
replica precomputation, proxy framing, fallback planning and batch preparation/recovery. No candidate
was rejected, no path was marked unsupported, and eight paths retain unresolved dispatch.

The broader procedure produced a stronger single-run yield, but it did not preserve every prior
result. The next revision must be based on the complete cycle's coverage gaps. Lower cost and shorter
duration cannot be attributed solely to procedure changes: pipeline repairs, cache warmth and model
variation also affect this comparison.

Cost-center gains 22 confirmations relative to its own baseline and loses two. Fourteen confirmations
are new to the previously observed union, bringing the checkpoint union to 42. Added areas include
pool publication, cache preparation, reconnect resolution, metrics maintenance, proxy conditions and
null/unset value capacity. Its retained findings include a low-to-medium reassessment of UDT lookup
allocation impact; one point of its score increase reflects that label change, not new discovery.
Potential-impact ratings therefore remain a source of model variation.

## Assessment quality and limits

The [assessment review](assessment-review.json) records substantive disagreements. For frame
encoding before writer admission, broad reorderings change error precedence: two assessments treat
that as an accepted tradeoff, while the cost-center assessment keeps it unresolved. The broad fix
therefore remains conditional on accepting changed behavior. For stream-ID allocation, variants
prefer different metadata schemes or request measurement; static counts cannot establish the fastest
choice. Codec contracts, cache invalidation and freshness questions remain unresolved where appropriate.

No optimization was implemented or runtime-tested. No measured speedup is claimed. Alternative
counts, source confirmation and numerical static work reductions are separate from fix safety and
elapsed-time benefit. One stochastic trial per revision cannot establish statistical superiority.

Full source evidence, frozen profiles, assessments and audit replies:
[rust-cycle-1.json.gz](rust-cycle-1.json.gz). The old whole-path audit dispositions are preserved
separately in [rust-baseline-legacy-audits.json](rust-baseline-legacy-audits.json).

## ScyllaDB holdout

Prepared at `30e234b09ee5ab6e4a2779680ae1ec81bc856cc8`, in a separate scanner store, with the
same model and 40KB chunks. Discovery has not started. Each strategy's strongest single Rust revision
will be frozen before this comparison. Both target checkouts are clean; no target profiling workload
is executed.
