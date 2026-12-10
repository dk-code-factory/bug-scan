---
name: bugs
description: Scan for bugs and explicitly triage selected findings. Use for repository bug scans, continuing a bug scan, or advancing chosen bug findings.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Read and apply [next-steps.md](references/next-steps.md) at every stopping point, including discovery, candidates, follow-up results, approval waits and interruptions. Explain completed and remaining analysis, preview remaining costs locally and provide copyable prompts bound to the saved scan, findings or job.

Run `scan --type bugs --json` (add the user's profile, scope selection through a profile, concurrency, commit or detach options). Without a saved profile the CLI can use the host's available model; model benchmarking and chunk calibration are optional, separately requested work.

The bug pipeline is `scan → triage`. A normal scan stops after detection. To triage selected findings use `advance --scan N --ids 12,15 --json`, filters, or `--all-ready` when the user explicitly selects all ready findings. `--to end` also finishes bug triage in one request. `--dry-run` previews destinations and cost without creating a job.

For preparation without execution use `--prepare`. The returned job owns its selection and configuration. `resume --job job-N --json` resumes that job; it does not select newly discovered findings. `status` and `stop` accept either `--job job-N` or `--scan N`. A scan target controls its existing jobs as well as initial scanning.

Triage runs independent source-only workers against the scan's pinned commit, corrects severity/type, estimates production fix LOC and records tracker search outcomes. Pass `--trackers gh:owner/repo,jira:PROJ` when those sources are requested. On hosts with native Workflow agents and tracker MCP tools, use `${CLAUDE_PLUGIN_ROOT}/workflows/bugs.js` with `{apiVersion:1,cliPath,repoPath,storePath?,jobId}` for the prepared job. Native workers claim and submit through the same ownership and validation gates. Do not file issues during triage.

A scan request authorizes candidate detection only. Follow-up stages require an explicit user request and a selection. An explicit request to finish processing the selected findings authorizes `advance --to end`. Cost settings do not authorize additional stages.

If a stage awaits cost approval, show its saved estimate and request approval for that exact job and stage. After approval, run `cost approve job-N <stage>` and `resume --job job-N --json`. Do not approve on the user's behalf. Default threshold is $50; a prior explicit threshold/approval remains in effect. `off` disables cost gates, not stage selection. `--max-usd` is a separate runtime spending limit.

