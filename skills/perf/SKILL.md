---
name: perf
description: Scan for performance bottlenecks, independently review selected candidates, and explicitly develop alternatives. Use for performance scans or advancing chosen performance findings.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

On every operation failure or nonempty `diagnostics` response, automatically read and follow
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` as the supervising agent. Diagnose grouped failures,
search existing reports and check verified release containment without waiting for another user request.
Reporting uses existing infrastructure-report authorization; diagnosis never completes or reclaims failed work.


Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Read and apply [next-steps.md](../bugs/references/next-steps.md) at every stopping point, including area selection, candidates, follow-up results, approval waits and interruptions. Explain completed and remaining analysis, preview remaining costs locally and provide copyable prompts bound to the saved scan, findings or job. Keep the required per-finding score, Hot/Warm/Cold type, areas, trigger and production LOC table alongside this guidance.

Choose the operation from the user's request before running a command:

| Request | Command |
| --- | --- |
| Start a performance scan | `scan --type perf --json` |
| Continue saved work | `resume --scan N --json` or `resume --job job-N --json` |
| Select discovered areas | `resume --scan N --hot-paths ID,ID --json` |
| Review selected candidates only | `advance --scan N --ids 12,15 --to review --json` |
| Develop alternatives for confirmed findings | `advance --scan N --ids 12,15 --to alternatives --json` |
| Run one next stage per selected finding | `advance --scan N --ids 12,15 --json` |
| Finish all remaining selected analysis | `advance --scan N --ids 12,15 --to end --json` |
| Inspect progress or stop work | Follow the status skill with the saved scan/job target |

Do not start or restart scanning for a continuation, review or alternatives request. Resolve an ambiguous saved scan from stored scans and the user's selection. Manual marking belongs to the findings skill and never replaces independent review.

The performance pipeline is `scan → review → alternatives`. For a new scan, add the user's profile or execution options. Before starting a new performance scan (not for inspection, dry runs, resume, review, alternatives, or exact repeat), run `ingestion check [--profile REF] --json` (see `${CLAUDE_PLUGIN_ROOT}/skills/ingestion/SKILL.md`). When an assessment exists, `scan` uses its picked ingestion method automatically; when `assessment_required` is `true`, ask the user whether to run `ingestion benchmark` for that `(model, harness)` or proceed with `--ingestion default` (advising that default ingestion may be suboptimal on large files). Scanning first saves a complete area catalog. When `performance.selection_required` is true, display the catalog (or read `perf areas --scan N --json`) and ask the user which named areas to include. Resume with `resume --scan N --hot-paths ID,ID --json` or `--hot-paths all` only after that choice. A user who already specified the areas authorizes that selection; pass it on scan. Candidate detection waits for selection, then stops after candidates. Discovery is cached independently of selection. Selected IDs freeze when candidate detection begins; selection changes require a new run. Resume and repeat preserve the catalog and selected IDs. Keep related preparation, maintenance, recovery and shared-resource contention when discovery connects them to the chosen areas. Candidate suggestions are provisional.

An advance without `--to` runs one next stage per selected finding. Candidates go to review; already confirmed findings go to alternatives. Review confirms, rejects or records inconclusive findings and does not propose solutions. Alternatives assess correctness constraints, unresolved questions, tradeoffs, production LOC and source-supported benefit, recommending an option only when its correctness questions are settled.

`--to end` explicitly requests every remaining stage for that fixed selection. It runs review first and alternatives only for confirmed findings. Rejected findings stop; inconclusive findings remain visible as blocked. `--dry-run` previews per-finding destinations and remaining-stage estimates. `advance --prepare` saves the job for later execution; `scan --prepare` saves an initial scan.

Resume an unfinished matching job with `resume --job job-N --json`; preserve its saved target and do not create another batch. Completed matching work is reused. `--rerun` creates a fresh historical result (by default review; `--to alternatives --rerun` reruns alternatives). New alternatives belong to the particular review result; old alternatives remain in history after re-review.

Keep workers source-only: no builds, tests, profiling, benchmarks, reproductions or source edits. Estimates and static work reduction are not measured speedups. Native Workflow entry: `${CLAUDE_PLUGIN_ROOT}/workflows/perf.js` with the prepared descriptor returned by a direct supervising-host `$CS job batch job-N --json` call (batchVersion 2). Models, selection, target and configuration come from the persisted job.

A scan request authorizes candidate detection only. Follow-up stages require an explicit user request and a selection. An explicit request to finish processing the selected findings authorizes `advance --to end`. Cost settings do not authorize additional stages.

If a stage awaits cost approval, show its saved estimate and request approval for that exact job and stage. After approval, run `cost approve job-N <stage>` and `resume --job job-N --json`. Do not approve on the user's behalf. Default threshold is $50; a prior explicit threshold/approval remains in effect. `off` disables cost gates, not stage selection. `--max-usd` is a separate runtime spending limit.

Before preparing or running review/alternatives, read [assessment.md](references/assessment.md) for evidence, production LOC, numerical models, submission validation and saved-score requirements. Read it also when explaining a score or an unresolved alternative. Worker prompts and saved jobs retain their frozen contracts.

Default user-facing results MUST include a table with **Finding, Fix score, Score state, Hot-path type (Hot/Warm/Cold), Area(s), Trigger relative to the hot path, Current→proposed production LOC, and Changed LOC**. Preserve every assigned area; component names do not replace area names. Read these fields from the canonical findings response (`score`, `score_status`, `scoring_type`, `areas`, `trigger`, `hot_path_relationship`, `production_loc`). Use the shared Markdown/table renderer or retain these columns when summarizing. Always show score, hot-path type and areas, even in a concise response; totals or a report link do not replace the per-finding fields. For unresolved or historical unscored results show N/A with the saved score state and reason. Never substitute the current-code baseline of zero for an unknown fix score.

After each native Workflow batch, directly run `$CS job batch-status job-N BATCH_ID --json`, read stored status and obtain the next batch with `job batch`. Ignore agent summaries, submitted flags and release claims. Never use bookkeeping agents. Old saved Workflow arguments require refreshed preparation. See `documentation/submissions.md` for receipts and transport diagnostics.
