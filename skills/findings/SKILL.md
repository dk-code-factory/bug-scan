---
name: findings
description: Browse, select batches and export bug-scan results, including performance findings by triggering scenario, assessed fix proposal and estimated production LOC. Show finding evidence and alternatives. Use for "show critical bugs", "pull performance findings affecting large batches with fixes under 30 LOC", "export findings as csv", or "details of #42".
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
the user asks you to investigate or address the selected findings.

For performance results use `$CS perf findings`: scenario/impact description, source location and
scan/commit, confirmation, and an assessed recommended proposal with production LOC, or a concrete
investigation needed. `$CS perf show <id>` shows evidence and all separately assessed alternatives,
including historical observations; `$CS perf paths --scan <id>` shows persisted discovery.

For batch requests, apply structured filters first, then read scenario descriptions across the full
matching set. Example: `$CS perf findings --confirmation confirmed --recommendation assessed --max-loc 30 --sort loc --format json --out <file>`.
Read the complete export before selecting findings by scenario; use `--text` for literal matching
when useful, not as a substitute for semantic selection. Report selected IDs with reasons; derive
exclusion counts from the complete pre-filter set when reporting them, never from a limited page.
Keep each selected finding ID, scan/commit and
proposal ID with its constraints and evidence in the handoff. An "address them" request authorizes
continuing with the requested work, rather than stopping at a shortlist; browsing alone does not.
Do not imply every result is ready to implement or that its production workload is known.

`--recommendation assessed|investigate|pending|rejected` describes the available action;
`--confirmation pending|confirmed|rejected` describes source support. Neither replaces triage.
`--max-loc` bounds the recommended proposal's upper estimate, `--min-loc` its lower estimate; unknown
estimates are excluded. LOC counts production lines added+changed+removed, excluding tests, and
is not a complete effort estimate. `--sort loc` orders by upper estimate, unknown last. If the user
asks for ANY suitable alternative instead of the recommendation, inspect all alternatives explicitly
and retain the chosen proposal ID; the LOC filters apply only to the recommendation.
`--text` also searches impact descriptions, assessment reasoning and proposed changes. Path/triage/
scan filters, `--json`, and `--format md|csv|json --out <file>` apply. Advanced filters retain
`--impact high,medium,low` and `--benefit-evidence static-work-reduction,modeled,measured,unknown`;
do not treat severity or different benefit metrics as a universal performance ranking.
Pending suggestions remain provisional; source-confirmed does not mean measured, and assessed
proposals are not runtime-tested. Finding/verification agents inspect source only: no target tests,
builds, profiling or reproduction. Ordinary query/global bug totals exclude performance by default.

`$CS query` flags (all combinable):
- `--severity critical,high` or `--severity high+` · `--type crash,leak` (fixed types: crash memory-safety leak
  concurrency data-integrity logic error-handling integer validation security dos performance other) · `--category memory,leak` (substring of the reviewer's free-form tag)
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
