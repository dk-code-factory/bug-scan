# Discovery experiment results

**Five Rust cycles are complete. The frozen ScyllaDB comparison is running.**

For Rust, **entry points is the provisional choice for finding yield**: its strongest single trial
confirms 44 distinct bottlenecks, ahead of cost centers' 36 and bidirectional's 33. Its impact-score
lead survives assigning shared findings consistent observed impact labels. This is source-based
static evidence, not measured performance or a universal strategy winner. Its best plan retains one
audited infeasible conditional edge, excluded from validated coverage.

| Best audited Rust procedure | Source cycle | Distinct confirmed | Impact score | Cost | Active time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Entry points, revision 4 | 4 | 44 | 78 | $17.89 | 72.6 min |
| Cost centers, revision 3 | 5 | 36 | 63 | $14.17 | 53.3 min |
| Bidirectional, revision 4 | 4 | 33 | 63 | $14.08 | 80.6 min |

All five cycles cost **$187.69**, with **14.36 summed active trial hours**. They establish an observed
union of **83 bottlenecks, 209 validated source regions and 146 complete recorded paths**. Times count
concurrent calls within each trial once and exclude pauses; they are not supervising-conversation
wall time. Costs include every recorded scanner model call, correction and recovery, excluding the
supervising conversation/manual analysis. No measured speedups or runtime-tested fixes are claimed.

The next experiment transfers [exact frozen procedures](best-rust-procedures.json) to ScyllaDB commit
`30e234b09ee5ab6e4a2779680ae1ec81bc856cc8`, without holdout-specific tuning. A reference allowance is
**$34.61–69.23 and 2.58–5.16 summed active hours**, using 0.75–1.5 times the selected Rust trials'
actual usage. This is neither a cap nor a calibration for the larger target. The native report also
retains its all-round-average projection; the reference here uses the procedures actually transferred.
ScyllaDB actual usage will replace this allowance. All three snapshots and execution settings were
checked identical to their selected Rust sources before execution; only the target commit and
shared worker scheduling differ.

## Rust baseline, cycle one

Pinned commit: `edcbab6d4835cdbf35822cf360a93d009d8798c8`. All profiles use
`codex:gpt-6.1-sol`, the existing host effort default, no extra runner arguments, 40KB chunks,
all selected production files, and no spending cap. The profile effort is null; the native Codex CLI
inherits the host default, observed as `high` on December 3 (configuration mtime December 1).
Every candidate received an independent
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
Supervising conversation and manual analysis are outside scanner-agent usage accounting.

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

### Completed cycle three

| Discovery, revision 3 | Candidates | Distinct confirmed | Impact score | Validated function regions | Complete / unresolved paths | Cost | Active time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Entry points | 35 | 34 | 59 | 128 | 17 / 6 | $15.71 | 71.9 min |
| Cost centers | 34 | 34 | 62 | 46 | 11 / 10 | $13.51 | 52.7 min |
| Bidirectional | 34 | 34 | 60 | 81 | 11 / 3 | $14.70 | 55.8 min |

Cycle cost: **$43.93**, active trial time **3.01 hours**. The cumulative validated union is
**69 bottlenecks, 186 function regions and 87 complete recorded paths**. No high-impact finding,
rejected candidate or unsupported path was recorded. These same-model source assessments are not
independent runtime ground truth. No alternative has measured benefit evidence.

Relative to their own previous trials, entry points gains 12 and loses nine confirmations,
cost centers gains 15 and loses ten, and bidirectional gains 20 and loses five. Together they
add 15 bottlenecks to the cross-cycle union. The three current best trials together cover 58 of
the 69 observed identities; 11 appeared only in older trials. Fifteen identities occur in all three
current trials. Pairwise intersections are 18 (bidirectional/cost centers), 25 (bidirectional/entry points)
and 16 (cost centers/entry points), so the variants remain complementary. These are observed-union
coverage counts, not absolute recall. This turnover motivates a repeatability check rather
than treating every score change as a method improvement. Shared identities are reconciled consistently
within this report; their representative IDs can change when new source evidence extends a duplicate group.

Entry points adds collection-buffer growth, sparse route-pair reads, metrics recording and metadata
response handling. Cost centers adds unchanged-state work, historical error conversion and retry
preparation. Bidirectional expands connection repair, conditional routing updates, monitoring and
auxiliary service work. Scope and guards matter: connection setup is not per-query work, optional
metrics need their feature/workload, and broader state-copy findings overlap narrower causes without
being automatically additive.

Assessed/unresolved alternatives are 56/14 for entry points, 57/15 for cost centers and 59/11 for
bidirectional. Nine, five and nine candidate observations respectively recommend measurement.
A shared-label sensitivity check enumerates all 64 low/medium assignments observed for six identities
across completed trials. Applying each label consistently leaves cost centers 2–4 points ahead of
bidirectional and 3–6 ahead of entry points. This checks rating variation, not runtime impact or repeatability.

