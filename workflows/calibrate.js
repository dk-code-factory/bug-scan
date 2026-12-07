export const meta = {
  name: 'bug-scan-calibrate',
  description: 'Find the chunk size where review quality starts to drop: review the same code sample at several chunk sizes',
  whenToUse: 'Started by the bug-scan:scan skill (calibration step) with the NEXT args printed by `bug-scan.js calibrate start`',
  phases: [
    { title: 'Round', detail: 'review the sample at one chunk size (reuses workflows/scan.js)' },
    { title: 'Decide', detail: 'bug-scan.js scores rounds and picks the next size or finishes' },
  ],
}

// args: NEXT object from `calibrate start` plus {scanScript: absolute path of workflows/scan.js}
// shell word: bare when plainly safe, single-quoted otherwise (same rule as the CLI's own command lines)
const shw = (t) => (/^[\w@%+=:,./-]+$/.test(String(t)) ? String(t) : `'${String(t).replace(/'/g, `'\\''`)}'`)
const CLI = `${args.home ? `BUGSCAN_HOME=${shw(args.home)} ` : ''}node ${shw(args.cli)} -C ${shw(args.root)}`

// Every paid round belongs to one admitted job in the shared executor. This Workflow agent only supervises it.
{
  return await agent(`Run ${CLI} calibrate run ${args.calId}. Wait for completion. If it reports cost approval required,
return the operation, stage and approval command without approving it. Do not start additional workers.`, {
    label: 'calibrate executor', model: args.model || 'haiku', effort: args.effort || 'low',
  })
}
