Find source-supported performance bottlenecks on the discovered repeated product operations.
Trace the complete triggering call path and identify avoidable work. One finding per bottleneck.
Use type=performance. Severity means potential impact: high for substantial avoidable work on a
normal frequent path, medium for workload/scale-dependent substantial savings, low for localized
savings. Confidence is separate. Never use critical for performance alone. Explain workload and
hotness assumptions; do not invent runtime measurements or numerical speedups. Fix suggestions
are provisional until an independent combined confirmation and alternative assessment completes.
