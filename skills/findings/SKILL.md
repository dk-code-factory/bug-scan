---
name: findings
description: Browse bug-scan results — filter, sort and export findings by severity, type, category, directory or file, triage state, reported/unreported, scan, staleness, confidence or text; show one finding in full; run arbitrary read-only SQL over the store. Use for "show critical bugs", "what did the scan find in src/net", "unreported memory issues sorted by file", "export findings as csv", "details of #42".
---

# bug-scan: findings

```bash
CS="node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js"
```

If the plugin root above was not filled in by your agent CLI (Codex, Copilot, …), the plugin root is the directory two levels above this SKILL.md: use its absolute path wherever this file says `${CLAUDE_PLUGIN_ROOT}`.

**Codex:** `$CS` writes its store under `~/.cache/bug-scan` and starts agent CLIs that need the network, so the Codex sandbox blocks it. Run every `$CS` command outside the sandbox: request escalation (`sandbox_permissions: "require_escalated"`, proposing the prefix rule `["node", "<plugin root>/bin/bug-scan.js"]` so the user approves it once). If escalation is unavailable (approval policy `never`, e.g. `codex exec`), do not work around it: tell the user to rerun Codex with `--sandbox danger-full-access` (or approvals on).

If a bug-scan failure points to a defect in the plugin's infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` and follow that internal reporting flow as the
supervising agent. This path permits inspecting bug-scan's own code and minimal diagnostics; keep
scanned source, findings, and worker transcripts out of the report and preserve worker permissions.

Translate the request into flags; run once; relay. Don't read source to re-check findings unless
the user asks you to investigate a specific one.

For performance results use `$CS perf findings` (bottleneck, potential impact, confirmation, next
action, expected benefit and production LOC range), `$CS perf show <id>` (all alternatives and their
assessment states, including historical observations), and `$CS perf paths --scan <id>` (persisted
discovery). Filters: `--impact high,medium,low`, `--confirmation pending,confirmed,rejected`,
`--benefit-evidence static-work-reduction,modeled,measured,unknown`, `--min-loc N`, `--max-loc N`,
shared path/triage/scan filters, and `--json`. Pending suggestions are provisional; confirmation is
source support, not a measured speedup or tested optimization. Ordinary query and global bug totals
exclude performance unless an explicit type filter or performance scan is selected.

`$CS query` flags (all combinable):
- `--severity critical,high` or `--severity high+` · `--type crash,leak` (fixed types: crash memory-safety leak
  concurrency data-integrity logic error-handling integer validation security dos other) · `--category memory,leak` (substring of the reviewer's free-form tag)
- `--path src/net/` (dir) · `--path 'src/**/*.cc'` (glob) · `--path src/a.cc` (file)
- `--triage open,confirmed` (default) · `--triage all` · `--triage false_positive`
- `--confirmation confirmed|not_confirmed|unchecked` (comma list; default: any) — table marks `C` / `NC`
- `--reported [--tracker gh|jira:PROJ]` · `--unreported`
- `--scan N` or `--scan a,b` (id, label or profile) · `--latest` (found in latest scan) · `--stale` / `--no-stale` (file changed since)
- `--profile p` (reported by any version of a review profile; `p@2` / `#id` for one version) ·
  `--seen-by-all a,b` · `--not-seen-by b` (e.g. what opus found that codex did not)
- `--gone` / `--include-gone`: findings not re-reported when their changed file was re-reviewed
  (likely fixed) are hidden by default
- `--min-confidence 0.7` · `--text "use after free"` · `--unit <planner unit>`
- `--group G` · `--dupe-of ID` · `--primary-only` (one per duplicate group) · `--ids 1,2,3`
- `--sort severity:desc,path,line` (fields: severity path line confidence created updated category type triage id title unit; `-field` = desc)
- `--limit N` · `--format table|md|json|csv` · `--out file`

Details: `$CS show <id>` (detail, evidence, every scan that reported it with its own severity/type/line,
filings, duplicate group, tracker candidates). Comparing scans: `/bug-scan:compare`.
Anything else: `$CS sql "SELECT ..."` (read-only). Tables: findings (the merged, triaged record),
seen(finding_id,scan_id,profile_id,severity,type,line,title,… — what each scan reported),
files(scan_id,path,state,...), scans(…,profile_id,label,run_json), review_profiles(id,name,version,hash,spec_json), filings(finding_id,tracker,key,url,kind), dupe_groups,
tracker_issues, match_candidates. Use `$CS sql "PRAGMA table_info(findings)"` for columns.

Output: the table output is already compact — show it as is. For md/json/csv exports or more than
~50 rows, use `--out <file>` and give the user the path and count. For `/fix-findings`, export
`--format md --out <file>` and hand that file over.
