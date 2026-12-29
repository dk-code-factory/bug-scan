# Code Ingestion Benchmark

How source code is delivered to a reviewer agent — inline text vs. file path, isolated directory vs.
repository working directory, single-turn vs. tool-assisted inspection — can change recall,
precision, and failure modes as much as switching models or reasoning effort.

**Requirement:** any new model family, major model revision, or CLI harness added to `bug-scan`
must undergo this ingestion assessment before deciding its default delivery strategy (inline vs.
path-only, inline byte limit, read-only tool configuration, and discovery vs. triage mode).
Results from one model or harness do **not** transfer reliably to another.

**Primary optimization criterion:** at the ingestion/discovery stage, the number of false positives
does **not** play a significant role — downstream independent triage filters out false positives.
What matters most at ingestion is **how many real findings (unique real bugs / recall)** the
reviewer can surface. Any ingestion mode that improves precision by silently skipping lines or
pruning real bugs out of the candidate list is a net loss for discovery.

## Why ingestion matters

`bug-scan` currently switches from inlining numbered code to listing file paths whenever a chunk
exceeds `INLINE_MAX_CHARS` (24 KB), a threshold originally chosen around tool-output truncation
limits. Large single files (e.g. 90–110 KB) always cross that boundary.

When a reviewer only receives a file path, its actual coverage depends heavily on both the **CLI
harness** (whether it has a native paginated `read_file` tool or falls back to shell commands like
`sed`/`grep`, how it handles stdin vs. argv limits, and how permission checks behave in headless
mode) and the **model** (whether it reads a file exhaustively or samples slices, and whether
entering a multi-turn repo-inspection loop causes it to prune its final findings list to a short
"top-N" summary).

## Benchmark design (2×2 matrix)

For each `(harness, model)` pair, we run four controlled modes on the same large source files
using neutral review prompts (no hints about specific bugs):

| Mode | Full target file inline? | Repo working dir (`-C`)? | Read-only repo tools allowed? | What it isolates |
|---|:---:|:---:|:---:|---|
| **A. Text-only (empty dir)** | Yes | No | No | Baseline single-turn full-file recall without repo context or tool use |
| **B. Text-only (`-C repo`)** | Yes | Yes | No | Effect of repository working directory / ambient repo context alone (still 0 tool calls) |
| **C. Path-only (`-C repo`)** | No | Yes | Yes | Whether the harness + model actually reads 100% of a large file via tools, and how tool exploration affects recall/precision |
| **D. Path + inline (`-C repo`)** | Yes | Yes | Yes | Combined delivery: guaranteed 100% target-file visibility from turn 0 plus cross-file verification of headers, callers, and tests |

### Evaluation corpus and verification protocol

- **Corpus:** two large production C++ systems files from Seastar that exceed `INLINE_MAX_CHARS`:
  - `src/core/memory.cc` (2,933 lines, ~96.6 KB) — custom memory allocator
  - `src/net/tls_openssl.cc` (2,493 lines, ~102.0 KB) — OpenSSL TLS transport backend
- **Verification:** every reported finding across all runs is independently verified against the
  actual source, headers, callers, tests, and platform/library contracts, and classified into:
  - **`REAL_BUG`:** genuine defect, UB, memory corruption, race, leak, crash, security/verification
    bug, or broken API/protocol/POSIX contract.
  - **`REAL_MINOR`:** factually accurate hygiene/documentation/stub/minor-efficiency observation
    (true in code, not a functional bug).
  - **`FALSE_POSITIVE`:** factually wrong, misreads the code, or unreachable/guarded by invariants.

## Reference results (`REAL_BUG / total`)

Cells report **`REAL_BUG / total`** followed by `(all_real / total; standalone FPs; unique real bugs)`.
`sub-FP` notes false-positive sub-claims bundled inside multi-part items that also contained a real bug.

### Allocator (`src/core/memory.cc`, ~96.6 KB)

