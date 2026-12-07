export const meta = {
  name: 'bug-scan',
  description: 'Repo-wide bug scan: optional planner agent, then reviewer agents that each claim one chunk from bug-scan.js',
  whenToUse: 'Started by the bug-scan:scan skill with the NEXT args printed by bug-scan.js',
  phases: [
    { title: 'Discovery → review → assessment', detail: 'performance: the shared executor discovers call paths, reviews owned files and independently assesses each candidate' },
    { title: 'Plan', detail: 'one agent: classify code and group it into review units from the directory digest' },
    { title: 'Review', detail: 'one agent per chunk; each claims, reviews, verifies and submits per file' },
  ],
}

// shell word: bare when plainly safe, single-quoted otherwise (same rule as the CLI's own command lines)
const shw = (t) => (/^[\w@%+=:,./-]+$/.test(String(t)) ? String(t) : `'${String(t).replace(/'/g, `'\\''`)}'`)
const CLI = `${args.home ? `BUGSCAN_HOME=${shw(args.home)} ` : ''}node ${shw(args.cli)} -C ${shw(args.root)}`

// Performance has a mandatory discovery gate and a streaming assessment queue. Use the same
// deterministic executor from Workflow so failure, ownership, limits and usage accounting cannot
// diverge between hosts. Its headless workers use the scan's frozen runner/model/effort.
{
  phase(args.performance ? 'Discovery → review → assessment' : 'Review')
  const executions = [{ ...args, follow: undefined }, ...(args.follow || [])];
  const results = await parallel(executions.map((sc) => async () => agent(`Run ${CLI} run ${sc.scanId}. Wait for completion, then run ${CLI} status --scan ${sc.scanId}.
Return {"scan":${sc.scanId},"completed":true} only if status is done; otherwise completed:false and the failure/pending reason.
Do not start other agents or change scan settings.`, {
    label: `scan ${sc.scanId}`,
    ...(sc.model ? { model: sc.model } : {}),
    ...(sc.effort ? { effort: sc.effort } : {}),
    schema: { type: 'object', properties: { scan: { type: 'integer' }, completed: { type: 'boolean' }, reason: { type: 'string' } }, required: ['scan', 'completed'] },
  })))
  return results.length === 1 ? results[0] : results
}
