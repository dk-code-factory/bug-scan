# Discovery experiment results

**In progress: two Rust cycles are complete; cycle three is running. ScyllaDB comparison has not started.**

Cost centers has the strongest observed single Rust trial on potential-impact score (revision 2).
Entry points finds more distinct bottlenecks and covers more function regions in that cycle.
The quality comparison remains provisional: unresolved dispatch prevents an unqualified recommendation,
and individual trials lose findings found in earlier runs. Up to five improvement cycles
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

### Completed cycle two

| Discovery, revision 2 | Candidates | Distinct confirmed | Impact score | Validated function regions | Complete / unresolved paths | Cost | Active time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Entry points | 32 | 31 | 53 | 92 | 20 / 2 | $13.99 | 55.6 min |
| Cost centers | 29 | 29 | 56 | 34 | 15 / 6 | $11.57 | 32.8 min |
| Bidirectional | 20 | 19 | 36 | 37 | 6 / 8 | $8.99 | 32.9 min |

Cycle cost: **$34.55**, active time **2.02 hours**. Cumulative two-cycle cost is **$60.63**,
active time **5.44 hours**. The cumulative validated union is **54 bottlenecks, 129 source
regions and 48 complete recorded paths**. These are observed coverage denominators, not absolute recall.
All candidates were source-confirmed; no path was marked unsupported. Same-model assessors can share errors.

Relative to their own baselines, entry points gains 25 distinct confirmations and loses four,
cost centers gains 22 and loses two, and bidirectional gains ten and loses four. Respectively,
the trials add 12, 14 and nine bottlenecks beyond the previously observed cross-strategy union
(in the actual bidirectional → cost-center → entry-point execution order).
The stronger procedures did not preserve every previous result. Best single trials stay separate
from cumulative union coverage.

Entry points adds tablet-state updates, explicit refresh queues, connection selection, cache
preparation, conditional tracing and batch staging. Its broad 147-node plan needed one literal
source-quote correction; one combined assessment needed a fresh recovery for an inexact quote.
Those calls remain charged. The completed audit supports all 92 selected regions and 20 complete
paths; configurable routing/retry branches leave two paths unresolved. Complete paths still describe
their declared roots, not every possible upstream route.

Cost centers adds pool publication, cache preparation, reconnect resolution, metrics maintenance,
proxy conditions and null/unset value capacity. Its UDT lookup finding changes from low to medium
impact; one score point reflects reassessment, not new discovery. Bidirectional adds schema-only
locator rebuilding, replica precomputation, proxy framing, fallback planning and batch preparation/recovery.
Overlapping caller/callee and broad/narrow reports are reconciled in [rust-identities.json](rust-identities.json).

As a rating-sensitivity check, three identities vary between low and medium across observations
(metadata-size traversal, UDT lookup allocation and named-map validation). Applying each of the eight
combinations consistently to shared identities leaves cost centers ahead of entry points by only
one or two impact points. Thus its weighted lead survives observed rating variation, but is narrow.
This diagnostic uses observed labels; it does not validate those labels against runtime impact.

Lower cost or shorter duration cannot be attributed solely to procedure changes: pipeline repairs,
cache warmth and model variation affect this comparison. Assessed/unresolved alternatives are
53/13 for entry points, 49/11 for cost centers and 33/8 for bidirectional. Seven, three and six
candidate observations respectively recommend measurement rather than a preferred alternative.

### Cycle-three improvements

[revision-3.json](revision-3.json) retains each complete revision-2 procedure and adds:

- Entry points: lifecycle and conditional/error branches for each operation family, consumer-side
  traversal, service queues, replacement and maintenance, while preserving reuse boundaries.
- Cost centers: repeated framing/validation without allocations, serial independent waits and
  missed timer work; trace full producer-consumer pipelines and revisit unexpanded families.
- Bidirectional: reconcile conditional lifecycles and zero-allocation costs; make a final pass over
  unmatched families instead of letting dominant submission paths consume discovery.

All three now explicitly recheck verbatim pinned call-site evidence and root activation. Unknown
upstream dispatch stays visible. No previous finding IDs, titles or source locations enter the recipes.
Cycle three starts from a **$25.91–51.82 / 1.52–3.03 active-hour** projection (0.75–1.5 times cycle two);
it is an uncertainty range, not a cap or a calibrated ScyllaDB estimate.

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
[rust-cycle-1.json.gz](rust-cycle-1.json.gz) and [rust-cycle-2.json.gz](rust-cycle-2.json.gz). The old whole-path audit dispositions are preserved
separately in [rust-baseline-legacy-audits.json](rust-baseline-legacy-audits.json).

## ScyllaDB holdout

Prepared at `30e234b09ee5ab6e4a2779680ae1ec81bc856cc8`, in a separate scanner store, with the
same model and 40KB chunks. Discovery has not started. Each strategy's strongest single Rust revision
will be frozen before this comparison. Both target checkouts are clean; no target profiling workload
is executed.
