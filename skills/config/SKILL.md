---
name: config
description: Inspect or change bug-scan configuration, including user and repository stage-cost approval thresholds.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Use `config show --json`. Set a requested threshold with `config set cost.approval-threshold-usd <N|off> --user|--repo --json`; remove that scope's override with `config unset cost.approval-threshold-usd --user|--repo --json`. Precedence: explicit operation override, repository, user, default $50. Use runtime `--approval-threshold-usd <N|off|inherit>` for an operation override. Do not change settings merely to bypass a pending approval.

For local runner failure limits, use `config set run.KEY N|off --user|--repo --json` or `config unset run.KEY --user|--repo --json`. Keys are `max-consecutive-failures` (positive, default 2 per lane), `max-stage-failures` (0–9, default 3 allowed per ten calls), and `daybreak-max-pct` (1–100, default 30). Each accepts a one-invocation override `--KEY N|off|inherit`. Check `results.failureLimits` for effective values and sources. JSON null means off.
