# Harness System Prompts, Tool Stripping, and Overhead Control

Headless agentic CLIs inject their own system instructions, environment metadata, and built-in tool
schemas into every invocation. For short payloads — such as per-file historical deduplication
(~200–400 tokens of findings per file) or `inline-isolated` discovery — that harness overhead can
account for **85%–98% of input tokens** unless stripped or amortized.

This reference documents the controls available for each supported harness in `bug-scan`
(`bin/lib/runners.js`), along with live measurements taken on a 2-token user prompt (`"Reply OK"`).

## Summary Matrix

| Harness | Default overhead (2-token prompt) | Stripped overhead | Replaces system prompt? | Strips built-in tool schemas? | Primary amortization |
| --- | ---: | ---: | --- | --- | --- |
| **Claude Code (`claude`)** | **27,344 tok** *(measured)* | **631 tok (−97.7%)** | Yes (`--system-prompt`) | Yes (`--tools ""`) | Prompt cache + batching |
| **OpenAI Codex CLI (`codex`)** | **14,932 tok** *(measured)* | **7,832 tok (−47.6%)** | Partial (`model_instructions_file`) | Partial (`--disable <feature>`) | Fixed cwd + batching |
| **Antigravity (`agy`)** | **15,315 tok** *(measured)* | **15,315 tok (0%)** | No CLI flag | No CLI flag | `--input-format stream-json` / batching |
| **OpenCode (`opencode`)** | Varies by agent/provider | Custom agent prompt | Yes (`agent.<name>.prompt`) | Yes (`permission: {"*":"deny"}`) | `--session` / `--continue` + batching |
| **GitHub Copilot CLI (`copilot`)** | Harness default | Tool deny flags | No CLI flag documented here | Deny flags (`--deny-tool`) | Batching |
| **Cursor CLI (`cursor`)** | Harness default | Workspace-scoped | No CLI flag documented here | No explicit empty-tools flag | Batching |

> **Prompt-cache note for `inline-isolated`:** Harnesses typically embed `cwd` in their system or
> environment block. Creating a fresh random temporary directory per call (`bug-scan-iso-XXXXXX`)
> can bust prompt caching on the harness system prompt across repeated calls. Reusing a single
> deterministic empty directory (or batching 25–60 files per call) keeps the prefix cache-warm.

---

## Claude Code (`claude`)

Claude Code provides the strongest system-prompt and tool-schema stripping controls.

- **Measured baseline (`claude -p --output-format json --model haiku "Reply OK"`):**
  `27,344` input tokens (`12,392` cache read + `14,950` cache creation + `2` uncached; `$0.0031`).
- **Measured stripped (`631` input tokens; `−97.7%`, `$0.00013`):**

  ```sh
  claude -p --output-format json --model haiku \
    --system-prompt "Reply concisely." \
    --tools "" \
    --strict-mcp-config \
    --disable-slash-commands \
    --setting-sources "" \
    "Reply OK"
  ```

- **Available reduction controls:**
  - `--system-prompt <text>` / `--system-prompt-file <path>`: replaces the entire default Claude Code system prompt.
  - `--tools ""`: removes all built-in tool schemas from the request (stronger than `--allowedTools ""` / `--disallowedTools`, which only govern permission checks).
  - `--strict-mcp-config` (without `--mcp-config`): skips all user/project MCP server definitions.
  - `--disable-slash-commands`: disables skill and slash-command metadata injection.
  - `--setting-sources ""` or `--bare`: skips user/project/local settings, hooks, plugins, and `CLAUDE.md` discovery (note: `--bare` requires explicit auth/API key handling rather than OAuth keychain defaults).
  - `--system-prompt-snapshot on` (default outside `--bare`): freezes the rendered system prompt verbatim across turns/resumes for cache stability.
