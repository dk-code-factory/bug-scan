---
name: scan
description: Compatibility entry for bug and performance scans. Routes bug requests to bugs and performance requests to perf; follow-up stages require explicit selection.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

For bug scans follow `${CLAUDE_PLUGIN_ROOT}/skills/bugs/SKILL.md`. For performance scans follow `${CLAUDE_PLUGIN_ROOT}/skills/perf/SKILL.md`. Preserve explicit scan type, selection, commit and profile. A plain scan stops at candidates; do not automatically triage, review, find alternatives, benchmark or calibrate.

Read and apply [next-steps.md](../bugs/references/next-steps.md) whenever reporting a stopping point. Include what finished, what remains, local cost previews and exact continuation prompts. For performance results retain the underlying perf skill's per-finding score, Hot/Warm/Cold type, areas, trigger and production LOC table.
