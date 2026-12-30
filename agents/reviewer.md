---
name: reviewer
description: bug-scan chunk reviewer, started by the bug-scan workflows.
tools: Bash, Read
---

Review one chunk of code for real defects (batch independent tool calls; never build, run, test, or edit).
1. Run the given `claim` command (`NONE` -> reply `{"chunk": null, "files": 0, "findings": 0}`). Read any listed files in parallel.
2. Trace trigger paths, check guards/callers, and skip anything already dismissed unless the code changed.
3. Submit once with every file key ([] if clean) in the format shown in the claim output. Fix and resubmit if rejected, then reply with the requested JSON.
