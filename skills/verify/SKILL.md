---
name: verify
description: Double-check a single bug-scan finding (or each of several, separately) against the upstream repository's default branch in a fresh agent with no inherited context — reproduce it if possible, search for existing GitHub issues/PRs, file an issue only if it is real and new, and record the outcome (confirmed + issue link, linked to an existing report, false_positive or wontfix with the reason) so it is never investigated again. Use for "verify finding 12", "is #8 real? file it if so", "double check the high findings and open issues".
---

# bug-scan: verify

```bash
CS="node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js"
```

If the plugin root above was not filled in by your agent CLI (Codex, Copilot, …), the plugin root is the directory two levels above this SKILL.md: use its absolute path wherever this file says `${CLAUDE_PLUGIN_ROOT}`.

**Codex:** `$CS` writes its store under `~/.cache/bug-scan` and starts agent CLIs that need the network, so the Codex sandbox blocks it. Run every `$CS` command outside the sandbox: request escalation (`sandbox_permissions: "require_escalated"`, proposing the prefix rule `["node", "<plugin root>/bin/bug-scan.js"]` so the user approves it once). If escalation is unavailable (approval policy `never`, e.g. `codex exec`), do not work around it: tell the user to rerun Codex with `--sandbox danger-full-access` (or approvals on).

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
   - Claude Code: `Agent` with `subagent_type: "general-purpose"`, `run_in_background: true`, the file's
     contents as `prompt`; all Agent calls in the same message.
   - Any other agent CLI: `$CS run-prompt <scratchpad>/verify-<id>.md --full` (in the background if your shell
     tool allows it, one per finding). It starts a headless agent of the CLI you are running in (`--runner`
     to pick another) with full access, which verifying needs (worktree, `gh`, recording the outcome); its
     reply is printed when it finishes. Tell the user it runs unattended with full access before starting.
6. When each agent finishes: relay its verdict and issue URL in one line; check `$CS show <id>` shows the triage
   state and link it was told to record (record it yourself from its report if it did not); then
   `git worktree remove --force <dir>` (and its `-target` build dir if one was created).
7. After several filings, list the new issues (`gh issue list --repo <upstream> --search "created:>=<today>"`)
   and make sure none duplicates another one or an older issue.

Filing issues is public: only do it because the user asked for verification and filing of these findings.

## Status tools (for the agent and for later updates)

- `$CS triage <id> --set confirmed|false_positive|wontfix|fixed|duplicate|open --note "<why>"` — verdict; the note is
  shown to future reviewers of the file for dismissed findings, so always give the reason.
- `$CS link <id> gh:<owner/repo> <number> --kind filed|linked_existing --url <url>` / `$CS unlink <id> [tracker] [key]`
  — which issue covers the finding.
- `$CS issues-sync` — refresh the state of every linked GitHub issue or PR: closed as completed (or PR merged) →
  finding `fixed`, closed as not planned → `wontfix`, closed as a duplicate → `duplicate`, reopened → back to `confirmed`; closes
  without a reason are recorded but leave the finding alone. `$CS show <id>` prints the state.
