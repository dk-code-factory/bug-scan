export const meta = {
  name: 'bug-scan-perf',
  description: 'Execute only the selected stages of a persisted perf job with independent native workers',
  whenToUse: 'After explicit advance --prepare; accepts apiVersion, cliPath, repoPath, storePath and jobId',
  phases: [{ title: 'Selected stages', detail: 'ownership, source validation, cost admission and recovery are enforced by the CLI' }],
}
if (args.apiVersion !== 1 || !args.cliPath || !args.repoPath || !/^job-\d+$/.test(args.jobId || '')) throw Error('Expected {apiVersion:1,cliPath,repoPath,storePath?,jobId}')
const word = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const prefix = `${args.storePath ? `BUGSCAN_HOME=${word(args.storePath)} ` : ''}node ${word(args.cliPath)} -C ${word(args.repoPath)}`
const command = (argv) => `${prefix} ${argv.map(word).join(' ')}`
const object = { type: 'object', additionalProperties: true }
async function inspect() {
  return agent(`Run exactly ${command(['job','plan',args.jobId,'--json'])}. Return the complete parsed JSON response unchanged. This is bookkeeping; do not investigate findings or start workers.`,
    {label:`plan ${args.jobId}`,schema:object})
}
phase('Selected stages')
// Two stages at most, with an extra round for an interrupted/competing native worker.
for (let round=0;round<3;round++) {
  const plan=await inspect()
  if (!plan || plan.error || !plan.work?.length) break
  if (plan.type !== 'perf') throw Error('Job type does not match this Workflow')
  if (plan.work.some((w) => w.runner !== 'claude')) return {apiVersion:1,jobs:[plan],error:{code:'capability_missing',message:'Native Workflow needs Claude stage models; use CLI resume for the frozen runner'},nextActions:[{command:'resume',args:['--job',args.jobId]}]}
  const queue=[...plan.work]
  await parallel(Array.from({length:Math.min(plan.execution?.concurrency || 1,queue.length)}, () => async () => {
    for (;;) {
      const work=queue.shift(); if (!work) break
      try {
        const r=await agent(`Run ${command(work.claimArgs)}. If task is null, return {"submitted":false}. Otherwise read task.prompt and check only the claimed source at its pinned commit. Follow its result contract. Use available native tracker/MCP tools when requested. Submit your JSON result through task.submitArgs (append --file with your result file). Do not run resume, advance, plan or claim a second task. Return {"submitted":true} only after validated submission succeeds.`,
          {label:`${work.stage} ${args.jobId}`,schema:object,...(work.model?{model:work.model}:{}),...(work.effort?{effort:work.effort}:{})})
        if (!r?.submitted) await agent(`Run exactly ${command(['job','release',args.jobId,'--owner',work.owner,'--json'])}. Return its JSON.`,{label:'release claim',schema:object})
      } catch(e) {
        log(`worker failed: ${String(e?.message || e)}`)
        await agent(`Run exactly ${command(['job','release',args.jobId,'--owner',work.owner,'--json'])}. Return its JSON.`,{label:'release claim',schema:object})
      }
    }
  }))
}
return agent(`Run exactly ${command(['status','--job',args.jobId,'--json'])}. Return its complete JSON response unchanged. Do not request additional stages or approve pending costs.`,{label:`status ${args.jobId}`,schema:object})
