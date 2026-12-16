# Manual finding updates

Use these commands only for requested annotations. Preserve the selected IDs and record reasons; manual confirmation never creates an independent review or authorizes alternatives.

| Request | Command |
| --- | --- |
| Set disposition | `findings update --triage STATE --ids ID,ID --note "reason" --json` |
| Set confirmation | `findings confirm STATUS --ids ID,ID --json` |
| Set finding type | `findings retype TYPE --ids ID,ID --json` |

Disposition STATE is `confirmed`, `false_positive`, `fixed`, `wontfix`, `duplicate` or `open`. Confirmation STATUS is `confirmed`, `not_confirmed` or `unchecked`.

When selecting by filters, first list the complete matching set with `findings list --scan N` and those filters. Confirm the count with the user if it exceeds 10, unless their request already explicitly selected that complete set.

Always include a `--note` when marking `false_positive` or `wontfix`. Later scans use these notes to avoid reporting dismissed findings again. Triage annotations persist across rescans; a fixed finding that reappears is reopened. Marking a finding fixed does not implement or verify a fix.

`duplicate` means a real bug already tracked by another finding or an existing issue. Pass `--of FINDING_ID` to join that finding's duplicate group. If the original is an issue, also record it with `findings link ID TRACKER KEY --kind linked_existing --json`. Duplicate findings are excluded from default reporting. This annotation does not complete or cancel independent analysis already selected for a job.

Types: `crash`, `memory-safety`, `leak`, `concurrency`, `data-integrity`, `logic`, `error-handling`, `integer`, `validation`, `security`, `dos`, `performance`, `other`. Manual retyping is locked against rescans. For automatic classification, use `findings retype --auto` with the selected filters, then `findings retype --list-other` to inspect remaining findings. Classify those from their saved category, title and detail; do not read source for a bookkeeping request. `--force` recomputes all unlocked types only when requested. The automatic/list forms omit the positional TYPE.

`findings sync-issues --json` updates annotations from linked GitHub issues: closed completed → fixed, not planned → wontfix, duplicate → duplicate. This bookkeeping does not replace saved independent stage results.