| Mode | `codex` · `gpt-6.3-astra` (med) | `codex` · `gpt-6.2-sol` (high) | `agy` · `gemini-helium-high` |
|---|---|---|---|
| **A. Text-only (empty dir)** | **19/25** *(24/25; 1 FP; 22 uniq)* | **12/12** *(12/12; 0 FP; 14 uniq)* | **14/24** *(22/24; 2 FP + 5 sub-FP; 21 uniq)* |
| **B. Text-only (`-C repo`, no tools)** | **14/17** *(17/17; 0 FP; 16 uniq)* | **9/10** *(9/10; 1 FP; 13 uniq)* | **16/24** *(21/24; 3 FP + 4 sub-FP; 21 uniq)* |
| **C. Path-only (`-C repo`, RO tools)** | **7/7** *(7/7; 0 FP; 8 uniq)* | **9/9** *(9/9; 0 FP; 11 uniq)* | **12/15** *(15/15; 0 FP + 5 sub-FP; 21 uniq)* |
| **D. Path + full text (`-C repo`, RO tools)** | **7/7** *(7/7; 0 FP; 8 uniq)* | **11/11** *(11/11; 0 FP; 16 uniq)* | **18/22** *(21/22; 1 FP + 7 sub-FP; 29 uniq)* |

### TLS backend (`src/net/tls_openssl.cc`, ~102.0 KB)

| Mode | `codex` · `gpt-6.3-astra` (med) | `codex` · `gpt-6.2-sol` (high) | `agy` · `gemini-helium-high` |
|---|---|---|---|
| **A. Text-only (empty dir)** | **11/15** *(14/15; 1 FP; 11 uniq)* | **11/11** *(11/11; 0 FP; 15 uniq)* | **24/24** *(24/24; 0 FP + 6 sub-FP; 30 uniq)* |
| **B. Text-only (`-C repo`, no tools)** | **12/18** *(17/18; 1 FP; 12 uniq)* | **8/8** *(8/8; 0 FP; 12 uniq)* | **24/36** *(31/36; 5 FP + 5 sub-FP; 27 uniq)* |
| **C. Path-only (`-C repo`, RO tools)** | **3/5** *(5/5; 0 FP; 3 uniq)* | **8/9** *(9/9; 0 FP; 10 uniq; 1 retry)* | **17/29** *(26/29; 3 FP + 1 sub-FP; 17 uniq)* |
| **D. Path + full text (`-C repo`, RO tools)** | **6/6** *(6/6; 0 FP; 6 uniq)* | **11/11** *(11/11; 0 FP; 15 uniq)* | **23/33** *(32/33; 1 FP + 0 sub-FP; 24 uniq)* |

## Standardized minimal 3-field prompt benchmark (5 models × 3 harnesses)

To make ingestion benchmarking machine-parseable without biasing recall through verbose JSON
schemas or field rubrics, we retested all 4 modes using `bug-scan`'s runner (`bin/lib/runners.js`)
and a minimal 3-field reporting instruction (with canonical `file.path` attached from run metadata):

```text
Report each finding on its own line in this format:
<place> | <severity> | <short description>
where <place> is /path/to/file:line or /path/to/file:line1-line2.
Output only finding lines, or NONE if no problems are found.
```

Across all **40 runs** (`5` model+harness pairs × `4` modes × `2` files), **40/40 succeeded on
attempt 1** and **767/767 emitted lines (100.0%) parsed cleanly** with valid line numbers and zero
path mismatches.

### Combined verified results (`real_unique / total` across `memory.cc` + `tls_openssl.cc`)

