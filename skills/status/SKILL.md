---
name: status
description: Inspect or control an existing bug/performance scan or a selected-findings job without requesting new stages.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Use `status --scan N --json` or `status --job job-N --json`. Report scan progress separately from the status of explicitly requested jobs. `not_requested` means no request exists, not pending work. Completed jobs can include rejected findings or inconclusive blocked outcomes; relay those counts.

For an explicitly requested continuation use `resume --scan N --json` or `resume --job job-N --json`, optionally `--detach`. A scan resumes initial detection and its existing jobs only. For stopping use `stop` with the same target, optionally `--now`. A native worker interrupted outside the CLI may require `resume --job job-N --reclaim` after the workers have stopped. Never reclaim a live worker's task.
