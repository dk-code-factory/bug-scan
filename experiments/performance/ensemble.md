# Persistent ensemble results

**Use a persistent ensemble: keep independent entry-point, cost-center and bidirectional results,
union their confirmed findings, and retain confirmed history.** All 95 earlier ScyllaDB families
remain available. The fresh ensemble adds 33 families, making the retained observed union **128**.

The fresh run itself confirms **110 families: 77 of the earlier 95, plus 33 new**. It misses 18 earlier
families. Retention is not rediscovery: this does **not** establish 100% fresh recall or exhaustive
repository coverage. All 18 omissions are in files that were selected and reviewed. A lossless
union prevents dropping outputs; it cannot force a model to reproduce a previous observation.

| ScyllaDB scenario | Confirmed families | Earlier 95 recovered/retained | New families | Recorded cost | Active wall min | Elapsed min |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Earlier entry points | 38 | 38 | 0 | $18.09 | 68.1 | 108.0 |
| Earlier cost centers | 39 | 39 | 0 | $17.41 | 103.6 | 109.6 |
| Earlier bidirectional | 36 | 36 | 0 | $16.89 | 90.7 | 295.7 |
| Earlier three-method union | 95 | 95 | 0 | $52.39 | 119.1 | 295.7 |
| **Fresh ensemble scan 4** | **110** | **77** | **33** | **$57.87** | **68.3** | **69.1** |
| **Persistent union of scans 1–4** | **128** | **95** | **33** | **$110.26 cumulative** | **187.3 cumulative** | **467.7 total span** |

The fresh row is incremental execution with reused discovery. The persistent row is the earlier
three trials plus the fresh trial, **not another execution**; it includes 18 historical families
not rediscovered now. Active wall time unions overlapping agent intervals. Elapsed time spans first
to last charged call; the cumulative span includes recovery and between-experiment gaps. Original
per-trial active times cannot be added to obtain concurrent wall time. Scanner costs include failed
calls and recovery; supervising chat/manual analysis cost is unknown and excluded.

## Method and persistence

Register an ensemble profile with `bug-scan profile register perf-union --prompt performance --model codex:MODEL --strategy ensemble`,
then run `bug-scan perf scan --profile perf-union`, replacing `codex:MODEL` with your configured model.
Bidirectional remains the ordinary default; ensemble is an advanced strategy with frozen component snapshots.

1. Freeze complete entry-point, cost-center and bidirectional procedures in one profile.
2. Run discovery independently at the pinned commit and scope. Reuse a component only when commit,
   scope and frozen strategy context match. All components must validate before review.
3. Union exact source regions, preserving every qualified label, hotness/confidence observation,
   selected flag and source component. Keep complete paths, branches and unresolved dispatch.
   Do not prune exclusive targets or require consensus.
4. Give each selected file one ownership chunk, with an independent review call for each component
   selecting a file in that chunk. Supply only that component's path context and its review
   orientation. Other passes' candidates are not supplied. Workers may inspect complete owned
   files and relevant other source.
5. Union outputs through existing ownership/finding-identity gates, removing exact duplicate
   replies. Assess each native candidate identity independently in one combined confirmation and
   alternatives run. Differently worded candidates can still require post-assessment reconciliation;
   150 candidate identities became 110 families here.
6. Persist completed component replies under profile/discovery/items/context hashes for continuation,
   including after chunk repacking. Failures block completion; all calls share concurrency/spending
   controls. Completed reviews are not adopted from another full profile.
7. Preserve historical scan observations. A fresh omission does not erase an older confirmation.
   Report the fresh set and retained union separately. `perf findings` browses retained findings;
   explicit scan selection restricts the observation set.

All finding/planning/assessment workers receive a source-only policy: no target tests, test binaries,
builds, benchmarks, profiling, application execution, repository scripts or reproduction scripts.
The full-execution worker mode is rejected and normal read-only runner defaults remain. Existing
test source may be read as evidence; no target tests are executed. Scanner regression checks run
separately against scanner fixtures and fake runners.

## Trial controls and path evidence

