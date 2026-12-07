---
name: auto-triage
description: Triage bug-scan findings with agents — split the chosen findings into groups of N (default 5), one agent per group checks each finding against the current checkout, decides real / false positive / wontfix / unsure, corrects the severity and type, estimates the production LOC of a fix and looks for an existing GitHub issue or PR, then records it all in the store. The user picks which findings (ids or filters). Use for "auto-triage the high findings", "validate findings 12 15 18", "triage everything unchecked in src/net in groups of 3". For marking states by hand use /bug-scan:triage; for reproducing and filing one finding use /bug-scan:verify.
---

# bug-scan: auto-triage

```bash
CS="node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js"
```


## Stage cost preflight

The CLI forecasts every paid stage locally, with no estimator agents. Default approval threshold:
$50 per stage. Precedence: run `--threshold-usd` → repo → user → $50. `off` disables notices and
approval gates. `cost-config [--user|--repo] --threshold-usd <N|off|inherit>` saves a setting;
`cost-config --operation <operation> --json` shows a run's effective setting and source.

Show the `COST` notice (stage, workload, tokens, best dollars, range and basis). Only the **best**
estimate strictly above the threshold requires approval. When the CLI exits 2 with `cost approval
required`, ask once about that operation/stage and wait for an explicit answer. After approval, run
`$CS cost approve <operation> <stage>` and resume the original command. Never run that command on
the user's behalf without their approval. Do not repeat the request on resume: `$CS cost status`
retains pending requests and admitted stages, including requests reached by detached runners.
Running stages finish, even if their actual cost exceeds the forecast. Existing `--max-usd` limits
remain separate. Keep other admitted stages running while one stage waits for approval.

If the plugin root above was not filled in by your agent CLI (Codex, Copilot, …), the plugin root is the directory two levels above this SKILL.md: use its absolute path wherever this file says `${CLAUDE_PLUGIN_ROOT}`.

**Codex:** `$CS` writes its store under `~/.cache/bug-scan` and starts agent CLIs that need the network, so the Codex sandbox blocks it. Run every `$CS` command outside the sandbox: request escalation (`sandbox_permissions: "require_escalated"`, proposing the prefix rule `["node", "<plugin root>/bin/bug-scan.js"]` so the user approves it once). If escalation is unavailable (approval policy `never`, e.g. `codex exec`), do not work around it: tell the user to rerun Codex with `--sandbox danger-full-access` (or approvals on).

If a bug-scan failure points to a defect in the plugin's infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` and follow that internal reporting flow as the
supervising agent. This path permits inspecting bug-scan's own code and minimal diagnostics; keep
scanned source, findings, and worker transcripts out of the report and preserve worker permissions.

Agents only read code and search GitHub; nothing is built, run or filed. Invoking this skill is the user's
opt-in to the agent fan-out it launches. Do not read source files or findings yourself.

## 1. Selection

From the user's words build the selection, then preview it:

`$CS auto-triage plan <selection> [--group-size N]`

- ids: `12 15 18` or `12,15,18` → exactly those findings.
- filters (same as `query`): `--severity high+`, `--path src/net/`, `--category leak`, `--text ...`,
  `--scan N`, `--unit u`, `--group g`, ... Already-checked findings (confirmed/not_confirmed, false_positive,
  wontfix, fixed, duplicate, linked to an issue) are skipped; "re-check"/"again" → add `--recheck`.
- nothing given → every open, unchecked finding.
- "groups of 3" → `--group-size 3` (default 5). Findings of the same file and of one dupe group stay together.

Show the user the group listing the command prints (it lists every finding id). If it selects more than 10
findings and the user did not already name the ids, ask them to confirm before starting.

## 2. Trackers for the duplicate search

