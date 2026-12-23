'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
// Bind native worker transcripts to the saved lease independently of how the
// Workflow renders and quotes its validated-submit command.
const markerPrefix = 'BUGSCAN_TRIAGE_V1 ';
function readTriageMarker(task) {
  return task.split(/\r?\n/).find(line => line.startsWith(markerPrefix));
}
function triageMarker(root,store,session,owner) {
  const digest=createHash('sha256').update(JSON.stringify([path.resolve(root),path.resolve(store),session,owner])).digest('hex');
  return markerPrefix + digest;
}
// Workflow spend_files2 owns transcripts; normalized headless runs are deliberately not read here.
function rows(files, messageUsd, priceSource = () => 'list') {
  const result=[];
  for (const file of files) {
    let text; try { text=fs.readFileSync(file.path,'utf8'); } catch { continue; }
    const seen=new Set(), missingIds=new Set(), usage={input_tokens:0,output_tokens:0,cache_read:0,cache_write:0};
    let task='',usd=0,model=null,started=null,ended=null,missing=0,source='list';
    for (const line of text.split('\n')) {
      let e; try { e=JSON.parse(line); } catch { continue; }
      if (!e || typeof e !== 'object') continue;
      if (e.type !== 'assistant' && !model) task+=JSON.stringify(e.message?.content || e.content || '');
      const m=e.message;
      if (e.type !== 'assistant' || !m || m.id && seen.has(m.id)) continue;
      model ||= m.model; started ||= e.timestamp; ended=e.timestamp || ended;
      const u=m.usage;
      if (!u) { if (m.id) missingIds.add(m.id); else missing++; continue; }
      if (m.id) { seen.add(m.id); missingIds.delete(m.id); }
      usage.input_tokens+=u.input_tokens || 0; usage.output_tokens+=u.output_tokens || 0;
      usage.cache_read+=u.cache_read_input_tokens || 0; usage.cache_write+=u.cache_creation_input_tokens || 0;
      if (u.input_tokens == null || u.output_tokens == null) missing++;
      usd+=messageUsd(m.model,u,e);
      if (priceSource(m.model) === 'fallback') source='fallback';
    }
    if (!model) continue;
    missing+=missingIds.size;
    const kind=/ (?:plan-context|apply-plan) \d+/.test(task) ? 'plan' : 'review';
    result.push({ ...usage,path:file.path,kind,model,usd,usd_source:source,known_input_tokens:usage.input_tokens,input_tokens:missing ? null : usage.input_tokens,
      started:started || file.created,ended:ended || file.created, workflow:true });
  }
  return result;
}
function task(file) {
  let text; try { text=fs.readFileSync(file,'utf8'); } catch { return ''; }
  function strings(v) {
    if (typeof v === 'string') return v;
    if (!v || typeof v !== 'object') return '';
    if (v.type === 'text' && typeof v.text === 'string') return v.text;
    return Object.values(v).map(strings).join('\n');
  }
  const tasks=[];
  for (const line of text.split('\n')) {
    let e; try { e=JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'assistant') break;
    if (e.type === 'user') tasks.push(strings(e.message?.content || e.content));
  }
  return tasks.join('\n');
}
module.exports={ rows,task,triageMarker,readTriageMarker };