Scan 4 pins `30e234b09ee5ab6e4a2779680ae1ec81bc856cc8`, profile `perf-ensemble@1`, hash
`7ed741caf179`, production code `54114cb`, model `codex:gpt-6.1-sol`, unchanged inherited high
effort, no extra runner arguments, 40KB whole-file chunks and ten shared lanes, with no spending cap.

Exact component discoveries were reused from scans 1, 2 and 3. No baseline findings or proposed fixes
seeded fresh workers. The union contains **52 files, 114 selected regions and 52 retained
path structures**. Prior semantic audits support 112 exact regions; two belong to the documented
unsupported dispatch branch. Prior paths retain **23 validated, 28 unresolved and one unsupported**
dispositions. These are reused audits, not fresh ensemble audits. New finding-specific activation
corrections remain in assessments, without rewriting old path-audit outcomes.

Packing produces 45 ownership chunks and 61 perspective calls: 19 entry, 24 cost, 18 bidirectional,
the same review-call count as the three earlier trials. All files and chunks completed. Review
instructions retain the same base wording (the ensemble's stored base prompt omits the earlier
trailing newline), but component orientation and union packing change review context. All reviews
are fresh. One trial cannot isolate prompt/context effects from model variance.

ScyllaDB informed this ensemble design, so this is a development/regression comparison, **not a new
unseen holdout**. The original three methods were transferred from frozen Rust procedures before
that earlier holdout. Archive replay retains all 95 old families and all original regions/paths;
that checks losslessness, not fresh detection quality.

## Usage, recovery and next projection

| Phase | New agent calls | Recorded cost |
| --- | ---: | ---: |
| Matching discovery/path-audit reuse | 0 | $0 additional |
| Independent review | 61 | $15.6835 |
| Combined assessment, including recovery | 152 | $42.1869 |
| **Fresh total** | **213** | **$57.8705** |

All 150 candidate identities have completed confirmation/alternative assessment; none remain pending
or failed. Two initial replies failed evidence validation: finding 58 cited an untracked Seastar
file, and 105 had a nonmatching literal quote. Normal continuation launched fresh independent
combined assessments for those two only. Both passed. Failed replies, final replies, usage and
recovery intervals are retained in the export. No parent-written verdict or repair run replaced
an independent assessment.

Active time is **4,095.484 seconds**; first-to-last-call elapsed time is **4,145.214 seconds**, including
49.730 seconds between controllers. The first review began at 18:26:12 UTC and the final assessment
ended at 19:35:18 UTC on December 3. Preparation before the first charged call is excluded.

The earlier three methods paid $6.4053 for discovery/correction and $1.7262 for audits. Adding that
historical $8.1315 to the fresh review/assessment cost gives a **$66.00 accounting reference**, not a
measured cold ensemble run. The initial $33.19–66.38 incremental allowance contained actual usage.
A further fresh review/assessment experiment using these stored discoveries has a **$43.40–86.81 /
51.2–102.4 active-minute** reference, using 0.75–1.5 times this trial. This is not a cap or confidence
interval; it assumes similar candidate volume, model, context and ten-lane scheduling. A new
repository or fresh discovery requires a separate estimate. No further experiment is scheduled.

All nineteen experiment trials now total **$297.95** recorded scanner usage: Rust $187.69, original
ScyllaDB $52.39, fresh ensemble $57.87. Complete per-call tokens, cache usage, prices and intervals
are in the export; no price is unknown.

## Assessment quality and limits

The 150 independent observations contain 318 alternatives: **259 assessed, 59 unresolved**. Ten
observations select no preferred alternative and recommend a concrete deferred measurement or
validation. These are observation counts, not distinct-family counts. No benefit is measured and no
optimization is implemented or runtime tested. Zero rejected candidates is not an established
production false-positive rate.

Selected source checks in [ensemble-assessment-review.json](ensemble-assessment-review.json) cover:

- list-removal compaction with original indexes, validation order and sorted appends preserved;
- live small-S3-component staging versus the unrelated snapshot-backup branch;
- read-repair zero-survivor retries versus supplied hint-write context;
- permission freshness, warning counters, invalidation and concurrent miss coalescing;
- paging-plan invalidation/AST questions that keep both solutions unresolved;
- client retirement ownership, cached producer references, reaping and shutdown;
- decoder/read activation versus supplied logstor write paths;
- conservative identity boundaries and two independent evidence-validation recoveries.