| Model + Harness | A. `inline-isolated` | B. `inline-no-tools` | C. `path-only` | D. `inline-with-tools` | Winner |
|---|---:|---:|---:|---:|---|
| **`codex` · `gpt-6.3-astra` (med)** | **45/57** *(26/29 + 19/28)* | 38/48 *(22/24 + 16/24)* | 21/21 *(12/12 + 9/9)* | 38/45 *(25/26 + 13/19)* | **`inline-isolated`** |
| **`codex` · `gpt-6.2-sol` (high)** | 40/43 *(22/24 + 18/19)* | 40/44 *(21/23 + 19/21)* | 40/42 *(22/23 + 18/19)* | **42/44** *(20/21 + 22/23)* | **`inline-with-tools`** |
| **`agy` · `gemini-helium-high`** | **42/53** *(16/20 + 26/33)* | 40/56 *(13/19 + 27/37)* | 37/47 *(18/23 + 19/24)* | 37/44 *(17/19 + 20/25)* | **`inline-isolated`** |
| **`claude` · `claude-opus-5-6` (high)** | 31/33 *(13/13 + 18/20; $0.55)* | 28/30 *(13/13 + 15/17; $0.46)* | 34/37 *(15/16 + 19/21; $1.37)* | **35/36** *(15/15 + 20/21; $1.85)* | **`inline-with-tools`** |
| **`claude` · `claude-fable-5-2` (high)** | 16/17 *(5/5 + 11/12; $4.01)* | 17/18 *(6/6 + 11/12; $3.91)* | **26/27** *(10/10 + 16/17; $5.30)* | 25/25 *(9/9 + 16/16; $6.43)* | **`path-only`** |

**Additional takeaways from the 5-model standardized benchmark:**
- **Three different modes win across five top `(model, harness)` pairs** (`inline-isolated` on
  `codex:gpt-6.3-astra` and `agy:gemini-helium-high`; `inline-with-tools` on `codex:gpt-6.2-sol`
  and `claude:claude-opus-5-6`; `path-only` on `claude:claude-fable-5-2`). There is no universal
  one-size-fits-all ingestion mode.
- **Claude models strongly favor tool-assisted modes:** `claude-fable-5-2` lost **38% of its real
  bugs** when tools were removed (`16/17` in `inline-isolated` vs. `26/27` in `path-only` and
  `25/25` in `inline-with-tools`). On `claude-opus-5-6`, verifying `real_unique` separated
  `inline-with-tools` (**35/36**, 0 dupes) from `path-only` (**34/37**, 2 dupes + 1 FP), showing
  why blinded pooled verification matters over raw finding count.
- **The minimal 3-field prompt boosted Codex recall by ~35%** compared to freeform prose
  (`astra` Mode A: `33 → 45` unique real bugs; `sol` Mode D: `31 → 42`) while achieving 100%
  parseability across all three harnesses.

## Why `path-only` beat whole-file inline on Claude Fable (5-way diagnostic)

Because hiding the file (`path-only`, `26/27`) beating full inline + tools (`inline-with-tools`,
`25/25`) and crushing `inline-isolated` (`16/17`) looked counterintuitive, we ran a 5-way
instrumented factorial test on `claude-fable-5-2` (`--effort high`, `--output-format stream-json --verbose`)
against `src/core/memory.cc` isolating **chunking**, **tool access**, and **system-prompt stripping**:

| Probe (`src/core/memory.cc`) | Tools | Chunked? | SysPrompt | Real / Total | Thinking tokens | Turns (Tools) | Wall time | Cost |
|---|---|---|---|---:|---:|---:|---:|---:|
| **`inline-sliced`** (4 overlapping 1,000-line slices) | None | **Yes (4 slices)** | Stripped | **10/14** *(4 slice-boundary FPs in s4)* | 69,793 *(4 turns)* | 8 (0) | 637s seq (~299s par) | $3.86 |
| **`path-only`** (rerun) | Yes | **Yes (5 `Read` chunks)** | Full | **8/8** *(orig: 10/10)* | 41,055 *(11 turns)* | 34 (19) | 440s | $3.92 |
| **`inline-with-tools`** (rerun) | Yes | No (all 2,933L at once) | Full | **7/7** *(orig: 9/9)* | 41,098 *(5 turns)* | 10 (4) | 404s | $3.61 |
| **`inline-notools-fullsys`** (control) | None | No | Full | **6/6** | 40,612 *(1 turn)* | 2 (0) | 367s | $2.51 |
| **`inline-isolated`** (rerun) | None | No | Stripped | **5/5** *(orig: 5/5)* | 52,587 *(1 turn)* | 2 (0) | 461s | $2.94 |

