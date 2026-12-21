# CLI and skill API, version 1

Invoke `node <plugin-root>/bin/bug-scan.js [-C <repo>] COMMAND`. `-C` precedes the command.
`BUGSCAN_HOME=<store>` selects a store; otherwise all hosts use the shared repository store.
Use argument arrays when invoking scripts. Never interpolate user input into an unquoted shell command.

## Pipelines and explicit requests

| Type | Initial scan | Selected follow-up stages |
| --- | --- | --- |
| bugs | inventory, planning, candidate detection | triage |
| perf | source call-path discovery, candidate detection | review, then alternatives |

A scan always stops at candidates. It never requests triage, independent review or alternatives.
Model benchmarking and chunk calibration are optional operations, never automatic prerequisites.

`advance` defaults to one next stage **per finding**. It resolves mixed states automatically:
new perf candidates go to review, and confirmed reviewed findings go to alternatives.
`--to end` requests all remaining stages for the selected findings. It performs review then
alternatives for confirmed findings only. Rejected findings stop. Inconclusive findings are
reported as blocked; they do not receive alternatives. A bug batch needs one advance to finish triage.
A new perf candidate needs two ordinary advances, or one advance with `--to end`.

The CLI freezes selection, scan/commit, stage configurations and destination in a persisted job.
Resuming an end job keeps that target and selection, including across stage cost approvals.
New findings never join an existing job. Successful matching tasks are reused; concurrent batches
share matching queued/running tasks. Resume the owning job when shared work is waiting.
Use `--rerun` for a fresh historical result. It defaults to review (perf) or triage (bugs);
`--to alternatives --rerun` repeats alternatives for the current confirmed review.
Alternatives reference a particular review task. A later completed review makes old alternatives
historical. Completed results are append-only; mutable task leases hold execution state.

Bug triage selections include an `action` of `run`, `reuse`, `share`, or `skip`. `reuse` and `share`
include a `source` with `scanId`, `commit`, `jobId`, and `taskId`. A reused verdict keeps the
current finding annotations and adds no spend to the new job. The owning job keeps the claims,
costs, and retries for shared work. Only `run` selections contribute to cost estimates and worker
groups.

Triage reuses the latest conclusive verdict for the same finding ID, reported path, line range,
category, and normalized title. A reopened finding or incomplete report needs fresh review.
Every requested `--trackers` search must have succeeded. When `--profile` is given, its execution
configuration must match. Reuse across commits requires validated citations and matching Git blob
IDs and modes for the reported and cited files. Use `--ids ... --rerun` to check changes outside
those files or force fresh triage for a finding marked duplicate.

## Start and control

```text
scan [--type bugs|perf] [--profile REF] [--commit REV] [--label NAME]
     [--force] [--force-path GLOB] [--concurrency N] [--max-usd N]
     [--approval-threshold-usd N|off|inherit] [--prepare|--detach|--dry-run] [--json]
advance --scan REF (--ids ID,ID | FILTERS | --all-ready)
        [--to end|triage|review|alternatives] [--profile STAGE_PROFILE]
        [--concurrency N] [--group-size N] [--trackers TRACKER,...] [--rerun] [--max-usd N]
        [--approval-threshold-usd N|off|inherit] [--prepare|--detach|--dry-run] [--json]
status (--scan REF | --job job-N) [--json]
resume (--scan REF | --job job-N) [--detach|--prepare] [--reclaim] [--max-usd N|off] [--json]
stop (--scan REF | --job job-N) [--now] [--json]
restart --scan REF [--commit REV] [--prepare|--detach|--dry-run] [--json]
repeat --scan REF [--prepare|--detach|--dry-run] [--json]
```

Default type is bugs. An existing open scan returns `already_exists`, its ID, and available actions;
it never silently switches commits. Restart uses HEAD (or explicit revision); repeat uses the original
commit and frozen profile/plan. Both request initial scanning only. A stage profile must declare the
same type and stage. For `--to end`, an explicitly supplied stage profile applies to the initial
destination. The job gets the remaining stage's model and prompt from the scan defaults.

