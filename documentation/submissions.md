# Validated worker submissions

Analysis workers use the `bug_scan_submission` stdio MCP server. `submit_result({result})`
validates and persists the payload; `submission_status()` reads receipts and unresolved tasks.
Combined assessments also expose `report_progress({phase:"alternatives"})`. Progress cannot
complete a task or change its verdict. Final prose and runner exit status do not record results.

The executor owns a private Unix socket and SQLite connection. The bridge receives a private
runtime credential file, never a database handle. Session bindings hold repository, pinned commit,
operation, scan, stage, owner and assigned tasks outside worker payloads. The scan binding is
independent of the accounting operation: immediate scan stops revoke its unfinished sessions even
when calibration, init or benchmark workers charge a shared parent operation. Graceful stops let
in-flight sessions finish and sibling scans keep their sessions. Configuration is temporary:
Claude `--mcp-config`; Codex per-invocation `mcp_servers` overrides; Copilot
`--additional-mcp-config`; private scratch workspaces for Gemini, Antigravity and Cursor;
and OpenCode's isolated configuration. Shared settings and scanned repositories are not edited.

Antigravity workers run with `--no-server` and a temporary `HOME` so each worker loads its own
`~/.gemini/config/mcp_config.json`. They link the existing Antigravity unified sign-in file
and preserve the GitHub CLI configuration path for triage. User MCP servers and plugins
under the original home are unavailable in these sessions.

Gemini's scratch settings include the repository and explicit supervisor-supplied pinned-source
directories as workspace roots for native reads, including prepared verification worktrees. Scan
workers receive a pinned tracked-source mirror. The parent state directory is not included, and
source text cannot add workspace roots. Existing tool permissions remain in force.
The executor probes MCP initialization and discovery before starting a submission worker.
Failure stops the worker with a resumable diagnostic; there is no final-text fallback.

Each unresolved task has three submission attempts in the same worker session. Rejections include
`code`, `taskId`, `location`, `explanation` and `retryable`. Tool results provide equivalent JSON
in `structuredContent` and text content. Group outcomes preserve accepted siblings and retain
rejected members' leases until correction or worker completion. Identical accepted payloads return
their existing receipt; conflicting replacements, stale owners and revoked/expired sessions fail.
A receipt and the corresponding database result commit in one transaction. A worker crash after
acceptance cannot undo it. Process failures and token/cost accounting remain separate.

New additive tables: `submission_sessions`, `submission_tasks`, `submission_attempts`,
`submission_receipts`, `submission_progress`, `submission_descriptors`, `native_batches`,
and `verification_outcomes`. Credentials are hashed in the store and are not exported.
Submission sessions carry transport version 1 separately from frozen analysis profiles and scoring.
Historical final-text artifacts remain readable and are validated before recovery. Resumed unfinished
work uses tools; completed results and frozen analysis instructions are preserved.

## Native batch contract 2

Ordinary CLI JSON remains `apiVersion:1`. Workflow batch versioning is independent.
The supervising host directly calls:

```
job batch job-N --json
```

Pass the returned object (including `batchVersion:2`, `batchId`, `operation`, paths, type and
prepared `work`) to `workflows/bugs.js` or `workflows/perf.js`. Workers retain native tracker/MCP
access, investigate only their prepared tasks and submit using each descriptor's `submitArgs`
with `--file RESULT_JSON`. Validation and receipts use the same service as headless workers. Malformed JSON files consume
attempts only for unresolved tasks and persist per-task diagnostics plus the raw input and parse
error. Missing files remain ordinary read errors; accepted siblings retain their receipts.
The Workflow launches one bounded batch and returns deterministic references. Agent summaries,
empty return values and claims of success have no scheduling authority.

After the Workflow ends, the host directly calls:

```
job batch-status job-N BATCH_ID --json
```

This reads persisted status and releases unfinished members of that exact batch. Read status,
obtain the next batch through `job batch`, or explicitly resume/reprepare failed work. Do not use
agents to plan batches, count submissions or confirm releases. Old saved Workflow arguments must
be refreshed. Legacy scan/calibration/benchmark launchers likewise require `batchVersion:2` and
return operation references; their supervising host reads CLI status directly.

## Tracker matching and verification

`match prepare` returns assigned findings and candidate issues in batches with session IDs,
owners and `submitArgs`. Submit `[{taskId,result:[{tracker,key}]}]` through `match submit SESSION
--owner OWNER --file RESULT_JSON`. Empty arrays mean no match. Only assigned issue candidates may
be linked; receipt retries cannot duplicate links. Inspect persisted submission status and filings
for authoritative counts.

Generated verification prompts bind a single finding to its upstream commit. Their `run-prompt`
workers submit `{verdict:"confirmed|false_positive|wontfix",note,issue:null}` through MCP; a linked
issue uses `{number,url,kind:"filed|linked_existing"}`. `verification-submit ID --repo OWNER/REPO
--base SHA --operation OP --file RESULT_JSON` provides the same validated recording for native
workers. Publication authorization is unchanged. Submission retries must never publish again.
The supervisor reads stored outcomes and does not reconstruct updates from prose. Generic
`run-prompt` files without a verification descriptor retain ordinary prose output.

Protocol reference: https://modelcontextprotocol.io/specification/2025-06-18/server/tools
Runner references: https://code.claude.com/docs/en/cli-reference,
https://developers.openai.com/codex/mcp/,
https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference

`submission status --session ID` (or `--operation OP`) reports task attempt counts and diagnostics.
`submission export --operation OP --out FILE` writes a private artifact with submitted payloads,
rejections, receipts and process outcomes, excluding credentials. `agent_runs.submission_session_id`
and `submission_outcome` link accounting to transport state without changing analysis cache keys.

Legacy native triage uses `auto-triage batch RUN --json`, the returned prepared `work` with
`workflows/auto-triage.js`, then a direct `auto-triage batch-status RUN BATCH_ID` call. Each worker
retains native tracker access. The supervising host recovers leases from persisted batch owners;
it never asks a recovery agent whether a release succeeded.
