# bug-scan

Repository-wide bug scanning for agentic coding CLIs: Claude Code, OpenAI Codex CLI, Gemini CLI,
Antigravity (`agy`), GitHub Copilot CLI, Cursor CLI and OpenCode. MIT. Version 2.4.0.

Almost all coordination is done by a deterministic CLI (`bin/bug-scan.js`, Node 22.5+, no
dependencies, SQLite via `node:sqlite`), so tokens go to reviewing code rather than orchestrating it.

## Install

Claude Code:

```text
/plugin marketplace add dk-code-factory/bug-scan
/plugin install bug-scan@bug-scan
```

Codex CLI (native manifests: `.agents/plugins/marketplace.json`, `.codex-plugin/plugin.json`):

```text
codex plugin marketplace add dk-code-factory/bug-scan
codex plugin add bug-scan@bug-scan
```

In Codex the skills are `bug-scan:scan`, `bug-scan:findings`, …. bug-scan keeps its store in
`~/.cache/bug-scan` and starts `codex exec` reviewers that need the network, which the Codex sandbox
blocks, so the skills run `bug-scan.js` outside the sandbox through an escalation request (approve the
`node …/bin/bug-scan.js` prefix once). With approvals off (`codex exec`, approval policy `never`) start
Codex with `--sandbox danger-full-access` instead.

Copilot CLI reads the Claude plugin manifest (`.claude-plugin/`):

```text
copilot plugin install dk-code-factory/bug-scan
```

Gemini CLI (Antigravity can import it with `agy plugin import gemini`):

```text
gemini extensions install https://github.com/dk-code-factory/bug-scan
```

Any host that reads Agent Skills (Cursor, OpenCode, and the above if their plugin route does not work for
you): clone the repo and render its skills into `~/.agents/skills` (`--project` for `<repo>/.agents/skills`,
`--dir` for another skills directory; `--uninstall` removes them):

```text
git clone https://github.com/dk-code-factory/bug-scan && node bug-scan/bin/bug-scan.js install
```

Outside Claude Code the skills are named `bug-scan-scan`, `bug-scan-findings`, … instead of
`/bug-scan:scan`, `/bug-scan:findings`, ….

### Upgrading from code-scan

Install `bug-scan` from `dk-code-factory/bug-scan` to use the new plugin and skill namespace.
The old `code-scan` CLI entry point and `CODESCAN_*` environment variables remain compatible;
`BUGSCAN_*` settings take precedence when both names are set. New stores use `~/.cache/bug-scan`.
On first use, commands automatically import all data from `~/.cache/code-scan` into
`~/.cache/bug-scan`: repository stores, scans, findings, triage, costs, logs, artifacts and rate-limit
snapshots. Run the import explicitly, or import later changes from the old installation, with:

```sh
bug-scan upgrade                 # or: node bin/bug-scan.js upgrade
bug-scan upgrade --json          # import summary and destination paths
```

The import takes consistent SQLite snapshots, including committed WAL data, and keeps the originals
as backups. Repeated imports skip unchanged entries; interrupted imports resume safely. Existing
new-path data is preserved. Conflicting old entries are imported under
`~/.cache/bug-scan/legacy-<name>-<signature>`; long names are shortened. The command prints each
destination entry. Set `BUGSCAN_HOME` to the directory containing the imported store's `codescan.db`;
for nested stores, retain the nested suffix beneath the printed directory. A conflicting database
file imported directly from the cache root keeps its archived filename; copy it into a separate
store directory as `codescan.db` to use it. Linked store directories are imported as independent
snapshots. Transcript cost aliases apply only to scans present in each imported snapshot.
`XDG_CACHE_HOME` changes the cache base for both paths. Automatic import runs once; explicit
`BUGSCAN_HOME` (or `CODESCAN_HOME`) and read-only site exports bypass it. The explicit `upgrade`
command imports both default cache paths even when a custom home is set.
Site exports discover both cache roots and prefer a new-name store when the same key exists in both.
Running `bug-scan.js install` replaces standalone skills owned by the old installer with
`bug-scan-*` skills; unrelated skills are preserved. Existing issue fingerprint markers still link.

## Stage cost estimates and approval

Every paid stage prints its workload, estimated tokens (uncached input, cached input, cache writes
and output), best dollar estimate, uncertainty range and basis. The default approval threshold is
**$50**: exactly $50 proceeds; only a best estimate above $50 requires approval. The upper range
alone never triggers it. An admitted stage runs through without further cost approval, including
repairs and retries. `--max-usd` remains an independent, explicit spending limit.

```sh
bug-scan cost-config --user --threshold-usd 50
bug-scan cost-config --repo --threshold-usd 100
bug-scan cost-config --repo --threshold-usd off
bug-scan cost-config --repo --threshold-usd inherit
bug-scan cost-config --json
bug-scan run 12 --threshold-usd 75
bug-scan cost-config --operation scan-12 --json
```

