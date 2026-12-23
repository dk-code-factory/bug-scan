'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const MCP=require('./fake-runners/mcp-client');
const options={requestTimeoutMs:300,closeTimeoutMs:25};
async function bounded(promise,ms=2000) {
  let timer;
  try {return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('test deadline exceeded')),ms);})]);}
  finally {clearTimeout(timer);}
}
function fixture(t,mode) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bugscan-mcp-client-'));
  const script=path.join(dir,'server.js'),pidFile=path.join(dir,'pid');
  const pid=()=>fs.existsSync(pidFile)?Number(fs.readFileSync(pidFile,'utf8')):null;
  t.after(()=>{
    const childPid=pid();
    if(childPid)try{process.kill(childPid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}
    fs.rmSync(dir,{recursive:true,force:true});
  });
  fs.writeFileSync(script,`
    const fs=require('node:fs'),readline=require('node:readline');
    const mode=process.argv[2];
    process.on('SIGTERM',()=>{});
    fs.writeFileSync(process.argv[3],String(process.pid));
    setInterval(()=>{},1000);
    readline.createInterface({input:process.stdin}).on('line',(line)=>{
      const r=JSON.parse(line),method=r.method;
      if(mode==='hang-init' && method==='initialize')return;
      if(mode==='hang-list' && method==='tools/list')return;
      if(mode==='hang-call' && method==='tools/call')return;
      if(mode==='exit-init' && method==='initialize')process.exit(1);
      if(mode==='exit-call' && method==='tools/call')process.exit(1);
      if((mode==='reject-init' && method==='initialize') || (mode==='reject-list' && method==='tools/list')) {
        process.stdout.write(JSON.stringify({id:r.id,error:{message:'rejected '+method}})+'\\n');return;
      }
      const result=method==='tools/list'?{tools:mode==='missing-tool'?[]:[{name:'submit_result'}]}:{ok:true};
      process.stdout.write(JSON.stringify({id:r.id,result})+'\\n');
    });
  `);
  return {server:{command:process.execPath,args:[script,mode,pidFile]},pid};
}
function assertTerminated(f) {
  assert.ok(f.pid(),'fake bridge started');
  assert.throws(()=>process.kill(f.pid(),0),{code:'ESRCH'});
}
for(const [mode,message] of [
  ['hang-init',/initialize timed out/],
  ['hang-list',/tools\/list timed out/],
  ['reject-init',/rejected initialize/],
  ['reject-list',/rejected tools\/list/],
  ['missing-tool',/missing submit tool/],
  ['exit-init',/MCP bridge exited/],
]) test(`MCP startup ${mode} fails within a deadline and terminates its bridge`,async t=>{
  const f=fixture(t,mode);
  await assert.rejects(bounded(MCP.client(f.server,options)),message);
  assertTerminated(f);
});
test('MCP spawn errors reject initialization promptly',async()=>{
  await assert.rejects(bounded(MCP.client({command:'/nonexistent/bugscan-mcp-bridge',args:[]},options)),{code:'ENOENT'});
});
for(const [mode,message] of [['hang-call',/tools\/call timed out/],['exit-call',/MCP bridge exited/]]) {
  test(`MCP ${mode} rejects pending requests and closes the bridge`,async t=>{
    const f=fixture(t,mode),c=await bounded(MCP.client(f.server,options));
    t.after(()=>c.close());
    await assert.rejects(bounded(c.request('tools/call')),message);
    await bounded(c.close());
    assertTerminated(f);
    await assert.rejects(c.request('tools/call'),message);
  });
}
test('MCP close rejects pending requests, terminates a live bridge, and is idempotent',async t=>{
  const f=fixture(t,'hang-call'),c=await bounded(MCP.client(f.server,options));
  t.after(()=>c.close());
  const pending=assert.rejects(c.request('tools/call'),/MCP client closed/);
  await bounded(c.close());
  await pending;
  await bounded(c.close());
  assertTerminated(f);
  await assert.rejects(c.request('tools/call'),/MCP client closed/);
});
test('MCP successful requests retain the request/close API',async t=>{
  const f=fixture(t,'ok'),c=await bounded(MCP.client(f.server,options));
  t.after(()=>c.close());
  assert.deepEqual(await bounded(c.request('tools/call',{name:'submit_result'})),{ok:true});
  await bounded(c.close());
  assertTerminated(f);
});
