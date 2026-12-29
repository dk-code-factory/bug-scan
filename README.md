# bug-scan

Repository-wide bug scanning for agentic coding CLIs: Claude Code, OpenAI Codex CLI,
Antigravity (`agy`), GitHub Copilot CLI, Cursor CLI and OpenCode. MIT. Version 2.13.0.

Almost all coordination is done by a deterministic CLI (`bin/bug-scan.js`, Node 22.5+, no
dependencies, SQLite via `node:sqlite`), so tokens go to reviewing code rather than orchestrating it.

## Explicit scan stages

```sh
bug-scan scan --type bugs --json
bug-scan scan --type perf --json
bug-scan advance --scan 15 --ids 80,81 --json        # one next stage per finding
bug-scan advance --scan 15 --ids 80,81 --to end --json
```

A scan stops at candidates. Bug triage, performance review and performance alternatives require an
explicit selection. Use `/bug-scan:bugs` or `/bug-scan:perf`; both use the same persisted-job API.
See the complete [CLI and skill contract](skills/bugs/references/api.md), including preparation,
resume and cost approval.

## Failure diagnosis

Supervising skills automatically inspect failed operations and a persisted local diagnostics queue.
They separate expected validation/model/environment failures from confirmed plugin defects, search
open and closed bug-scan issues and PRs, and reuse reports across retries and concurrent supervisors
of the same store. Public reports require infrastructure-report authorization and sanitized drafts.
Uncertain creation is reconciled without issuing another create request. The supervisor verifies a
linked fix against published release tags before recommending an upgrade, and investigates recurrence
when the installed release already contains it. Diagnosis preserves failed work and never installs
updates. See the [supervision procedure](skills/report-issue/references/supervision.md).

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

In Codex invoke `$bug-scan:bugs`, `$bug-scan:perf`, `$bug-scan:findings`, and the other namespaced skills.
bug-scan keeps its store in
`~/.cache/bug-scan` and starts `codex exec` reviewers that need the network, which the Codex sandbox
blocks, so the skills run `bug-scan.js` outside the sandbox through an escalation request (approve the
`node …/bin/bug-scan.js` prefix once). With approvals off (`codex exec`, approval policy `never`) start
Codex with `--sandbox danger-full-access` instead.

Copilot CLI reads the Claude plugin manifest (`.claude-plugin/`):

```text
copilot plugin install dk-code-factory/bug-scan
```

Any host that reads Agent Skills (Antigravity, Cursor, OpenCode, and the above if their plugin route does not work for
you): clone the repo and render its skills into `~/.agents/skills` (`--project` for `<repo>/.agents/skills`,
`--dir` for another skills directory; `--uninstall` removes them):

```text
git clone https://github.com/dk-code-factory/bug-scan && node bug-scan/bin/bug-scan.js install
```

The standalone installer names skills `bug-scan-bugs`, `bug-scan-perf`, `bug-scan-findings`, and so on.
In Codex, invoke those as `$bug-scan-bugs` or `$bug-scan-perf`. Native Codex plugin installations
use `$bug-scan:bugs` and `$bug-scan:perf`; Claude Code plugin installations use `/bug-scan:bugs`
and `/bug-scan:perf`. The plugin exposes no compatibility skill aliases.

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
later requests remain in `cost status` and its log. Selected follow-up jobs cross a separate cost gate for each requested stage. Independent admitted
work can continue while another stage waits. Ordinary scans stop at candidates.

Estimation makes **no model calls**. It counts scoped source lines from pinned Git blobs in bounded batches, caches counts
by blob hash and excludes reused/completed work. Production scope is the default; explicitly
included tests also count toward the workload. Review includes its pass count. The estimator
prefers compatible repository usage, then compatible summaries in other local repository stores,
then bundled empirical priors. Compatibility includes stage, model, effort, mode, strategy and
protocol. Missing usage is tracked separately from reported zero. Benchmarks and calibrations are
forecast as complete jobs, including all candidates and rounds. Worker repairs and retries remain
under their parent stage. Isolated verification has explicit attribution; Workflow scan/benchmark
workers use the shared executor. Native Workflow triagers retain host MCP tools and their
transcripts supply separate usage observations. Scan spending includes the Workflow agent that
launches the scan executor with `run`. Supervising chat stays outside scanner worker accounting.

