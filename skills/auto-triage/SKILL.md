---
name: auto-triage
description: Compatibility entry for explicitly triaging selected bug findings with independent workers.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Follow `${CLAUDE_PLUGIN_ROOT}/skills/bugs/SKILL.md` for the explicitly requested triage operation. Use `advance --scan N` with the selected IDs or filters. If the scan is ambiguous, inspect status and ask which scan; do not invent a selection. Performance review and alternatives belong to `${CLAUDE_PLUGIN_ROOT}/skills/perf/SKILL.md`. The old `auto-triage` CLI and native Workflow remain available for retained legacy runs.
