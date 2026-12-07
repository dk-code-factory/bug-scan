---
name: config
description: Inspect or change bug-scan configuration, including user and repository stage-cost approval thresholds.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Use `config show --json`. Set a requested threshold with `config set cost.approval-threshold-usd <N|off> --user|--repo --json`; remove that scope's override with `config unset cost.approval-threshold-usd --user|--repo --json`. Precedence: explicit operation override, repository, user, default $50. Runtime `--approval-threshold-usd <N|off|inherit>` is canonical; `--threshold-usd` and `cost-config` remain compatibility aliases. Do not change settings merely to bypass a pending approval.
