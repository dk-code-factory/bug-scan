export const meta = {
  name: 'bug-scan-auto-triage',
  description: 'Triage bug-scan findings in groups: one agent per group checks each finding, corrects severity, estimates fix size, links existing GitHub or Jira issues',
  whenToUse: 'Supervises a retained CLI auto-triage run with the NEXT args printed by `bug-scan.js auto-triage start`',
  phases: [
    { title: 'Triage', detail: 'one agent per group of findings; each claims, checks, searches issues and submits' },
  ],
}

// shell word: bare when plainly safe, single-quoted otherwise (same rule as the CLI's own command lines)
const shw = (t) => (/^[\w@%+=:,./-]+$/.test(String(t)) ? String(t) : `'${String(t).replace(/'/g, `'\\''`)}'`)
const CLI = `${args.home ? `BUGSCAN_HOME=${shw(args.home)} ` : ''}node ${shw(args.cli)} -C ${shw(args.root)}`
if (!args.costApproved) return { approval_required:true, command:`${CLI} cost check triage-${args.runId} triage; then auto-triage continue ${args.runId} for refreshed NEXT` }

// costApproved is issued by auto-triage start/continue only after the persistent stage preflight.
// Supervising hosts must run cost check triage-<runId> triage before replaying older saved NEXT objects.
// Standing instructions live in agents/triager.md; host MCP tools stay available for tracker searches.
const PROMPT = `Run: ${CLI} auto-triage claim ${args.runId}
Then follow your instructions. Final reply: {"group": <id or null>, "findings": <findings submitted>}.`

const SCHEMA = {
  type: 'object',
  properties: { group: { type: ['integer', 'null'] }, findings: { type: 'integer' } },
  required: ['group', 'findings'],
}

// Plugin agents load at session start: fall back to the default agent (claim then prints the
// triager instructions) when the plugin agent type is missing in this session.
let pluginAgents = true
async function run(prompt, opts) {
  if (pluginAgents) {
    try {
      return await agent(prompt, { ...opts, agentType: args.agentType || 'bug-scan:triager' })
    } catch (e) {
      if (!/agent type .* not found/i.test(String(e && e.message || e))) throw e
      log('bug-scan:triager is not loaded in this session (restart Claude Code to use it); using the default agent')
      pluginAgents = false
    }
  }
  return agent(prompt.replace(' auto-triage claim ', ' auto-triage claim --rules '), opts)
}

const groups = args.groups || 0
if (!groups) return { groups: 0, findings: 0, failed_agents: 0 }
// Generate uniqueness in the CLI, outside this deterministic sandbox; replay keeps the same owners.
if (!/^[a-f0-9]{32}$/.test(args.ownerPrefix || '')) throw Error(`Refresh NEXT with ${CLI} auto-triage continue ${args.runId} before launching this workflow`)
const LANES = Math.max(1, Math.min(groups, args.lanes || 10, 16))
phase('Triage')
log(`triaging ${groups} group(s) in ${LANES} lane(s)`)
let started = 0
const results = []
await parallel(Array.from({ length: LANES }, () => async () => {
  let failures = 0
  while (started < groups + LANES * 2) {
    const n = ++started
    const owner = `workflow-${args.runId}-${args.ownerPrefix}-${n}`
    let r = null
    try {
      r = await run(PROMPT.replace(`claim ${args.runId}`, `claim ${args.runId} --owner ${owner}`), { label: `triage ${n}`, phase: 'Triage', schema: SCHEMA, ...(args.model ? { model: args.model } : {}), ...(args.effort ? { effort: args.effort } : {}) })
    } catch (e) { log(`triager failed: ${String(e && e.message || e)}`) }
    results.push(r)
    if (!r) {
      const released = await agent(`Run exactly this command to release this failed reviewer's claim:\n  ${CLI} auto-triage release ${args.runId} --owner ${owner}\nReturn {"released": true} after the command succeeds.`,
        { label: `release ${n}`, phase: 'Triage', model: 'haiku', effort: 'low', schema: { type: 'object', properties: { released: { type: 'boolean' } }, required: ['released'] } })
      if (!released || !released.released) { log('claim recovery failed; stop the workflow, then use auto-triage continue --reclaim'); break }
      if (++failures >= 2) break
      continue
    }
    failures = 0
    if (r.group === null) break
  }
}))
const ok = results.filter((r) => r && r.group !== null)
return {
  groups: ok.length,
  findings: ok.reduce((s, r) => s + (r.findings || 0), 0),
  failed_agents: results.filter((r) => !r).length,
}