Precedence is run override → repo setting → user setting → $50. User configuration lives in
`$XDG_CONFIG_HOME/bug-scan/cost.json` (default `~/.config/bug-scan/cost.json`). Repo settings and stage
admissions live in the existing shared repository store, including across linked worktrees. `off`
disables notices and approval gates; `inherit` clears that scope's override.

When approval is required, the command exits 2 **before launching that stage** and prints its
operation, stage and approval command. A supervising host asks the user once; after approval:

```sh
bug-scan cost status
bug-scan cost approve scan-12 review
bug-scan run 12                   # or resume the original job command
```

Approval persists for that operation/stage across resume and detached execution. A new scan or
repeat has a new operation. Detached execution reports an initial approval request before launching;
later requests remain in `cost status` and its log. In performance scans, review continues while
assessment waits for approval. Assessment is estimated when its first candidate becomes ready,
before its first worker starts, using the queued candidates plus forecast remaining candidates.

Estimation makes **no model calls**. It counts scoped source lines from pinned Git blobs in bounded batches, caches counts
by blob hash and excludes reused/completed work. Production scope is the default; explicitly
included tests also count toward the workload. Review includes its pass count. The estimator
prefers compatible repository usage, then compatible summaries in other local repository stores,
then bundled empirical priors. Compatibility includes stage, model, effort, mode, strategy and
protocol. Missing usage is tracked separately from reported zero. Benchmarks and calibrations are
forecast as complete jobs, including all candidates and rounds. Worker repairs and retries remain
under their parent stage. Isolated verification has explicit attribution; Workflow scan/benchmark
workers use the shared executor. Native Workflow triagers retain host MCP tools and their
transcripts supply separate usage observations. Supervising chat and Workflow launcher agents are
outside scanner worker accounting.

`cost check scan-12 next` preflights the next scan stage without launching workers. `cost status
--json` exposes saved estimates and their configuration. `cost replay --json` replays completed
local stages in start-time order using only observations already completed at each start and reports approvals,
missed expensive stages, and prompts for stages that finished at or below $50. The bundled prior is calibrated through its recorded cutoff; replay seeds those earlier observations
and scores later starts, avoiding lookahead into its calibration data. Benchmark rounds supply
estimator samples and are replayed as complete jobs without counting the same work twice. Forecasts can be
wrong: actual spend above $50 does not interrupt an admitted stage.

A [held-out local replay](experiments/cost/replay.json) scored 19 whole jobs/stages after the
cold-prior calibration cutoff: 5 would request approval (26%), with 1 missed expensive assessment
and 4 prompts for benchmarks that finished below $50. These forecasts remain uncertain, particularly
for new assessment protocols and adaptive benchmarks. The replay used no model calls and left the
original stores untouched.

## Runners

Reviewer and planner agents run as headless processes of an agent CLI started by `bug-scan.js run`,
from any host, a plain shell or CI. Claude Code Workflow supervises this same executor. Triage can
also use native Workflow agents to retain session MCP tools. The runner claims work and stores results itself, so these
agents are read-only: they get the code and reply with JSON.

| runner | binary | started as | usage / cost |
|---|---|---|---|
| claude | `claude` | `claude -p --output-format json`, read-only tool allowlist | tokens + reported USD |
| codex | `codex` | `codex exec --json --sandbox read-only` | tokens (priced from the list below) |
| gemini | `gemini` | `gemini -p -o json`, read-only tool allowlist | tokens |
| agy | `agy` | `agy -p --output-format json` | tokens |
| copilot | `copilot` | `copilot -p --output-format=json`, read-only shell allowlist, writes denied | none reported |
| cursor | `cursor-agent` / `agent` | `-p --output-format json` | tokens if reported |
| opencode | `opencode` | `opencode run --format json`, shell and edits denied; native read tools | tokens + reported USD |

Which runner a scan uses is fixed by its review profile's model (see below): `<runner>:<model>` (e.g.
`codex:gpt-6.2-sol`, `gemini:gemini-3.1-pro-preview`, `opencode:anthropic/claude-sonnet-5-5`) runs on that
CLI, bare ids like `opus` on Claude. Without an explicit selection, Codex uses Codex models and Claude
Code uses Claude agents. `init start` benchmarks the configured Codex model inside Codex, or the four
Claude models inside Claude Code; `--models` explicitly selects other models or vendors. If another
host has no configured benchmark model, the CLI asks for `--models <runner>:<model>`.

New scans use a default profile for the current runner; a saved choice from another host does not
override it. Explicit `--profile`, `--model`, `--runner` and `$BUGSCAN_RUNNER` selections take precedence.
Existing scans retain their frozen runner when resumed or repeated, including from another host.
For agents without a frozen scan, selection is explicit flags → `$BUGSCAN_RUNNER` → the current agent
CLI (parent processes, then host variables such as `CLAUDECODE`, `CODEX_THREAD_ID`) → a stored model →
the first CLI on `PATH`. A stored model is reused within the selected runner only.
`bug-scan.js runners` shows what is installed.

