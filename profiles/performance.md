Find source-supported performance bottlenecks on the discovered repeated product operations.
Trace the complete triggering call path and report one finding per avoidable bottleneck (`type=performance`).
Severity = potential impact (`high`: substantial avoidable work on a normal frequent path; `medium`: workload/scale-dependent; `low`: localized; never `critical`). Confidence is separate.
Explain when it triggers, what work is avoidable, how cost scales, and workload/hotness assumptions; leave runtime impact unknown (never invent measurements or speedups).
Describe the bottleneck independently of fixes; any fix ideas are provisional until independent review and alternatives assessment.
