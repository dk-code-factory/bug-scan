export const meta = {
  name:'bug-scan-scan',
  description:'Launch the prepared shared executor; the supervising host reads authoritative status',
  phases:[{title:'Execute',detail:'persisted results and receipts determine completion'}],
}
if(args.batchVersion!==2 || !args.cli || !args.root || !args.scanId)
  throw Error('Workflow batch contract changed. Refresh preparation with the CLI before launching.')
const word=(s)=>"'"+String(s).replace(/'/g,"'\\''")+"'"
const prefix=`${args.home ? `BUGSCAN_HOME=${word(args.home)} ` : ''}node ${word(args.cli)} -C ${word(args.root)}`
phase('Execute')
const executions=[args,...(args.follow || [])]
await parallel(executions.map((work)=>async()=>{
  try {await agent(`Run ${prefix} run ${work.scanId}. Wait for completion. Do not approve costs, change settings or start additional agents. Final prose is informational.`,{label:`execute ${work.scanId}`})}
  catch(e){log(`executor ended: ${String(e?.message || e)}`)}
}))
return {batchVersion:2,operations:executions.map((work)=>({kind:'scan',id:work.scanId}))}
