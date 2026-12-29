---
name: ingestion
description: Check, benchmark, verify, or configure the code ingestion method for a (model, harness) pair. Use when checking whether a model+harness has an ingestion assessment, running an ingestion benchmark, comparing delivery modes, or exporting registry entries.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command.

How code is delivered to a review agent strongly changes how many real bugs a `(model, harness)` pair uncovers, especially on large files (>24 KB). At the ingestion/discovery stage, **false positives do not play a significant role** because downstream independent triage filters them out; what matters is maximizing **real findings uncovered** (`max_real_findings`).

Every variant in `ingestion benchmark` runs through the **exact same** prompt, runner flags, and parser used in real production stage-1 scans.

## Supported ingestion methods (2×2 orthogonal matrix + default)

Each variant targets a distinct axis (**whole-file vs. function-boundary chunks** × **no-tools vs. read-only tools**); naive fixed-line slicing and `path-only` are superseded by function-boundary chunking:

* `inline-isolated` — full numbered code inlined in an empty directory with **no filename, no relative path, no repo context, and no tools** (strips harness system prompt/tools where supported). Low-cost single-turn baseline; eliminates keyword/safety-filter triggers (e.g., Codex/OpenAI), repo-skill distraction, and tool-loop pruning.
* `inline-with-tools` — full numbered code inlined from Turn 0 + `Target file: <absPath>` + repo working directory with read-only tools (explicitly instructed not to re-read the target file; use tools only for external headers/callers). Single-turn 100% file coverage + cross-file verification.
* `func-chunks-no-tools` — byte-budgeted (`chunkKb`, default `24 KB`) non-overlapping chunks split strictly on function/class boundaries (never mid-function) with **no filename, no relative path, no repo context, and no tools**, run in parallel in an empty directory (stripped harness prompt). Multiplies per-turn attention budget without mid-function cuts, keyword triggers, or tool-loop pruning.
* `func-chunks-with-tools` — byte-budgeted (`chunkKb`, default `24 KB`) function-boundary chunks focused on `lines X-Y`, run in parallel in the repo working directory with **read-only tools** allowed to inspect other parts of the file (outside `X-Y`) and external headers/callers. Highest recall and lowest FP rate on reasoning models (e.g., Codex Sol, Claude Fable, Claude Opus).
* Both chunked modes integrate inline with `bug-scan`'s `pack()` (`files.slices_json` + per-chunk `chunks` rows) and accept `--chunk-sizes 24,48` (or `@24kb`/`@48kb` suffixes) in `ingestion benchmark` so chunk size is benchmarked and persisted per `(model, harness)`.
* `default` — unassessed fallback using 24 KB function-boundary chunks (`func-chunks-no-tools@24kb` on `agy` to avoid its oversized tool/system prompt; `func-chunks-with-tools@24kb` on all other harnesses); benchmarking is still recommended.

## Pre-scan check (mandatory before new scans)

Run `ingestion check [--profile REF | --runner R --model M [--effort E]] --json`.

* **Assessed (`assessed: true`, `status: "assessed"`):** `scan` automatically applies `method`. Precedence is: explicit `--ingestion` override -> repository store (`codescan.db`) -> user store (`$XDG_CONFIG_HOME/bug-scan/ingestion-assessments.json`) -> checked-in registry (`config/ingestion-defaults.json`).
  * If `stale: true` (e.g., harness CLI version or benchmark prompt version changed), mention `staleReason` and offer to re-run `ingestion benchmark`, without blocking the scan.
* **Unassessed (`assessment_required: true`, `status: "assessment_required"`):** **ask the user** to choose between:
  1. **Run an ingestion benchmark** for that `(model, harness)` pair (recommended), or
  2. **Proceed with `--ingestion default`** (or save `default` via `ingestion set default ...`) — explicitly advising that default ingestion may be suboptimal and can miss real findings on large files.
* Never silently launch a benchmark without the user's choice, and never skip the suboptimal advisory when unassessed.

## Running an ingestion benchmark

