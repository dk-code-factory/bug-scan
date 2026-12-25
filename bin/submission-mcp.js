#!/usr/bin/env node
'use strict';
// Dependency-free newline-delimited JSON-RPC stdio transport. Only private IPC crosses this bridge.
const fs=require('node:fs');
const net=require('node:net');
const readline=require('node:readline');
const MAX_BYTES=16*1024*1024;
let credentials;
try { credentials=JSON.parse(fs.readFileSync(process.argv[2],'utf8')); }
catch(e) { process.stderr.write(`required submission MCP initialization failed: ${e.message}\n`); process.exit(1); }
function broker(method,args) {
  return new Promise((resolve,reject)=>{
    const socket=net.createConnection(credentials.endpoint); let data='';
    socket.setEncoding('utf8'); socket.setTimeout(30000,()=>socket.destroy(Error('submission broker timed out')));
    socket.on('connect',()=>socket.end(JSON.stringify({...credentials,method,args})+'\n'));
    socket.on('error',reject);
    socket.on('data',(chunk)=>{data+=chunk;if(Buffer.byteLength(data)>MAX_BYTES)socket.destroy(Error('broker response too large'));});
    socket.on('end',()=>{try{resolve(JSON.parse(data));}catch{reject(Error('invalid submission broker response'));}});
  });
}
function fitRawResult(line,parseError) {
  const base=Buffer.byteLength(JSON.stringify({...credentials,method:'submit_result',args:{rawResult:'',parseError}})+'\n');
  const budget=MAX_BYTES-base;
  if(budget<=0)return '';
  let bytes=0,i=0;
  while(i<line.length) {
    const c=line.charCodeAt(i);
    let step=1,add;
    if(c===0x22 || c===0x5c || c===0x08 || c===0x09 || c===0x0a || c===0x0c || c===0x0d) add=2;
    else if(c<0x20) add=6;
    else if(c<0x80) add=1;
    else if(c<0x800) add=2;
    else if((c&0xFC00)===0xD800 && i+1<line.length && (line.charCodeAt(i+1)&0xFC00)===0xDC00) { step=2; add=4; }
    else if((c&0xF800)===0xD800) add=6;
    else add=3;
    if(bytes+add>budget) break;
    bytes+=add; i+=step;
  }
  return i===line.length ? line : line.slice(0,i);
}
async function dispatch(r) {
  if (!r || typeof r!=='object' || Array.isArray(r) || r.jsonrpc!=='2.0' || typeof r.method!=='string') return {error:{code:-32600,message:'Invalid Request'}};
  if(r.method==='initialize') {
    const info=await broker('describe',{}); if(!info.tools) throw Error(info.error?.explanation || 'submission session unavailable');
    return {result:{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'bug-scan-submission',version:'1.0.0'}}};
  }
  if(r.method==='ping') return {result:{}};
  if(r.method==='tools/list') {
    const info=await broker('describe',{});if(!info.tools) throw Error(info.error?.explanation || 'submission session unavailable');return {result:info};
  }
  if(r.method==='tools/call') {
    const response=await broker(r.params?.name,r.params?.arguments || {});
    return {result:{content:[{type:'text',text:JSON.stringify(response)}],structuredContent:response,...(response.error?{isError:true}:{})}};
  }
  return {error:{code:-32601,message:'Method not found'}};
}
const lines=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
// Serialize mutations in input order, including concurrent tool calls.
let pending=Promise.resolve();
lines.on('line',(line)=>{pending=pending.then(async()=>{
  let r;
  try {
    if(Buffer.byteLength(line)>MAX_BYTES)throw Error(`request exceeds ${MAX_BYTES} bytes`);
    r=JSON.parse(line);
  } catch(e) {
    const parseError=e?.message || 'malformed JSON';
    try{await broker('submit_result',{rawResult:fitRawResult(line,parseError),parseError});}catch{}
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}})+'\n');
    return;
  }
  if(!r || typeof r!=='object' || Array.isArray(r)) {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid Request'}})+'\n');
    return;
  }
  if(r.jsonrpc!=='2.0' || typeof r.method!=='string') {
    const id=typeof r.id==='string' || typeof r.id==='number' ? r.id : null;
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32600,message:'Invalid Request'}})+'\n');
    return;
  }
  if(r.id===undefined)return;
  try {process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,...await dispatch(r)})+'\n');}
  catch(e){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,error:{code:-32603,message:`required submission MCP unavailable: ${e.message}`}})+'\n');}
}).catch((e)=>{process.stderr.write(e.message+'\n');process.exitCode=1;});});
