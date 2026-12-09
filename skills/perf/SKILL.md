---
name: perf
description: Scan for performance bottlenecks, independently review selected candidates, and explicitly develop alternatives. Use for performance scans or advancing chosen performance findings.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

The performance pipeline is `scan → review → alternatives`. Run `scan --type perf --json`, adding the user's profile or execution options. Scanning first saves a complete area catalog. When `performance.selection_required` is true, display the catalog (or read `perf areas --scan N --json`) and ask the user which named areas to include. Resume with `resume --scan N --hot-paths ID,ID --json` or `--hot-paths all` only after that choice. A user who already specified the areas authorizes that selection; pass it on scan. Candidate detection waits for selection, then stops after candidates. Discovery is cached independently of selection. Selected IDs freeze when candidate detection begins; selection changes require a new run. Resume and repeat preserve the catalog and selected IDs. Keep related preparation, maintenance, recovery and shared-resource contention when discovery connects them to the chosen areas. Candidate suggestions are provisional.

`advance --scan N --ids 12,15 --json` runs one next stage per selected finding. Candidates go to review; already confirmed findings go to alternatives. Review confirms, rejects or records inconclusive findings and does not propose solutions. Alternatives assess correctness constraints, unresolved questions, tradeoffs, production LOC and source-supported benefit, recommending an option only when its correctness questions are settled.

`advance --scan N --ids 12,15 --to end --json` explicitly requests every remaining stage for that fixed selection. It runs review first and alternatives only for confirmed findings. Rejected findings stop; inconclusive findings remain visible as blocked. `--dry-run` previews per-finding destinations and remaining-stage estimates. `--prepare` saves the job for later execution.

Resume a saved end job with `resume --job job-N --json`; do not create another batch. Completed matching work is reused. `--rerun` creates a fresh historical result (by default review; `--to alternatives --rerun` reruns alternatives). New alternatives belong to the particular review result; old alternatives remain in history after re-review.

Keep workers source-only: no builds, tests, profiling, benchmarks, reproductions or source edits. Estimates and static work reduction are not measured speedups. Native Workflow entry: `${CLAUDE_PLUGIN_ROOT}/workflows/perf.js` with `{apiVersion:1,cliPath,repoPath,storePath?,jobId}`. Models, selection, target and configuration come from the persisted job.

A scan request authorizes candidate detection only. Follow-up stages require an explicit user request and a selection. An explicit request to finish processing the selected findings authorizes `advance --to end`. Cost settings do not authorize additional stages.

If a stage awaits cost approval, show its saved estimate and request approval for that exact job and stage. After approval, run `cost approve job-N <stage>` and `resume --job job-N --json`. Do not approve on the user's behalf. Default threshold is $50; a prior explicit threshold/approval remains in effect. `off` disables cost gates, not stage selection. `--max-usd` is a separate runtime spending limit.


Review records area IDs, a short execution trigger, its relationship to the selected path, supporting evidence and Hot/Warm/Cold scoring type. Alternatives record the current implementation assessment, one shared complete-function production LOC scope, current/proposed totals, changed LOC and resource inputs. Include retained code and new/deleted helpers; exclude tests and non-production content. Count replacement lines once. Distinguish counted LOC from estimates.

Policy `perf-tradeoffs-v1` computes scores at validated alternatives submission, bound to scan, commit, parent review and alternatives task. CPU/allocated bytes are normalized against common resource totals; each per-execution input is multiplied by frequency and hit probability exactly once. Include added query work when a background optimization adds coordination. Mixed work keeps separate Hot/Warm/Cold resource contributions and explicit LOC weighting shares. Numerical models require an explicit model, declared CPU unit, workload and assumptions; measured inputs require an existing pinned measurement artifact. Unsupported values stay unknown. Source-only workers never run workloads to fill gaps.

Tables default to descending best evaluated fix score, including negatives, with the existing-code baseline of zero. A modeled score is an estimate, not a measured speedup. Unknown inputs and unresolved correctness yield unavailable fix scores. An explicit retained-current result records whether a fix lost or remains unresolved and why; unavailable never silently becomes zero. Use `findings list --scan N --sort score:desc --group-by component --json`, optionally `--area ID` or `--scoring-type Hot|Warm|Cold`. Existing findings can gain this analysis through explicit review/alternatives reruns on their pinned source and saved discovery; do not restart repository scanning just to enrich them.
