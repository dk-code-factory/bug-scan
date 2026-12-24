export const meta = {
  name: 'bug-scan-bugs',
  description: 'Launch one prepared native batch; completion is read from the store by the supervising host',
  phases: [{title:'Selected stages',detail:'independent investigation and validated CLI submissions'}],
}
if(args.batchVersion!==2 || !args.batchId || !args.cliPath || !args.repoPath || !Array.isArray(args.work) || args.type!=='bugs')
  throw Error('Workflow batch contract changed. Refresh preparation with job batch job-N --json before launching.')
const word=(s)=>"'"+String(s).replace(/'/g,"'\\''")+"'"
const prefix=`${args.storePath ? `BUGSCAN_HOME=${word(args.storePath)} ` : ''}node ${word(args.cliPath)} -C ${word(args.repoPath)}`
phase('Selected stages')
await parallel(args.work.map((work)=>async()=>{
  try {
    await agent(`${work.prompt}\nSubmit through this validated CLI command with --file <result-file>:\n${prefix} ${work.submitArgs.map(word).join(' ')}\nRead the receipt. On reassessment_required, answer each returned checklist and resubmit unresolved results. Checklist requests do not count toward the attempt limit. Correct rejected or missing tasks in this session, at most three submissions per unresolved task. Retain accepted siblings. Do not claim additional work or publish issues. Final prose has no effect on completion.`,
      {label:`${work.stage} ${args.operation}`,...(work.model?{model:work.model}:{}),...(work.effort?{effort:work.effort}:{})})
  } catch(e) {log(`worker ended: ${String(e?.message || e)}`)}
}))
return {batchVersion:2,batchId:args.batchId,operation:args.operation}