**Root cause:** `path-only` did **not** win because hiding code helps — it won because:
1. Claude Code's `Read` tool forced Fable to ingest `memory.cc` in **five 426–700 line chunks**
   (`1–700`, `700–1349`, `1349–1949`, `1949–2508`, `2508–2933`) with a dedicated thinking pass after
   each chunk, whereas monolithic inline dumped all 2,933 lines into one turn (where Fable burned
   41k–53k thinking tokens on a few bugs in the back half and reported **zero bugs in lines 1–1159**).
2. Starting in active tool-loop mode kept Fable investigating (`19` tool calls including `git log` /
   `git show` and header/caller greps vs. `4` tool calls in `inline-with-tools`).
3. System-prompt stripping was **not** a factor (`inline-isolated` `5` vs `inline-notools-fullsys` `6`).
4. Simply chunking the file with **zero tools** (`inline-sliced`) jumped Fable from `5 → 10` real
   bugs on `memory.cc`, beating both `path-only` (`8`) and `inline-with-tools` (`7`).

## Function-boundary chunking & chunk-size scaling (`24 KB` vs `48 KB` vs whole-file)

To get the chunking win directly — without mid-function cuts or `path-only` skimming — we split both
files cleanly on function/class boundaries (zero mid-function splits) at two chunk budgets and tested
both **`func-chunks-no-tools`** (file path known, empty cwd, no tools, stripped system prompt) and
**`func-chunks-with-tools`** (focus on chunk lines `X-Y`, read-only tools allowed for the rest of
the file and external headers/callers) across all 5 models:

