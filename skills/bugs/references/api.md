# CLI and skill API, version 1

Invoke `node <plugin-root>/bin/bug-scan.js [-C <repo>] COMMAND`. `-C` precedes the command.
`BUGSCAN_HOME=<store>` selects a store; otherwise all hosts use the shared repository store.
Use argument arrays when invoking scripts. Never interpolate user input into an unquoted shell command.

## Pipelines and explicit requests

| Type | Initial scan | Selected follow-up stages |
| --- | --- | --- |
| bugs | inventory, planning, candidate detection | triage |
| perf | source call-path discovery, candidate detection | review, then alternatives |

Bug discovery checks severity inside the reviewer session. Every candidate needs
`severity_justification`. Medium and higher trigger a per-file checklist. Answer each
question on the corresponding candidate, and provide `revised_title` and
`revised_detail` when severity changes. `findings show` includes the initial wording
and answers under `discovery`. Exact file and starting-line matches also request
`duplicate_checks` at every severity. On each requested candidate set `duplicate_check`
to `{"answer":"no"}` or answer yes with `of` copied from a supplied match reference
and an `explanation` of the shared cause. Scan status lists duplicate links under
`duplicates`. See `documentation/submissions.md` for the submission contract.

A scan stops at candidates by default. When `auto.advance` is configured (`next` or `end`) at
CLI, repository, or user scope, a completed `scan` (or `resume --scan` with no existing jobs)
automatically advances ready findings (`next` → one stage; `end` → all remaining stages).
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
     [--ingestion METHOD] [--require-ingestion]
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
Performance filters: `--recommendation assessed|retained|investigate|pending`, `--min-loc`, `--max-loc`,
`--benefit-evidence static-work-reduction|modeled|measured|unknown`.
LOC and benefit filters use the recommended proposal. When the assessment retains the current
implementation, benefit evidence is unknown and no proposal LOC range applies.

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
config set run.max-consecutive-failures N|off --user|--repo [--json]
config set run.max-stage-failures 0..9|off --user|--repo [--json]
config set run.daybreak-max-pct 1..100|off --user|--repo [--json]
config unset run.KEY --user|--repo [--json]
config set auto.report-infra-issues on|off --user|--repo [--json]
config set auto.publish-findings on|off --user|--repo [--json]
config set auto.advance off|next|end|on --user|--repo [--json]
config unset auto.KEY --user|--repo [--json]
config set cost.approval-threshold-usd N|off --user|--repo [--json]
config unset cost.approval-threshold-usd --user|--repo [--json]
```

Local review lanes and auto-triage stop after `--max-consecutive-failures` (positive integer, default 2).
Review scans separately stop at `--daybreak-max-pct` (default 30) after the minimum sample.
Stage jobs use `--max-stage-failures` (default 3 per ten calls). Each flag accepts `off`
to disable its rule for this invocation or `inherit` to follow repository, user, then default
settings. Pass flags again on resume. Inspect `results.failureLimits` by flag name without
leading dashes. JSON null means off. Retry and spending limits still apply.

Automation and pre-authorization settings follow the same precedence (CLI flag → repository →
user `$XDG_CONFIG_HOME/bug-scan/automation.json` → default `off`) and appear under
`results.automation` in `config show --json`:
- `auto.report-infra-issues` (`--auto-report-infra-issues on|off|inherit`): when `on`, `diagnostics resolve`
  defaults `authorized` to `true` (unless `--authorized false` is passed) and `chunk_split_mid_function`
  automatically files sanitized defect reports to `dk-code-factory/bug-scan` after a clean duplicate search
  with zero matches.
- `auto.publish-findings` (`--auto-publish-findings on|off|inherit`): when `on`, completed bug triage jobs
  auto-render and publish eligible duplicate-checked findings to a configured `gh:` target (skipping if no
  target is set; reporting `agent_required` for `jira:` targets), performance `verify` enables CLI
  publication, and `report`/`verify` skills skip confirmation prompts while keeping duplicate and
  uncertain-write safeguards.
- `auto.advance` (`--auto-advance off|next|end|on|inherit`, `on` aliases `end`): when `next` or `end`,
  completed `scan` / `resume --scan` runs automatically prepare and run follow-up stages on ready findings
  (including configured dedupe trackers when `auto.publish-findings` is also `on`).

The runtime cost flag is `--approval-threshold-usd`; `--threshold-usd` remains an alias.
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
| `ingestion check|show|list|set|unset|benchmark` | Code ingestion assessment per `(model, harness)`: inspect, benchmark, or set the preferred ingestion method. |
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

Native triage requires a fresh `auto-triage batch RUN --json` descriptor; its persisted owners make
replay deterministic. The host reads `auto-triage batch-status RUN BATCH_ID` directly after the batch.
Old NEXT objects and previous batch contracts must be refreshed before launch.

```json
{"apiVersion":1,"scanId":15,"jobs":[{"jobId":"job-3","status":"completed","counts":{"selected":2,"completed":2,"failed":0,"blocked":0},"results":[]}],"nextActions":[]}
```

A job can contain multiple stages, so its `results[].stage` identifies each task; no single job stage
is assumed. Responses may also contain `selection`, `results`, `estimates`, `type`, `commit`, or
`error:{code,message,details}`. Error codes include `selection_required`, `invalid_selection`,
`prerequisite_missing`, `approval_required`, `already_exists`, `already_running`,
`configuration_required`, `ownership_lost`, `invalid_evidence`, `budget_exhausted`, `not_found`.
`nextActions` use `{command,args:[...]}`; callers do not parse shell snippets.

Analysis results use validated tool submissions, with three attempts per unresolved task in the
same worker session. Accepted siblings persist; rejected members remain owned for correction.
Receipts and results commit atomically. Final response text has no completion authority.

For headless follow-up jobs, a worker that exits successfully without attempting
submission gets up to two fresh sessions. The same limit applies to submission
server startup failures and rate limits. Rate limits delay retries by one and
then two seconds. Each worker call counts toward spend, and each retry checks
the saved budget. Validation errors stay within the original session.

By default, when more than three of the last ten calls fail across a job's lanes, the runner
stops scheduling and lets active workers finish. Use `status --job job-N --json`
to check the saved error and unfinished tasks. Failed sessions include diagnostic
metadata in `process_json` with the MCP preflight result, worker duration, and
stream sizes and signals. The preflight checks the bridge independently of the
worker. It cannot establish whether the model saw the tools. After resolving
the failure, `resume --job job-N --json` starts a new failure window and keeps
completed results.

Native Workflows use separately versioned batch contract 2. The supervising host directly runs
`job batch job-N --json`, passes that prepared object to `workflows/bugs.js` or `workflows/perf.js`,
then directly runs `job batch-status job-N BATCH_ID --json` after the Workflow ends. Read persisted
status before obtaining another batch. The Workflow returns deterministic operation/batch references,
never an agent-generated status envelope. Empty or misleading agent summaries have no effect.
Old saved arguments must be refreshed. Native workers retain host tracker/MCP tools and submit using
the descriptor's `submitArgs` with `--file RESULT_JSON`; grouped results are `[{taskId,result}]` and
corrections can include only unresolved tasks. Check accepted receipts and per-task diagnostics.
Every final bug triage result requires `severity_justification`. For a
`reassessment_required` outcome, investigate the returned checklist and resubmit
the full unresolved result with `reassessment` containing each exact question once,
an `answer` of `yes` or `no`, and an `explanation` for each yes. Answer no for
unverified claims. Checklist requests leave the validation attempt budget unchanged.
When severity changes from detection or the first submission, supply a neutral
`revised_title` and a `revised_detail` covering the trigger, verified impact and limits.
The existing direct `job plan|claim|submit|release` commands remain available for compatibility.
Models, selection, prompts, scoring, cost approval and ownership remain bound to the prepared job.
See `documentation/submissions.md` for persistence tables, transport and recovery.

## Skill entries

`bugs` and `perf` own their respective pipelines. `findings`, `status`, `compare`, `profiles`,
`benchmark`, `calibrate`, `ingestion`, `config`, `cost`, `memo`, `verify` and `report` cover supporting operations.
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

## Repository memo

```text
memo show --json
memo create-if-missing [--profile REF] [--commit REV | --scan N] --json
memo regenerate [--profile REF] [--commit REV | --scan N] --json
memo edit --if-version N --file PATH [--commit REV] --json
```

Show returns ready or missing. `create-if-missing` reuses the saved memo or creates the first one. `regenerate` runs a new agent even when a memo exists. A concurrent writer yields busy during generation. Retry `memo create-if-missing` after the writer finishes. Results include apiVersion, status, memo, questions, jobs and nextActions. A memo contains version, commit, updated, text, bytes and reviewers. The source commit records provenance and does not expire the memo. Generation uses a single read-only worker, charged under verification. Profile and cost threshold overrides apply to generation.

Edit replaces the Markdown using the last observed version (0 for first import). Use `--file -` for stdin. Read again on conflict. Without --commit the previous source revision is preserved. New scans freeze memos up to 3200 UTF-8 bytes. New bug triage jobs freeze memos up to 6400 bytes. These limits approximate 1000 and 2000 tokens without a tokenizer dependency. Grouped workers see one copy. Old jobs and repeated scans retain their snapshots. A new version prevents sharing or reusing triage across versions. It does not schedule work or clear incremental file history. Use an explicit forced scan to reassess unchanged files. Keep only sanitized operational facts suitable for sharing with the configured model.

## Ingestion assessment

```text
ingestion check [--profile REF | --runner R --model M [--effort E]] [--ingestion METHOD[@Nkb]] --json
ingestion list --json
ingestion set <method[@Nkb]> [--chunk-kb N] [--profile REF | --runner R --model M [--effort E]] [--user|--repo] [--note TEXT] --json
ingestion unset [--profile REF | --runner R --model M [--effort E]] [--user|--repo] --json
ingestion benchmark [start] [--profile REF | --runner R --model M [--effort E]]
                    [--files f1,f2] [--modes core|all|sizes|m1,m2] [--chunk-sizes 24,48] [--commit REV]
                    [--verify|--no-verify] [--verifier-model M] [--truth FILE]
                    [--user|--repo] [--dry-run|--prepare] --json