Both hosts share one repository store at `~/.cache/bug-scan/<repoKey>/codescan.db` (or the same
`BUGSCAN_HOME` override): scans, findings, triage, calibration, claims and progress are shared.
Runner-specific default choices live in that same database; state is never split by host or plugin
installation. This also lets one host inspect or explicitly resume a scan started by the other.
Shallow checkouts save their initial store key in the common Git directory so fetching more history
keeps the same state, including from linked worktrees.

```text
bug-scan.js profile register sec-codex --prompt security --model codex:gpt-6.2-sol
bug-scan.js start --profile sec-codex     # prints RUN <cmd> and NEXT {...}
bug-scan.js run --detach                  # reviewers in the background (pid + log in `status`)
bug-scan.js stop [--now]                  # --now kills the runner and releases claimed chunks
```

`auto-triage run`, `calibrate run`, `init run` and `run-prompt <file>` (one isolated agent, used by verify
outside Claude Code; `--full` gives it the host's unattended full-access mode) work the same way. `init`
can compare models across vendors: `init start --models sonnet,codex:gpt-6.2-sol,gemini:gemini-3.1-pro-preview`.
Extra arguments for one CLI: `BUGSCAN_<RUNNER>_ARGS` (frozen into a review profile when it is registered, or
`profile register --runner-args "…"`; e.g. `BUGSCAN_CODEX_ARGS="--sandbox workspace-write -c sandbox_workspace_write.network_access=true"`
so triage agents can run `gh`); another binary: `BUGSCAN_<RUNNER>_BIN`.
Reasoning effort: `profile register --effort <level>` (frozen into the profile) and `auto-triage start|continue
--effort <level>`, `run-prompt --effort <level>`: claude `--effort low|medium|high|xhigh|max`, codex
`-c model_reasoning_effort=minimal|low|medium|high|xhigh|max|ultra` (narrowed to what the model lists in Codex's
`models_cache.json`, e.g. gpt-6.1-sol: low … ultra), opencode `--variant <any>`; Workflow agents get it as
their `effort`. Other runners have no effort setting.

OpenCode reviewers use native read tools with shell access disabled, since command-prefix permissions
cannot block shell redirection. OpenCode auto-triage agents must report unavailable GitHub searches as
failed; findings remain held until another runner completes those searches.

Owned review submissions must pass the same `--owner` token as their claim; released reviewers cannot
submit into replacement claims. Workflow scan and calibration reviewers release failed claims before retrying.
Concurrent scan and auto-triage launches reserve one runner, including detached launches.

Auto-triage claims stay assigned until the reviewer submits or releases them. If a Workflow stops
without releasing its claims, stop it first, then use `auto-triage continue <run> --reclaim` to recover.

## Model performance

https://dk-code-factory.github.io/bug-scan/ compares reviewer models on real repositories (quality, false positives,
price, chunk size, reasoning effort) and recommends which to pick. Short version from those runs: Codex
`gpt-6.1-sol` at `xhigh` for full scans; effort raises recall, not precision; a second, different run finds more than a
higher effort level. The data is exported from local stores with `npm run site`
(`bin/site-export.js`: runs `scans`, `compare`, `init report` and `calibrate report` on copies of
`~/.cache/bug-scan/*`). Every project is anonymized: source names, URLs, commit hashes, store IDs,
profile names and free-form notes are omitted. Snapshot-local project and revision labels retain
comparisons; languages, sizes and aggregate metrics remain. Labels can change between snapshots,
and aggregate figures may still be recognizable from earlier publications.

Export settings live in `config/site-export.json`, outside the published directory. The `stores`
entries use opaque grouping labels, including per-scan overrides for stores shared by multiple
projects; `bench.repo` selects one of those groups. The former `public` setting is ignored: all
projects are anonymous. `npm run site:check` checks the public data schema and file list. Pushing
`docs/` to `main` publishes only the checked site files.

## Skills

- `/bug-scan:benchmark` — benchmark reviewer models and reasoning efforts on two batches of the repo's code
  (its biggest files, and small files of one area) — quality, all-in $/100KB and $/1k lines, best chunk
  size per model and effort — and pick what scans use. Runs automatically before the first scan.
- `/bug-scan:scan` — start, continue (same commit), restart (new HEAD; unchanged files skipped by
  content hash), repeat, stop. Runs one or several registered review profiles side by side.
