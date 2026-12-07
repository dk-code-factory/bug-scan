export const meta = {
  name: 'bug-scan-init',
  description: 'Repo initialization: benchmark reviewer models and reasoning efforts on two code batches (biggest files, small files) to compare quality, price and chunk size',
  whenToUse: 'Started by the bug-scan:benchmark skill with the NEXT args printed by `bug-scan.js init start`',
  phases: [
    { title: 'Review', detail: 'every round of the step at once: one candidate (model + effort), one batch, one chunk size' },
    { title: 'Decide', detail: 'bug-scan.js init next: screen → effort refine → prune → size search, and the next rounds' },
  ],
}

// args: { cli, root, home?, initId, rounds: [{ scanId, workers, model?, effort?, runner, label }] }
// The CLI owns every candidate, adaptive round, recovery and cost admission in this job.
// shell word: bare when plainly safe, single-quoted otherwise (same rule as the CLI's own command lines)
const shw = (t) => (/^[\w@%+=:,./-]+$/.test(String(t)) ? String(t) : `'${String(t).replace(/'/g, `'\\''`)}'`)
const CLI = `${args.home ? `BUGSCAN_HOME=${shw(args.home)} ` : ''}node ${shw(args.cli)} -C ${shw(args.root)}`

// Every paid round belongs to one admitted job in the shared executor. This Workflow agent only supervises it.
{
  return await agent(`Run ${CLI} init run ${args.initId}. Wait for completion. If it reports cost approval required,
return the operation, stage and approval command without approving it. Do not start additional workers.`, {
    label: 'init executor', model: args.model || 'haiku', effort: args.effort || 'low',
  })
}