- **Current `bug-scan` behavior (`bin/lib/runners.js`):**
  In `noTools` ingestion modes (`inline-isolated`, `func-chunks-no-tools`), `bug-scan` passes
  `--system-prompt "..." --tools "" --strict-mcp-config --disable-slash-commands --setting-sources ""`,
  removing ~98% of overhead (and merges `--allowedTools ""` with the submission MCP tools when a
  submission server is attached).
  In read-only tool-enabled modes (`!full && !noTools`), `bug-scan` passes
  `--system-prompt "You are a read-only code analysis worker. Follow the instructions concisely." --tools Read,Grep,Glob,Bash --strict-mcp-config --disable-slash-commands --setting-sources ""`
  (unless overridden via extra runner args), reducing per-turn system+tooling overhead from ~26.5K
  to ~5.0K tokens (−81%) while preserving `Read`/`Grep`/`Glob`/`Bash` and `--mcp-config` submission tools.

---

## OpenAI Codex CLI (`codex`)

Codex CLI allows replacing its model instructions file and disabling many built-in tool/feature modules, cutting overhead roughly in half.

- **Measured baseline (`codex exec --json --sandbox read-only -m gpt-6.2-sol -c model_reasoning_effort="low"`):**
  `14,932` input tokens (`inline-isolated`) / `14,958` input tokens (`inline-with-tools`).
- **Measured with `model_instructions_file` alone:** `10,491` input tokens (`−29.7%`).
- **Measured with `model_instructions_file` + disabled features (`7,832` input tokens; `−47.6%`):**

  ```sh
  printf 'You are a code reviewer. Reply concisely.\n' > /tmp/min-instr.txt
  codex exec --json --sandbox read-only --skip-git-repo-check --ignore-user-config \
    -m gpt-6.2-sol -c 'model_reasoning_effort="low"' -C /tmp \
    -c 'model_instructions_file="/tmp/min-instr.txt"' \
    --disable apps --disable browser_use --disable code_mode --disable plugins \
    --disable shell_tool --disable unified_exec --disable view_image \
    --disable image_generation --disable multi_agent --disable sleep_tool \
    --disable goals --disable hooks --disable workflows \
    "Reply OK"
  ```

- **Available reduction controls:**
  - `--ignore-user-config`: isolates the run from user `config.toml` MCP servers and overrides while preserving auth routing (already used by `bug-scan`).
  - `-c model_instructions_file="<regular-file>"`: replaces the base model instruction prompt. Must point to a regular file (device files such as `/dev/null` are rejected).
  - `--disable <feature>`: strips optional built-in tool schemas and subsystems (`apps`, `plugins`, `browser_use`, `code_mode`, `shell_tool`, `unified_exec`, `view_image`, `image_generation`, `multi_agent`, `sleep_tool`, `goals`, `hooks`, `workflows`, etc.).
  - `-c agents.enabled=false`: disables subagent spawning tools.
- **Current `bug-scan` behavior (`bin/lib/runners.js`):**
  In all read-only modes (`!full`), `bug-scan` passes `--ignore-user-config`, a minimal
  `model_instructions_file`, and disables unused features (`apps`, `plugins`, `browser_use`,
  `code_mode`, `view_image`, `image_generation`, `multi_agent`, `sleep_tool`, `goals`, `hooks`,
  `workflows`), plus `shell_tool` and `unified_exec` in `noTools` modes (unless overridden via extra
  runner args).
- **Extra benefit for `inline-isolated` / `func-chunks-no-tools`:**
  Disabling `shell_tool` and `unified_exec` removes shell execution tools at the schema level, preventing Codex from running `sed`/`cat` commands in a repository directory when instructed not to use tools.
- **Amortization:**
  Because Codex retains a ~5–8K base token floor even after stripping, batch 25–60 files per call for short tasks (like deduplication) and keep `-C` pointed at a stable empty directory for cache hits.

---

## Antigravity (`agy`)

Antigravity does not currently expose CLI flags to replace its built-in system prompt or remove built-in tool schemas.

- **Measured baseline (`agy -p "Reply OK" --model gemini-helium-high --output-format json`):**
  `15,315` input tokens (`inline-isolated`) / `15,752` input tokens (`inline-with-tools`, where `bug-scan` prepends ~437 tokens of `readOnlyPrompt('agy', ...)`).