The same agent that validates a finding searches for an existing report of it. `gh repo view --json
nameWithOwner,parent` in the repo: the upstream is `parent` (owner/name) if the checkout is a fork, else
`nameWithOwner` → `--repo <owner/name>`. If the project also tracks bugs in Jira (the user says so, or
`report-config dedupe_trackers` lists a `jira:` tracker) add `--jira <PROJ>`; agents search it with their Jira tool.
`start` checks that `gh` reaches the repo and refuses otherwise. Each agent reports per finding and tracker whether
its search ran (`done` with the queries) or `failed`; `render` will not file a finding without a `done` search of
every dedupe tracker. The named `bug-scan:triager` Workflow agent inherits the Claude session's
configured MCP tools, with `Edit`, `Write`, `NotebookEdit` and `Agent` denied; use Jira tools only to
search and read issues. If the plugin agent is unavailable, Workflow uses the default agent with the
host's tool permissions and the same read-only triage instructions. A printed `RUN` command
starts a separate CLI: configure the Jira connection and read-tool permissions in that runner too.
For Claude CLI, preapprove the exact Jira search/read tool names in its permission settings; the
runner's `--allowedTools` flags add preapprovals rather than hiding other tools. A connection available
only in the hosting app does not transfer to a headless CLI. Missing or denied Jira tools must be
reported as a failed search, keeping findings held.
With neither `--repo` nor `--jira` the search is skipped and those findings cannot be filed from this run.

## 3. Start and launch

`$CS auto-triage start <same selection> [--group-size N] [--repo <owner/name>] [--jira PROJ] [--concurrency N] [--model m] [--runner r] [--effort e]`
(`--concurrency` 1–32 agents at once, default 10; `--effort` reasoning effort — claude `low…max`, codex
`minimal…xhigh`, opencode any — only if the user asks, change it later with `auto-triage continue <run> --effort e`;
`--model`/`--runner` only if the user names one — the runner
otherwise is the agent CLI you are running in, as for scans). Its last lines are `RUN ...` and `NEXT {...}`.

`auto-triage start/continue` performs the stage preflight before emitting NEXT. After an approval,
run `auto-triage continue <runId>` to obtain refreshed NEXT with `costApproved:true`. Use that object
verbatim; the native Workflow retains session MCP tools for tracker searches. Headless execution
uses the same admission and normalized usage ledger.

With the `Workflow` tool and `"runner":"claude"` in NEXT:
```
Workflow({ scriptPath: "${CLAUDE_PLUGIN_ROOT}/workflows/auto-triage.js", args: <the NEXT JSON object, verbatim> })
```
then `$CS auto-triage set-run <runId> <task id from the Workflow result>`. Otherwise run the printed `RUN`
command (it detaches and returns at once). Tell the user in one line which run is going and that
`$CS auto-triage status <runId>` shows progress. Do not poll.

When the completion notification arrives: `$CS auto-triage status <runId>`. If groups are still pending
(agents failed), `$CS auto-triage continue <runId>` and launch again the same way (at most 2 more rounds). Finish with the status output's verdict line and its `duplicate search` lines — if any search FAILED or is missing,
say so prominently: those findings cannot be filed until re-triaged — plus the per-finding lines for `real` ones, and
point to `$CS query --ids <ids> --triage all --sort fix_loc` / `/bug-scan:report` for filing.

## Stop

`$CS auto-triage stop [run]` — agents stop claiming; groups in progress finish. `--now` also kills a `RUN`
runner and releases its groups. `continue` resumes.

## What gets recorded per finding

| verdict | confirmation | triage |
|---|---|---|
| real | confirmed | confirmed (if it was open) |
| false_positive | not_confirmed | false_positive |
| wontfix | confirmed | wontfix |
| unsure | not_confirmed | unchanged |

A corrected severity or type is locked against rescans with a `[severity: old → new]` / `[type: old → new]` note; `fix_loc` (estimated
production lines of a fix) is stored and sortable/filterable (`--sort fix_loc`, `--max-fix-loc N`); an existing
issue or PR is linked as `linked_existing`; the agent's reason is appended to the note as
`[auto-triage run R: verdict] ...` (dismissed findings' notes are shown to future reviewers).
`$CS auto-triage status --all` lists runs.