All alternatives for retry serialization reuse and legacy metadata omission retain unresolved
correctness conditions; confirmation does not promote them to safe recommendations. Both entry
points and bidirectional required one literal-source-quote assessment recovery; all charges remain included.

Discovery returned valid plans on the first attempt for all three variants, but took 40.4, 24.4 and
31.4 minutes respectively. Dense paths and remaining component/implementation gaps motivated the
next method change. Main trials were sequential; late assessment recovery and the last two path
audits overlapped after the scheduling change. Active trial sums therefore differ from elapsed wall time. The union of completed cycle-three execution
intervals is **2.84 hours**, excluding inactive pauses and counting concurrent agents once across trials.

### Cycle-four improvements and final-cycle testing strategy

[revision-4.json](revision-4.json) freezes complete separate procedures after reviewing all completed
cycle-three plans, assessments and audits:

- Entry points inventories runtime components before tracing the primary API deeply; auxiliary
  services keep their own workload scopes and distinct consumers/lifecycle variants receive attention.
- Cost centers revisits unexpanded component/cost groups, concrete parallel implementations and work
  before unchanged-state guards. Independent I/O issuance is distinguished from mutable result assembly.
- Bidirectional starts with a cost inventory before an independent operation inventory, then retains
  their supported union. This tests whether entry-first ordering anchors the second pass.

All three constrain irrelevant helper expansion while preserving complete operation-to-cost evidence,
full selected function regions, recurrence guards and exact source quotes. No known finding IDs,
titles or locations enter the recipes. Three independent discoveries now overlap; review/assessment
pools stay sequential to preserve the shared lane limit, followed by concurrent independent path audits.
This scheduling change affects timing comparisons with earlier cycles.

Cycle four starts from **$32.95–65.89 / 2.26–4.51 active trial hours**, using 0.75–1.5 times cycle three.
Elapsed time should benefit from overlapping phases, but no speedup is assumed. Unless completed
cycle-four evidence identifies a specific higher-value method correction, cycle five will repeat each
strategy's strongest frozen procedure unchanged with fresh discovery/review. This tests stochastic
turnover and best-of-trials selection before freezing procedures for the ScyllaDB holdout.

### Completed cycle four

| Discovery | Candidates | Distinct confirmed | Impact score | Validated function regions | Complete / unresolved / unsupported paths | Cost | Active trial time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Entry points, revision 4 | 45 | 44 | 78 | 85 | 14 / 10 / 1 | $17.89 | 72.6 min |
| Cost centers, revision 4 | 34 | 34 | 61 | 57 | 9 / 8 / 0 | $12.52 | 65.3 min |
| Bidirectional, revision 4 | 34 | 33 | 63 | 67 | 10 / 10 / 0 | $14.08 | 80.6 min |

Cycle cost: **$44.50**; summed active trial time **3.64 hours**, cross-trial execution-interval union
**2.76 hours**. Cumulative cost is **$149.06**, with a validated union of **77 bottlenecks, 199 source
regions and 112 complete recorded paths**. There are no high-impact findings or rejected candidates.
Source confirmation is still not measured runtime ground truth. All measured-benefit counts remain zero.

Relative to revision three, entry points gains 20 confirmations and loses 10; cost centers gains 15
and loses 15; bidirectional gains 13 and loses 14. The current cycle covers 55 of the 77 cross-cycle
identities, with 20 common to all three variants. Twenty-two observed identities appear only in older
trials. Thus the entry-point score increase does not establish comprehensive or repeatable discovery.
Eight bottlenecks are new to the cross-cycle union after source-based duplicate reconciliation.
A final source-region audit reconciled findings 156 and 197 as the same missing-shard fallback
vector construction. This corrects the earlier cumulative union of 78 and novelty count of nine;
individual trial counts and the selected quality ordering are unchanged. Historical archives retain
the identity snapshot at export; the final archive includes the reconciliation.

| Revision-4 scope | Entry points: count / score | Cost centers: count / score | Bidirectional: count / score |
| --- | ---: | ---: | ---: |
| Driver and protocol | 36 / 63 | 28 / 50 | 27 / 51 |
| Auxiliary proxy/NLB/CCM workloads | 8 / 15 | 6 / 11 | 6 / 12 |

The predeclared ranking uses the whole eligible repository. The scope breakdown prevents auxiliary
connection churn or administrative pipe handling from being mistaken for ordinary query latency.
Entry points leads both scopes in this cycle; cost centers' best single trial remains revision three.

