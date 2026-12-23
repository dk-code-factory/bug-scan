#!/usr/bin/env node
'use strict';
// Opt-in real-binary check. Invokes a tiny model session per installed runner and records versions.
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const S=require('../bin/lib/submissions');
const RN=require('../bin/lib/runners');
async function main() {
  const d=new DatabaseSync(':memory:');S.migrate(d);
  const tx=(fn)=>{d.exec('BEGIN IMMEDIATE');try{const r=fn(d);d.exec('COMMIT');return r;}catch(e){d.exec('ROLLBACK');throw e;}};
  const service=S.create({db:()=>d,tx});const endpoint=await service.listen();
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-live-smoke-'));
  const results=[];
  try {
    for(const runner of RN.ORDER) {
      if(process.env.BUGSCAN_SMOKE_RUNNERS && !process.env.BUGSCAN_SMOKE_RUNNERS.split(',').includes(runner))continue;
      if(!RN.binOf(runner)){results.push({runner,installed:false});continue;}
      const version=RN.version(runner);
      const session=service.open({repository:cwd,commit:'smoke-fixture',operation:'transport-smoke',owner:runner,stage:'smoke'},[{id:runner,schema:{type:'object',properties:{value:{const:'ok'}},required:['value']},submit:(r)=>{if(r?.value!=='ok')throw Error('value must equal ok');return r;}}]);
      const result=await RN.runAgent({runner,cwd,prompt:'Call the bug_scan_submission submit_result tool with result {"value":"ok"}, then finish. Do not inspect source or use other tools. Your final message is irrelevant.',submission:{...session,endpoint},timeoutMs:90000});
      const state=service.finish(session.id,{ok:result.ok,exit:result.exit,error:result.error});
      const record={runner,version,accepted:state.complete,processOk:result.ok,error:result.error,text:result.text,diagnostic:result.stderrTail};
      results.push(record);process.stderr.write(`${runner}: accepted=${state.complete}, processOk=${result.ok}\n`);
    }
  } finally {service.close();d.close();fs.rmSync(cwd,{recursive:true,force:true});}
  const report={date:new Date().toISOString(),node:process.version,results};
  if(process.argv[2])fs.writeFileSync(process.argv[2],JSON.stringify(report,null,2)+'\n',{mode:0o600});else console.log(JSON.stringify(report,null,2));
  process.exitCode=results.some((r)=>r.installed!==false && !r.accepted)?1:0;
}
main().catch((e)=>{console.error(e);process.exitCode=1;});
