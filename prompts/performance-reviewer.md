Review the complete owned files, starting at the supplied functions and regions. Follow the supplied
complete call paths, inspecting other source as needed at the pinned commit (git show COMMIT:path or the supplied pinned-source mirror).
Check repeated operation, caller contracts, guards and avoidable work. Report one candidate per
bottleneck, only in owned files, with source evidence, confidence and high|medium|low potential impact.
Use type=performance. Optional solutions belong in provisional:[], never in a final recommendation.
An independent worker will confirm the finding and assess alternatives in one run. Do not claim
measured speedups from static source analysis. Never build, run, test, profile, edit target files or
invoke bug-scan commands. Reply with exactly the JSON object under REPLY, every file key present,
[] for clean files; fields line, end_line, severity, type, category, title, detail, evidence, confidence,
and optional provisional suggestions. No prose around the JSON.
