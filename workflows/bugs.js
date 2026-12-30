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
    await agent(`${work.prompt}\nSubmit via CLI with --file <result-file>:\n${prefix} ${work.submitArgs.map(word).join(' ')}\nCheck the receipt: on reassessment_required answer the checklist (does not consume an attempt) and resubmit unresolved tasks; fix rejected/missing tasks up to 3 attempts each keeping accepted siblings. Never claim extra work or file issues; final prose is ignored.`,
      {label:`${work.stage} ${args.operation}`,...(work.model?{model:work.model}:{}),...(work.effort?{effort:work.effort}:{})})
  } catch(e) {log(`worker ended: ${String(e?.message || e)}`)}
}))
return {batchVersion:2,batchId:args.batchId,operation:args.operation}
