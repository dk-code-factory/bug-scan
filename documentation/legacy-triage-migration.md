# Legacy `auto-triage` Migration & Retirement

## 1. Current State (Implemented)

Legacy `auto-triage` execution and all runtime read paths have been removed, and **automatic on-open migration** is live:

- **Removed**: `auto-triage` CLI subcommands, `workflows/auto-triage.js`, `agents/triager.md`, `prompts/triager.md`, `prompts/native-triager.md`, and all legacy `triage_runs`/`triage_results` read logic from `searchStatus()`, `bin/lib/cost-context.js`, and `bin/site-export.js`.
- **Automatic migration on DB open**: `initDb()` in `bin/bug-scan.js` checks `LEGACY_TRIAGE.hasLegacyTables(DB)`. Whenever a store contains `triage_runs`, `triage_groups`, or `triage_results`, `bin/lib/legacy-triage-migration.js` runs in a single `BEGIN IMMEDIATE ... COMMIT` transaction:
  1. Partitions each legacy `triage_run` by owning `scan_id` (`findings.first_scan ?? findings.last_scan`) into deterministic `stage_jobs` (`type='bugs'`, `target='triage'`, `protocolVersion: 0`, `legacyRunId: <old id>`).
  2. Migrates each `triage_results` row into `stage_tasks`, `stage_job_items`, `stage_results` (preserving `verdict`, `severity`, `original_severity`, `type`, `fix_loc`, `note`, `issue_search`, and `issues`), `stage_triage_snapshots`, and `finding_observations`.
  3. Migrates unfinished `triage_groups` entries into `stage_tasks` (`state='failed'` for incomplete runs, `'completed'` for `status='done'` runs without result rows).
  4. Re-attributes `agent_runs` rows (`cost_operation='job-N'`, `cost_stage='triage'`, `unit='<finding_ids>'`, `triage_run_id=NULL`), splitting multi-scan/mixed-repo groups proportionally by finding count and preserving `NULL` (unpriced) and `0` USD values.
  5. Materializes any matching historical native Claude workflow transcripts (`legacyWorkflowTriageRows`) into `agent_runs` on the migrated jobs.
  6. Cleans up legacy `cost_stages`, `cost_observations` (`operation LIKE 'triage-%'`), `submission_descriptors` (`kind='legacy-triage'`), and `native_batches` (`job_id < 0`).
  7. Drops `triage_results`, `triage_groups`, `triage_runs`, and index `agent_runs_tr`.
- **Brand-new stores** never create `triage_runs`, `triage_groups`, or `triage_results`, and pay only a single `sqlite_master` check on startup.

---

## 2. Final Retirement Checklist (After 2–3 Releases)

Once this automatic migration has shipped for a couple of releases (e.g. **target: `v2.16+` / 2–3 releases after shipping**), remove the migration code itself so zero legacy `auto-triage` code remains in the repository:

1. Delete `bin/lib/legacy-triage-migration.js` and `test/legacy-triage-migration.js` (and remove it from `package.json` `scripts.test`).
2. In `bin/bug-scan.js`:
   - Remove `const LEGACY_TRIAGE = require('./lib/legacy-triage-migration')`, the `LEGACY_TRIAGE.hasLegacyTables(DB)` hook in `initDb()`, and `legacyWorkflowTriageRows()`.
   - Optionally remove the `auto-triage` removal hint in `main()`.
3. In `bin/lib/cost-workflow.js`:
   - Remove `markerPrefix`, `triageMarker`, and `readTriageMarker`.
4. In `bin/site-export.js`:
   - Remove the `legacyRunId` / `legacy_run_id` special cases in the `stage_jobs` loop once all benchmark stores have been exported/migrated.
5. In `test/site-data.js`, `test/cli-e2e.sh`, and `test/regressions.js`:
   - Replace the remaining tests that manually create `triage_runs`/`triage_groups`/`triage_results` fixtures with native `stage_jobs`/`stage_tasks`/`stage_results` fixtures.
6. Delete this document (`documentation/legacy-triage-migration.md`).
