# Submission transport validation

Real tool invocation smoke checks on 2026-12-18, Node v24.16.0:

| Runner | CLI version | Initialize, discover and submit |
| --- | --- | --- |
| Claude | 2.1.351 | Passed |
| Codex | 0.165.0 | Passed |
| OpenCode | 2.5.1 | Passed |
| Gemini | unavailable locally | Not verified with a real binary |
| Antigravity | unavailable locally | Not verified with a real binary |
| Copilot | unavailable locally | Not verified with a real binary |
| Cursor | unavailable locally | Not verified with a real binary |

Codex requires per-tool `approval_mode="approve"` for these narrowly scoped submission tools;
`auto` left the invocation approval-blocked. Unrelated configured remote MCP servers returned
HTTP 503 during the check; the local required submission server initialized and accepted its result.
No shared configuration was edited.

`npm run test:submission-smoke -- /private/report.json` repeats actual tool invocations using
installed runner defaults. This is an opt-in model call. `BUGSCAN_SMOKE_RUNNERS=codex` limits it
to selected comma-separated runners. Missing binaries are reported explicitly, not treated as passes.

Automated coverage uses real stdio bridges and fake agent processes across all seven adapter
configurations, including same-session rejection/correction and empty final messages for discovery,
candidate review, independent review and alternatives. Additional tests cover planning, legacy and
selected bug triage, combined assessments, ensemble coverage and benchmark path audits; historical
artifact recovery, scoring, tracker checks, concurrency, stop semantics and cost admission remain
in the repository suite. Native batch tests supply empty and misleading agent summaries and read
completion directly from persisted state.
