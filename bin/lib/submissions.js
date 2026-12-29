'use strict';
// Executor-owned validation and persistence. The stdio bridge has no database access.
const crypto = require('node:crypto');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const VERSION = 1;
const MAX_BYTES = 16 * 1024 * 1024;
class SubmissionError extends Error {
  constructor(code, message, location = null, retryable = true) { super(message); Object.assign(this, {code, location, retryable}); }
}
const SAFE_MAP_KEY = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const isSafeMapKey = (key) => typeof key === 'string' && SAFE_MAP_KEY.test(key) && !/\/\./.test(key) && !Object.hasOwn(Object.prototype, key);
const usesMapObject = (format, keys) => format === 'map' && keys.every(isSafeMapKey);
const canonical = (value) => JSON.stringify(value && typeof value === 'object' ? Array.isArray(value) ? value.map((v) => v === undefined ? null : JSON.parse(canonical(v))) : Object.fromEntries(Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => [k, JSON.parse(canonical(value[k]))])) : value);
function entryResultSchema(tasks) {
  const unique=[], seen=new Set();
  for (const t of tasks.values()) {
    const s=t.schema || {}, k=canonical(s);
    if (!seen.has(k)) { seen.add(k); unique.push(s); }
  }
  return unique.length===1 ? unique[0] : {anyOf:unique};
}
const digest = (v) => crypto.createHash('sha256').update(v).digest('hex');
// File read errors remain ordinary CLI errors; only malformed contents enter validation.
function readResult(file = 0) {
  const raw=fs.readFileSync(file,'utf8');
  try { return {result:JSON.parse(raw)}; }
  catch(e) { return {rawResult:raw,parseError:e.message}; }
}
function migrate(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS submission_sessions(id TEXT PRIMARY KEY,protocol_version INTEGER NOT NULL,repository TEXT NOT NULL,commit_sha TEXT NOT NULL,
    operation TEXT NOT NULL,owner TEXT NOT NULL,stage TEXT NOT NULL,allowed_tasks_json TEXT NOT NULL,token_hash TEXT NOT NULL,state TEXT NOT NULL,created TEXT NOT NULL,expires TEXT NOT NULL,process_json TEXT);
    CREATE TABLE IF NOT EXISTS submission_tasks(session_id TEXT NOT NULL,task_id TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,last_error_json TEXT,PRIMARY KEY(session_id,task_id));
    CREATE TABLE IF NOT EXISTS submission_attempts(id INTEGER PRIMARY KEY,session_id TEXT NOT NULL,task_id TEXT,payload_json TEXT NOT NULL,outcome_json TEXT NOT NULL,created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS submission_receipts(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,task_id TEXT NOT NULL,payload_hash TEXT NOT NULL,payload_json TEXT NOT NULL,result_json TEXT NOT NULL,created TEXT NOT NULL,UNIQUE(session_id,task_id));
    CREATE TABLE IF NOT EXISTS submission_descriptors(session_id TEXT PRIMARY KEY,kind TEXT NOT NULL,details_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS submission_progress(id INTEGER PRIMARY KEY,session_id TEXT NOT NULL,phase TEXT NOT NULL,created TEXT NOT NULL);`);
  if(!d.prepare('PRAGMA table_info(submission_sessions)').all().some((c)=>c.name==='scan_id')) {
    try { d.exec('ALTER TABLE submission_sessions ADD COLUMN scan_id INTEGER'); }
    catch(e) { if(!/duplicate column/i.test(e.message)) throw e; }
  }
  d.exec('CREATE INDEX IF NOT EXISTS submission_sessions_scan ON submission_sessions(scan_id)');
  const legacyScan="scan_id IS NULL AND stage IN ('review','plan','discovery','discovery-fix','assessment','path-audit','fix') AND operation GLOB 'scan-[0-9]*' AND operation='scan-' || CAST(substr(operation,6) AS INTEGER)";
  // An UPDATE with no matching rows still takes SQLite's write lock. Finished
  // migrations must not block ordinary startup behind an unrelated transaction.
  if(d.prepare(`SELECT 1 FROM submission_sessions WHERE ${legacyScan} LIMIT 1`).get())
    d.exec(`UPDATE submission_sessions SET scan_id=CAST(substr(operation,6) AS INTEGER) WHERE ${legacyScan}`);
}
function create({db, tx, now = () => new Date().toISOString()}) {
  const handlers = new Map();
  let server, directory, endpoint, startup;
  function open(binding, tasks, progress, format='entries') {
    if (!tasks.length || new Set(tasks.map((t) => String(t.id))).size !== tasks.length) throw Error('submission requires unique tasks');
    const id=crypto.randomUUID(), token=crypto.randomBytes(32).toString('hex');
    const expires=new Date(Date.now() + (binding.ttlMs || 60*60*1000)).toISOString();
    tx(() => {
      db().prepare('INSERT INTO submission_sessions(id,protocol_version,repository,commit_sha,operation,owner,stage,allowed_tasks_json,token_hash,state,created,expires,scan_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,VERSION,binding.repository,binding.commit,binding.operation,binding.owner,binding.stage,JSON.stringify(tasks.map((t) => String(t.id))),digest(token),'active',now(),expires,binding.scanId ?? null);
      for (const t of tasks) db().prepare('INSERT INTO submission_tasks(session_id,task_id) VALUES(?,?)').run(id,String(t.id));
    });
    handlers.set(id,{tasks:new Map(tasks.map((t) => [String(t.id),t])),progress,format});
    return {id,token,protocolVersion:VERSION};
  }
  const receipt = (r) => ({accepted:true,receiptId:r.id,sessionId:r.session_id,taskId:r.task_id,result:JSON.parse(r.result_json)});
  function status(id) {
    const s=db().prepare('SELECT * FROM submission_sessions WHERE id=?').get(id);
    if (!s) throw new SubmissionError('unknown_session','submission session does not exist',null,false);
    const tasks=db().prepare('SELECT * FROM submission_tasks WHERE session_id=? ORDER BY task_id').all(id).map((t) => {
      const r=db().prepare('SELECT * FROM submission_receipts WHERE session_id=? AND task_id=?').get(id,t.task_id);
      return {taskId:t.task_id,attempts:t.attempts,...(r?receipt(r):{accepted:false,error:t.last_error_json?JSON.parse(t.last_error_json):null})};
    });
    return {protocolVersion:VERSION,sessionId:id,state:s.state==='active' && s.expires<=now()?'expired':s.state,complete:tasks.every((t)=>t.accepted),tasks,unresolved:tasks.filter((t)=>!t.accepted).map((t)=>t.taskId)};
  }
  function active(id,token,trustedOwner) {
    const s=db().prepare('SELECT * FROM submission_sessions WHERE id=?').get(id);
    if (!s || !(trustedOwner && s.owner===trustedOwner) && (typeof token!=='string' || digest(token)!==s.token_hash)) throw new SubmissionError('unauthorized','invalid submission credentials',null,false);
    if (s.state!=='active' || s.expires<=now() || !handlers.has(id)) throw new SubmissionError('expired_session','session expired or revoked; resume the operation',null,false);
    return s;
  }
  function rejection(e,taskId=null) { return {accepted:false,taskId,error:{code:e.code || 'invalid_result',taskId,location:e.location || e.details || taskId,explanation:e.message || String(e),retryable:e.retryable !== false}}; }
  function record(id,taskId,payload,outcome) {
    db().prepare('INSERT INTO submission_attempts(session_id,task_id,payload_json,outcome_json,created) VALUES(?,?,?,?,?)').run(id,taskId,JSON.stringify(payload) ?? 'null',JSON.stringify(outcome),now());
  }
  // Call with the write lock held, after checking authorization and receipts.
  function rejectUnresolved(id,task,payload,reason) {
    const taskId=task.taskId;
    // A correction for a sibling cannot reopen a terminal task.
    if (task.error?.retryable===false) return {accepted:false,taskId,error:task.error};
    const error={...reason,taskId,retryable:reason.retryable && task.attempts<2};
    db().prepare('UPDATE submission_tasks SET attempts=MIN(3,attempts+1),last_error_json=? WHERE session_id=? AND task_id=?').run(JSON.stringify(error),id,taskId);
    const outcome={accepted:false,taskId,error};
    record(id,taskId,payload,outcome);
    return outcome;
  }
  function submitOne(id, taskId, payload, authorize) {
    const h=handlers.get(id), task=h.tasks.get(taskId);
    if (!task) return rejection(new SubmissionError('wrong_task','task is outside this session',taskId),taskId);
    const hash=digest(canonical(payload));
    try { return tx(() => {
      // Receipt lookup and authorization share the write lock with result persistence:
      // another native process may have accepted this task while this request waited.
      authorize();
      const previous=db().prepare('SELECT * FROM submission_receipts WHERE session_id=? AND task_id=?').get(id,taskId);
      if (previous) {
        const result=previous.payload_hash===hash ? {...receipt(previous),idempotent:true} : rejection(new SubmissionError('accepted_conflict','accepted results cannot be replaced',taskId,false),taskId);
        record(id,taskId,payload,result); return result;
      }
      const state=db().prepare('SELECT * FROM submission_tasks WHERE session_id=? AND task_id=?').get(id,taskId);
      if (state.attempts>=3) return rejection(new SubmissionError('attempts_exhausted','three submission attempts exhausted; resume the unfinished task',taskId,false),taskId);
      const lastError=state.last_error_json ? JSON.parse(state.last_error_json) : null;
      // Preserve cross-session idempotent retries after accepted_conflict (matching same-session receipt lookup above),
      // while keeping all other terminal non-retryable failures (e.g. search_unavailable, not_found, ownership_lost) closed.
      if (lastError?.retryable===false && lastError.code!=='accepted_conflict') return {accepted:false,taskId,error:lastError};
      db().prepare('UPDATE submission_tasks SET attempts=attempts+1 WHERE session_id=? AND task_id=?').run(id,taskId);
      // Keep the attempt and rejection diagnostics, while rolling back all handler
      // writes if validation or receipt persistence fails.
      db().exec('SAVEPOINT submission_result');
      let result;
      try {
        if (task.owns && !task.owns()) throw new SubmissionError('ownership_lost','worker no longer owns this task',taskId,false);
        // Validators may normalize their input; idempotency hashes the original submission.
        const value=task.submit(structuredClone(payload));
        if (value && typeof value.then==='function') throw Error('submission handlers must be synchronous');
        if (value?.status==='reassessment_required') {
          const error={code:value.status,location:'result.reassessment',explanation:value.instructions,retryable:true,checklist:value.checklist,duplicate_checks:value.duplicate_checks,severity:value.severity};
          db().prepare('UPDATE submission_tasks SET attempts=attempts-1,last_error_json=? WHERE session_id=? AND task_id=?').run(JSON.stringify(error),id,taskId);
          result={...value,accepted:false,taskId};
        } else {
          const row={id:crypto.randomUUID(),session_id:id,task_id:taskId,result_json:JSON.stringify(value ?? payload)};
          db().prepare('INSERT INTO submission_receipts VALUES(?,?,?,?,?,?,?)').run(row.id,id,taskId,hash,JSON.stringify(payload),row.result_json,now());
          result=receipt(row);
        }
        db().exec('RELEASE submission_result');
      } catch(e) {
        db().exec('ROLLBACK TO submission_result'); db().exec('RELEASE submission_result');
        result=rejection(e,taskId); if(state.attempts>=2) result.error.retryable=false;
        db().prepare('UPDATE submission_tasks SET last_error_json=? WHERE session_id=? AND task_id=?').run(JSON.stringify(result.error),id,taskId);
      }
      record(id,taskId,payload,result);
      return result;
    }); } catch(e) {const result=rejection(e,taskId);record(id,taskId,payload,result);return result;}
  }
  function request(id,token,method,args={},trustedOwner=null) {
    try {
      active(id,token,trustedOwner);
      const authorize=()=>active(id,token,trustedOwner);
      const h=handlers.get(id);
      if (method==='submission_status') return status(id);
      if (method==='describe') {
        const keys=[...h.tasks.keys()];
        const result=h.format==='map'
          ? (usesMapObject(h.format,keys)
            ? {type:'object',properties:Object.fromEntries([...h.tasks].map(([id,t])=>[id,t.schema || {}])),additionalProperties:false}
            : {type:'array',items:{type:'object',properties:{taskId:{type:'string',enum:keys},result:entryResultSchema(h.tasks)},required:['taskId','result'],additionalProperties:false}})
          : h.format==='id-array'
            ? {type:'array',items:{type:'object',required:['id'],properties:{id:{enum:keys.map(Number)}}}}
            : h.tasks.size===1
              ? (h.tasks.values().next().value.schema || {})
              : {type:'array',items:{type:'object',properties:{taskId:{enum:keys.flatMap((id)=>/^\d+$/.test(id)?[id,Number(id)]:[id])},result:{anyOf:[...h.tasks.values()].map((t)=>t.schema || {})}},required:['taskId','result'],additionalProperties:false}};
        return {tools:[{name:'submit_result',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},description:'Validate and persist result. Correct rejected tasks in this session; at most three attempts per task. Accepted results are immutable.',inputSchema:{type:'object',properties:{result},required:['result'],additionalProperties:false}},
          {name:'submission_status',annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},description:'Read authoritative receipts, errors and unresolved tasks.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
          ...(h.progress?[{name:'report_progress',annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},description:'Report assessment phase; does not complete work or alter verdicts.',inputSchema:{type:'object',properties:{phase:{enum:['confirming','alternatives']}},required:['phase'],additionalProperties:false}}]:[])]};
      }
      if (method==='report_progress' && h.progress) {
        if (!['confirming','alternatives'].includes(args.phase)) throw new SubmissionError('invalid_phase','phase must be confirming or alternatives','phase');
        h.progress(args.phase); db().prepare('INSERT INTO submission_progress(session_id,phase,created) VALUES(?,?,?)').run(id,args.phase,now()); return {reported:true,phase:args.phase};
      }
      if (method!=='submit_result') throw new SubmissionError('unknown_tool','unknown submission tool',null,false);
      if (args && Object.hasOwn(args,'rawResult')) throw new SubmissionError('invalid_json',`Malformed JSON: ${args.parseError}`,'result');
      if (!args || typeof args!=='object' || Array.isArray(args) || Object.keys(args).length!==1 || !Object.hasOwn(args,'result')) throw new SubmissionError('invalid_request','expected {result: ...}','result');
      let outcomes;
      if(h.format==='map') {
        if(Array.isArray(args.result)) {
          const ids=new Set(), unassigned=[], duplicate=[];
          for (const r of args.result) {
            if (!r || typeof r!=='object' || Array.isArray(r) || Object.keys(r).length!==2 || !Object.hasOwn(r,'taskId') || !Object.hasOwn(r,'result') || typeof r.taskId!=='string')
              throw new SubmissionError('invalid_request','map entry result must be [{taskId,result}]','result');
            if (!h.tasks.has(r.taskId)) unassigned.push(r.taskId);
            else if (ids.has(r.taskId)) duplicate.push(r.taskId);
            else ids.add(r.taskId);
          }
          if (unassigned.length) throw new SubmissionError('wrong_task',`unassigned files: ${unassigned.join(', ')}`,'result.taskId');
          if (duplicate.length) throw new SubmissionError('wrong_task',`duplicate files: ${duplicate.join(', ')}`,'result.taskId');
          outcomes=args.result.map((r)=>submitOne(id,r.taskId,r.result,authorize));
        } else {
          if(!args.result || typeof args.result!=='object') throw new SubmissionError('invalid_request','result must be an object keyed by owned file or [{taskId,result}]','result');
          if(Object.hasOwn(args.result,'error') && !h.tasks.has('error'))
            throw new SubmissionError('invalid_result','reviewer returned an error instead of findings','result.error');
          const bad=Object.keys(args.result).filter((key)=>!h.tasks.has(key)); if(bad.length) throw new SubmissionError('wrong_task',`unassigned files: ${bad.join(', ')}`,'result');
          outcomes=Object.entries(args.result).map(([key,value])=>submitOne(id,key,value,authorize));
        }
      } else if(h.format==='id-array') {
        if(!Array.isArray(args.result) || new Set(args.result.map((r)=>r?.id)).size!==args.result.length || args.result.some((r)=>!Number.isSafeInteger(r?.id) || !h.tasks.has(String(r.id)))) throw new SubmissionError('wrong_task','result must contain unique assigned finding ids','result.id');
        outcomes=args.result.map((r)=>submitOne(id,String(r.id),r,authorize));
      } else if (h.tasks.size===1) {const taskId=[...h.tasks.keys()][0];const payload=Array.isArray(args.result) && args.result.length===1 && String(args.result[0]?.taskId)===taskId && Object.hasOwn(args.result[0],'result') ? args.result[0].result : args.result;outcomes=[submitOne(id,taskId,payload,authorize)];}
      else {
        if (!Array.isArray(args.result)) throw new SubmissionError('invalid_request','group result must be [{taskId,result}]','result');
        const ids=new Set();
        for (const r of args.result) {
          if (!r || !Object.hasOwn(r,'result') || !h.tasks.has(String(r.taskId)) || ids.has(String(r.taskId))) throw new SubmissionError('wrong_task','unknown or duplicate taskId','result.taskId');
          ids.add(String(r.taskId));
        }
        outcomes=args.result.map((r)=>submitOne(id,String(r.taskId),r.result,authorize));
      }
      const supplied=new Set(outcomes.map((outcome)=>outcome.taskId));
      const missingLocation=(taskId)=>usesMapObject(h.format,[...h.tasks.keys()])?`result.${taskId}`:'result';
      const st=supplied.size===h.tasks.size ? status(id) : tx(()=>{
        authorize();
        for(const task of status(id).tasks) if(!task.accepted && !supplied.has(task.taskId)) {
          const error={code:task.attempts>=3?'attempts_exhausted':'missing_task',location:missingLocation(task.taskId),explanation:'No result supplied for this unresolved task',retryable:true};
          outcomes.push(rejectUnresolved(id,task,null,error));
        }
        return status(id);
      });
      const rejected=outcomes.find((outcome)=>!outcome.accepted);
      const retryable=st.state==='active' && st.tasks.some((t)=>!t.accepted && t.attempts<3 && t.error?.retryable!==false);
      if (rejected && outcomes.every(o=>o.accepted || o.status==='reassessment_required'))
        return {accepted:false,status:'reassessment_required',sessionId:id,outcomes,unresolved:st.unresolved};
      return {accepted:st.complete && !rejected,sessionId:id,outcomes,unresolved:st.unresolved,...(rejected && st.complete?{error:rejected.error}:st.complete?{}:{error:{code:'incomplete_submission',location:'result',explanation:'Correct rejected or missing tasks using these per-task outcomes.',retryable}})};
    } catch(e) {
      const result=rejection(e);
      if (handlers.has(id)) {
        if(method==='submit_result' && !['unauthorized','expired_session'].includes(e.code)) {
          try { tx(()=>{
            active(id,token,trustedOwner);
            const unresolved=status(id).tasks.filter((t)=>!t.accepted);
            result.unresolved=unresolved.map((t)=>t.taskId);
            result.error.retryable=result.error.retryable && unresolved.some((t)=>t.attempts<2 && t.error?.retryable!==false);
            result.outcomes=unresolved.map((task)=>rejectUnresolved(id,task,args,result.error));
            record(id,null,args,result);
          }); } catch(error) { return rejection(error); }
        } else record(id,null,args,result);
      }
      return result;
    }
  }
  function listen() {
    // Concurrent lanes must wait for permissions to be installed before use.
    return startup ??= startBroker().catch(error=>{ close(); throw error; });
  }
  async function startBroker() {
    directory=fs.mkdtempSync(path.join(os.tmpdir(),'bug-scan-submit-')); fs.chmodSync(directory,0o700);
    endpoint=path.join(directory,'broker.sock');
    server=net.createServer((socket)=> {
      let input='', handled=false; socket.setEncoding('utf8'); socket.setTimeout(30000,()=>socket.destroy());
      socket.on('error',()=>{});
      socket.on('data',(chunk)=> {
        if (handled) return;
        input+=chunk;
        if (Buffer.byteLength(input)>MAX_BYTES) {handled=true;input='';socket.destroy();return;}
        const at=input.indexOf('\n'); if(at<0) return;
        handled=true;
        const line=input.slice(0,at); input='';
        try { const r=JSON.parse(line); socket.end(JSON.stringify(request(r.sessionId,r.token,r.method,r.args))+'\n'); }
        catch { socket.end(JSON.stringify(rejection(new SubmissionError('invalid_request','malformed broker request')))+'\n'); }
      });
    });
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(endpoint,resolve);});
    fs.chmodSync(endpoint,0o600); server.unref(); return endpoint;
  }
  function finish(id,processOutcome) {
    const complete=status(id).complete;
    db().prepare("UPDATE submission_sessions SET state=?,process_json=? WHERE id=? AND state='active'").run(complete?'completed':'expired',JSON.stringify(processOutcome || {}),id);
    handlers.delete(id); return status(id);
  }
  function inspect({session=null,operation=null}={},payloads=false) {
    const sessions=db().prepare(`SELECT id,protocol_version,repository,commit_sha,operation,scan_id,owner,stage,allowed_tasks_json,state,created,expires,process_json FROM submission_sessions WHERE (? IS NULL OR id=?) AND (? IS NULL OR operation=?) ORDER BY created`).all(session,session,operation,operation);
    return sessions.map((s)=>({...s,...status(s.id),...(payloads?{attempts:db().prepare('SELECT * FROM submission_attempts WHERE session_id=? ORDER BY id').all(s.id),receipts:db().prepare('SELECT * FROM submission_receipts WHERE session_id=?').all(s.id)}:{})}));
  }
  function recover(cacheKey) {
    const row=db().prepare("SELECT r.result_json FROM submission_receipts r JOIN submission_descriptors d ON d.session_id=r.session_id WHERE d.kind='analysis-cache' AND json_extract(d.details_json,'$.cacheKey')=? ORDER BY r.created DESC LIMIT 1").get(cacheKey);
    return row?JSON.parse(row.result_json):null;
  }
  function restore(id,owner,tasks) {
    const session=db().prepare('SELECT * FROM submission_sessions WHERE id=? AND owner=?').get(id,owner);
    if(!session) throw new SubmissionError('ownership_lost','unknown native submission session',null,false);
    const allowed=JSON.parse(session.allowed_tasks_json);
    if(tasks.length!==allowed.length || tasks.some((t)=>!allowed.includes(String(t.id)))) throw new SubmissionError('wrong_task','native session tasks changed',null,false);
    handlers.set(id,{tasks:new Map(tasks.map((t)=>[String(t.id),t]))});
    return (args)=>request(id,null,'submit_result',args,owner);
  }
  function revoke(operation) { db().prepare("UPDATE submission_sessions SET state='revoked' WHERE state='active' AND operation=?").run(operation); }
  function revokeScan(scanId) { db().prepare("UPDATE submission_sessions SET state='revoked' WHERE state='active' AND scan_id=?").run(scanId); }
  function close() {
    const socketServer=server,dir=directory;
    startup=server=directory=endpoint=undefined;
    if(socketServer) socketServer.close();
    if(dir) fs.rmSync(dir,{recursive:true,force:true});
  }
  return {open,restore,inspect,recover,request,status,listen,finish,revoke,revokeScan,close,isSafeMapKey,usesMapObject};
}
module.exports={VERSION,MAX_BYTES,SubmissionError,isSafeMapKey,usesMapObject,canonical,readResult,migrate,create};