New cases include per-page type validation despite cached metadata identity, a configured versus
clamped replication-factor lookup mismatch, idle latency-statistics scans, NLB completed-task retention,
source-port retry resolution, reusable administrative line buffers,
serialized proxy connection setup, and rack-filter ordering. Assessed/unresolved alternatives are 72/20
for entry points, 59/9 for cost centers and 61/11 for bidirectional. Ten, five and three candidate
observations respectively recommend measurement instead of a preferred alternative.

The replication-factor case has a source-assessed 1–6 LOC preferred alternative, removing one owned
replica-vector construction per affected selection. This counts constructions, not allocator calls or
measured speedup. Source-port resolution reuse remains unresolved: the default client-routes builder
disables advanced shard awareness, and explicit overrides still need DNS freshness, address-family and
custom-translator contracts settled. Proxy setup's symbolic parallel-time estimate assumes equal waits
and adequate backend capacity; it is not quantified benefit/LOC.

The independent entry-point audit found a **real infeasible edge**. It attached configuration reporting
to a pool-refill path, but the pool configuration explicitly sets that reporter to `None`; the separate
control-connection configuration installs it. The other 17 edges in that recorded path include a
supported pool core and unresolved custom translation. The unsupported reporter region is excluded
from validated coverage. Findings remain independently assessed; this path defect is not erased or
relabeled as unknown. Other audited paths retain unresolved branches.

All three graphs have fewer nodes/edges and lower median per-file context than revision three, but
whole-file review remains 75 chunks across the variants. Smaller context did not guarantee shorter
assessment: bidirectional's 34 assessment calls used $7.98 and 16,824 summed agent seconds, versus
$8.18 / 5,560 seconds for 35 revision-three calls. Candidate complexity, model variation and uncontrolled
execution throughput prevent a causal timing claim. One complete saved reply with an unescaped JSON
newline recovered deterministically with no extra model call. Entry points needed one fresh independent
assessment for an inexact source quote; its cost remains included.