`--dry-run` previews destinations and estimates without creating a job or launching agents.
`--prepare` saves work without launching it. `--group-size` defaults to 5 for triage (1–50);
review and alternatives use one independent worker per finding. The job's parallel worker limit
comes from `advance --concurrency`, the selected stage profile's `--validation-concurrency`, the scan
profile's `--validation-concurrency`, or 3, in that order. It is exposed as `execution.concurrency`
and saved with the job for resume. All stages in a job share that worker limit. Worker source is the
pinned commit, even when the checkout changes.

A scan control target includes its initial scan and existing stage jobs. A job target controls
only that batch. Graceful stop accepts in-flight validated results; `--now` also terminates the
verified headless runner. After an interrupted native Workflow, stop its workers before
`resume --job job-N --prepare --reclaim` and reinvoking the Workflow. Never reclaim live workers.

Job states: prepared, queued, running, awaiting_approval, completed, stopped, failed.
Task states: queued, running, completed, failed. A missing stage is `not_requested`, never pending.
Completed means the requested work has finished; inspect outcomes and blocked counts to distinguish
confirmed, rejected and inconclusive results.

New perf jobs use stage protocol v3. Every `assessed` alternative requires complete finite numerical
resource and production-LOC inputs and a computed score. Invalid submissions cannot complete the
task or write partial stage/score records. Successful submission returns `result.scoring` with each
alternative's score and breakdown and atomically persists it in `perf_scores` with the stage result.
Source-operation models are allowed with explicit workloads, weights and allocation assumptions;
unsupported models must remain `unresolved`. Earlier jobs retain their frozen protocol and may have
historical null scores. Default tables and skill responses include score/state, hot-path type and
all assigned areas, including for unresolved or historical results.

## Findings and selection

```text
findings list --scan REF [FILTERS] [--format table|md|json|csv] [--out FILE] [--json]
findings show ID --scan REF [--json]
findings update --triage STATE --ids ID,ID [--json]
findings confirm confirmed|not_confirmed|unchecked --ids ID,ID [--json]
findings retype TYPE --ids ID,ID [--json]
findings duplicates ...                 # existing duplicate management operations
findings link|unlink|sync-issues ...    # existing tracker bookkeeping operations
```

Shared selection: `--ids`, `--severity` (including `high+`), `--category`, `--path`, `--text`,
`--triage`, `--confirmation`, `--ready-for triage|review|alternatives`, `--reported`, `--unreported`,
`--type` (finding type), `--min-confidence`, `--limit`. Filters combine with AND; comma lists within
a filter combine with OR. Explicit IDs outside the chosen scan or filters are errors.
For bugs, `--ready-for triage` selects findings awaiting a verdict, including work that can be
shared. It accepts the same tracker and triage profile options as `advance`.
Performance filters: `--recommendation assessed|investigate|pending`, `--min-loc`, `--max-loc`,
`--benefit-evidence static-work-reduction|modeled|measured|unknown`.

Full details contain the original scan observation, current stages and complete result history.
Manual annotations are separate from independent stage results; manually confirming a candidate
does not create a review or bypass the prerequisite for alternatives. Reports and tracker linking
remain explicit operations. Canonical JSON and exports have no implicit row truncation.

## Cost and configuration

```text
cost estimate --scan REF (--ids ...|FILTERS|--all-ready) [--to end|STAGE] [--json]
cost status (--scan REF|--job job-N) [--json]
cost approve job-N [STAGE]
config show [--json]
config set cost.approval-threshold-usd N|off --user|--repo [--json]
config unset cost.approval-threshold-usd --user|--repo [--json]
```

The runtime flag is `--approval-threshold-usd`; `--threshold-usd` remains an alias.
Precedence is operation override, repository, user, default $50. `inherit` removes the operation
override; `off` disables cost gates. Only a best estimate strictly over the threshold needs approval.
The pending estimate, scope and approval are persisted per job/stage. `cost approve job-N` works
when exactly one stage is pending; otherwise name the stage. Approve only after explicit user
approval, then resume. An end request still crosses separate review and alternatives cost gates.
Cost approval does not enlarge selection or request additional stages. Admitted independent work
can proceed while another stage waits. `--max-usd` limits recorded job spend between worker starts;
in-flight work can exceed it, and unpriced usage remains unknown. Raise a reached job limit explicitly
with `resume --job job-N --max-usd N` (or `off`); this preserves the original selection, results and
profile snapshot, and saves a separate runtime budget override.

