'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
function config(runner,args) {
  if(runner==='claude') {const at=args.indexOf('--mcp-config');return at<0?null:JSON.parse(fs.readFileSync(args[at+1])).mcpServers.bug_scan_submission;}
  if(runner==='copilot') {const at=args.indexOf('--additional-mcp-config');return at<0?null:JSON.parse(fs.readFileSync(args[at+1].slice(1))).mcpServers.bug_scan_submission;}
  if(runner==='codex') {
    const entries=args.filter((v)=>v.startsWith('mcp_servers.bug_scan_submission.')).map((v)=>{const at=v.indexOf('=');return [v.slice(0,at).split('.').at(-1),JSON.parse(v.slice(at+1))];});
    return entries.length?Object.fromEntries(entries):null;
  }
  if(runner==='opencode') {const s=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}').mcp?.bug_scan_submission;return s?{command:s.command[0],args:s.command.slice(1)}:null;}
  const file={gemini:'.gemini/settings.json',agy:path.join(require('node:os').homedir(),'.gemini/config/mcp_config.json'),cursor:'.cursor/mcp.json'}[runner];
  if(file && fs.existsSync(path.resolve(file)))return JSON.parse(fs.readFileSync(file)).mcpServers.bug_scan_submission;
  return null;
}
async function client(server,{requestTimeoutMs=10000,closeTimeoutMs=100}={}) {
  const child=spawn(server.command,server.args,{stdio:['pipe','pipe','pipe']});
  let next=0,data='',stopped=null,killTimer;
  const requests=new Map();
  let resolveClosed;
  const closed=new Promise((resolve)=>{resolveClosed=resolve;});
  function finish() {clearTimeout(killTimer);resolveClosed();}
  function close(error=Error('MCP client closed')) {
    if(stopped)return closed;
    stopped=error;
    for(const p of requests.values()) {clearTimeout(p.timer);p.reject(error);}
    requests.clear();
    child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();
    if(child.pid && child.exitCode===null && child.signalCode===null) {
      child.kill('SIGTERM');
      killTimer=setTimeout(()=>child.kill('SIGKILL'),closeTimeoutMs);
    } else finish();
    return closed;
  }
  child.stdout.on('data',(chunk)=>{
    data+=chunk;let at;
    while((at=data.indexOf('\n'))>=0) {
      const line=data.slice(0,at);data=data.slice(at+1);
      let r;try{r=JSON.parse(line);}catch{continue;}
      const p=requests.get(r?.id);
      if(p) {requests.delete(r.id);clearTimeout(p.timer);r.error?p.reject(Error(r.error.message)):p.resolve(r.result);}
    }
  });
  child.stderr.resume();
  child.stdin.on('error',(e)=>{close(e);});
  child.on('error',(e)=>{close(e);});
  child.on('exit',()=>{close(Error('MCP bridge exited'));finish();});
  function request(method,params={}) {
    if(stopped)return Promise.reject(stopped);
    return new Promise((resolve,reject)=>{
      const id=++next;
      const timer=setTimeout(()=>{close(Error(`MCP ${method} timed out after ${requestTimeoutMs}ms`));},requestTimeoutMs);
      requests.set(id,{resolve,reject,timer});
      try {child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n',(e)=>{if(e)close(e);});}
      catch(e) {close(e);}
    });
  }
  try {
    await request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fake-agent',version:'1'}});
    const discovered=await request('tools/list');
    if(!discovered?.tools?.some((t)=>t.name==='submit_result'))throw Error('missing submit tool');
    return {request,close};
  } catch(e) {await close(e);throw e;}
}
module.exports={config,client};