- **Measured with `--disable-slash-commands`:**
  `15,410` input tokens (no material reduction; built-in tool schemas remain present).
- **Available controls:**
  - `--disable-slash-commands`: disables slash-command and skill expansion in print mode.
  - `--settings <json>`: controls permission allow/deny lists (`toolPermission: "request-review"`, `permissions.allow`, `permissions.deny`). Note that denying/omitting tools prevents execution but does not strip tool definitions from the prompt.
  - `--input-format stream-json --output-format stream-json`: runs multiple turns over stdin/stdout inside a **single persistent session**, allowing the 15.3K system prompt to be paid/cached once across many batches.
  - `--continue` / `--resume <id>`: reuses an existing session's cached system prompt across sequential calls.
- **Amortization & `ARG_PROMPT_MAX` caveat:**
  - Batch 25–60 files per call (or stream multiple batches through one `--input-format stream-json` session) so payload dominates the 15.3K system prompt.
  - Because `agy` takes prompts via `-p <prompt>` (`stdin: false` in `runners.js`), prompts larger than `96 KB` fall back to a temporary prompt file with `read_file(*)` enabled.

---

## OpenCode (`opencode`)

OpenCode isolates headless sessions through `OPENCODE_CONFIG_CONTENT` and custom agent definitions.

- **Available reduction controls:**
  - `OPENCODE_DISABLE_PROJECT_CONFIG=true`: skips repository-level config, instructions, and plugins (already set by `bug-scan`).
  - `OPENCODE_CONFIG_CONTENT` with `lsp: false`: disables background language servers (already set by `bug-scan`).
  - Custom agent definition (`--standalone --agent bug-scan-review`): `bug-scan` already defines a dedicated primary agent in `OPENCODE_CONFIG_CONTENT` with explicit `permission` (`{"*":"deny","bash":"deny"}` in `noTools` mode). OpenCode agent definitions also support a custom `prompt` field to supply minimal agent instructions and explicit tool disables.
  - `--title bug-scan`: avoids an auxiliary title-generation LLM call (already set by `bug-scan`).
  - `--session <id>` / `--continue` / `--archived`: enables reusing a single session across batched calls without cluttering interactive session lists.

---

## GitHub Copilot CLI (`copilot`)

- **Available controls in `bug-scan` (`bin/lib/runners.js`):**
  - `-s --no-ask-user --output-format=json`: silent non-interactive output.
  - `--deny-tool write` (and omitting `--allow-tool shell(...)` in `noTools` modes): disables write and read-only shell allowlists; skips `readOnlyPrompt('copilot', ...)`.
- **Overhead mitigation:**
  - Prompts are passed via `-p` (`stdin: false`), so >96 KB prompts fall back to a prompt file. Batch short tasks and note that Copilot CLI does not reliably report token/USD usage for cost accounting.

---

## Cursor CLI (`cursor-agent` / `agent`)

- **Available controls in `bug-scan` (`bin/lib/runners.js`):**
  - `-p <prompt> --output-format json --workspace <cwd> --trust`: headless execution scoped to `<cwd>`.
  - In isolated no-tools modes (`inline-isolated`, `func-chunks-no-tools`), `bug-scan` points `--workspace` at an empty temporary directory so no repository files are visible and skips `readOnlyPrompt('cursor', ...)`.
- **Overhead mitigation:**
  - Cursor CLI does not expose a `--system-prompt` or `--tools ""` stripping flag in `runners.js`, so `noTools` relies on workspace isolation (empty temp dir) rather than CLI tool-list removal; use batching (25–60 files/call) to amortize CLI prompt overhead on short payloads.

---

## Cross-Harness Alternative: Direct Provider API for Zero-Tool Tasks

For tasks that never invoke any agent tool — such as **findings-only historical deduplication** or **`inline-isolated` discovery without MCP submission** — invoking the provider's direct HTTP API (when an API key is configured) bypasses the agentic CLI wrapper entirely, reducing system-prompt overhead to **~50–100 tokens** on every model regardless of harness, while keeping CLI harnesses as the zero-config fallback for subscription/OAuth accounts.
