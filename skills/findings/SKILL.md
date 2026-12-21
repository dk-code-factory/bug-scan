---
name: findings
description: Browse, select and export bug or performance findings, or manually update their disposition, confirmation and type. Independent analysis uses bugs or perf.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

Use `findings list --scan N --json` with filters, and `findings show ID --scan N --json` for evidence and historical stage results. `--ready-for triage|review|alternatives` selects findings whose next stage is that stage. Available filters include IDs, severity (including high+), category, path, text, triage, confirmation, reported/unreported and limit. Performance results also support recommendation, min/max LOC and benefit evidence. Use `--format json|csv|md` and `--out <file>` for complete exports; JSON is never silently truncated.

Do not treat `not_requested` as unfinished execution. A completed scan may contain candidates whose expensive stages were never requested. Read the complete matching set before making a semantic selection, and preserve each finding's scan/commit and review/alternative identity. Browsing does not authorize paid advancement or issue publication.

For requested manual updates, read [manual-updates.md](references/manual-updates.md). Commands are `findings update --triage <state> --ids ... --json`, `findings confirm <status> --ids ... --json`, and `findings retype <type> --ids ... --json`. They annotate findings, not independent stage results. An independent check of whether findings are real belongs to the bugs or perf skill; do not replace it with a manual confirmation.

Performance findings use the same view as legacy `perf findings`. Default ordering is descending score, stable finding ID for ties, unavailable scores last. Use `--sort score:asc|desc`, `--area ID`, `--scoring-type Hot|Warm|Cold`, `--component NAME`, and `--group-by component`. Text and Markdown show Score, Score state, Finding, Hot-path type, Area, Trigger relative to hot path, Total production LOC current→fix, and Changed LOC. Keep score, hot-path type and every assigned area in the default user-facing results, including concise summaries; do not replace these fields with component names, totals or a report link. Show N/A with its saved state/reason for unresolved or historical missing scores. JSON/CSV include context, inputs, comparison scope, assumptions, score breakdown, policy version and bound stage identities. Detail views retain the selected evaluated fix and current-code baseline of zero.

Scores based on models/estimated LOC are labeled estimated. Negative fix scores remain visible. Unresolved correctness or unsupported resource values leave the fix score unavailable; this differs from explicitly retaining current code with a reason (fix lost or uncertainty remains). Historical missing fields remain unavailable. Browsing performs no analysis and writes no scores. Enrichment requires explicitly selected review/alternatives reruns using the finding's pinned source and saved discovery. Use `perf areas --scan N --json` to inspect the complete catalog and saved selection.

After reporting a completed and verified user-requested fix for a bug finding, follow the shared
[repository star prompt](../bugs/references/star-prompt.md).
