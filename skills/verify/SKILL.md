---
name: verify
description: Double-check a single bug-scan finding (or each of several, separately) against the upstream repository's default branch in a fresh agent with no inherited context — reproduce it if possible, search for existing GitHub issues/PRs, file an issue only when the user authorizes publication and it is real and new, and record the outcome (confirmed + issue link, linked to an existing report, false_positive or wontfix with the reason) so it is never investigated again. Use for "verify finding 12", "is #8 real? file it if so", "double check the high findings and open issues".
---

# bug-scan: verify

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

Use the permissions available in the current host. Request escalation only if an actual operation is blocked and escalation is available.

If a bug-scan failure points to a defect in the plugin's infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` and follow that internal reporting flow as the
supervising agent. This path permits inspecting bug-scan's own code and minimal diagnostics; keep
scanned source, findings, and worker transcripts out of the report and preserve worker permissions.

Performance findings use the source-only branch of `verify-prompt`: never run target tests, builds,
profiling, applications or reproductions, and never modify target files. Source confirmation does
not validate a fix proposal or measure runtime benefit. Use `perf show <id>` to retain its separate
assessment/proposal context; a verification on a new commit does not update old scan assessments.

For each finding id the user gives (one agent per finding, never batched into one agent):

1. `$CS show <id>`. If it is already `false_positive`/`wontfix` or already has an issue link, say so and skip
   it unless the user explicitly asks to re-check.
2. Upstream repo and base (once per run): in the scanned repo, `gh repo view --json nameWithOwner,parent` —
   the upstream is `parent` (owner/name) if the checkout is a fork, else `nameWithOwner`. Then take the branch from
   the upstream itself: `gh repo view <upstream> --json defaultBranchRef -q .defaultBranchRef.name` (a fork's
   default branch may differ). `git fetch https://github.com/<upstream>.git <that branch>` and
   `BASE=$(git rev-parse FETCH_HEAD)` (full sha).
   Findings are verified on the upstream default branch, not on the scanned checkout (which may be a branch).
3. Worktree per finding: `git worktree add --detach <scratchpad>/verify-<id> $BASE`.
4. Prompt: `$CS verify-prompt <id> --repo <upstream> --base $BASE --worktree <that dir> > <scratchpad>/verify-<id>.md`.
5. Start a fresh agent on the prompt file and nothing else — no summary of this conversation, so it starts with
   no inherited context. Several findings → one agent per finding, started together.
   - For verification only, run `$CS run-prompt <scratchpad>/verify-<id>.md` without `--full`.
     This requests read-only source inspection and records the verdict without publishing an issue.
   - Add `--full` only when the user explicitly authorized public filing for that finding and repository,
     or when `$CS config show --json` reports `results.automation['publish-findings'].value === true`
     (which also enables CLI publication for source-only performance verification automatically).
     Cost approval alone never authorizes publication. Before starting full bug verification without
     `auto.publish-findings`, tell the user that full bug verification runs unattended with full access.
     Performance workers stay source-only and the CLI publishes their drafts after successful duplicate
     checks. Choose a runner with GitHub search access using `--runner`. If a filing is uncertain, check
     GitHub and link any existing issue before retrying. The CLI blocks a second automatic creation after
     an ambiguous write.
   - Use the same command on every host, including Claude Code. Run it in the background if available.
     The CLI records usage and retains the operation across approval requests and failures. Handle
     any stage cost approval before launch.
6. When each agent finishes: relay its verdict and issue URL in one line; check `$CS show <id>` shows the triage
   state and link it was told to record (never reconstruct store updates from its report); then
   `git worktree remove --force <dir>` (and its `-target` build dir if one was created).
7. After several filings, list the new issues (`gh issue list --repo <upstream> --search "created:>=<today>"`)
   and make sure none duplicates another one or an older issue.

Filing issues is public: only do it because the user asked for verification and filing of these findings.

After reporting a newly filed issue for a bug finding, the supervising agent follows the shared
[repository star prompt](../bugs/references/star-prompt.md).

## Status tools (for the agent and for later updates)

- `$CS triage <id> --set confirmed|false_positive|wontfix|fixed|duplicate|open --note "<why>"` — verdict; the note is
  shown to future reviewers of the file for dismissed findings, so always give the reason.
- `$CS link <id> gh:<owner/repo> <number> --kind filed|linked_existing --url <url>` / `$CS unlink <id> [tracker] [key]`
  — which issue covers the finding.
- `$CS issues-sync` — refresh the state of every linked GitHub issue or PR: closed as completed (or PR merged) →
  finding `fixed`, closed as not planned → `wontfix`, closed as a duplicate → `duplicate`, reopened → back to `confirmed`; closes
  without a reason are recorded but leave the finding alone. `$CS show <id>` prints the state.

Verification workers must record a validated outcome through the submission tool. Read receipts and stored outcomes after the worker ends. If recording is incomplete, resume the worker to correct its submission; never infer an update from final prose or repeat issue creation during correction.
