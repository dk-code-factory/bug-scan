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
   candidates, and then pruned its final answer to a compact 6–7 item summary — raising precision
   to 100% while dropping confirmed bugs it had already noticed. `gemini-helium-high` did **not**
   exhibit this pruning behavior: Mode D was its strongest configuration overall (29 and 24 unique
   real bugs with much lower false-positive rates than Mode B).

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
     precision (79/81)** across all 8 runs, zero hygiene fluff, and Mode D matching or beating
     Mode A in unique real bugs while uncovering deep allocator and TLS protocol defects missed by
     every other run.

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

1. **Run the 2×2 matrix (Modes A, B, C, D)** on at least two large (>64 KB) files from different
   subsystems (e.g. systems/memory + networking/protocol) where ground-truth bugs are known or can
   be verified.
2. **Audit actual line coverage in Mode C** from runner logs/transcripts to verify whether the
   harness reads 100% of each file or skims via selective slices.
3. **Prioritize unique real findings found over false-positive rate.** Measure `REAL_BUG / total`,
   `all_real / total`, and especially **unique real bugs found** — at the ingestion stage, false
   positives are secondary because independent triage filters them later, whereas missed real bugs
   are permanently lost.
4. **Check for Mode D pruning** (comparing Mode B vs. Mode D) to see whether tool-use triggers
   top-N curation or repo-skill distraction (e.g. PR-style checklists in `.agents/skills/`).
5. **Check harness mechanics** (stdin vs. argv size limits, native read tools vs. shell fallbacks,
   headless permission rejection behavior, and transient safety-filter retries).
6. **Pick the ingestion strategy per `(harness, model)` to maximize real-bug recall** — e.g., inline
   full chunks (up to harness limits) + read-only repo access (Mode D) for harnesses/models that
   keep high recall with tools, or single-turn full-text discovery (Mode A/B) followed by
   tool-assisted independent triage for models that prune real findings in multi-turn repo mode.
