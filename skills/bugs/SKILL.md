---
name: bugs
description: Scan for bugs and explicitly triage selected findings. Use for repository bug scans, continuing a bug scan, or advancing chosen bug findings.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

On every operation failure or nonempty `diagnostics` response, automatically read and follow
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` as the supervising agent. Diagnose grouped failures,
search existing reports and check verified release containment without waiting for another user request.
Reporting uses existing infrastructure-report authorization; diagnosis never completes or reclaims failed work.


Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Read and apply [next-steps.md](references/next-steps.md) at every stopping point, including discovery, candidates, follow-up results, approval waits and interruptions. Explain completed and remaining analysis, preview remaining costs locally and provide copyable prompts bound to the saved scan, findings or job.

Choose the operation from the user's request before running a command. Starting a scan, resuming saved work and triaging findings are separate operations:

| Request | Command |
| --- | --- |
| Start a bug scan | `scan --type bugs --json` |
| Continue an existing scan or job | `resume --scan N --json` or `resume --job job-N --json` |
| Triage selected findings | `advance --scan N --ids 12,15 --to triage --json` |
| Finish selected analysis | `advance --scan N --ids 12,15 --to end --json` |
| Inspect progress or stop work | Follow the status skill; use `status` or `stop` with the saved scan/job target |
| Mark findings or change their classification | Follow the findings skill for manual annotations |

Before the first requested bug scan or new triage in this repository, follow the **Generate once** procedure in `${CLAUDE_PLUGIN_ROOT}/skills/memo/SKILL.md`. Run `memo create-if-missing --json` before each new scan or triage job. Forward the selected profile and commit for a new scan, or use `--scan N` for triage. Forward any explicit cost threshold. Only the first cache miss launches one context agent. Show its inferred assumptions so the user can correct anything inaccurate; pause to ask and save answers before preparing workers only when genuinely uninferrable material questions remain. Do not generate for inspection, estimates, dry runs, preparation only, resume, or exact repeat. Prepared work keeps its original context. Use the memo skill for explicit show, edit or redo requests.

Before starting a new bug scan (not for inspection, dry runs, resume, triage, or exact repeat), check code ingestion assessment with `ingestion check [--profile REF] --json` (see `${CLAUDE_PLUGIN_ROOT}/skills/ingestion/SKILL.md`). When an assessment exists (`assessed: true`), `scan` automatically uses the picked ingestion method. When `assessment_required` is `true`, ask the user whether to run `ingestion benchmark` for that `(model, harness)` pair or proceed with `--ingestion default`, explicitly advising that default ingestion may be suboptimal and can miss real findings on large files (at the ingestion stage, real-bug recall matters rather than FP count). Do not start the scan until the user chooses.

For a new scan, add the user's profile, scope selection through a profile, concurrency, commit or detach options. Without a saved profile the CLI can use the host's available model; model benchmarking and chunk calibration are optional, separately requested work. Do not start or restart scanning for a continuation or triage request. If the saved scan is ambiguous, inspect stored scans and ask which one; do not invent a selection.

The bug pipeline is `scan → triage`. A normal scan stops after detection. To triage selected findings use `advance --scan N --ids 12,15 --json`, filters, or `--all-ready` when the user explicitly selects all ready findings. `--to end` also finishes bug triage in one request. `--dry-run` previews destinations and cost without creating a job.

For preparation without execution use `--prepare`: `scan` saves a scan, while `advance` saves a job owning its selection and configuration. Resume an unfinished matching job with `resume --job job-N --json` instead of creating another batch; it does not select newly discovered findings. `status` and `stop` accept either `--job job-N` or `--scan N`. A scan target controls its existing jobs as well as initial scanning.

Triage runs independent source-only workers against the scan's pinned commit, corrects severity/type, estimates production fix LOC and records tracker search outcomes. Pass `--trackers gh:owner/repo,jira:PROJ` when those sources are requested. On hosts with native Workflow agents and tracker MCP tools, use `${CLAUDE_PLUGIN_ROOT}/workflows/bugs.js` with the prepared descriptor returned by a direct supervising-host `$CS job batch job-N --json` call (batchVersion 2) for the prepared job. Native workers claim and submit through the same ownership and validation gates. Do not file issues during triage.

A scan request authorizes candidate detection only unless `auto.advance` (`next` or `end`, checked via `config show --json` → `results.automation.advance`) is configured at user, repository, or CLI scope. Otherwise follow-up stages require an explicit user request and a selection. An explicit request to finish processing the selected findings authorizes `advance --to end`. Cost settings do not authorize additional stages.

If a stage awaits cost approval, show its saved estimate and request approval for that exact job and stage. After approval, run `cost approve job-N <stage>` and `resume --job job-N --json`. Do not approve on the user's behalf. Default threshold is $50; a prior explicit threshold/approval remains in effect. `off` disables cost gates, not stage selection. `--max-usd` is a separate runtime spending limit.

After each native Workflow batch, directly run `$CS job batch-status job-N BATCH_ID --json`, read stored status and obtain the next batch with `job batch`. Ignore agent summaries, submitted flags and release claims. Never use bookkeeping agents. Old saved Workflow arguments require refreshed preparation. See `documentation/submissions.md` for receipts and transport diagnostics.