ingestion benchmark status|resume|report|pick|export [ID] [METHOD[@Nkb]] [--chunk-kb N] [--truth FILE] [--user|--repo] --json
```

Supported methods are a 2×2 orthogonal matrix — `inline-isolated`, `inline-with-tools`,
`func-chunks-no-tools`, and `func-chunks-with-tools` — plus the unassessed `default` fallback.
Precedence is explicit `--ingestion` override -> repository store (`config` table) -> user store
(`$XDG_CONFIG_HOME/bug-scan/ingestion-assessments.json`) -> shipped registry (`config/ingestion-defaults.json`)
-> unassessed (`status: "assessment_required"`, `assessment_required: true`, `method: "default"`).
`ingestion check` also surfaces non-blocking `stale: true` when `runnerVersion` or `promptVersion` changes.

When an assessment exists for a `(model, harness)` pair, `scan` automatically runs the exact same
stage-1 variant executor as `ingestion benchmark` (identical prompt, function-boundary chunker,
harness tool/system-prompt stripping, isolated cwd with zero path/filename leakage in `inline-isolated`
and `func-chunks-no-tools`, and minimal 3-field parser). When no assessment exists, `scan --require-ingestion`
fails with `error.code: "ingestion_assessment_required"` plus structured `choices` and `nextActions`;
interactive TTY scans prompt the user to either run `ingestion benchmark` or proceed with `default`
(`func-chunks-no-tools@24kb` on `agy`, `func-chunks-with-tools@24kb` on other harnesses; still advises
benchmarking). Benchmark runs persist trials and pooled cross-mode candidate clusters in SQLite
(`ingestion_benchmarks`, `ingestion_trials`, `ingestion_clusters`), optionally verify pooled clusters
via blinded `--verify` or `--truth`, and select the mode maximizing real/distinct findings uncovered
rather than minimizing false positives.

If a chunked reviewer reports a mid-function cut (`CHUNK_SPLIT_ERROR | <start|end|both> | <reason>`),
the scan or benchmark aborts with `error.code: "chunk_split_mid_function"`, records a sanitized
`plugin_defect` diagnostic, checks `dk-code-factory/bug-scan` for duplicate open/closed issues and
PRs, and returns `duplicateFound`, `existingIssues`, `askUserToFileBug`, `draft`, `promptToUser`,
and `nextActions` (adding `--authorized true` only after explicit user approval).
