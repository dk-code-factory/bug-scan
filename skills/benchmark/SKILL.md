---
name: benchmark
description: Benchmark bug-scan reviewer models (Opus, Sonnet, Haiku, Fable) and reasoning efforts on two batches of the repo's code (its biggest files, and small files), find each candidate's best chunk size, compare quality against all-in price ($ per 100KB / per 1k lines, including every agent's preamble and coordination tokens), and let the user pick the model and effort scans will use. Use for "benchmark models", "init bug-scan", "set up the bug scanner for this repo", "which model should scan this repo", "re-benchmark models"; Benchmarking is optional and never starts automatically as part of a scan.
---

# bug-scan: benchmark

```bash
CS="node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js"
```


## Stage cost preflight

The CLI forecasts every paid stage locally, with no estimator agents. Default approval threshold:
$50 per stage. Precedence: run `--threshold-usd` → repo → user → $50. `off` disables notices and
approval gates. `cost-config [--user|--repo] --threshold-usd <N|off|inherit>` saves a setting;
`cost-config --operation <operation> --json` shows a run's effective setting and source.

Show the `COST` notice (stage, workload, tokens, best dollars, range and basis). Only the **best**
estimate strictly above the threshold requires approval. When the CLI exits 2 with `cost approval
required`, ask once about that operation/stage and wait for an explicit answer. After approval, run
`$CS cost approve <operation> <stage>` and resume the original command. Never run that command on
the user's behalf without their approval. Do not repeat the request on resume: `$CS cost status`
retains pending requests and admitted stages, including requests reached by detached runners.
Running stages finish, even if their actual cost exceeds the forecast. Existing `--max-usd` limits
remain separate. Keep other admitted stages running while one stage waits for approval.

If the plugin root above was not filled in by your agent CLI (Codex, Copilot, …), the plugin root is the directory two levels above this SKILL.md: use its absolute path wherever this file says `${CLAUDE_PLUGIN_ROOT}`.

Use the permissions available in the current host. Request escalation only if an actual operation is blocked and escalation is available.

If a bug-scan failure points to a defect in the plugin's infrastructure, read
`${CLAUDE_PLUGIN_ROOT}/skills/report-issue/SKILL.md` and follow that internal reporting flow as the
supervising agent. This path permits inspecting bug-scan's own code and minimal diagnostics; keep
scanned source, findings, and worker transcripts out of the report and preserve worker permissions.

Do not read source files or the database; the CLI does the work.

State is shared between hosts: scans, findings, triage, calibration and progress use the same repo
store. Default model and profile choices are saved per runner in that store. Use Codex models when
invoked from Codex and Claude agents when invoked from Claude Code, unless the user explicitly names
other models or a runner. Do not select a foreign model merely because an old benchmark used it.

1. `$CS init status`. If a model is already chosen for this host and the user did not ask to re-run, report it and stop.
2. `$CS init start [--models opus,sonnet,haiku,fable] [--efforts e1,e2] [--matrix] [--sizes 20,40,90] [--only <dir/>]`
   — default: the configured Codex model inside Codex; the four Claude models inside Claude Code.
   Omit `--models` unless the user specifies models; the CLI detects the host. If a non-Claude host
   has no configured benchmark model, use the CLI's diagnostic to request a model for that runner.
   Other vendors' models run through their own CLI and are compared the same way: `codex:<model>`
   (e.g. `codex:gpt-6.2-sol`), `gemini:<model>` (e.g. `gemini:gemini-3.1-pro-preview`), `agy:`, `copilot:`,
   `cursor:`, `opencode:<provider/model>`. `$CS runners` shows which CLIs are installed (a model whose CLI is missing fails).
   Reasoning effort: by default each model whose CLI has effort levels (claude, codex) is tried at its
   lowest, middle and highest level, plus one level in between where quality differs; models without
   effort control get one candidate. Pass `--efforts` only when the user names levels ("only high and max").
   The search is staged (screen at 40/90KB → effort refine → prune → chunk-size search for at most 3
   survivors). If the user asks for the full / whole matrix, pass `--matrix` (every effort level, nothing
   pruned) and, if they want every size too, `--sizes <list>` (every candidate runs exactly those sizes);
   warn that this multiplies the cost.
   If the user wants it cheaper, drop `fable` (most expensive) or pass fewer models or `--efforts`.
   Last lines: `RUN ...` and `NEXT {...}`.
   Before launching, tell the user in one line what the output's first lines say: candidates (model ×
   effort), the two sample batches (A biggest files, B small files) and the first step's rounds and
   reviewer agents (this costs real usage; on a subscription it draws on the 5-hour window).
3. Run `$CS cost check init-<initId> benchmark` for the **whole job**, including all candidates,
   effort refinement and size-search rounds; handle any approval request before launching.
   If you have the `Workflow` tool and every entry of NEXT `rounds` has `"runner":"claude"`:
   read `${CLAUDE_PLUGIN_ROOT}/workflows/init.js`, then call
   `Workflow({ script: <the exact file contents>, args: <the NEXT object> })` and wait
   for the completion notification. Otherwise run the printed `RUN` command (`init run <id> --detach`)
   and tell the user it runs in the background; `$CS init status` shows when every candidate is done. Do not poll.
   Use inline `script` for the first launch: a plugin-cache `scriptPath` may be outside the host's
   readable project paths. For same-session resume, retain the returned `scriptPath` and run ID,
   and pass the original args with `resumeFromRunId`; do not start a second benchmark job.
4. `$CS init report` and show its table to the user as is (it is short): per candidate (model, effort)
   the chosen chunk size, qA / qB (share of all distinct issues found by any candidate in the biggest-files
   / small-files batch), the combined quality (weighted by how much of this repo's code is in big files),
   all-in $/100KB and $/1kLOC, and status (done, pruned, failed); then the recommendation (cheapest
   candidate within 10% of the best quality).
5. Ask the user which model and effort to use (recommended first, each option showing quality and
   $/100KB; use your question/choice tool if you have one). Then `$CS init pick <model> [--effort <level>]`
   (without `--effort` it takes the recommended effort for that model, or the only one) and report the
   model, effort, chunk size and the registered profile in one line.

`init pick` registers that model, effort and chunk size with the default prompt as (a new version of) the
`default` (Claude) or `default-<runner>` (other runners) review profile and makes it the default for
`start` on that runner. Other candidates stay usable: register a
profile for them (`/bug-scan:profiles`, with `--effort`) and run several side by side.

Canonical namespace: `benchmark models start|status|resume|report|pick`; `init` remains supported for retained jobs and detailed tuning options. Never run benchmarking automatically for an ordinary scan.