Cold forecasts adapt pooled prompt tokens to the runner's accounting: runners without cache-write
usage count those tokens as uncached input. Output includes thinking tokens when the runner reports
them. Without comparable model/effort history these remain pooled estimates, not measured rates
for that candidate. Unknown models retain conservative fallback pricing for spending caps.

`init report` shows token totals, successful and failed agent costs, and retry costs as a subset of
those amounts. It labels vendor-reported dollars, estimated list-price equivalents, unknown-model
fallback estimates and legacy records whose price source was not saved. Subscription charges and
quota consumption cannot be inferred from list prices. Missing cost data displays `-` for affected
totals and measured rates; `known $` retains the priced subtotal. Token totals are also subtotals
when `missing usage` is nonzero. Candidates without a complete measured price are not recommended
as the cheapest. Workflow transcript outcomes remain unclassified.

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
| agy | `agy` | `agy -p --output-format json` | tokens |
| copilot | `copilot` | `copilot -p --output-format=json`, read-only shell allowlist, writes denied | none reported |
| cursor | `cursor-agent` / `agent` | `-p --output-format json` | tokens if reported |
| opencode | `opencode` | `opencode run --format json`, shell and edits denied; native read tools | tokens + reported USD |

Which runner a scan uses is fixed by its review profile's model (see below): `<runner>:<model>` (e.g.
`codex:gpt-6.2-sol`, `agy:gemini-helium-high`, `opencode:anthropic/claude-sonnet-5-5`) runs on that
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

**Failure limits** apply to local CLI runners. Each rule accepts an integer or `off`.

| CLI flag | Config key | Default stop condition |
| --- | --- | --- |
| `--max-consecutive-failures` | `run.max-consecutive-failures` | A review or auto-triage lane stops after 2 consecutive failures. Use 1 or higher. |
| `--max-stage-failures` | `run.max-stage-failures` | A stage job pauses after more than 3 failures in its last 10 worker calls across lanes. Use 0–9. |
| `--daybreak-max-pct` | `run.daybreak-max-pct` | A scan stops when Codex Daybreak refusals reach 30% after the minimum sample. Use 1–100. |

```sh
bug-scan config set run.max-stage-failures off --user
bug-scan config set run.max-consecutive-failures 5 --repo
bug-scan run --max-consecutive-failures off --daybreak-max-pct off
bug-scan config unset run.max-consecutive-failures --repo
bug-scan config show --json
```

CLI overrides apply to one invocation, including detached workers. Repository settings
override user settings. Use `inherit` on the CLI to follow saved settings. Disabling
a rule leaves failed work visible and preserves retry, worker and spending limits.

**Automation and approval controls** opt out of interactive confirmation prompts at CLI, repository, or user scope (`$XDG_CONFIG_HOME/bug-scan/automation.json`). All three default to `off`.

| CLI flag | Config key | Values / effect |
| --- | --- | --- |
| `--auto-report-infra-issues` | `auto.report-infra-issues` | `on \| off` (default `off`). Pre-authorizes filing confirmed, sanitized `bug-scan` plugin defects to `dk-code-factory/bug-scan` after a clean duplicate search (including `diagnostics resolve` and `chunk_split_mid_function`). |
| `--auto-publish-findings` | `auto.publish-findings` | `on \| off` (default `off`). Pre-authorizes publishing eligible duplicate-checked findings without a confirmation prompt (auto-renders and files configured `gh:` targets after bug triage completes, enables CLI publication for performance `verify`, and authorizes agent Jira/GitHub publishing). |
| `--auto-advance` | `auto.advance` | `off \| next \| end \| on` (default `off`; `on` aliases `end`). Automatically advances ready findings after `scan` (or `resume --scan`) completes (`next`: one stage; `end`: all remaining stages). |

```sh
bug-scan config set auto.report-infra-issues on --user
bug-scan config set auto.publish-findings on --user
bug-scan config set auto.advance end --user
bug-scan config unset auto.advance --user
```

