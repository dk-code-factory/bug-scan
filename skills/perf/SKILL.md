---
name: perf
description: Scan for performance bottlenecks, independently review selected candidates, and explicitly develop alternatives. Use for performance scans or advancing chosen performance findings.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

The performance pipeline is `scan → review → alternatives`. Run `scan --type perf --json`, adding the user's profile or execution options. Scanning includes call-path discovery and candidate detection, then stops. Candidate suggestions are provisional.

`advance --scan N --ids 12,15 --json` runs one next stage per selected finding. Candidates go to review; already confirmed findings go to alternatives. Review confirms, rejects or records inconclusive findings and does not propose solutions. Alternatives assess correctness constraints, unresolved questions, tradeoffs, production LOC and source-supported benefit, recommending an option only when its correctness questions are settled.

`advance --scan N --ids 12,15 --to end --json` explicitly requests every remaining stage for that fixed selection. It runs review first and alternatives only for confirmed findings. Rejected findings stop; inconclusive findings remain visible as blocked. `--dry-run` previews per-finding destinations and remaining-stage estimates. `--prepare` saves the job for later execution.

Resume a saved end job with `resume --job job-N --json`; do not create another batch. Completed matching work is reused. `--rerun` creates a fresh historical result (by default review; `--to alternatives --rerun` reruns alternatives). New alternatives belong to the particular review result; old alternatives remain in history after re-review.

Keep workers source-only: no builds, tests, profiling, benchmarks, reproductions or source edits. Estimates and static work reduction are not measured speedups. Native Workflow entry: `${CLAUDE_PLUGIN_ROOT}/workflows/perf.js` with `{apiVersion:1,cliPath,repoPath,storePath?,jobId}`. Models, selection, target and configuration come from the persisted job.

A scan request authorizes candidate detection only. Follow-up stages require an explicit user request and a selection. An explicit request to finish processing the selected findings authorizes `advance --to end`. Cost settings do not authorize additional stages.

If a stage awaits cost approval, show its saved estimate and request approval for that exact job and stage. After approval, run `cost approve job-N <stage>` and `resume --job job-N --json`. Do not approve on the user's behalf. Default threshold is $50; a prior explicit threshold/approval remains in effect. `off` disables cost gates, not stage selection. `--max-usd` is a separate runtime spending limit.

