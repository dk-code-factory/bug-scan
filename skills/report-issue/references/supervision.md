# Automatic failure supervision

Use this procedure without waiting for a separate diagnosis request when an operation fails or its
JSON response has `diagnostics`. This is supervisor work, never a task for source-review workers.
Do not resume/reclaim live work, change permissions, approve costs or install updates to diagnose it.

1. Run `diagnostics list --scan N --json` or `diagnostics list --job job-N --json`, then
   `diagnostics inspect SIGNATURE --json`. Failures are grouped locally by version, phase and normalized
   error; individual events retain local evidence. Inspect the failed operation's saved status and
   minimal error context. For errors outside a saved scan/job, omit the target filter. Use `--all` to
   include expected validation rejections. Do not assume every repeated error is a plugin defect.
2. Diagnose the actual trigger in bug-scan's own code. Separate a confirmed plugin defect from a
   correctly rejected evidence quote, invalid options, model-output mistakes, authentication, quota,
   missing tools and sandbox failures. A defect in handling one of those conditions can qualify, but
   needs concrete evidence. Do not use scanned source or full transcripts in outward reports.
3. Save the assessment in a local JSON file and run `diagnostics assess SIGNATURE --file FILE --json`.
   Every assessment needs `classification` (`plugin_defect`, `expected`, `model_output`, `environment`,
   `unknown`) and an evidence-based `rationale`. A confirmed defect also needs a stable public-safe
   `cause` identifier, `sanitized:true`, and `report:{title,body}`. Reuse the same cause for the same
   trigger across phases, resume attempts and versions. The body must contain affected installed
   version, phase, expected/actual behavior, synthetic reproduction, impact and attempted recovery.
   Review the complete body: exclude private paths/names, finding/source contents and credentials.
   Automatic local error evidence is **never** copied into the report by the CLI.
4. For a confirmed defect, run `diagnostics search SIGNATURE --json`. This searches open/closed issues
   **and PRs** in `dk-code-factory/bug-scan` and retains the draft on failure. Read returned bodies and
   likely matches; supplement with distinctive cause/component queries using connected GitHub tools
   or `gh` if necessary. Compare the trigger and cause, not a generic error or similar title. If the
   automated queries miss a match found by a supplemental search, add public-safe distinctive queries
   in `report.queries` (up to five), reassess with the same cause, and search again so the matching
   report appears in the command's candidate set. Drafts freeze once publication is attempted. Do not publish
   when the duplicate check is incomplete or uncertain.
5. Keep the `searchId` from the exact successful search you reviewed. If resolution returns
   `needs_assessment` with a new `searchId`, review the returned draft and candidates again
   before using it. Run `diagnostics resolve SIGNATURE --search-id SEARCH_ID --match URL --rationale 'trigger comparison' --json` for an
   existing matching issue/PR. For a confirmed new defect use `--match none`; pass `--authorized true`
   **only when this session already authorizes reports about bug-scan infrastructure** or omit it when
   `config show --json` reports `results.automation['report-infra-issues'].value === true` (which
   automatically supplies authorization after duplicate checking). Scan/finding authorization alone
   does not authorize this separate report. If authorization is missing, retain the finished draft
   for approval. The command rechecks candidates under a persistent publication
   claim; changed results require another assessment. A recorded create intent is never retried.
   After uncertain creation, rerun resolve to reconcile the signature marker; if it is still unknown,
   report uncertainty and retain the draft. Never bypass this ledger with a manual create request.
6. Inspect the report's linked fix PRs, their diffs and merge status. Confirm which PR fixes this cause,
   then pass its number or URL with `--fix` to resolve. A matching PR can itself supply this reference.
   The CLI verifies merge ancestry against every published release tag and persists the fix
   for later checks. A closed issue, merged PR, version bump or tag without a published release does
   not prove shipment. Re-run resolve on later supervision to refresh report and release status.
7. Tell the user the result with issue, fix and release links: known/open problem, fixed but unreleased,
   fixed in a published release, or release status unknown. State the installed version and a verified
   published fixed version; identify prereleases explicitly and verify host support for that version.
   If the installed release already contains the merge, investigate
   recurrence instead of recommending an upgrade. Unknown installed-build containment is not proof
   that an upgrade helps. Keep the original operation's failed/stopped state and recovery instructions.

When a newer fixed release applies, give the command for the user's installed host, without running
it: Claude `/plugin update bug-scan@bug-scan`; Codex `codex plugin update bug-scan@bug-scan` if the host's
help supports that command (otherwise its plugin update UI); Copilot its plugin update command after
checking local help; Antigravity its plugin update command or standalone `node bin/bug-scan.js install`.
For standalone clones, fetch tags, check out the
verified fixed release after preserving local edits, and rerun `node bin/bug-scan.js install`. Verify
host-specific syntax from local help rather than inventing a command. Do not suggest `bug-scan upgrade`:
that command migrates caches and does not update plugin code. Report release evidence even when an
update mechanism cannot be verified.

This ledger is per repository store. Repeated/concurrent supervisors of that store share publication
state; independent stores still search GitHub for matching reports before creation. Local diagnostics
can contain sensitive error context and must remain local. Reporting cannot complete a failed job.
