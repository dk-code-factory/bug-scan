export const meta = {
  name:'bug-scan-auto-triage',
  description:'Launch a prepared native triage batch and retain tracker/MCP access',
  phases:[{title:'Triage',detail:'independent investigation and validated submissions'}],
}
if(args.batchVersion!==2 || !args.batchId || !Array.isArray(args.work) || !args.cli || !args.root)
  throw Error('Refresh preparation with auto-triage batch RUN --json before launching.')
const word=(s)=>"'"+String(s).replace(/'/g,"'\\''")+"'"
const prefix=`${args.home ? `BUGSCAN_HOME=${word(args.home)} ` : ''}node ${word(args.cli)} -C ${word(args.root)}`
phase('Triage')
await parallel(args.work.map((work)=>async()=>{
  try {await agent(`${work.prompt}\nSubmit [{taskId,result}] through ${prefix} ${work.submitArgs.map(word).join(' ')}. Replace <result-file> with your file. Correct rejected members in this session, three attempts each. Preserve accepted siblings. Do not claim more work or publish issues. Final prose has no completion authority.`,{label:`triage ${args.operation}`,...(work.model?{model:work.model}:{}),...(work.effort?{effort:work.effort}:{})})}
  catch(e){log(`worker ended: ${String(e?.message || e)}`)}
}))
return {batchVersion:2,batchId:args.batchId,operation:args.operation}
