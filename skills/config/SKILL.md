---
name: config
description: Inspect or change bug-scan configuration, including user and repository stage-cost approval thresholds.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Use `config show --json`. Set a requested threshold with `config set cost.approval-threshold-usd <N|off> --user|--repo --json`; remove that scope's override with `config unset cost.approval-threshold-usd --user|--repo --json`. Precedence: explicit operation override, repository, user, default $50. Use runtime `--approval-threshold-usd <N|off|inherit>` for an operation override. Do not change settings merely to bypass a pending approval.

For local runner failure limits, use `config set run.KEY N|off --user|--repo --json` or `config unset run.KEY --user|--repo --json`. Keys are `max-consecutive-failures` (positive, default 2 per lane), `max-stage-failures` (0–9, default 3 allowed per ten calls), and `daybreak-max-pct` (1–100, default 30). Each accepts a one-invocation override `--KEY N|off|inherit`. Check `results.failureLimits` for effective values and sources. JSON null means off.

For automation and pre-authorization controls, use `config set auto.KEY VALUE --user|--repo --json` or `config unset auto.KEY --user|--repo --json`. Precedence is CLI flag → repository → user (`$XDG_CONFIG_HOME/bug-scan/automation.json`) → default (`off`). Keys:
* `auto.report-infra-issues` (`on|off`, default `off`, CLI `--auto-report-infra-issues on|off|inherit`) — pre-authorizes filing confirmed, sanitized `bug-scan` plugin defects to `dk-code-factory/bug-scan` after a clean duplicate search (applies to `diagnostics resolve` and `chunk_split_mid_function` aborts).
* `auto.publish-findings` (`on|off`, default `off`, CLI `--auto-publish-findings on|off|inherit`) — pre-authorizes publishing eligible, duplicate-checked repository findings without a confirmation pause (auto-renders and calls `file-gh` for configured `gh:` targets after bug triage completes, enables CLI publication for performance `verify`, and authorizes agent Jira/GitHub publishing in `report`/`verify`).
* `auto.advance` (`off|next|end|on`, default `off`, CLI `--auto-advance off|next|end|on|inherit`; `on` aliases `end`) — automatically advances ready findings after a `scan` (or `resume --scan`) completes (`next`: one stage — `triage` for bugs, `review` for perf; `end`: all remaining stages).

Check `results.automation` in `config show --json` for effective values and sources.