- `/bug-scan:status` — progress, per-file state.
- `/bug-scan:findings` — filter/sort/export findings (severity, type, category, path, triage, reported, …), read-only SQL.
- `/bug-scan:triage` — confirmed / false_positive / fixed / wontfix / duplicate, with notes; set or classify finding types.
- `/bug-scan:configure` — confirmation status (confirmed / not_confirmed / unchecked), separate from triage.
- `/bug-scan:dupes` — duplicate groups and matching against existing GitHub/Jira issues.
- `/bug-scan:auto-triage` — agent-driven triage of chosen findings (ids or filters) in groups of N
  (default 5): each agent checks its findings against the checkout, sets real / false positive / wontfix /
  unsure, corrects severity and type, estimates the production LOC of a fix (`fix_loc`) and links an existing GitHub
  issue or PR. Never files anything.
- `/bug-scan:verify` — double-check one finding (or each of several) in a fresh agent against the upstream
  default branch: reproduce, search for existing reports, file only if real and new, record the outcome.
- `/bug-scan:report` — file findings to GitHub (or Jira via the Atlassian MCP), persisting what was filed.
- `/bug-scan:profiles` — register review profiles (prompt + model + scope + chunk size, versioned) from
  prompts `default` (critical bugs, vulnerabilities, memory handling, leaks, panics, correctness),
  `security`, `memory`, `concurrency`, or your own.
- `/bug-scan:compare` — compare scans (profiles/models on one commit, or one profile across commits);
  list, label, repeat and remove stored scans.

## Review profiles

A scan runs a registered review profile — an immutable spec of everything that shapes the review:

| field | |
|---|---|
| prompt | the review-focus text, frozen (from the prompt library: `default`, `security`, `memory`, `concurrency`, or `prompt add`) |
| reviewer instructions | the plugin's reviewer instructions at registration (runner reviewers and `--rules` get this copy) |
| runner, model, effort, runner args | e.g. `codex` / `codex:gpt-6.2-sol` / `--effort high` / `BUGSCAN_CODEX_ARGS` at registration |
| chunk size | the repo's calibration for that model, or `--chunk-kb` |
| scope | `--only`, `--include`, `--exclude`, `--include-tests` |
| planner, dismissed context | `--no-plan`, `--no-dismissed` |

```text
bug-scan.js profile register sec-opus  --prompt security --model opus
bug-scan.js profile register sec-codex --prompt security --model codex:gpt-6.2-sol --only src/
bug-scan.js profile list | show <ref> | diff sec-opus sec-codex | default <ref> | retire <ref>
```

Each profile is `name@version`, `#id` and a hash; refs accept any of them (a bare name is the latest
version). Registering an unchanged spec returns the existing version, a changed one the next version.
Scans refuse spec flags (`--model`, `--only`, `--chunk-kb`, …): those belong to a profile, so every scan
traces back to exactly how it ran. The hash keys the "already reviewed" ledger (a new model or prompt
re-reviews everything; the same profile skips unchanged files). `init pick` registers the `default`
profile for Claude, or `default-<runner>` for another runner, and saves the default for that runner.
Run-time knobs (lanes, `--max-usd`, `--max-5h-pct`, commit) stay on the scan. Stores made by
1.x get `legacy-<prompt>@N` profiles for their past scans on first use.

`start` and `restart` are incremental by default: a file is skipped only when its Git blob hash
matches its latest completed file review under the same profile hash. Profiles with identical specs
share that hash, even under different names; changing the model, prompt or another spec field requires
a fresh review. `restart` scans current HEAD; `continue` resumes the original commit.

Override reuse for one new scan with `--incremental-from any-profile` to consider the latest file
review across all profiles. `--incremental-from same-profile` explicitly selects the default.
Use `--force` for a full scan within the profile's scope, or `--force-path src/x/` to force selected
paths. Force flags take precedence over reuse. `continue` preserves the scan's policy; a new `start`
or `restart` defaults to `same-profile` again unless overridden.

```text
bug-scan.js restart --profile security                                # incremental, same profile hash
bug-scan.js restart --profile security --incremental-from any-profile  # reuse reviews across profiles
bug-scan.js restart --profile security --force                         # full review within scope
```

## Parallel scans, repeating, comparing

`start --profile a,b,c` starts one scan per profile at the same commit; scans that use the planner share
one planner run (a Claude-model scan plans; the others adopt its plan), so they review the same code.
One Workflow (NEXT `follow`) serves all Claude-model scans; each other one runs from its own `RUN` line.
With several scans open, commands that act on one take `--scan <id|label|profile>`; `stop --close`
ends a scan for good.

Every scan stores its profile id/hash and a run record (plugin version and commit, node, runner binary,
version and exact argv, host). Each chunk records the hash of the exact prompt reviewers got and its
non-code context (subsystem hint, already-dismissed findings). `repeat <scan>` reruns it with the same
profile, commit, plan, chunks in the same order and the same dismissed context, and reports drift
(runner or plugin version, argv). Model sampling still varies between runs.