End previews include all remaining stages; alternatives costs are an upper bound until review.
No estimator agents run. Estimates report tokens, dollars, range and historical/fallback basis.

## Supporting commands and compatibility

| Canonical entry | Purpose / compatibility |
| --- | --- |
| `profile register NAME --type bugs|perf --stage STAGE --prompt P --model M` | Immutable stage-specific configuration. Valid pairs: bugs scan/triage; perf scan/review/alternatives. |
| `profile list|show|diff|default|retire` | Existing profile management, including frozen model/effort/scope/runner args. |
| `prompt add|list|show|remove` | Prompt library (`rm` remains supported). Type is explicit, independent of prompt name. |
| `scans list|show|label|remove` | Stored scan management (`rm` remains supported). Scans with stage jobs are retained for history. |
| `compare --scans A,B` | Compare stored scans; old positional syntax remains. |
| `benchmark models start|status|resume|report|pick` | Optional model benchmark (`init` remains supported). Resume executes retained model/chunk rounds. |
| `calibrate start|status|resume|report|set` | Optional chunk calibration (`run` remains supported). |
| `verify --scan N --ids ... --repo OWNER/REPO --base SHA --worktree DIR` | Prepare independent upstream verification prompts, without executing or changing stage history. The verify skill runs fresh verification agents. |
| `report prepare|show|publish` | Prepare drafts, inspect drafts, explicitly publish GitHub drafts (`render`, `drafts`, `file-gh` aliases). Jira publication uses the existing report skill/tools. |
| `install|uninstall|upgrade|runners|doctor` | Installation, cache migration, runner discovery. Doctor reports runner capabilities. |

Legacy `start`, `continue`, `run`, `perf scan`, `auto-triage`, `query`, `show`, `cost-config`, `init`
and the internal claim/submit endpoints remain available for stored workflows. Ordinary `perf scan`
also stops at candidates. The explicitly invoked performance strategy experiment retains its frozen
combined assessment procedure for comparable historical benchmark reports; it is not an ordinary scan.
Legacy text commands retain their output format. New canonical commands return the versioned envelope.

## JSON and Workflow scripts

For a first native launch, read the installed `workflows/<entry>.js` and pass its exact contents as
`Workflow({script: <file contents>, args: <prepared args object>})`. This applies to `scan`, `init`,
`calibrate`, legacy `auto-triage`, `bugs` and `perf`. Do not pass a plugin-cache path as `scriptPath`:
the host may reject paths outside its readable project directories. Inline scripts avoid copying
files into the scanned repository or expanding the session's allowed directories. If the host
cannot read the installed script or lacks Workflow, use the CLI runner for the persisted job.
For same-session resume, retain the host-returned `scriptPath`, run ID and original args and pass
`resumeFromRunId`; do not substitute an installed script path or regenerate args during replay.

Legacy auto-triage NEXT objects include a CLI-generated `ownerPrefix`. The script uses this prefix
and its attempt counter so replay repeats the same claim and release commands without clock or
random calls. Each independent launch needs a fresh NEXT from `auto-triage start` or
`auto-triage continue <runId>`; never launch the same saved NEXT concurrently. Old saved NEXT without
the prefix must be refreshed before launch. After interruption, stop live workers before using
`auto-triage continue <runId> --reclaim`; a normal continue does not release live claims.

```json
{"apiVersion":1,"scanId":15,"jobs":[{"jobId":"job-3","status":"completed","counts":{"selected":2,"completed":2,"failed":0,"blocked":0},"results":[]}],"nextActions":[]}
```

A job can contain multiple stages, so its `results[].stage` identifies each task; no single job stage
is assumed. Responses may also contain `selection`, `results`, `estimates`, `type`, `commit`, or
`error:{code,message,details}`. Error codes include `selection_required`, `invalid_selection`,
`prerequisite_missing`, `approval_required`, `already_exists`, `already_running`,
`configuration_required`, `ownership_lost`, `invalid_evidence`, `budget_exhausted`, `not_found`.
`nextActions` use `{command,args:[...]}`; callers do not parse shell snippets.

