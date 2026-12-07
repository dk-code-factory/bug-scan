---
name: configure
description: Compatibility entry for manually setting finding confirmation; configuration settings use config.
---

Resolve `${CLAUDE_PLUGIN_ROOT}` to the plugin directory (two levels above this file) if the host has not expanded it. Use `node ${CLAUDE_PLUGIN_ROOT}/bin/bug-scan.js`, optionally with `-C <repo>` before the command. All hosts share the same repository store.

Use `--json` and read `apiVersion`, `error`, `jobs` and `nextActions`. Do not scrape RUN/NEXT text. The full CLI and Workflow contract is in `${CLAUDE_PLUGIN_ROOT}/skills/bugs/references/api.md`; read the relevant section when needed.

For finding confirmation follow `${CLAUDE_PLUGIN_ROOT}/skills/findings/SKILL.md` and use `findings confirm confirmed|not_confirmed|unchecked --ids ... --json`. For settings follow `${CLAUDE_PLUGIN_ROOT}/skills/config/SKILL.md`. Manual confirmation does not manufacture an independent review result or authorize alternatives.
