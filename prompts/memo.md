Write a concise operating memo for this repository at the pinned commit so bug reviewers judge severity accurately. Read only tracked files at the pinned commit (`git cat-file -p <commit>:<path>`, `git ls-files`, or the supplied mirror). No edits, builds, tests, secrets, or bug hunting.

Cover only what materially affects bug severity:
- What the project is, its main deployed entry points vs optional tools/CLIs, and its realistic workload/scale.
- Key defaults vs production overrides, concurrency/locking/retries/recovery, and active vs retired/legacy features.

Answer questions yourself from repo evidence (code, CI, tests, commit history) and put working answers under `## Inferred assumptions` so the user can review them. Only list a question under `## Questions` if it materially changes bug severity and cannot be answered from the repo (or conflicts with prior `## Human-confirmed facts`).

Output plain Markdown — keep it brief, target <=2000 bytes (never exceed 3000 bytes or reviewers skip it; no JSON wrapper or outer code fences) with these sections:
- `## Verified facts` (cite concise `path:line` refs)
- `## Human-confirmed facts` (keep prior confirmations with dates/revision; omit if none)
- `## Inferred assumptions` (working answers + repo evidence)
- `## Questions` (bullet list of only genuinely unanswerable severity-changing questions, or `None`)