Benchmarks use a minimal 3-field reporting prompt (`<place> | <severity> | <short description>`, where `<place>` is `/path/to/file:line` or `/path/to/file:line1-line2`, or `line`/`line1-line2` when no path is shown, and tooling attaches canonical `file.path` from run metadata).

1. **Preview workload (no model calls):**
   ```text
   ingestion benchmark start [--profile REF | --runner R --model M [--effort E]] [--modes all|sizes|m1,m2] [--chunk-sizes 24,48] [--files f1,f2] [--verify|--no-verify] [--verifier-model M] [--truth FILE] [--user|--repo] --dry-run --json
   ```
   Show the user the selected large sample files, default modes (`inline-isolated`, `inline-with-tools`, `func-chunks-no-tools@24kb`, `func-chunks-no-tools@48kb`, `func-chunks-with-tools@24kb`, `func-chunks-with-tools@48kb`; override chunk sizes via `--chunk-sizes`), and verification mode before running.
2. **Run benchmark (or `--prepare` + `resume`):**
   * With `--verify`: pools and deduplicates findings across all modes per file into `ingestion_clusters`, then runs **blinded independent verification** once per unique cluster to rank by verified `realFindings` (`real_unique / total`).
   * With `--truth FILE`: matches pooled clusters against a JSON ground-truth catalog (`[{path, line, end_line, title}]`) with zero verification LLM calls.
   * Default / `--no-verify`: runs discovery + pooling and ranks by `distinctFindings` (can be re-scored later with `ingestion benchmark report <id> --truth FILE`).
3. **Inspect, resume, pick, or export:**
   * `ingestion benchmark status [ID] --json`
   * `ingestion benchmark resume [ID] [--truth FILE] [--user|--repo] --json`
   * `ingestion benchmark report [ID] [--truth FILE] --json`
   * `ingestion benchmark pick [ID] [<method[@Nkb]>] [--chunk-kb N] [--user|--repo] --json`
   * `ingestion benchmark export [ID] --json` — emit a registry-ready entry for `config/ingestion-defaults.json`.

Present benchmark results as a concise table of **Mode | Real (or Distinct) / Total | Wall Time | Spend** and clearly state the saved winner and scope (`user` vs `repo`).

## Mid-function split integrity failure (`chunk_split_mid_function`)

Chunked reviewers (`func-chunks-no-tools`, `func-chunks-with-tools`) are instructed to abort immediately with `CHUNK_SPLIT_ERROR | <start|end|both> | <reason>` if `chunkFileByFunctions` splits a file in the middle of a function body. When this occurs:

* `bug-scan` fails the scan or benchmark with `error.code: "chunk_split_mid_function"`, records a sanitized `plugin_defect` diagnostic, and **automatically checks `dk-code-factory/bug-scan` for duplicate open/closed issues and PRs**.
* If `duplicateFound: true`: show the user the matching `existingIssues` URL(s) and **do not file a duplicate**.
* If `askUserToFileBug: true` (`duplicateFound: false`): show the user the sanitized `draft` and **ask whether to file it in `dk-code-factory/bug-scan`**; ONLY after explicit user approval, run the returned `diagnostics resolve` command with `--authorized true` added (`diagnostics resolve <signature> --match none --search-id <searchId> --authorized true --rationale "..." --json`). When `auto.report-infra-issues` is `on` (`config set auto.report-infra-issues on --user|--repo`), `bug-scan` automatically files the sanitized report after a clean duplicate search and returns `autoFiled: true` with `resolution.issue`.
* If `searchStatus: "search_failed"`: keep the draft and tell the user duplicate search failed; do not auto-file.

## Manual management & references

* List all assessments (repo, user, built-in): `ingestion list --json`
* Save an assessment manually: `ingestion set <method[@Nkb]> [--chunk-kb N] [--profile REF | --runner R --model M [--effort E]] [--user|--repo] [--note "..."] --json`
* Remove a saved entry: `ingestion unset [--profile REF | --runner R --model M [--effort E]] [--user|--repo] --json`
* Harness system-prompt & tool-stripping reference: `${CLAUDE_PLUGIN_ROOT}/documentation/harness-system-prompts.md`
