---
name: cost
description: Preview remaining selected-stage costs, inspect persistent approvals, and record explicitly authorized stage approvals.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Use `cost estimate --scan N --ids 12,15 --to end --json` (or filters/--all-ready), `cost status --scan N --json`, or `cost status --job job-N --json`. Estimates use local computation, recorded history and fallback rates; show workload, token/cost estimates, range and basis. The alternatives preview is an upper bound until review verdicts are known.

A scan request authorizes candidate detection only. Follow-up stages require an explicit user request and a selection. An explicit request to finish processing the selected findings authorizes `advance --to end`. Cost settings do not authorize additional stages.

If a stage awaits cost approval, show its saved estimate and request approval for that exact job and stage. After approval, run `cost approve job-N <stage>` and `resume --job job-N --json`. Do not approve on the user's behalf. Default threshold is $50; a prior explicit threshold/approval remains in effect. `off` disables cost gates, not stage selection. `--max-usd` is a separate runtime spending limit.

