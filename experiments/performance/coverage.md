# Whole-file coverage trial: completed results

The performance-scanning functionality and this evaluation are finalized. The ScyllaDB coverage
trial completed every selected review and candidate assessment. Historical findings are preserved;
fresh rediscovery remains incomplete. No further model experiments are scheduled.

The trial used ScyllaDB commit `30e234b09ee5ab6e4a2779680ae1ec81bc856cc8`,
`perf-ensemble@2` (`e5c9b2967d72`), the configured Codex model at high effort, 40KB whole-file
chunks and ten aggregate worker lanes. The procedure was frozen at `c17f596`. Reviewers received
no previous finding descriptions. This was a development/regression comparison on a known
repository, rather than a new blind holdout.

## Procedure and execution

The ensemble preserves the three independent discovery/review perspectives and adds one independent
whole-file coverage pass per ownership chunk. Each nonblank 240-line region requires all eight
frozen cost checks, an inspection note and literal source evidence. Invalid or missing records
block submission. These records establish inspection, not exhaustive recall.

| Work | Completed |
| --- | ---: |
| Selected files / selected function regions | 52 / 114 |
| Reused discovery path structures | 52 |
| Independent review calls, including coverage | 106 |
| Coverage calls / source regions | 45 / 289 |
| Independently assessed candidate observations | 617 |
| Source-confirmed / rejected observations | 613 / 4 |
| Review and assessment calls, including recovery | 731 |
| Pending or failed final assessments | 0 |

Observations include duplicate and overlapping scopes. **613 observations is not a count of
distinct bottlenecks.** All 617 final assessments were revalidated against literal pinned Git
source and the native schema/state contract during finalization. This does not establish semantic
correctness for every alternative.

## Historical coverage and omissions

| Frozen baseline | Retained historically | Matched by fresh source-reconciled identities | Unmatched |
| --- | ---: | ---: | ---: |
| Original three-strategy union | 95 / 95 | 89 / 95 | 6 |
| Extended union including the preceding ensemble | 128 / 128 | 120 / 128 | 8 |

The eight unmatched historical families are **24, 31, 44, 48, 58, 81, 108 and 177**. The original
baseline's six omissions exclude 108 and 177. Historical retention does not count as rediscovery.

All 267 historical confirmed observations were retained with candidate and assessment payloads
equal to their archived exports, preserving the frozen 128-family partition. Further semantic
deduplication of fresh observations was not performed. The export's native identity counts must
therefore not be presented as a final distinct-bottleneck total.

Historical finding58 and fresh observation538 lack sufficient dependency evidence in the supplied
checkout; the fresh candidate was rejected. This does not prove the historical hypothesis false.
The historical family remains in the denominator. The bounded identity and assessment review
ledgers are frozen with their partial-review limits.

## Price, time and alternatives

| Phase | Recorded API-equivalent cost |
| --- | ---: |
| Review | $34.23 |
| Combined independent assessment, including recovery | $178.47 |
| Total | **$212.70** |

Active execution was **336.5 minutes**; elapsed time across recorded calls was **338.3 minutes**.
Three compatible discoveries were reused, so this trial made no discovery model calls. The
initial $60–100 / 1–2 hour estimate substantially underestimated assessment volume.

All 731 calls have reported usage and cost. These prices are estimates, not invoice charges;
supervising chat/manual analysis is excluded. They are separate from the earlier strategy and
ensemble experiments and from the later token research.

The 1,285 alternatives comprise 1,035 assessed and 250 unresolved alternatives, with 469 unresolved
questions. There are 579 preferred alternatives and 34 confirmed observations recommending
measurement next. Benefit evidence is 1,145 static-work-reduction, 60 modeled and 80 unknown;
**none is measured**. No target optimization was implemented or runtime-tested.

## Worker policy and verification limits

Finding, discovery and assessment workers receive the source-only policy: no target tests, builds,
test binaries, repository scripts, applications, benchmarks, profiling or reproduction workloads.
The target repositories remain unchanged. The passive prompt observer captured the automatic
review/assessment prompts and recovery prompts, except the final manual retry for368. Full tool
transcripts for this baseline were not captured, so its policy audit does not independently prove
every tool command complied.

Scanner regression tests use scanner fixtures and fake runners. Final integration results are
recorded in [finalization.json](finalization.json). The earlier candidate-payload identity and
unknown-usage accounting fixes are included; no token-saving optimization was admitted.

## Evidence

- [Frozen admission and execution](coverage-trial.json).
- [Complete scan export](scylladb-coverage.json.gz), including discovery, original review and
  assessment replies, invalid attempts and usage intervals.
- [Verification and final source/schema revalidation](coverage-verification.json).
- [Frozen partial identity reconciliation](coverage-identities.json),
  [bounded assessment review](coverage-assessment-review.json),
  [historical miss analysis](coverage-miss-review.json) and
  [evaluator provenance correspondence](coverage-provenance-mapping.json).
- [Closed token-reduction research](token-results.md): no adopted optimization.

Reproduce the read-only export and assessment validation from an existing store:

```sh
node experiments/performance/evaluate-ensemble.js STORE experiments/performance/scylladb-previous128.json.gz 5 output.json.gz
node experiments/performance/validate-assessments.js STORE 5 TARGET_REPOSITORY validation.json
```

These commands neither launch agents nor execute target code.
