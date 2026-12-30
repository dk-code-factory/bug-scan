---
name: dupes
description: Find duplicate bug-scan findings (same bug reported twice, or the same bug pattern repeated across files) and match findings against existing GitHub or Jira issues so already-known bugs are linked rather than refiled. Also finds findings in a given directory or file. Use for "dedupe findings", "group duplicates", "which findings are already filed", "match against jira", "is this already reported".
---

# bug-scan: dupes

```bash
CS="node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js"
```

If the plugin root above was not filled in by your agent CLI (Codex, Copilot, …), the plugin root is the directory two levels above this SKILL.md: use its absolute path wherever this file says `${CLAUDE_PLUGIN_ROOT}`.

Use the permissions available in the current host. Request escalation only if an actual operation is blocked and escalation is available.

If a bug-scan failure points to a defect in the plugin's infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` and follow that internal reporting flow as the
supervising agent. This path permits inspecting bug-scan's own code and minimal diagnostics; keep
scanned source, findings, and worker transcripts out of the report and preserve worker permissions.

## Local duplicates (deterministic, no agents)
- `$CS dupes [filters]` → clusters open/confirmed findings (same file + nearby lines + similar
  title; or same category + similar title + same code shape across files). Manual groups are kept.
- `$CS dupes list`, `$CS dupes show <g>`; fix mistakes with `$CS dupes merge <ids>` /
  `$CS dupes split <ids>` (split findings are never auto-grouped again).
- `$CS query --primary-only` gives one finding per group.

## Match against tracker issues
1. Refresh the cache:
   - GitHub: `$CS tracker-sync gh [--repo owner/name] [--search "label:bug"]`
   - Jira: search with the Atlassian MCP tool (JQL such as `project = PROJ AND (labels = bug-scan OR text ~ "<keywords>")`,
     fields key, summary, status, description); write the returned issues as a JSON array of
     `{key, summary, status, description, url}` to a temp file and run `$CS tracker-import jira --file <f>`.
   Issues created by `/bug-scan:report` carry a `bug-scan:fp=` marker and are linked automatically on sync.
2. `$CS match [filters]` → scores unreported findings against cached issues.
3. Run `$CS match prepare` to obtain assigned batches. Spawn one investigation agent per prepared
   batch using its `prompt` field. Each submits via `match submit <sessionId> --owner <owner> --lines`
   (one `<findingId>: <tracker> <key>` or `<findingId>: NONE` line per finding; JSON `--file` is also
   accepted). Corrections stay in that session (three attempts per unresolved task) and preserve
   accepted siblings.
4. Read persisted receipts and filing counts directly. Ignore agent summaries and never link issues
   reconstructed from their final responses. Matches outside assigned findings/candidates are rejected.

## Findings in a directory/file
`$CS query --path <dir/|glob|file> [other filters]`.