`auto-triage run`, `calibrate run`, `init run` and `run-prompt <file>` (one isolated agent, used by verify
outside Claude Code; `--full` gives it the host's unattended full-access mode) work the same way. `init`
can compare models across vendors: `init start --models sonnet,codex:gpt-6.2-sol,agy:gemini-helium-high`.
Extra arguments for one CLI: `BUGSCAN_<RUNNER>_ARGS` (frozen into a review profile when it is registered, or
`profile register --runner-args "…"`; e.g. `BUGSCAN_CODEX_ARGS="--sandbox workspace-write -c sandbox_workspace_write.network_access=true"`
so triage agents can run `gh`); another binary: `BUGSCAN_<RUNNER>_BIN`.
Reasoning effort: `profile register --effort <level>` (frozen into the profile) and `auto-triage start|continue
--effort <level>`, `run-prompt --effort <level>`: claude `--effort low|medium|high|xhigh|max`, codex
`-c model_reasoning_effort=minimal|low|medium|high|xhigh|max|ultra` (narrowed to what the model lists in Codex's
`models_cache.json`, e.g. gpt-6.1-sol: low … ultra), OpenCode v2 `-m provider/model#<effort>` (requires an
explicit model and replaces any variant already in its ID); Workflow agents get it as
their `effort`. Other runners have no effort setting.

Read-only Antigravity and Copilot workers receive prompt guidance listing their allowed
shell command prefixes and unsupported shell constructs. Use native read tools where available,
or simple commands such as `grep`, `git ls-files`, `head`, and `tail`. Commands such as `rg`, `sed`,
and `git show` are deliberately absent from the default allowlist. Antigravity print mode can cancel
an entire worker when a tool needs approval. The guidance reduces avoidable approval requests but
cannot guarantee that a model follows it; it does not expand permissions or enable terminal sandbox
writes. If a lookup is unavailable, workers are instructed to report the limitation and continue
with the evidence they can read.

OpenCode reviewers use native read tools with shell access disabled, since command-prefix permissions
cannot block shell redirection. OpenCode auto-triage agents must report unavailable GitHub searches as
failed; findings remain held until another runner completes those searches.
Read-only OpenCode v2 workers use `--standalone` to load their isolated agent and permission configuration,
and disable language servers to prevent background compiler checks. All OpenCode workers run in the
repository through the process working directory.
Headless sessions use an explicit title to avoid auxiliary title-generation requests.

Configure providers and authentication in OpenCode's user configuration, then select a model using
`opencode:<provider>/<model>`:

```sh
bug-scan profile register opencode-review --prompt default --model opencode:provider/model
bug-scan scan --type bugs --profile opencode-review --concurrency 2
bug-scan resume --scan 1 --detach --concurrency 1
```

Replace `provider/model` with an ID available in your OpenCode installation and use the scan ID
returned by the scan command when resuming. User-level and inline provider configuration are preserved.
`BUGSCAN_OPENCODE_BIN` selects a different OpenCode executable. Detached resumes preserve an
explicit concurrency override.

Owned review submissions must pass the same `--owner` token as their claim; released reviewers cannot
submit into replacement claims. Workflow scan and calibration reviewers release failed claims before retrying.
Concurrent scan and auto-triage launches reserve one runner, including detached launches.

Auto-triage claims stay assigned until the reviewer submits or releases them. If a Workflow stops
without releasing its claims, stop it first, then use `auto-triage continue <run> --reclaim` to recover.

### Codex settings for repositories you own

Create `~/.config/bug-scan/owned-repos.json` (or `$XDG_CONFIG_HOME/bug-scan/owned-repos.json`)
with a JSON array of GitHub repository globs. For example,

```json
["scylladb/*", "dkropachev/*"]
```

Bug-scan matches the GitHub `origin` against `owner/repo` without regard to case.
Use `*` for any number of characters or `?` for one character within either component.
An exact name like `"acme/widget"` selects one repo. Missing files, empty lists,
unrecognized origins and unmatched repos keep existing behavior.

On matches, Codex sees the real checkout path, scan prompts include standard finding
types, and refusals count as ordinary worker failures. Sandbox defaults and network
scratch directories stay unchanged. **With `--full`, writes can affect the actual checkout.**
The local remote URL determines the match and does not prove ownership.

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
  size per model and effort — and pick what scans use. Optional; starts only when requested.
- `/bug-scan:bugs` — find bug candidates, then independently triage explicitly selected findings.
  Resume saved scans/jobs without starting another scan. Triage records verdict, corrected severity/type,
  estimated fix LOC and tracker-search outcomes; it does not file issues.
- `/bug-scan:perf` — discover named execution areas, find performance candidates in selected areas,
  independently review selected findings, then explicitly compare alternatives and their saved scores.
- `/bug-scan:status` — inspect, resume or stop a saved scan or selected-findings job.
- `/bug-scan:findings` — filter, select, export and inspect findings and stage history; manually update
  disposition, confirmation and type. Manual annotations do not replace independent analysis.
- `/bug-scan:config` — inspect or change user/repository settings and stage-cost approval thresholds.
- `/bug-scan:cost` — preview selected-stage costs and approve an exact pending stage when requested.
- `/bug-scan:memo` — show, edit or regenerate the shared repository operating memo (deployment, usage,
  recovery and severity context).
- `/bug-scan:calibrate` — optionally calibrate review chunk size when explicitly requested.
- `/bug-scan:ingestion` — check, benchmark, or configure how code is delivered to reviewers for a `(model, harness)` pair (`inline-isolated`, `inline-with-tools`, `func-chunks-no-tools`, `func-chunks-with-tools`, or `default`).
- `/bug-scan:dupes` — duplicate groups and matching against existing GitHub/Jira issues.
- `/bug-scan:verify` — double-check one finding (or each of several) in a fresh agent against the upstream
  default branch: reproduce, search for existing reports, file only if real and new, record the outcome.
- `/bug-scan:report` — file findings to GitHub (or Jira via the Atlassian MCP), persisting what was filed.
- `/bug-scan:profiles` — register review profiles (prompt + model + scope + chunk size, versioned) from
  prompts `default` (critical bugs, vulnerabilities, memory handling, leaks, panics, correctness),
  `security`, `memory`, `concurrency`, or your own.
- `/bug-scan:compare` — compare scans (profiles/models on one commit, or one profile across commits);
  list, label, repeat and remove stored scans.

Codex examples (natural-language requests after the skill mention):

```text
$bug-scan:bugs scan this repository
$bug-scan:bugs triage findings 12 and 15 from scan 8
$bug-scan:perf scan request handling for bottlenecks
$bug-scan:perf review only findings 20 and 21 from scan 9
$bug-scan:perf finish all remaining analysis for findings 20 and 21 from scan 9
$bug-scan:findings mark findings 12 and 15 false positive with note "guarded by caller"
$bug-scan:status resume job-4
```

Use actual saved scan, job and finding IDs. A plain scan ends at candidates; follow-up stages require
an explicit selection. Settings requests use `config`; manual marking uses `findings`.

After successfully filing an issue for a bug finding or completing a verified fix, the supervising
AI can offer to star [bug-scan](https://github.com/dk-code-factory/bug-scan) using the host's
native dialog. Choosing **No thanks** or **Star repo** stops future offers on this machine
across conversations and scanned repositories. The AI also skips the offer if your current
GitHub account has already starred the repository. Starring requires an explicit yes or a
submitted **Star repo** choice. Ignoring the dialog leaves the choice open for a later conversation.
If the host has no permitted dialog, the AI provides the repository link.

## Ingestion assessment

How code is delivered to a review agent (inline text vs. file path, isolated directory vs. repository
read-only tools) can change real-bug recall dramatically across models and harnesses, especially on
large files (>24 KB). At the ingestion/discovery stage, false positives do not play a significant
role because downstream independent triage filters them out; what matters is how many real findings
a delivery mode uncovers.

`bug-scan` tracks ingestion assessments per `(harness/runner, model[, effort])` pair via the
`/bug-scan:ingestion` skill and CLI:

```sh
bug-scan ingestion check --profile my-profile --json
bug-scan ingestion list --json
bug-scan ingestion benchmark start --runner codex --model gpt-6.3-astra --chunk-sizes 24,48 --verify --user --json
bug-scan ingestion benchmark status 1 --json
bug-scan ingestion benchmark report 1 --truth truth.json --json
bug-scan ingestion benchmark pick 1 --user --json
bug-scan ingestion benchmark export 1 --json
bug-scan ingestion set func-chunks-no-tools --chunk-kb 24 --runner codex --model gpt-6.3-astra --user
bug-scan scan --type bugs --profile my-profile --require-ingestion --json
```

Supported methods (2×2 orthogonal matrix + `default`): `inline-isolated` (whole file inline, zero path/filename/cwd/tools),
`inline-with-tools` (whole file inline + external repo tools), `func-chunks-no-tools` (byte-budgeted function-boundary
chunks, zero path/filename/cwd/tools), `func-chunks-with-tools` (byte-budgeted function-boundary chunks in repo
with read-only tools for the rest of the file & headers), and `default` (unassessed fallback: `func-chunks-no-tools@24kb`
on `agy`, `func-chunks-with-tools@24kb` on all other harnesses).
By default, `ingestion benchmark` sweeps chunk sizes (`24 KB` and `48 KB` alongside whole-file, customizable via
`--chunk-sizes`) and persists both the winning `method` and `chunkKb`.

Verified chunk-size findings across 5 models × 3 harnesses on Seastar (`src/core/memory.cc` 96.6 KB + `src/net/tls_openssl.cc` 102.0 KB;
`unique_real / total`, blinded source verification):

| Model + Harness | Whole file (~99 KB avg) | 48 KB (~1,350L, 2 chunks) | 24 KB (~680L, 4 chunks) | Winner |
|---|---:|---:|---:|---|
| `agy` · `gemini-helium-high` | 42/53 (`iso`) · 37/44 (`tools`) | 55/66 (`no-tools`) · 45/55 (`tools`) | **80/110** (`no-tools`) · 72/89 (`tools`) | `func-chunks-no-tools@24kb` |
| `codex` · `gpt-6.2-sol` (high) | 40/43 (`iso`) · 42/44 (`tools`) | 54/59 (`no-tools`) · *2/4 cyber-blocked* | 62/72 (`no-tools`) · **78/91** (`tools`, 1 FP) | `func-chunks-with-tools@24kb` |
| `claude` · `claude-fable-5-2` (high) | 16/17 (`iso`) · 25/25 (`tools`) | 17/20 (`no-tools`) · 29/32 (`tools`) | 32/44 (`no-tools`) · **57/67** (`tools`) | `func-chunks-with-tools@24kb` |
| `codex` · `gpt-6.3-astra` (med) | 45/57 (`iso`) · 38/45 (`tools`) | 44/53 (`no-tools`) · 38/41 (`tools`) | **48/64** (`no-tools`) · 46/51 (`tools`, 0 FP) | `func-chunks-no-tools@24kb` |
| `claude` · `claude-opus-5-6` (high) | 31/33 (`iso`) · 35/36 (`tools`) | 28/30 (`no-tools`) · 34/35 (`tools`) | 31/36 (`no-tools`) · **40/49** (`tools`, 1 FP) | `func-chunks-with-tools@24kb` |

Function-boundary chunking at **24 KB** beat 48 KB on **10/10** `(model × tool-mode)` pairs and beat every whole-file mode
(including `path-only`) on **5/5** models while finishing faster in parallel wall time. Accordingly, **`DEFAULT_CHUNK_KB` is `24` KB**.

When an assessment exists (resolution order: explicit `--ingestion` override → repository store →
user store at `$XDG_CONFIG_HOME/bug-scan/ingestion-assessments.json` → shipped registry at
[config/ingestion-defaults.json](config/ingestion-defaults.json)), `bug-scan` automatically splits large files
at function boundaries right inside `pack()` (at `chunkKb`, default `24 KB`) and runs
review workers through the exact same executor used by `ingestion benchmark`. When a `(model, harness)`
pair has not been assessed yet, interactive scans and supervising skills ask whether to run an
ingestion benchmark for that pair or proceed with `default`, advising that `default` may be
suboptimal on large files.

Benchmarks persist trials and pooled cross-mode candidate clusters in SQLite (`ingestion_benchmarks`,
`ingestion_trials`, `ingestion_clusters`), use a minimal 3-field discovery prompt (`<place> | <severity> | <short description>`,
with canonical filepath attached from run metadata), and support blinded pooled verification
(`--verify`) or ground-truth matching (`--truth`).

See [documentation/harness-system-prompts.md](documentation/harness-system-prompts.md) for
per-harness system-prompt overhead measurements and flags for stripping tools and system prompts
(Claude Code, Codex CLI, Antigravity, OpenCode, Copilot CLI, and Cursor CLI).

## Review profiles

A scan runs a registered review profile — an immutable spec of everything that shapes the review:

| field | |
|---|---|
| prompt | the review-focus text, frozen (from the prompt library: `default`, `security`, `memory`, `concurrency`, or `prompt add`) |
| reviewer instructions | the plugin's reviewer instructions at registration (runner reviewers and `--rules` get this copy) |
| runner, model, effort, runner args | e.g. `codex` / `codex:gpt-6.2-sol` / `--effort high` / `BUGSCAN_CODEX_ARGS` at registration |
| chunk size | the repo's calibration for that model, or `--chunk-kb` |
| validation workers | `--validation-concurrency N` caps parallel workers in follow-up jobs (1–32, default 3) |
| scope | `--only`, `--include`, `--exclude`, `--include-tests` |
| planner, dismissed context | `--no-plan`, `--no-dismissed` |

```text
bug-scan.js profile register sec-opus  --prompt security --model opus
bug-scan.js profile register sec-codex --prompt security --model codex:gpt-6.2-sol --only src/ --validation-concurrency 5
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
bug-scan scan --type perf --json                    # discovery and candidate detection only
bug-scan findings list --scan 15 --ready-for review --json
bug-scan advance --scan 15 --ids 80,81 --json         # independent review only
bug-scan advance --scan 15 --ids 80,81 --json         # alternatives for confirmed findings
bug-scan advance --scan 15 --ids 82,83 --to end --json # all remaining stages for this selection
bug-scan status --job job-3 --json
bug-scan resume --job job-3 --json
```

Bugs and performance use the same selection and control API. Bugs have one follow-up stage,
triage. Performance has two separate stages: review decides confirmed, rejected or inconclusive;
alternatives compares solutions only for confirmed findings. Neither starts automatically after a scan.
An ordinary advance resolves one next stage per finding. `--to end` explicitly requests the remaining
pipeline for the fixed selection and retains that target on resume.

Use `--dry-run` to preview per-finding destinations and remaining costs, or `--prepare` to persist a
job without execution. Select findings by IDs, filters, or explicit `--all-ready`. Jobs pin the scan's
commit and configuration. Completed matching work is reused; `--rerun` creates a fresh historical
result. Alternatives belong to one particular review, so old recommendations do not become current
after re-review. Manual annotations do not manufacture independent review results.

New follow-up jobs use the selected stage profile's validation concurrency, then the scan profile's
setting, then 3. `advance --concurrency N` overrides the limit for that job. The job keeps its limit
on resume. Initial scan workers use the scan's own `--concurrency` setting.

Bug triage previews and jobs label each selection `run`, `reuse`, `share`, or `skip`. Reuse and
sharing show the original scan, commit, job, and task. Cross-commit reuse requires an exact finding
match and unchanged Git blobs and file modes for the reported file and every cited source file.
Changes elsewhere can still affect a verdict. Use `--ids ... --rerun` for a fresh check, including
for findings marked duplicate.

Discovery defaults to the evaluated bidirectional procedure; `entry-points`, `cost-centers` and
`ensemble` remain available through scan profiles. Discovery preserves qualified functions, source
regions, hotness hypotheses, complete call paths and literal source evidence. Candidate detection
reads owned files and relevant call-path context. Workers inspect pinned source only: no builds,
tests, profiling, benchmarks, reproductions or source edits. Discovery and candidate artifacts remain
resumable and reusable only under matching revision, scope and frozen procedures.

Alternatives record correctness constraints, unresolved questions, tradeoffs, assumptions, confidence,
production LOC and benefit evidence separately for every option. An assessed recommendation must
have no unresolved correctness questions. Otherwise the result records a concrete investigation or
measurement plan. Static work reduction is distinct from a measured runtime improvement. Historical
combined assessments remain available through the legacy result views and strategy experiment.

The full [CLI, skill and Workflow API](skills/bugs/references/api.md) describes the shared contract,
JSON envelopes, compatibility commands, cost approvals, stage profiles and native tracker access.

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

If a combined assessment submission fails parsing, schema validation, or source validation, the worker
can correct it with validator feedback, up to three submission attempts per unresolved task in the
same session. The scan must remain active, and its concurrency and spending limits still apply.
Accepted receipts remain valid even if the worker fails afterward. Work without an accepted receipt
after a runner failure or exhausted submission attempts remains pending for continuation; private
submission diagnostics and receipts are retained for recovery.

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
repo and model (`bug-scan.js calibrate`, run explicitly when requested): a ~200KB sample is reviewed at the medium size, then half of it; if half is clearly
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

The default chunk size is **24 KB** (`DEFAULT_CHUNK_KB = 24`), chosen from the 5-model × 3-harness
function-boundary chunk-size benchmark on Seastar where 24 KB beat 48 KB on 10/10 `(model × tool-mode)`
pairs and beat whole-file delivery on 5/5 models (e.g. `claude-fable-5-2`: `57` vs `29` at 48 KB vs `25`
whole-file; `gemini-helium-high`: `80` vs `55` vs `42`; `gpt-6.2-sol`: `78` vs `54` vs `42`), while also
finishing faster in parallel wall time and avoiding the 48 KB Codex cyber-filter blocks and Claude single-turn
attention saturation. (Earlier gocql calibration of `claude-opus-5-5` without function-boundary file splitting
had used 40 KB.)

## Ingestion benchmark

How code is delivered to a reviewer — inline text vs. file path, isolated directory vs. repository
working directory, whole-file vs. function-boundary chunks, and single-turn reading vs. multi-turn
tool inspection — strongly affects both recall and false-positive rate, especially on large files
that exceed the 24KB `INLINE_MAX_CHARS` threshold. See
[experiments/ingestion-benchmark/README.md](experiments/ingestion-benchmark/README.md) for the
benchmark protocol and verified `REAL_BUG / total` results across 5 models and 3 harnesses: `codex`
(`gpt-6.3-astra`, `gpt-6.2-sol`), `agy` (`gemini-helium-high`), and `claude` (`claude-opus-5-6`,
`claude-fable-5-2`), including the 120-run 24 KB vs. 48 KB function-boundary chunking scaling study
where 24 KB chunks won 10/10 `(model × tool-mode)` pairs.

Key takeaway: ingestion behavior varies sharply across both **harnesses** (e.g. shell-based `sed`
skimming vs. native paginated `read_file`, stdin vs. argv limits, headless permission handling) and
**models** (e.g. whether multi-turn repo inspection triggers aggressive top-N output pruning or
keeps high recall). At the ingestion/discovery stage, the number of false positives does not play a
significant role because downstream independent triage filters them out — what matters is how many
real findings the reviewer can uncover. **Every new model and/or CLI harness needs an ingestion
assessment** before choosing its default delivery strategy in `bug-scan`.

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
with the same bugs found. In `func-chunks-*` and default ingestion modes, files exceeding `1.35 × chunkKb` are split
cleanly at function/class boundaries right inside `pack()` (zero mid-function cuts); in whole-file modes
(`inline-isolated`, `inline-with-tools`), each file stays in one chunk.

### Performance areas and tradeoff scores

New performance profiles save the complete discovery catalog before selecting files or reusing candidate results:

```sh
bug-scan.js scan --type perf --profile perf --json
bug-scan.js perf areas --scan 12 --json
bug-scan.js resume --scan 12 --hot-paths query,metadata --json
# Or explicitly choose every catalog area with --hot-paths all.
bug-scan.js advance --scan 12 --ids 101,117 --to end --json
bug-scan.js findings list --scan 12 --sort score:desc --group-by component --format md
bug-scan.js perf findings --scan 12 --area query --scoring-type Hot --format csv
```

Without a selection, scanning returns `performance.selection_required`, the catalog and a resume action. Candidate detection waits for that choice. IDs, names, descriptions, component groups and operation/path references come from discovery. Related preparation, recovery, maintenance and shared-resource contention remain in scope when supported by source evidence. The catalog cache is independent of selection; candidate reuse includes the selection. Once detection starts, selections are frozen. Resume and repeat reuse both the catalog and selection. A different selection needs a new run. Old profiles and benchmark protocols remain frozen; the explicit comparative benchmark selects all areas.

Review records area references, execution trigger, relationship to the chosen path and Hot/Warm/Cold scoring type. Alternatives assess the existing implementation and all fixes in one declared scope of complete production functions, including retained implementations and new/deleted helpers. Tests and non-production code are excluded. Current and proposed total LOC differ from changed LOC: replacement lines count once. Counted values and estimates are labeled separately.

Policy `perf-tradeoffs-v1` computes and persists:

```text
100 × (weighted CPU reduction + weighted allocated-byte reduction
       − wLOC × log2((100 + LOCfix) / (100 + LOCcurrent))
       − wΔ × log2(1 + changedLOC / 100))
```

| Type | CPU | Allocated bytes | Total LOC | Changed LOC |
| --- | ---: | ---: | ---: | ---: |
| Hot | 45% | 30% | 15% | 10% |
| Warm | 25% | 17.5% | 32.5% | 25% |
| Cold | 5% | 5% | 50% | 40% |

Resource reduction is `(before − after) / max(before, after)`; zero→zero contributes zero. Inputs describe a common workload/time interval and declared CPU unit. The scanner multiplies each per-execution input by frequency × hit probability exactly once. Mixed cases weight each maintenance/query-path delta separately against the common CPU or byte total; explicit `loc_mix` shares determine LOC weights. Include unchanged work in the totals and any added foreground work from background optimizations. Models require an explicit model and assumptions. Measured inputs require an existing pinned measurement artifact. Workers remain source-only. Unsupported inputs remain unknown.

New stage jobs use protocol v3. Every alternative marked `assessed` must have complete numerical resource and LOC inputs and a finite calculated score. Submission rejects missing inputs before storing any result or marking the task complete. Each option's computed score and breakdown are returned and stored atomically with its stage result in `perf_scores`. Existing jobs keep their frozen protocol; historical results are not rewritten.

Source-only workers can use explicit source-operation work units as a CPU proxy, with a declared workload, operation weights and allocation-layout assumptions. Include unchanged work and added coordination in the common resource totals. Such scores are estimates. If a defensible complete model cannot be supported, mark the option `unresolved` with its missing inputs and an investigation plan; do not fabricate time/byte measurements or substitute zero for unknown costs.

Both findings command families share these default columns: **Score, Score state, Finding, Hot-path type, Area, Trigger relative to hot path, Total production LOC current→fix, Changed LOC**. The performance skill retains score, hot-path type and all assigned areas in its default response. Scores default to descending order, with stable finding-ID ties and unavailable scores last; `--sort score:asc|desc`, `--area`, `--scoring-type`, `--component` and `--group-by component` control the view. JSON and CSV retain inputs, scope, assumptions and breakdown; text/Markdown retain the complete table. Detail views show the selected evaluated fix, policy and stage identities.

The best correctness-assessed fix may have a negative score. Current code always has a baseline of zero. Modeled scores and estimated LOC are labeled estimated. Missing inputs or unresolved correctness leave fix scores unavailable. Explicitly retaining current code records whether the fix lost or remains unresolved and why; it never turns an unavailable fix into zero. Scores are saved with scan, commit, review, alternatives and policy identities; browsing never performs analysis or writes scores. Historical missing fields display as unavailable. Enrich existing findings with explicit `advance --scan N --ids ... --to review --rerun`, then alternatives (or `--to end --rerun`), using saved discovery and pinned source without restarting scanning.

Worker results now use validated MCP submissions and atomic receipts. Native Workflows use separately versioned prepared batches (version 2); refresh saved launch arguments. See [submission transport and recovery](documentation/submissions.md).

### Repository operating memo

The bugs skill calls `memo create-if-missing` before new work. The first call launches one read-only agent for the shared repository store. Subsequent calls reuse its Markdown across branches, profiles, hosts and linked worktrees. The memo skill handles operator answers. For direct CLI automation, call `memo create-if-missing` explicitly before scan or advance. The CLI consumes saved context automatically. Performance scans are unaffected.

Use `$bug-scan-memo show`, `$bug-scan-memo edit …` or `$bug-scan-memo regenerate`. Native plugin hosts expose the memo skill under the bug-scan namespace. See [the CLI contract](skills/bugs/references/api.md#repository-memo).