- **~24 KB chunks (4 chunks/file, 80 runs total):** `memory.cc` (2,933 lines: `1–705`, `706–1424`, `1425–2079`, `2080–2933`; `23.6–25.4 KB` / `23.0–24.8 KiB` each) and `tls_openssl.cc` (2,493 lines: `1–732`, `733–1386`, `1387–1893`, `1894–2493`; `20.6–29.9 KB` / `20.1–29.2 KiB` each). **80/80 succeeded**, 673 emitted findings blindly verified, **137 distinct real bugs** uncovered.
- **~48 KB chunks (2 chunks/file, 40 runs total):** `memory.cc` (`1–1468` 50.9 KB / 49.7 KiB, `1469–2933` 45.7 KB / 44.6 KiB) and `tls_openssl.cc` (`1–1283` 51.3 KB / 50.1 KiB, `1284–2493` 50.7 KB / 49.5 KiB). **38/40 succeeded** (2 `gpt-6.2-sol` `with-tools` chunks hit OpenAI's cyber filter twice in a row), 423 emitted findings blindly verified.

### Verified chunk-size curve (`unique_real / total` across `memory.cc` + `tls_openssl.cc`)

| Model + Harness | Whole file (~99 KB avg, 1 chunk) | **48 KB (~1,350L, 2 chunks)** | **24 KB (~680L, 4 chunks)** | Winner & lift vs best whole-file inline |
|---|---:|---:|---:|---|
| **`agy` · `gemini-helium-high`** | 42/53 (`iso`, 265s) · 37/44 (`tools`) | 55/66 (`no-tools`, 230s) · 45/55 (`tools`, 335s) | **80/110** (`no-tools`, **192s**) · 72/89 (`tools`, 292s) | **`func-chunks-no-tools@24kb`** (**+90%**, +45% vs 48 KB) |
| **`codex` · `gpt-6.2-sol` (high)** | 40/43 (`iso`) · 42/44 (`tools`, 494s) | 54/59 (`no-tools`, 342s) · *2/4 cyber-blocked* (`tools`) | 62/72 (`no-tools`, 247s) · **78/91** (`tools`, **1 FP**, 12 dupes, 392s) | **`func-chunks-with-tools@24kb`** (**+86%**, +44% vs 48 KB) |
| **`claude` · `claude-fable-5-2` (high)** | 16/17 (`iso`, $4.01) · 25/25 (`tools`, $6.43) | 17/20 (`no-tools`, $4.91) · 29/32 (`tools`, $11.36) | 32/44 (`no-tools`, $5.97) · **57/67** (`tools`, $16.85) | **`func-chunks-with-tools@24kb`** (**+128%** vs inline, +119% vs `path-only`, +97% vs 48 KB) |
| **`codex` · `gpt-6.3-astra` (med)** | 45/57 (`iso`, 65s) · 38/45 (`tools`) | 44/53 (`no-tools`, 40s) · 38/41 (`tools`, 60s) | **48/64** (`no-tools`, **27s**) · 46/51 (`tools`, **0 FP**, 5 dupes) | **`func-chunks-no-tools@24kb`** (**+7%**, fastest at 27s) |
| **`claude` · `claude-opus-5-6` (high)** | 31/33 (`iso`, $0.55) · 35/36 (`tools`, $1.85) | 28/30 (`no-tools`, $1.44) · 34/35 (`tools`, $3.82) | 31/36 (`no-tools`, $1.69) · **40/49** (`tools`, **1 FP**, $6.89) | **`func-chunks-with-tools@24kb`** (**+14%**, +18% vs 48 KB) |

**Conclusions from the 120-run chunking & size scaling benchmark:**
- **`24 KB` beat `48 KB` on 10/10 `(model × tool-mode)` pairs** and beat every whole-file mode
  (including `path-only`) on **5/5 models**, while finishing **faster in parallel wall time** across
  the timed runs (`astra` 27s vs 40s, `helium` 192s vs 230s, `sol` 247s vs 342s on `no-tools` and
  392s vs 494s whole-file on `with-tools`).
- **`48 KB` falls into an uncanny valley:** ~1,350 lines is still large enough to trigger single-turn
  attention saturation on Claude (`fable` `no-tools` `memory_c1` emitted 0 findings in 294s; `opus`
  `with-tools@48kb` cost $3.82 for 34 real bugs vs. whole-file $1.85 for 35 real bugs) and triggered
  repeated OpenAI cyber-filter blocks on Codex `sol` `with-tools` (2/4 chunks blocked).
- **Clean split on tools inside 24 KB chunks:** conservative reasoning models (`fable`, `sol`, `opus`)
  gain **+26% to +78%** more unique real bugs and cut FPs by **64–90%** with `func-chunks-with-tools`
  (`sol` hit **78 unique real bugs + 12 cross-chunk dupes out of 91 total, with only 1 FP — 98.9%
  true-positive precision**), while aggressive high-recall models (`helium`, `astra`) peak on
  `func-chunks-no-tools` (`80/110` and `48/64`) with zero Codex cyber-filter triggers.
- **`path-only` is obsolete:** once function-boundary chunking is in the matrix, `path-only` does not
  win on a single model.
- **Recommended default (`DEFAULT_CHUNK_KB = 24`):** based on these results, the follow-up ingestion
  assessment implementation (PR #136) sets **24 KB** as `DEFAULT_CHUNK_KB`, splits large files
  (`> 1.35 × chunkKb`) at function/class boundaries inline inside `pack()` for `func-chunks-*`
  modes, and sweeps `24 KB` and `48 KB` chunk sizes by default in `ingestion benchmark`.

## Key findings

1. **Path-only ingestion can silently skip most of a large file on shell-based harnesses.**
   Codex CLI has no native `read_file` tool and reads files through shell commands. In Mode C,
   `gpt-6.3-astra` only read **60.7%** of `memory.cc` and **33.7%** of `tls_openssl.cc` via
   cherry-picked `sed` slices, missing confirmed high-severity bugs located on lines it never opened.
   In contrast, `agy` exposes a native paginated `read_file` tool (800 lines per call), and
   `gemini-helium-high` read **100%** of both files in Mode C.

2. **Multi-turn repo tool loops can trigger heavy output pruning — even when 100% of the file is inline.**
   Comparing Mode B (`-C repo`, no tools) vs. Mode D (`-C repo`, full text + tools) shows that
   `-C repo` alone did **not** hurt recall on `gpt-6.3-astra` (17 and 18 findings in B). Once tools
   were enabled (C and D), `gpt-6.3-astra` inspected repo review skills and headers, queried ~15
   candidates, and then pruned its final answer to a compact 5–7 item summary — reaching 0 FP
   (100% `all_real` precision; 100% `REAL_BUG` in Mode D) while dropping confirmed bugs it had
   already noticed. `gemini-helium-high` did **not**
   exhibit this pruning behavior in the initial freeform 2×2 run (Mode D reached 53 combined unique
   real bugs — 29 on `memory.cc` and 24 on `tls_openssl.cc` — vs. 51 in Mode A with lower FP rates
   than Mode B; later minimal-prompt and chunked runs showed `inline-isolated` and especially
   `func-chunks-no-tools@24kb` pulling further ahead once tool/system-prompt overhead was stripped).

3. **Cross-file repo access catches real bugs that single-file text reviews miss — and vice versa.**
   Tool-assisted modes surfaced cross-file and contract bugs (such as overflow inside a helper header
   `align_up()`, mismatched format parameters against the public header, OpenSSL retry-contract
   interleaving, and TLS session-ticket policy gaps) and caught false positives caused by missing
   base-class or caller definitions. Meanwhile, single-turn text modes avoided premature pruning on
   models that over-curate after tool calls.

4. **Model families respond very differently to the same harness.**
   On the exact same Codex CLI harness:
   - `gpt-6.3-astra` (med) had strong recall in Modes A/B and a steep recall drop in Modes C/D.
   - `gpt-6.2-sol` (high) stayed consistent across Modes A–D with **97.5% strict `REAL_BUG`
     precision (79/81)** across all 8 runs, near-zero hygiene fluff (1 `REAL_MINOR` in 81 items),
     and Mode D matching or beating Mode A in unique real bugs while uncovering deep allocator and
     TLS protocol defects missed by every other run.

5. **Harness transport and permission edge cases directly affect reliability.**
   - **`codex exec -`** accepts large prompts on stdin without Bash tool-output truncation, so
     capping inlining at 24 KB forces large files into path-only skimming unnecessarily.
   - **`agy -p`** ignores piped stdin when `-p` is set and receives prompts via argv (bounded by
     Linux's 128 KB `MAX_ARG_STRLEN`), so very large chunks still require paginated `read_file` or
     `--input-format stream-json`.
   - Under headless `toolPermission: "request-review"`, a single unallowlisted or piped/chained
     shell command can silently terminate an `agy` run with an empty response; read-only tool
     allowlists and explicit no-pipe/no-chaining rules are required.
   - Provider safety filters (e.g., OpenAI's cyber risk classifier on TLS/OpenSSL code) can
     transiently abort a run mid-turn (`sol_C_tls` failed once at 85k tokens and succeeded cleanly on
     retry).

## Assessment checklist for any new model or harness

Before adopting a new model or CLI harness as a `bug-scan` reviewer:

1. **Run the orthogonal ingestion matrix** (`inline-isolated`, `inline-with-tools`, and
   function-boundary chunked `func-chunks-no-tools` / `func-chunks-with-tools` swept at `24 KB` and
   `48 KB`) on at least two large (>64 KB) files from different subsystems (e.g. systems/memory +
   networking/protocol) where ground-truth bugs are known or can be verified.
2. **Audit actual line coverage when tools read source** from runner logs/transcripts to verify
   whether the harness reads 100% of each file or skims via selective slices.
3. **Prioritize unique real findings found over false-positive rate.** Measure `REAL_BUG / total`,
   `all_real / total`, and especially **unique real bugs found** — at the ingestion stage, false
   positives are secondary because independent triage filters them later, whereas missed real bugs
   are permanently lost.
4. **Check for tool-loop pruning and chunk-size saturation** (comparing `no-tools` vs. `with-tools`
   and `24 KB` vs. `48 KB` vs. whole-file) to see whether tool-use triggers top-N curation or
   repo-skill distraction, or whether larger chunks saturate single-turn attention.
5. **Check harness mechanics** (stdin vs. argv size limits, native read tools vs. shell fallbacks,
   headless permission rejection behavior, and transient safety-filter retries).
6. **Pick the ingestion strategy and chunk budget per `(harness, model)` to maximize real-bug
   recall** — e.g., `func-chunks-with-tools@24kb` for reasoning models that gain recall and cross-file
   precision from read-only tools, or `func-chunks-no-tools@24kb` (or `inline-isolated`) for models
   that prune findings or hit oversized tool/system prompts when tools are enabled, followed by
   tool-assisted independent triage.