[Identity reconciliation](ensemble-identities.json) preserves all original observations and source
constraints. Parent-index cancellation/status reports form one conservative family; counting their
operations separately adds one fresh/new family. The original LWT family spans API-specific PutItem
and UpdateItem observations; their preferred alternatives cannot be transferred across APIs.
Foreign-shard virtual mutation storage is kept distinct from baseline range-excluded storage.
Work reductions with overlapping scopes must not be added blindly.

The expanded observed union is 128 families. Fresh coverage of that observed union is **110/128
(85.9%)**; recovery of the original baseline is **77/95 (81.1%)**. The persistent set includes 128/128
by construction. None of these ratios measures absolute recall.

## Eighteen earlier families not freshly rediscovered

All are inside selected, reviewed files. This is a review omission set, not dropped discovery.
Earlier confirmations remain available under their original profiles/scan observations.

| Baseline ID | Bottleneck | Pinned location |
| --- | --- | --- |
| 18 | Every BATCH reserves audit storage even when auditing is unavailable | `transport/server.cc:2070` |
| 24 | Large compressed requests incur an extra full decoded-frame copy | `transport/server.cc:1488` |
| 28 | Shared inherited grants are reread for every grantee during refresh | `auth/service.cc:221` |
| 29 | Expiration scanning waits for each individual quorum deletion | `alternator/ttl.cc:704` |
| 31 | Fragmented segment extraction allocates two fragment containers | `message/advanced_rpc_compressor.cc:608` |
| 45 | Independent index status requests run sequentially | `db/virtual_tables.cc:284` |
| 46 | Identical index options rebuilt for every search-node row | `db/virtual_tables.cc:249` |
| 48 | GC-disabled jobs still rebuild the complete tombstone-GC index | `compaction/compaction_manager.cc:485` |
| 49 | Every replacement builds a cleanup membership set without cleanup work | `compaction/compaction_manager.cc:424` |
| 51 | Each staging batch copies an unused SSTable exclusion list | `db/view/view_update_generator.cc:240` |
| 55 | Scan/Query copies each page into CQL rows solely for another visitor pass | `alternator/executor_read.cc:692` |
| 59 | Serialized arguments repeat export lookups and allocate temporary handles on cache hits | `lang/wasm.cc:40` |
| 63 | GCS backups read each upload range through serial 64 KiB DMA requests | `sstables/object_storage_client.cc:373` |
| 69 | Cleanup-enabled replay deep-copies mutations before every send | `db/batchlog_manager.cc:462` |
| 75 | GetItem builds an owning CQL result set solely for immediate JSON conversion | `alternator/executor_util.cc:575` |
| 81 | Unchanged column mapping is serialized again for every logstor write | `replica/logstor/record_value.cc:60` |
| 94 | Repeated hostnames cause duplicate resolution within each refresh | `vector_search/dns.cc:120` |
| 95 | Restricted reads populate temporary storage with unrelated partitions | `db/virtual_table.cc:59` |

## Thirty-three families new to the observed baseline

"New" means absent from the earlier 95-family set, not necessarily unknown upstream. These are
source-confirmed potential costs; workload frequency and wall-clock benefit remain unmeasured.
Canonical IDs may differ from individual report IDs because all semantic duplicate members remain.