The same bug found by several scans is one finding (triage is shared); what each scan reported (severity,
type, line, title) is kept per scan (`show <id>`, table `seen`). A finding is marked gone only by a
rescan of the profile lineage that reported it.

```text
bug-scan.js scans [--profile p] [--model m] [--status done]       # stored scans
bug-scan.js compare sec-opus sec-codex                            # same commit: overlap, disagreements, quality vs $
bug-scan.js compare 12 31                                         # same profile, two commits: new / gone / still there
bug-scan.js query --scan sec-opus --not-seen-by sec-codex
bug-scan.js repeat 12 | scans label 12 baseline | scans rm 12
```

`compare` on one commit uses only files every scan reviewed (same content) and reports per scan:
findings, unique, severity-weighted share of everything any of them found, confirmed and
false-positive counts from triage (precision), $ and $/100KB.

## Finding types

Every finding has a fixed `type` next to the reviewer's free-form `category` (which stays part of the
finding's fingerprint). Reviewers pick it, auto-triage agents confirm or correct it, and findings without one
get it from their category. A type set by triage or by hand (`retype`, `confirm --set-type`) is locked
against rescans and noted as `[type: old → new]`.

| type | covers |
|---|---|
| `crash` | panic, nil/null dereference, unhandled exception, failed assert, stack overflow |
| `memory-safety` | use-after-free/move, out-of-bounds, uninitialized read, undefined behavior, buffer misuse |
| `leak` | memory/fd/goroutine/permit/resource leak, missing cleanup, unbounded growth |
| `concurrency` | data race, deadlock, atomicity violation, lifecycle/ordering race |
| `data-integrity` | data loss or corruption, wrong data persisted or returned |
| `logic` | wrong result, off-by-one, broken invariant, wrong query or generated code |
| `error-handling` | swallowed/ignored error, wrong error propagation, exception safety |
| `integer` | overflow, underflow, truncation, sign error |
| `validation` | missing input/argument/length checks on untrusted or caller data |
| `security` | injection, authn/authz, TLS verification, path traversal, info leak, XSS |
| `dos` | resource exhaustion, infinite loop, unbounded recursion |
| `other` | anything else |

`query --type crash,leak`, `--sort type`, report `group_by type` and `{{type}}` in templates.

## How a scan runs

1. **Inventory** — git-tracked files at the commit, classified as code or not by path and git
   attributes only; tests, docs, vendored and generated code are excluded.
2. **Plan** — one agent reads a directory digest and top-level build files (never sources) and
   corrects the code set, groups subsystems and gives each a review focus.
3. **Review** — the CLI packs files into chunks (same directory, same-stem files together; a file is
   never split) and a workflow starts one `reviewer` agent per chunk. Each claims a chunk, reviews,
   confirms candidates from the code (it never builds or runs anything) and submits.
4. **Store** — findings, per-file progress and a blob-sha ledger live in
   `~/.cache/bug-scan/<repo>/codescan.db` (`BUGSCAN_HOME` overrides).

## Performance scans

```sh
bug-scan perf scan                         # discovery → review → independent assessment
bug-scan perf scan --detach                # same work in the background
bug-scan status --scan 12
bug-scan perf findings
bug-scan perf findings --confirmation confirmed --recommendation assessed --max-loc 30 --sort loc
bug-scan perf findings --text 'large batches' --format json --out perf-findings.json
bug-scan perf show 42                      # all alternatives and historical assessments
bug-scan perf paths --scan 12              # persisted functions, regions and source-backed edges
```

`perf scan` creates a performance profile using this host's configured default model, effort,
runner arguments, chunk size and scope. A missing model uses the existing `init` flow. It resumes
the most recent open scan only when HEAD and the complete profile hash match; otherwise it creates
a new scan and preserves older scans. The output identifies the profile, pinned commit, and
status/stop/resume commands. Explicit `continue --scan 12` followed by `run 12 --detach` can resume
an older commit. `--prepare` creates/selects the scan without launching workers.

Discovery reads the pinned commit and defaults to bidirectional analysis: frequent product entry
points traced downwards, expensive repeated work traced through its callers upwards, then reconciled.
Foreground and background operations are considered. Advanced strategy selection is immutable:

```sh
bug-scan profile register perf-entry --prompt performance --model codex:MODEL --chunk-kb 40 --strategy entry-points
bug-scan profile register perf-cost --prompt performance --model codex:MODEL --strategy cost-centers
bug-scan profile register perf-union --prompt performance --model codex:MODEL --chunk-kb 40 --strategy ensemble
bug-scan perf scan --profile perf-entry
```

