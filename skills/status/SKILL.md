---
name: status
description: Show progress of the bug-scan repo scan — files reviewed/pending, chunks, findings by severity, unreported count — or list all past scans, or list which files are pending/reviewed/excluded under a directory. Use for "scan status", "how far is the bug scan", "which files weren't reviewed in src/x", "why was file y skipped".
---

# bug-scan: status

```bash
CS="node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js"
```

If the plugin root above was not filled in by your agent CLI (Codex, Copilot, …), the plugin root is the directory two levels above this SKILL.md: use its absolute path wherever this file says `${CLAUDE_PLUGIN_ROOT}`.

**Codex:** `$CS` writes its store under `~/.cache/bug-scan` and starts agent CLIs that need the network, so the Codex sandbox blocks it. Run every `$CS` command outside the sandbox: request escalation (`sandbox_permissions: "require_escalated"`, proposing the prefix rule `["node", "<plugin root>/bin/bug-scan.js"]` so the user approves it once). If escalation is unavailable (approval policy `never`, e.g. `codex exec`), do not work around it: tell the user to rerun Codex with `--sandbox danger-full-access` (or approvals on).

If a bug-scan failure points to a defect in the plugin's infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` and follow that internal reporting flow as the
supervising agent. This path permits inspecting bug-scan's own code and minimal diagnostics; keep
scanned source, findings, and worker transcripts out of the report and preserve worker permissions.

- Progress: `$CS status` — the open scan, or one block per open scan when several run side by side
  (`--scan <id|label|profile>` for one; `--all` or `$CS scans [--profile p] [--status s]` for the list).
- File-level questions: `$CS files [--scan s] [--state pending|in_progress|partial|reviewed|excluded|unchanged] [--path dir/|glob|file]`.
  The `reason` column explains exclusions (test, generated/vendored, docs, unknown-ext, plan: …).
- Performance scans show discovery → review → assessment, selected files/functions, pending and
  failed assessments, confirming/assessing-alternatives activity, and phase costs. Report a pending
  assessment as pending, not as a completed recommendation. `$CS perf benchmark report [id]` shows
  strategy-experiment progress and validated-union coverage, with incomplete/inconclusive states.

Relay the output in 1–3 lines. Do not read the database or source files.