| Canonical ID | Bottleneck | Pinned location |
| --- | --- | --- |
| 104 | BatchWriteItem repeats identical table permission checks per item | `alternator/executor.cc:4776` |
| 105 | Multiple list removals repeatedly shift the remaining JSON array | `alternator/executor.cc:5291` |
| 106 | Small SSTable components take five requests through temporary objects | `utils/s3/client.cc:1909` |
| 107 | Multipart file uploads continue transferring after a terminal part failure | `utils/s3/client.cc:2371` |
| 108 | Zero-live read repair retries increase the row limit by only one | `service/storage_proxy.cc:6087` |
| 110 | A mismatched paging plan triggers full statement preparation on every continuation | `transport/server.cc:1874` |
| 112 | Response payload serialization copies each value twice | `transport/server.cc:2829` |
| 116 | Automatic scrub rebuilds the full SSTable view for every selected file | `compaction/compaction_manager.cc:2255` |
| 117 | Offstrategy selection constructs the same candidate collection twice | `compaction/compaction_manager.cc:2056` |
| 118 | Loading Scylla metadata rereads the component after parsing it | `sstables/sstables.cc:2704` |
| 119 | Disabled trace logging still materializes every selected application value | `gms/gossiper.cc:1653` |
| 120 | ACK and ACK2 construction deep-copy freshly owned delta states | `gms/gossiper.cc:1991` |
| 124 | Heartbeat-only updates deep-copy unchanged application state onto every shard | `gms/gossiper.cc:1449` |
| 126 | Snapshot readers scan all snapshot files before filtering shard ownership | `db/virtual_tables.cc:447` |
| 127 | Each clients-table reader materializes all connections across all shards | `db/virtual_tables.cc:975` |
| 128 | Tablet-size reads deep-copy each completed tablet partition | `db/virtual_tables.cc:1476` |
| 129 | Postimage-only row deletes read data that transformation immediately discards | `cdc/log.cc:2181` |
| 146 | Recursive task cancellation rescans every task on every shard | `tasks/task_manager.cc:163` |
| 147 | Every internal child completion broadcasts to rediscover its parent | `tasks/task_manager.cc:235` |
| 150 | Schema description reads every password hash when passwords are excluded | `auth/service.cc:395` |
| 151 | Role-scoped permission listing scans grants for all roles | `auth/service.cc:738` |
| 154 | Scan and flush readers requeue every unchanged mutation fragment | `replica/memtable.cc:688` |
| 156 | SAG selection rescans and sorts tiers already ordered by size | `compaction/incremental_compaction_strategy.cc:443` |
| 157 | Reshape selection constructs complete run sets twice | `compaction/incremental_compaction_strategy.cc:566` |
| 161 | Set updates clone every existing member into temporary lookup trees | `alternator/serialization.cc:592` |
| 163 | Batchlog creation buffers and copies the complete serialized batch twice | `db/batchlog_manager.cc:118` |
| 165 | Resumed multi-partition reads erase consumed ranges individually | `service/pager/query_pagers.cc:138` |
| 166 | Text and blob results undergo an unnecessary deserialize/serialize round trip | `lang/wasm.cc:204` |
| 168 | Retired clients can continue recovery probes after requests release them | `vector_search/clients.cc:162` |
| 177 | Foreign-shard virtual partitions are materialized before filtering | `db/virtual_table.cc:59` |
| 178 | Concurrent misses for one permission key launch duplicate loaders | `auth/cache.cc:97` |
| 179 | Decoding allocates a tree entry only to discard it | `replica/logstor/record_value.cc:199` |
| 180 | Old-schema records reparse identical column types on every read | `replica/logstor/record_value.cc:207` |

## Verification and reproduction

Production `54114cb` passed the full scanner suite: both end-to-end suites, 134 regressions and
95 Node tests including 68 performance cases. Coverage includes lossless union, independent passes,
shared-candidate assessment, discovery failure gates, review recovery after repacking, ownership,
pruned provenance, matching-context reuse, concurrency, spending and queued-stop admission.
Source-only policy checks cover all seven runners. The exporter was separately checked against the
completed store for counts, accounting, retained invalid replies and historical/fresh separation.
Both target repositories remain unchanged.

See [trial metadata](ensemble-trial.json), [verification](ensemble-verification.json),
[complete evidence](scylladb-ensemble.json.gz), [original holdout](scylladb-holdout.json.gz),
[identity ledger](ensemble-identities.json) and [assessment review](ensemble-assessment-review.json).

```sh
node experiments/performance/evaluate-ensemble.js /path/to/scylladb-store \
  experiments/performance/scylladb-holdout.json.gz 4 output.json.gz
BUGSCAN_HOME=/path/to/scylladb-store bug-scan -C /path/to/scylladb perf findings --scan 4
BUGSCAN_HOME=/path/to/scylladb-store bug-scan -C /path/to/scylladb perf findings --scan 1,2,3,4
```

The first findings command restricts the view to fresh scan 4. The second includes retained history;
manual duplicate groups and per-scan alternatives remain inspectable.