The `ensemble` strategy freezes all three component procedures. It runs independent discoveries,
merges every selected region and complete path without majority voting, and keeps independent
review perspectives wherever they selected an owned file. New ensemble profiles also run an
independent whole-file coverage pass over every ownership chunk. It checks eight frozen cost
families and records literal source evidence and inspection notes for every nonblank 240-line
region, including helpers outside discovered functions. Missing or invalid region records block
submission; continuation reuses valid passes and retries missing ones. This record demonstrates
inspection, not exhaustive recall. Stored v1 profiles and exact repeats retain their three passes.
Candidate outputs are combined before
shared finding deduplication and one independent combined assessment per identity. Completed
component discoveries and review replies persist for continuation; a failed component cannot
silently become a partial success. Matching pinned component discoveries can be reused without
reusing reviews from a different profile. All agent calls share the configured concurrency and
spending limits.

Finding agents inspect source only: no tests, builds, benchmarks, profiling, application execution,
or reproduction scripts. Runtime benefit stays unknown without existing supported evidence.
Scanner maintainers still run the scanner's own regression suite separately. The ensemble retains
complementary findings; it cannot promise exhaustive recall in an arbitrary repository. See the
[ensemble experiment](experiments/performance/ensemble.md) for the 95-family ScyllaDB baseline and
[completed coverage trial](experiments/performance/coverage.md) for the latest results, cost and
remaining omissions. That trial retained all 128 historical families and freshly matched 120;
the other eight remain visible as historical findings. Static discovery cannot guarantee that a
fresh run rediscovers every previous finding.

The profile freezes discovery version/instructions and assessment instructions.
New profiles use the evaluated entry-point revision 4, cost-center revision 3 and bidirectional
revision 4 procedures; bidirectional remains the default. Existing profiles and their repeats keep
their original snapshots. The [experiment record](experiments/performance/results.md) retains the
selection evidence and limitations. Explicit benchmark revision files replace the advanced procedure
without stacking it on the promoted default.

Discovery persists qualified functions, full source regions, hotness hypotheses, confidence and
complete call paths.
Each edge carries a checked source quote; branch, async, recursion and unresolved dispatch remain
explicit. Context-only functions can be retained without selecting their files for review. A failed
or invalid discovery blocks review and stays resumable. Discovery gets one bounded format correction;
failed replies are retained privately so continuation can repair them without discarding analysis.
An empty successful discovery is a completed
scan with no candidates. Files remain whole chunks with the existing ownership, recovery and limits.
Workflow entry and direct runner execution share the same performance executor.

Discovery can be shared only at the same commit, scope and frozen discovery snapshot. Completed file
reviews additionally require the same full profile and complete discovery context. Changes to a
caller, strategy or review profile invalidate reuse. Bug planners and performance discovery never
adopt each other's plans, including `--incremental-from any-profile`. Same-commit `repeat` retains
the exact discovery, chunk order and context; a repeat at a different commit needs fresh discovery.

Review produces candidates with `type=performance`; suggested fixes remain provisional. One
independent worker per candidate first confirms the repeated operation and avoidable work, rejects
unsupported findings without solution analysis, and otherwise develops and assesses alternatives
in that same run. Assessment can start while other files are still being reviewed. Reviewers and
assessors share the scan's concurrency limit. Failed assessments stay pending for recovery and never
publish a final recommendation. `status` reports discovery, review and assessment progress, selected
files/functions, confirming versus assessing alternatives, pending/failed work, and phase usage.
Remaining cost/time stays unknown without a defensible estimation basis.

Three states are independent: source confirmation (`pending`, `confirmed`, `rejected`), each solution's
assessment (`assessed`, `unresolved`), and benefit evidence (`static-work-reduction`, `modeled`,
`measured`, `unknown`). A confirmed bottleneck establishes neither a measured speedup nor a tested
fix. Unknown benefits have no numerical estimates. Source-supported static work reductions may retain
symbolic before/after expressions or unknown numerical magnitude without claiming a speedup. Measured results require an existing artifact
with checked source evidence at the pinned commit; the scanner never executes a profiling workload.
Alternatives retain correctness constraints/questions, tradeoffs, assumptions, confidence, a
production LOC range and benefit scope/workload/units. A preferred alternative must be assessed
without unresolved correctness questions and have a selection rationale; otherwise the result
recommends a concrete measurement. Benefit per LOC is computed only within a quantified alternative's
matching units, scope and workload, and is not a comparison across different metrics.

Each finding describes when the bottleneck occurs, what work is avoidable, and how its cost grows
or affects that operation. Workload assumptions and unknown runtime impact are explicit. The list
shows this description, file/line, scan/commit, source-confirmation status, and the recommended
proposal with its production LOC range, or a concrete investigation needed before recommending a
proposal. `perf show` displays source evidence and every alternative separately, including correctness
constraints, open questions, assumptions, tradeoffs and benefit evidence. Source-confirmed findings
may still need investigation; assessed proposals have not been runtime-tested.

