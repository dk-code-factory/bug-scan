'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const NAME='bug_scan_submission';
function prepare(runner,submission,{repository,sourceDirectories=[]}={}) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'bug-scan-mcp-')); fs.chmodSync(directory,0o700);
  try {
  const credentialFile=path.join(directory,'session.json');
  fs.writeFileSync(credentialFile,JSON.stringify({endpoint:submission.endpoint,sessionId:submission.id,token:submission.token}),{mode:0o600});
  const server={command:process.execPath,args:[path.resolve(__dirname,'../submission-mcp.js'),credentialFile]};
  const tools=['submit_result','submission_status',...(submission.progress?['report_progress']:[])];
  const config=path.join(directory,'mcp.json');
  fs.writeFileSync(config,JSON.stringify({mcpServers:{[NAME]:server}}),{mode:0o600});
  const args=[],env={}; let cwd=null;
  if(runner==='claude') args.push('--mcp-config',config,'--allowedTools',tools.map((t)=>`mcp__${NAME}__${t}`).join(','));
  if(runner==='codex') {
    for(const [key,value] of Object.entries({...server,required:true,enabled:true,enabled_tools:tools})) args.push('-c',`mcp_servers.${NAME}.${key}=${JSON.stringify(value)}`);
    for(const tool of tools) args.push('-c',`mcp_servers.${NAME}.tools.${tool}.approval_mode="approve"`);
  }
  if(runner==='copilot') args.push('--additional-mcp-config',`@${config}`,...tools.flatMap((t)=>['--allow-tool',`${NAME}(${t})`]));
  if(['gemini','agy','cursor'].includes(runner)) {
    cwd=path.join(directory,'workspace'); fs.mkdirSync(cwd,{mode:0o700});
  }
  if(runner==='agy') {
    // agy 1.6.3 ignores workspace MCP files. Give each embedded server its own
    // global config and reuse only the CLI's sign-in, without copying credentials.
    const home=os.homedir();
    env.HOME=path.join(directory,'home');
    const gemini=path.join(env.HOME,'.gemini');
    fs.mkdirSync(path.join(gemini,'config'),{recursive:true,mode:0o700});
    fs.copyFileSync(config,path.join(gemini,'config','mcp_config.json'));
    const session='antigravity-unified-session';
    const login=path.join(home,'.gemini',session);
    if(fs.existsSync(login)) fs.symlinkSync(login,path.join(gemini,session));
    // Keep gh issue lookups working in triage after changing HOME.
    env.GH_CONFIG_DIR=process.env.GH_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(home,'.config'),'gh');
    args.push('--no-server');
  }
  if(runner==='gemini' || runner==='cursor') {
    const relative={gemini:'.gemini/settings.json',cursor:'.cursor/mcp.json'}[runner];
    const file=path.join(cwd,relative);fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    const included=runner==='gemini' ? [...new Set([repository,...sourceDirectories].filter(Boolean).map((dir)=>fs.realpathSync(dir)))] : [];
    fs.writeFileSync(file,JSON.stringify({mcpServers:{[NAME]:{...server,...(runner==='gemini'?{trust:true,includeTools:tools}:{})}},
      ...(runner==='gemini'?{context:{includeDirectories:included}}:{})}),{mode:0o600});
    if(runner==='gemini') args.push('--allowed-tools',...tools.map((t)=>`${NAME}__${t}`));
    if(runner==='cursor') {
      const permissions=path.join(cwd,'.cursor/cli.json');
      fs.writeFileSync(permissions,JSON.stringify({permissions:{allow:tools.map((t)=>`Mcp(${NAME}:${t})`),deny:['Write','Delete','Shell']}}),{mode:0o600});
    }
  }
  if(runner==='opencode') {
    const base=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
    const permission=Object.fromEntries(tools.map((t)=>[`${NAME}_${t}`,'allow']));
    env.OPENCODE_CONFIG_CONTENT=JSON.stringify({...base,mcp:{...base.mcp,[NAME]:{type:'local',command:[server.command,...server.args],enabled:true}},agent:{...base.agent,'bug-scan-review':{...base.agent?.['bug-scan-review'],mode:'primary',permission}}});
    env.OPENCODE_PERMISSION=JSON.stringify(permission);
  }
  return {directory,credentialFile,server,tools,args,env,cwd,cleanup:()=>fs.rmSync(directory,{recursive:true,force:true})};
  } catch(error) {fs.rmSync(directory,{recursive:true,force:true});throw error;}
}
function probe(config) {
  return new Promise((resolve,reject)=>{
    const child=spawn(config.server.command,config.server.args,{stdio:['pipe','pipe','pipe']});
    let data='',error='',done=false;
    const finish=(e)=>{if(done)return;done=true;clearTimeout(timer);try{child.stdin?.end();}catch{}if(e)child.kill('SIGKILL');e?reject(e):resolve();};
    const timer=setTimeout(()=>finish(Error('required submission MCP initialization timed out')),10000);
    child.stdin?.on('error',(e)=>{if(!done && e.code!=='EPIPE')finish(e);});
    child.stdout?.on('error',()=>{});child.stderr?.on('error',()=>{});
    child.on('error',(e)=>finish(e));child.on('exit',()=>{if(!done)finish(Error(`required submission MCP initialization failed: ${error.slice(-500)}`));});
    child.stderr.on('data',(b)=>{error=(error+b).slice(-1000);});
    child.stdout.on('data',(b)=>{data+=b;let at;while((at=data.indexOf('\n'))>=0){const line=data.slice(0,at);data=data.slice(at+1);let r;try{r=JSON.parse(line);}catch{finish(Error('invalid MCP startup response'));return;}
      if(r.error){finish(Error(r.error.message));return;}
      if(r.id===1)child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})+'\n');
      if(r.id===2){if(!r.result?.tools?.some((t)=>t.name==='submit_result'))finish(Error('required submission tools unavailable'));else finish();}
    }});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'bug-scan-preflight',version:'1'}}})+'\n');
  });
}
module.exports={prepare,probe,NAME};
