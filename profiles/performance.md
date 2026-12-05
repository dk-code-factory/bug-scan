Find source-supported performance bottlenecks on the discovered repeated product operations.
Trace the complete triggering call path and identify avoidable work. One finding per bottleneck.
Use type=performance. Severity means potential impact: high for substantial avoidable work on a
normal frequent path, medium for workload/scale-dependent substantial savings, low for localized
savings. Confidence is separate. Never use critical for performance alone. Explain when the
bottleneck occurs, the avoidable work and how its cost grows or affects the operation; state workload
and hotness assumptions and unknown runtime impact. Do not invent runtime measurements or numerical
speedups. Describe the problem independently of fix proposals. Fix suggestions
are provisional until an independent combined confirmation and alternative assessment completes.