Findings, locations, triage and scan history share the ordinary database. Performance assessments
and fix alternatives use separate tables keyed by finding and scan. A recommendation references an
assessed alternative; its action and LOC are derived from that proposal rather than maintained as
independent summaries. Historical assessments retain their original instructions and results. New
profiles freeze assessment contract v2 without changing the evaluated discovery procedures. Old
assessments without an impact description show it as unavailable. A pending latest observation
never inherits an older confirmation or recommendation.

For bulk selection, ask the findings skill, for example: "Pull confirmed performance findings
affecting large batches with recommended changes under 30 production LOC, and address them."
It filters the full matching set, reads scenario descriptions, and hands the selected finding and
proposal IDs to the requested investigation or implementation work. `--text` searches finding text,
impact descriptions, assessment reasoning and proposed changes. `--recommendation` accepts
`assessed`, `investigate`, `pending`, or `rejected`; it describes the available next action, separately
from triage. `--max-loc` bounds the recommended proposal's upper estimate; `--min-loc` bounds its
lower estimate. LOC counts production lines added, changed and removed, excluding tests; it is not
a complete effort estimate. Findings without a recommended-proposal estimate fail LOC filters, and
the interactive output reports their count. `--sort loc` orders by the upper estimate, unknown last.
If selecting any alternative instead of the recommendation, inspect the alternatives explicitly and
retain the selected proposal ID. The list defaults to ID order; it does not rank incomparable benefits.
JSON, Markdown and CSV exports support `--out` for complete batch handoff.

Potential impact maps to the shared severity field: **high** means substantial avoidable work on a
normal frequent path, **medium** means substantial workload/scale-dependent savings, and **low** means
limited/local savings. Performance does not produce critical severity. Confidence stays separate.
Shared finding identities and triage apply, while performance details/alternatives are stored per
finding and scan. Performance cannot automatically merge with correctness findings. Ordinary `query`
and default global bug totals exclude performance; `--type performance` or an explicit performance
`--scan` exposes them. High/medium/low and benefit-evidence filters remain advanced compatibility
controls; the scenario description explains relevance. `--primary-only` uses existing duplicate
groups and does not establish that ungrouped findings are distinct. `--latest` selects the latest
performance scan; `--scan` and `--profile` scope the displayed assessment as well as membership.
Performance verification also
uses source inspection only; the ordinary bug reproduction instructions do not apply.
Raw assessment replies are retained privately; resumed independent assessments receive validator
errors so a bad quote or schema cannot repeatedly consume work without feedback.

### Performance strategy experiment

```sh
bug-scan perf benchmark start --profile EXISTING_CODEX_PROFILE --detach
bug-scan perf benchmark report 1 --json
bug-scan perf benchmark continue 1 --detach # recover only the prepared round
```

This experiment has separate persistent trials/settings from ordinary model calibration. Its first
round pins Rust driver commit `edcbab6d4835cdbf35822cf360a93d009d8798c8`, runs all three discovery
strategies once, retains the existing Codex profile's execution settings, forces 40KB chunks, reviews
all selected files without a spending cap, independently assesses every candidate and audits every
discovery path. `--prepare` prepares trials without execution. `--commit` allows a separate fixture
experiment. No target repository changes, optimization implementation, or profiling workloads occur.

The initial planning allowance is **$30–90 and 1–3 hours**, based on ordinary historical scans. The
report replaces it with actual phase usage, durations and a range for the next experiment based on
completed trials. It leads with a strategy recommendation and evidence, or an explicit inconclusive
result, then compares validated-union coverage, overlaps/exclusive results, path completeness,
confirmed findings, false positives, alternative-assessment quality and usage. Validated-union
coverage is not absolute recall. Quality takes priority; cost distinguishes close results.

Execution stops after the prepared round for a decision. Further rounds require an explicit
`perf benchmark continue 1 --round 2` (up to five total per strategy). Use `--revision-file revision.json` with a requested new round to freeze assessed improvements:

```json
{
  "version": 2,
  "rationale": "What the previous completed results showed, and why each procedure changes",
  "strategies": {
    "entry-points": "Revised entry-point discovery procedure",
    "cost-centers": "Revised cost-center discovery procedure",
    "bidirectional": "Revised reconciliation procedure"
  }
}
```

Use `perf benchmark continue 1 --reaudit` to recheck path semantics under the current edge/root
audit protocol; prior audit replies remain in `perf_audit_history`. Reports retain validated core
function coverage even when a side branch is unresolved, and separate best single trials from
cumulative discoveries. Reviewed duplicate groups define the finding union.
Function overlap uses exact pinned source regions (path, start, end), preserving qualified labels
in the frozen plans; different range bounds stay distinct. This avoids counting trait-label aliases
as different functions. Cycle deltas are available only after both trials finish assessment and path
auditing, so pending audits do not appear as lost coverage.