Grouped `job submit job-N group --owner TOKEN` accepts one `{taskId,result}` per claimed
task. Use the internal integer from the `== TASK N ==` heading, never the finding ID;
numeric strings are also accepted. Missing, duplicate, malformed or unexpected IDs return
`invalid_result` with the expected IDs and leave the lease intact. With valid task mapping,
`invalid_result` and `invalid_evidence` validation failures produce per-task outcomes:
valid tasks complete, while rejected tasks fail independently with a diagnostic naming
the task and validation code. Unexpected errors abort the submission. Check each returned
task's `status` and `error`; a successful submission can contain failed tasks. Resume
retries failed tasks without discarding completed siblings. An individual task failure
does not make an otherwise active job terminal while queued or running tasks remain,
so polling cannot stop later batches. Explicit stops and runner errors can still end a job.

Both `workflows/bugs.js` and `workflows/perf.js` accept exactly:

```json
{"apiVersion":1,"cliPath":"/plugin/bin/bug-scan.js","repoPath":"/repo","storePath":"/optional/store","jobId":"job-3"}
```

Jobs own selection, destination, models, prompts, concurrency and approval records. Native Workflow
workers preserve host tracker/MCP access for Claude stage models. Other frozen runners use CLI
resume; the native entry returns capability_missing instead of silently changing models. Each task has a fresh agent, source-only instructions,
validated evidence and an ownership token. A Workflow returns the same versioned status envelope.
Native helper API:

```text
job plan job-N --json
job claim job-N --owner TOKEN [--stage STAGE] [--group] --json
job submit job-N TASK_ID|group --owner TOKEN [--file RESULT_JSON] --json
job release job-N --owner TOKEN --json
```

Plan returns admitted work descriptors with `claimArgs` arrays and frozen model/effort. Claim returns
`task:null` when no work remains, otherwise a task prompt, task IDs and `submitArgs` array. A grouped
triage reply is `[{taskId,result},...]` covering exactly the owned tasks; a single reply is the stage
result object. Group submission is atomic. Ownership and pinned evidence are checked again at submit.
Releasing returns only that owner's uncompleted tasks to the queue. Failed responses are retained
privately for recovery; validated completed results cannot be replaced.

## Skill entries

`bugs` and `perf` own their respective pipelines. `findings`, `status`, `compare`, `profiles`,
`benchmark`, `calibrate`, `config`, `cost`, `verify` and `report` cover supporting operations.
`findings` owns manual disposition, confirmation and type updates; `dupes` manages duplicate groups
and tracker matching. Independent bug triage belongs to `bugs`; performance review and alternatives
belong to `perf`. Settings belong to `config`. There are no compatibility skill entries. No skill
automatically requests the expensive follow-up stages.

Performance area selection: `scan --type perf` returns a saved catalog and `performance.selection_required` until `resume --scan N --hot-paths ID,ID|all`. Inspect it with `perf areas --scan N --json`. Selection freezes at candidate detection; repeat preserves it. Performance list filters include `--area`, `--scoring-type Hot|Warm|Cold`, `--component`, `--group-by component`, and `--sort score:asc|desc`. The default is score descending with unavailable values last. Detail JSON exposes `scoring` (policy version, baseline, selected fix, alternatives, resource totals/assumptions/breakdown and stage identities). Estimated and negative scores remain explicit; unresolved results are unavailable. Reading findings never computes scores. Explicit review/alternatives reruns enrich old observations without a repository rescan.

## Infrastructure diagnostics

Scan, selected-stage and status responses include `diagnostics` and a diagnostics next action when
failures need supervisor assessment. Error envelopes preserve the original error and recovery actions.
The internal [reporting procedure](../../report-issue/references/supervision.md) defines diagnosis,
publication authorization, persistent duplicate/uncertain-write handling and release verification.
Use `diagnostics list [--scan N|--job job-N] --json`, `inspect SIGNATURE`, `assess SIGNATURE --file FILE`,
`search SIGNATURE`, and `resolve SIGNATURE --match URL|none --rationale TEXT [--fix PR]
[--authorized true]`. These commands never change scan/job/task success, claims or recovery state.
