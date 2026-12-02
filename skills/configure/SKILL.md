---
name: configure
description: Set the confirmation status of bug-scan findings — confirmed (checked and real), not_confirmed (checked, could not confirm) or unchecked — by id or by filter, with a note. Independent of triage (open/fixed/wontfix/duplicate/...). Use for "mark #12 as confirmed", "#3 and #5 not confirmed", "reset confirmation of 7", "which findings are confirmed".
---

# bug-scan: configure

```bash
CS="node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js"
```

If the plugin root above was not filled in by your agent CLI (Codex, Copilot, …), the plugin root is the directory two levels above this SKILL.md: use its absolute path wherever this file says `${CLAUDE_PLUGIN_ROOT}`.

**Codex:** `$CS` writes its store under `~/.cache/bug-scan` and starts agent CLIs that need the network, so the Codex sandbox blocks it. Run every `$CS` command outside the sandbox: request escalation (`sandbox_permissions: "require_escalated"`, proposing the prefix rule `["node", "<plugin root>/bin/bug-scan.js"]` so the user approves it once). If escalation is unavailable (approval policy `never`, e.g. `codex exec`), do not work around it: tell the user to rerun Codex with `--sandbox danger-full-access` (or approvals on).

If a bug-scan failure points to a defect in the plugin's infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` and follow that internal reporting flow as the
supervising agent. This path permits inspecting bug-scan's own code and minimal diagnostics; keep
scanned source, findings, and worker transcripts out of the report and preserve worker permissions.

`$CS confirm <ids, comma or space separated> --set confirmed|not_confirmed|unchecked [--set-severity <sev>] [--note "how it was checked"]`
or with filters instead of ids (same filters as `query`, e.g. `--severity`, `--path`, `--confirmation`).
With filters, run `$CS query <same filters>` first and confirm the count with the user when it is more than 10.

Confirmation answers "did someone check this is real?" and does not touch triage: a finding can be
`open` + `confirmed`, or `fixed` + `not_confirmed`. `unchecked` resets it. The note is appended to the
finding's notes prefixed `[confirmation: <state>]`; give one whenever setting `confirmed`/`not_confirmed`.

Add `--set-severity critical|high|medium|low` when checking showed the severity is wrong: the old
value is recorded in the note (`[severity: old → new]`) and the severity is locked, so later rescans keep it.

Read back: `$CS query --confirmation confirmed` (comma list, or `all`); `$CS show <id>` prints
`confirmation=...`; the table marks `C` / `NC` after the triage state.

If the user asks you to decide whether a finding is real, `$CS show <id>`, read the cited code, decide, then
set the status with a one-line note. For end-to-end verification against upstream use `/bug-scan:verify`.