Benchmark trials share an aggregate review/assessment worker budget, bounded by the smallest
configured trial concurrency. Each scan also retains its own limit, allowing another strategy to use
capacity while a long final assessment finishes. Discovery and path auditing retain phase barriers.

Each round retains its revision rationale, independent strategy profile, source commit and execution
settings. Extra cycles and ScyllaDB execution require a separate user request; they are not scheduled
by the ordinary first-round command. Reports keep incomplete discovery/review, pending assessment,
failed path audit, empty results and completed assessed results distinct.

## Spending limits

`--max-usd N` and `--max-5h-pct P` (on `start`/`restart`/`continue`, or `bug-scan.js limits`) stop
handing out chunks once crossed; in-flight chunks finish and the scan stops with the reason recorded.
Dollars are list-price estimates summed from the scan's own agent transcripts (Workflow) and from
the token usage each runner agent reports (CLI-reported USD when there is one; unknown models are priced at
their vendor's most expensive known model and marked estimated). The copilot runner reports no usage, so
`--max-usd` is refused there; `--max-5h-pct` needs the claude runner. The 5-hour
subscription percentage is only exposed to the status line, so `bug-scan.js statusline` saves it
(and prints a line, or wraps your existing command after `--`). Use it with a refresh interval so it
stays current while the session waits on background agents:

```json
"statusLine": { "type": "command", "command": "node <plugin>/bin/bug-scan.js statusline", "refreshInterval": 30 }
```

A 5-hour limit with no snapshot from the last 15 minutes counts as crossed. Reviewers run in a fixed number of lanes
(10 by default), so after a limit trips at most one short agent per lane starts and gets nothing.
Calibration rounds are separate scans and do not count toward a scan's dollar cap.

## Chunk size

Review quality drops when a reviewer gets too much code at once. The chunk size is calibrated per
repo and model (`bug-scan.js calibrate`, run automatically by `/bug-scan:scan` the first time a model
scans a repo): a ~200KB sample is reviewed at the medium size, then half of it; if half is clearly
better it keeps halving, otherwise it grows by 1.5x until recall falls more than 0.15 below the best
seen. Recall of a round = severity-weighted share of all distinct issues found across rounds.

`init` searches model × effort × chunk size in stages instead of the full grid. The sample is two
batches matching the two chunk shapes a scan makes: **A**, the repo's biggest files (a file is never
split, so each is a chunk of its own at any size — only model and effort change how it is reviewed), and
**B**, small files of one area (packed several to a chunk — the shape the chunk size acts on). Each
candidate's score at a size is `wA·qA + wB·qB`, where `wA` is the share of the repo's code in files bigger
than that size; price is weighted the same way. Stages: every candidate is screened at 40KB and 90KB;
for runners with effort levels the default candidates are the lowest, middle and highest level, and one
level between the adjacent pair that differs most is added when the gap exceeds 0.15; candidates with no
non-dominated screen point near the best quality are pruned (at most 3 survive); survivors search for
their size — growing from 90KB when they hold up there, otherwise as above. An A round is reused for
every size at which batch A packs the same way. `--efforts` fixes the effort list, `--matrix` runs every
effort level and prunes nothing, `--sizes` replaces the search with fixed sizes (`--matrix --sizes …` is
the full grid).

The medium default (40KB) comes from a calibration of claude-opus-5-5 on gocql (202KB sample of
the driver's Go code): 80KB → 0.46, 40KB → 0.71, 20KB → 0.56. Calibration cost there: 29 agents,
~1.3M subagent tokens, ~3.5 minutes.

Tests: `test/cli-e2e.sh` (no LLM; simulated reviewers, fake `gh`) and `test/runners-e2e.sh` (every runner,
with `test/fake-runners/fake-agent.js` standing in for each agent CLI).

## Token cost

Coordination (the session running the skill, the planner, calibration decisions) is under 3% of a
scan. The rest is reviewers, and two things dominate their non-productive spend:

- **Preamble.** A default workflow agent inherits the parent session's system prompt and every tool,
  skill and MCP listing: 15k–28k tokens before any code, re-read on every turn. Reviewers and the
  planner run as the plugin's own agents (`agents/reviewer.md`, `agents/planner.md`: Bash + Read,
  short prompt): ~5k.
- **Turns.** Each turn re-reads the whole context. `claim --inline` hands over the code directly when
  it fits in one tool result (~24KB) and otherwise lists the files (paged at 1000 lines) for parallel
  Read calls in a single turn; findings for the whole chunk go in one batch `submit`.

Measured on the same 109–118KB of gocql (4–5 agents): 988k → 379k raw tokens, 2,958 → 2,174
price-weighted units per KB reviewed, 6.8 → 5.0 turns per reviewer, preamble share 18–40% → 7%,
with the same bugs found. Files are never split: a file larger than the chunk size is reviewed
alone by one agent.