NLB retention analysis combines the pinned accept loop with Tokio’s
[join/removal contract](https://docs.rs/tokio/1.40.0/tokio/task/struct.JoinSet.html#method.poll_join_next),
checked at the dependency requirement floor. It establishes neither allocation bytes nor RSS growth.
No optimization or target workload was executed.

### Fifth and final Rust cycle

[revision-5.json](revision-5.json) records the completed-cycle decision before admission. The observed
infeasible edge invokes the protocol's specific-method-correction exception to the planned unchanged
repeat: entry points version 5 extends its strongest version 4 with **generic concrete-configuration and
branch-feasibility propagation**. It receives no known finding locations, names or IDs. Cost centers
repeats version 3 and bidirectional repeats version 4 **unchanged**, with fresh discovery/review. Their
complete frozen instructions and execution settings were checked for exact equality to the selected trials.

There will be no sixth Rust cycle. The two unchanged repeats provide descriptive repeatability evidence;
entry points' corrected procedure has no unchanged replication. After final assessment and audits, each
strategy's best single procedure will be frozen before ScyllaDB discovery. The fifth-cycle starting
allowance is **$33.37–66.75 / 2.73–5.46 summed active trial hours** (0.75–1.5 times cycle four), not a cap,
a confidence interval, or a calibrated estimate for the larger holdout.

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
[rust-cycle-1.json.gz](rust-cycle-1.json.gz), [rust-cycle-2.json.gz](rust-cycle-2.json.gz) and
[rust-cycle-3.json.gz](rust-cycle-3.json.gz) and [rust-cycle-4.json.gz](rust-cycle-4.json.gz). The old whole-path audit dispositions are preserved
separately in [rust-baseline-legacy-audits.json](rust-baseline-legacy-audits.json).

## ScyllaDB holdout

Prepared at `30e234b09ee5ab6e4a2779680ae1ec81bc856cc8`, in a separate scanner store, with the
same model and 40KB chunks. Discovery has not started. Each strategy's strongest single Rust revision
will be frozen before this comparison. Both target checkouts are clean; no target profiling workload
is executed.

## Completed fifth and final Rust cycle

Entry points revision 5 adds generic configuration/guard feasibility propagation to revision 4.
Cost centers repeats revision 3 exactly; bidirectional repeats revision 4 exactly. Discovery, review
and combined assessments are fresh, with no reuse or known-finding seeds.

| Final trial | Candidates | Distinct confirmed | Impact score | Validated regions | Complete / unresolved / unsupported paths | Cost | Active time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Entry points, revision 5 | 31 | 29 | 50 | 63 | 9 / 7 / 0 | $11.65 | 37.0 min |
| Cost centers, unchanged revision 3 | 37 | 36 | 63 | 40 | 20 / 8 / 0 | $14.17 | 53.3 min |
| Bidirectional, unchanged revision 4 | 33 | 32 | 59 | 43 | 10 / 9 / 0 | $12.81 | 45.6 min |

Cycle cost is **$38.63**, summed active trial time **2.27 hours**, and cross-trial execution-interval
union **1.43 hours** (85.9 minutes). All assessments and audits are complete; there are no pending
or failed items. One inexact documentation quote failed validation, then a normal continuation
retried only that independent assessment. The recovered finding correctly scopes duplicated partition-key
extraction to one continuation setup, not every page. Both attempts remain charged.

The final cycle covers 55 of the 83 cross-cycle identities; 12 are common to all three trials and
28 appear only in older trials. Six identities are new: stable coordinator-history duplication,
partial-to-full schema merge traversal, immutable tablet-schema validation, periodic old-orphan
recounting, temporary history index ordering, and small-frame proxy transport reads. Benefits remain
static or modeled, with workload and correctness constraints retained in the assessments.

The guard-focused entry revision has no unsupported audited paths, but finds fewer bottlenecks
than revision 4. It therefore does not displace the predeclared best single trial. Fresh discovery
and review both vary; one result cannot establish that the guard correction itself caused the lower
yield. No sixth Rust round is run. The selected entry revision retains its known path limitation.

### Repeatability and testing-strategy review

| Exact unchanged procedure | Earlier / repeat confirmed | Common | Gained / lost | Finding-set Jaccard |
| --- | ---: | ---: | ---: | ---: |
| Cost centers revision 3, cycles 3 and 5 | 34 / 36 | 23 | 13 / 11 | 0.489 |
| Bidirectional revision 4, cycles 4 and 5 | 33 / 32 | 21 | 11 / 12 | 0.477 |

These are descriptive single replications, not confidence intervals. They vary discovery and
review/assessment together, so turnover cannot be assigned solely to discovery. Similar totals do
not establish reliable coverage. Bidirectional's repeat omitted the production latency-awareness
component and incorrectly called it outside the eligible list; the corpus did not change.
Entry revision 5 is a method correction, so entry points has no unchanged replication.

For the selected trials, consistent impact-label sensitivity permits every low/medium rating observed
for a canonical finding across all five cycles. Shared contributions cancel. Entry's score advantage
remains 13–18 over cost centers and 15–17 over bidirectional. Cost centers versus bidirectional ranges
from -1 to +2, so their weighted-score order is sensitive. This checks rating variation, not true
runtime impact, same-model confirmation bias or best-of-trials selection optimism.

| Selected-procedure scope | Entry points: count / score | Cost centers: count / score | Bidirectional: count / score |
| --- | ---: | ---: | ---: |
| Driver and protocol | 36 / 63 | 30 / 52 | 27 / 51 |
| Auxiliary proxy/NLB/CCM workloads | 8 / 15 | 6 / 11 | 6 / 12 |

The strongest single procedures improve observed confirmed counts over baseline 10→44, 9→36 and
13→33 respectively. Their selected-trial overlap is 25 entry/cost, 28 entry/bidirectional and 20
cost/bidirectional identities. All observed confirmations remain static; zero rejected candidates
cannot establish a production false-positive rate. Independent same-model assessments, manual source
reconciliation and edge/root audits improve evidence but do not supply runtime ground truth.

Assessed/unresolved alternatives in the final trials are entry 50/14, cost 64/12 and bidirectional
58/9; preferred/measurement-first observations are 26/5, 31/6 and 28/5. An assessed alternative still
requires implementation and runtime validation. For example, buffering's read-count benefit is a
conditional burst model, and lazy proxy decompression remains unresolved because malformed-frame
acceptance could change. Historical observation details and every alternative remain in the archive.

### Frozen ScyllaDB holdout

The exact selected procedures were committed before the first holdout discovery. Entry uses revision 4
from scan 12, cost centers revision 3 from scan 16, and bidirectional revision 4 from scan 14.
Instructions and assessment hashes, source trial costs and limitations are retained in the freeze file.
The target's three registered profiles were checked for complete snapshot equality and identical
runner, model, effort, arguments, scope and 40KB chunks, with the same effective ten-lane limit.

Holdout discovery overlaps three workers. Review and assessment share one aggregate ten-agent budget,
while retaining each scan's own limit; path audits follow after all review pools settle. This removes
idle capacity between strategy pools. Rust trials used the earlier sequential pools, so cross-repository
runtime comparisons have this scheduling confound. No holdout prompt tuning, extra Rust rounds,
optimization implementation or target profiling workloads are authorized by this experiment protocol.

**Holdout results are pending.** The native report remains inconclusive because selected Rust plans
have unresolved branches and entry's known unsupported edge. Entry is an observed Rust yield leader,
not an unqualified general winner. Target source remains unchanged.

The final [five-cycle evidence archive](rust-cycle-5.json.gz) reconciles all identities and includes
all discovery plans, source evidence, combined assessments, alternatives, audit histories, usage and
execution intervals. Earlier archives retain the identity snapshot at their export time.
