export const meta = {
  name:'bug-scan-init',
  description:'Launch the prepared shared executor; the supervising host reads authoritative status',
  phases:[{title:'Execute',detail:'persisted results and receipts determine completion'}],
}
if(args.batchVersion!==2 || !args.cli || !args.root || !args.initId)
  throw Error('Workflow batch contract changed. Refresh preparation with the CLI before launching.')
const word=(s)=>"'"+String(s).replace(/'/g,"'\\''")+"'"
const prefix=`${args.home ? `BUGSCAN_HOME=${word(args.home)} ` : ''}node ${word(args.cli)} -C ${word(args.root)}`
phase('Execute')
const executions=[args]
await parallel(executions.map((work)=>async()=>{
  try {await agent(`Run ${prefix} init run ${work.initId}. Wait for completion. Do not approve costs, change settings or start additional agents. Final prose is informational.`,{label:`execute ${work.initId}`})}
  catch(e){log(`executor ended: ${String(e?.message || e)}`)}
}))
return {batchVersion:2,operations:executions.map((work)=>({kind:'init',id:work.initId}))}
