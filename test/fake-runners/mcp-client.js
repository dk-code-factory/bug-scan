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
  const file={gemini:'.gemini/settings.json',agy:'.agents/mcp_config.json',cursor:'.cursor/mcp.json'}[runner];
  if(file && fs.existsSync(path.resolve(file)))return JSON.parse(fs.readFileSync(file)).mcpServers.bug_scan_submission;
  return null;
}
async function client(server) {
  const child=spawn(server.command,server.args,{stdio:['pipe','pipe','pipe']});
  let next=0,data=''; const requests=new Map();
  child.stdout.on('data',(chunk)=>{data+=chunk;let at;while((at=data.indexOf('\n'))>=0){const line=data.slice(0,at);data=data.slice(at+1);try{const r=JSON.parse(line);const p=requests.get(r.id);if(p){requests.delete(r.id);r.error?p.reject(Error(r.error.message)):p.resolve(r.result);}}catch{}}});
  child.on('error',(e)=>{for(const p of requests.values())p.reject(e);requests.clear();});
  child.on('exit',()=>{for(const p of requests.values())p.reject(Error('MCP bridge exited'));requests.clear();});
  function request(method,params={}) {return new Promise((resolve,reject)=>{const id=++next;requests.set(id,{resolve,reject});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});}
  await request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fake-agent',version:'1'}});
  const discovered=await request('tools/list');
  if(!discovered.tools.some((t)=>t.name==='submit_result'))throw Error('missing submit tool');
  return {request,close:()=>child.stdin.end()};
}
module.exports={config,client};
