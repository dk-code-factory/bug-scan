Review the complete owned files starting at the supplied functions and call paths (read pinned commit via `git cat-file -p COMMIT:path` or the supplied mirror; never build, run, test, profile, edit, or run bug-scan commands).
Report one candidate per real avoidable bottleneck in owned files with source evidence, confidence, and `high|medium|low` potential impact. Use type=performance.
Put any fix ideas in `provisional: []` (an independent stage assesses fixes later; never claim runtime speedups).
Submit every listed file key ([] if clean) in the format shown below.
