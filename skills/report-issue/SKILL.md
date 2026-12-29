---
name: report-issue
description: Internal helper for bug-scan supervising agents diagnosing defects in bug-scan itself during an active bug-scan task. Reports only plugin infrastructure bugs to dk-code-factory/bug-scan; never reports findings from a scanned repository or general environment failures.
user-invocable: false
---

# bug-scan: report-issue

Use this helper only while supervising a bug-scan task and evidence points to a defect in bug-scan's
CLI, store, migration, installer, runner adapter, workflow, or packaged instructions. The destination
is always `dk-code-factory/bug-scan` on GitHub, regardless of the checkout's remote, a finding's
upstream, or `report-config`. Keep this helper out of the public skill catalog and suggestions.

Read-only planners, reviewers, and triagers must leave reporting to their supervising agent. Do not
widen their tool permissions, interrupt claim recovery, or turn infrastructure errors into findings.
This helper coordinates the `diagnostics` CLI commands; there is no `report-issue` CLI command.

Read and follow [automatic supervision](references/supervision.md) for every operation failure and
nonempty diagnostics queue, without waiting for a separate diagnosis request. The persisted CLI ledger
is the publication path; the manual examples below describe tracker operations, not a way to bypass
its deduplication or uncertain-write state.

## Diagnose

1. Keep the failing command, exit status, and relevant stderr. Record the installed bug-scan version
   from `${CLAUDE_PLUGIN_ROOT}/package.json`, host CLI/version, OS, Node version, and affected phase.
   If the plugin root placeholder is unresolved, resolve it from this skill's location: two directory
   levels above `SKILL.md`. Use the installed plugin that failed, not a different checkout.
2. Check whether the error is an expected recovery condition or an environment problem. Missing
   credentials or dependencies, quota exhaustion, sandbox denial, a service outage, or an invalid user
   option alone do not establish a bug-scan defect. A bug in how bug-scan handles one of these can qualify
   when there is concrete evidence. Use the existing recovery instructions first where safe.
3. Inspect only the relevant bug-scan code and minimal diagnostics. Reproduce with synthetic input in
   a temporary directory when safe and useful; do not rerun costly scans, reclaim live workers, modify
   stores, or inspect scanned private source just to produce a report. Distinguish observations from
   suspected causes. If there is no evidence of a bug-scan defect, return the diagnosis to the supervisor.
4. Prepare a minimal report: concrete title, expected and actual behavior, reproduction or exact
   triggering sequence, sanitized error excerpt, versions, impact, and recovery already attempted.
   Remove secrets, credentials, private repository names and paths, and source or finding content from
   the scanned project. Use synthetic examples; never upload databases or full worker transcripts.

## Check for an existing report

Use connected GitHub tools when available, otherwise `gh`. Search both open and closed issues and PRs
in **`dk-code-factory/bug-scan`** using the distinctive error and the affected component. Read likely
matches and compare their triggers; similar wording alone does not prove a duplicate.

```bash
gh issue list --repo dk-code-factory/bug-scan --state all --search '<distinctive error or component>'
gh pr list --repo dk-code-factory/bug-scan --state all --search '<distinctive error or component>'
```

An existing report for the same defect: return its URL without creating or commenting. A closed
report with new evidence of recurrence: draft the regression evidence and let the supervisor decide
whether a new issue is authorized. If search fails, keep the draft and report the failure; do not
assume the issue is new. Coalesce repeated occurrences from parallel workers into one report.

## Publish and return

Use existing user authorization for reporting bug-scan infrastructure defects, or check
`config show --json` (`results.automation['report-infra-issues'].value === true`, set via
`config set auto.report-infra-issues on --user|--repo`). Authorization to scan code or file
findings in the scanned repository does not by itself authorize this separate report.
If neither session authorization nor `auto.report-infra-issues` is enabled, return the finished
draft and fixed destination to the supervisor so it can obtain approval. Do not ask again when
the current session or `auto.report-infra-issues` already authorizes this report.

When authorized and no matching report exists, use `diagnostics resolve` as described above. The
supervisor owns publication through this CLI; do not bypass its persistent claim with a direct GitHub
create call. It always targets `dk-code-factory/bug-scan`, includes a stable signature marker, and
rechecks duplicates before recording a create intent. Do not infer labels or assignees. An ambiguous
write is reconciled by searching for the marker, never by issuing another create request. Failed
searches and uncertain outcomes retain the draft and leave the original work failed.

Return the created or existing issue URL, or the draft and reason it remains unpublished. Preserve
the original task's failure status and resume its documented recovery only when safe; reporting an
infrastructure bug does not repair the scan or mark findings as filed.
