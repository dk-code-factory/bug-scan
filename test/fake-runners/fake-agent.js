#!/usr/bin/env node
'use strict';
// Stand-in for an agent CLI in tests: `fake-agent.js <runner> <the CLI's argv...>`. Reads the prompt the
// way that CLI would get it, answers like a reviewer/triager/planner would, and prints the CLI's own
// JSON output shape with token usage. Env: FAKE_LOG (argv log), FAKE_BAD_ONCE (dir: first review reply
// is invalid once), FAKE_SLEEP_MS (delay before answering),
// FAKE_FAIL (exit 1 with this message, as a CLI does on a bad model or auth).
const fs = require('fs');
const path = require('path');

const [runner, ...args] = process.argv.slice(2);
if (args.includes('--version')) { console.log(`fake-${runner} 1.0.0`); process.exit(0); }
if (process.env.FAKE_FAIL) { console.error(process.env.FAKE_FAIL); process.exit(1); }
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${runner} ${args.filter((a) => a.length < 200).join(' ')}\n`);
if (process.env.FAKE_CWD_LOG) fs.appendFileSync(process.env.FAKE_CWD_LOG, `${runner}\t${process.cwd()}\n`);

function promptText() {
  if (['claude', 'codex'].includes(runner)) return fs.readFileSync(0, 'utf8');
  if (runner === 'opencode') return args[args.length - 1];
  return args[args.indexOf('-p') + 1];
}
let prompt = promptText();
const indirect = prompt.match(/^Read the file (\S+) completely/);
if (indirect) prompt = fs.readFileSync(indirect[1], 'utf8');
// Route the original task after the runner's read-only permission preamble.
if (prompt.startsWith(`Read-only ${runner} worker permissions:\n`)) {
  prompt = prompt.slice(prompt.indexOf('\n\n') + 2);
}
if (process.env.FAKE_PROMPT_DIR) {
  fs.mkdirSync(process.env.FAKE_PROMPT_DIR, { recursive: true });
  const n = fs.readdirSync(process.env.FAKE_PROMPT_DIR).length + 1;
  fs.writeFileSync(path.join(process.env.FAKE_PROMPT_DIR, `${String(n).padStart(3, '0')}-${process.pid}-${Math.random().toString(36).slice(2, 6)}-${runner}.txt`), prompt);
}

function answer() {
  if (prompt.startsWith('Repository operating memo at ')) return JSON.stringify({text:'One scheduled worker',questions:['Any overrides?']});
  const performance = require('./performance')(prompt);
  if (performance !== null) return performance;
  if (/^PING/.test(prompt)) return 'PONG';
  if (/^BUGSCAN_VERIFICATION /.test(prompt)) return process.env.FAKE_VERIFICATION || JSON.stringify({verdict:'false_positive',note:'Pinned source checked',issue:null});
  if (prompt.includes('DIRECTORY DIGEST')) return 'Here is the plan:\n```json\n{"units": [{"name": "net", "globs": ["src/net/"], "priority": 10, "hint": "buffers"}]}\n```';
  if (prompt.startsWith('INGESTION BENCHMARK VERIFY ')) {
    const realMatch = process.env.FAKE_INGESTION_VERIFY_REAL || 'alpha_1';
    const re = new RegExp(realMatch);
    const outLines = [];
    for (const line of prompt.split(/\r?\n/)) {
      const m = line.match(/^(C\d+)\s*\|/);
      if (!m) continue;
      const isReal = re.test(line);
      outLines.push(`${m[1]} | ${isReal ? 'real' : 'false_positive'} | ${isReal ? 'verified defect' : 'safe code'}`);
    }
    return outLines.join('\n');
  }
  if (prompt.startsWith('Find problems in this code.\n') && prompt.includes('<place> | <severity> | <short description>')) {
    const chunkMatch = prompt.match(/=== .+ \(lines (\d+)-(\d+) of \d+\) ===/);
    if (chunkMatch && process.env.FAKE_CHUNK_SPLIT_ERROR) {
      return `CHUNK_SPLIT_ERROR | ${process.env.FAKE_CHUNK_SPLIT_ERROR}`;
    }
    const hasTarget = /^Target file:\s*([^\s(]+)/m.exec(prompt);
    const hasFile = /^File:\s*([^\s(]+)/m.exec(prompt);
    const mode = chunkMatch && hasTarget ? 'func-chunks-with-tools'
      : chunkMatch ? 'func-chunks-no-tools'
      : hasTarget ? 'inline-with-tools'
      : 'inline-isolated';
    const counts = process.env.FAKE_INGESTION_MODE_COUNTS ? JSON.parse(process.env.FAKE_INGESTION_MODE_COUNTS) : null;
    const n = counts && Object.hasOwn(counts, mode) ? Number(counts[mode]) : 1;
    const placeFile = hasTarget ? hasTarget[1].trim() : hasFile ? hasFile[1].trim() : 'code';
    const offset = process.env.FAKE_INGESTION_MODE_OFFSETS ? Number(JSON.parse(process.env.FAKE_INGESTION_MODE_OFFSETS)[mode] || 0) : 0;
    const chunkStart = chunkMatch ? Number(chunkMatch[1]) : 1;
    const chunkEnd = chunkMatch ? Number(chunkMatch[2]) : Infinity;
    const baseLine = chunkStart + offset;
    const prefix = process.env.FAKE_INGESTION_MODE_PREFIXES ? (JSON.parse(process.env.FAKE_INGESTION_MODE_PREFIXES)[mode] || 'alpha') : 'alpha';
    const words = ['overflow', 'underflow', 'leak', 'uaf', 'race', 'nullref', 'deadlock', 'truncation', 'bypass', 'stale', 'corrupt', 'doublefree', 'oom', 'timeout', 'mismatch', 'uninit'];
    const chunkTag = words[Math.floor(chunkStart / 100) % words.length];
    const outLines = [];
    for (let i = 0; i < n; i++) {
      const line = Math.min(chunkEnd, baseLine + i * 20);
      const endLine = Math.min(chunkEnd, line + 4);
      const place = i % 2 === 0 ? `${placeFile}:${line}` : `${placeFile}:${line}-${endLine}`;
      outLines.push(`${place} | high | ${prefix}_${chunkTag}_${words[(i + 3) % words.length]} at line ${line}`);
    }
    return outLines.join('\n');
  }
  const objKeys = prompt.match(/^Reply with exactly one JSON object[^\n]*\n(\{.*\})$/m);
  if (objKeys) {
    const keys = Object.keys(JSON.parse(objKeys[1].replace(/\[ \]/g, '[]')));
    const fixing = prompt.includes('rejected by its validator');
    const bad = process.env.FAKE_BAD_ONCE && !fixing && keys.some((k) => k.endsWith('buf.c')) && !fs.existsSync(path.join(process.env.FAKE_BAD_ONCE, 'done'));
    if (bad) fs.writeFileSync(path.join(process.env.FAKE_BAD_ONCE, 'done'), '1');
    const o = process.env.FAKE_REVIEW_REFUSAL ? {error:'No review was performed.'} : {};
    for (const k of keys) {
      const opaqueBuf = /^item-\d+$/.test(k) && new RegExp(`=== CODE \\(${k};[^\\n]*\\n(?:(?!=== )[\\s\\S])*?free\\(b\\); b\\[0\\]=1;`).test(prompt);
      o[k] = (k.endsWith('buf.c') || opaqueBuf) ? [{ line: 1, severity: bad ? 'bad' : 'high', type: 'memory-safety', category: 'use-after-free',
        severity_justification:'A normal request writes to released memory.', title: 'write after free in f', detail: 'b freed then written', evidence: 'buf.c:1', confidence: 0.9 }] : [];
    }
    return `Reviewed.\n${JSON.stringify(o)}`;
  }
  const arr = prompt.match(/^(\[\{"id":.*\}\])$/m);
  if (arr) {
    const tmpl = JSON.parse(arr[1]);
    // a tracker search is reported as done only when this "agent" was started with network access
    const net = args.includes('sandbox_workspace_write.network_access=true') || runner !== 'codex';
    return JSON.stringify(tmpl.map(({ id, issue_search: s }) => ({ id, verdict: 'real', severity: 'medium', type: 'logic', fix_loc: 2, issue: null,
      issue_search: Object.fromEntries(Object.keys(s || {}).map((t) => [t, net ? { status: 'done', queries: ['q1', 'q2'] } : { status: 'failed', error: 'error connecting to api.github.com' }])),
      note: `checked #${id}` })));
  }
  return 'I could not understand the task.';
}

let text = answer();
const U = { in: 1000, out: 200, cache: 500 };
async function emit() {
  const MCP=require('./mcp-client');
  const server=MCP.config(runner,args);
  const skip = process.env.FAKE_MISS_FIRST && !prompt.includes('Previous worker exited without a receipt');
  if (skip) console.error('private diagnostic sample');
  if(server && !skip && !process.env.FAKE_NO_SUBMISSION) {
    const c=await MCP.client(server);
    try {
      for(let attempt=0;attempt<3;attempt++) {
        let result;try{result=/^(PERFORMANCE ASSESSMENT|BUG TRIAGE)/.test(prompt)?require('../../bin/lib/performance').extractAssessment(text):require('../../bin/lib/runners').extractJson(text);}catch{result=null;}
        if(attempt===0 && process.env.FAKE_INJECT_REJECTION) result=null;
        const response=await c.request('tools/call',{name:'submit_result',arguments:{result}});
        const outcome=response.structuredContent;
        if(outcome.accepted) {if(process.env.FAKE_CRASH_AFTER_ACCEPT)process.exit(7);break;}
        if(outcome.status==='reassessment_required') {
          for(const pending of outcome.outcomes.filter(o=>o.checklist)) {
            if (Array.isArray(result[pending.taskId])) {
              for(const item of pending.duplicate_checks || []) {
                result[pending.taskId][item.index].duplicate_check={answer:'yes',of:item.matches[0].ref,explanation:'Same write to the same freed buffer.'};
              }
              for(const item of pending.checklist) {
                const row=result[pending.taskId][item.index];
                row.reassessment=item.checklist.map(question=>({question,answer:'yes',explanation:'Verified fixture impact.'}));
                if(process.env.FAKE_DISCOVERY_DOWNGRADE) {
                  row.reassessment[1]={question:item.checklist[1],answer:'no'};
                  Object.assign(row,{severity:'low',severity_justification:'Caller constraints exclude the affected input.',
                    revised_title:'Write follows buffer release on invalid input',revised_detail:'The caller rejects this input before reaching the write.'});
                }
              }
              continue;
            }
            const row=Array.isArray(result)?result.find(r=>String(r.taskId)===pending.taskId).result:result;
            row.reassessment=pending.checklist.map(question=>({question,answer:'yes',explanation:'Verified fixture impact.'}));
          }
          text=JSON.stringify(result);
          continue;
        }
        if(process.env.FAKE_CRASH_AFTER_REJECT)process.exit(8);
        if(process.env.FAKE_SUBMISSION_REJECTION_GATE){const gate=process.env.FAKE_SUBMISSION_REJECTION_GATE;fs.writeFileSync(gate+'.started','1');await new Promise((resolve)=>{const poll=setInterval(()=>{if(fs.existsSync(gate+'.release')){clearInterval(poll);resolve();}},10);});}
        prompt+=`\nPrevious attempt failed validation: ${JSON.stringify(outcome)}\nSubmission rejected: ${JSON.stringify(outcome)}\nYour previous answer was rejected by its validator. Correct it.`;
        text=answer();
      }
    } finally {c.close();}
  }
  if(process.env.FAKE_EMPTY_FINAL) text='';
  if(process.env.FAKE_FALSE_SUCCESS) text='All work successfully submitted.';
  switch (runner) {
    case 'claude':
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0.05,
        usage: { input_tokens: U.in, output_tokens: U.out, cache_read_input_tokens: U.cache, cache_creation_input_tokens: 0 }, modelUsage: { 'claude-sonnet-5-5': {} } }));
      break;
    case 'codex':
      for (const e of [{ type: 'thread.started', thread_id: 't' }, { type: 'turn.started' },
        { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text } },
        { type: 'turn.completed', usage: { input_tokens: U.in + U.cache, cached_input_tokens: U.cache, output_tokens: U.out } }]) console.log(JSON.stringify(e));
      break;
    case 'agy':
      console.log(JSON.stringify({ response: text, status: 'success', usage: { input_tokens: U.in + U.cache, output_tokens: U.out, cache_read_tokens: U.cache } }));
      break;
    case 'copilot':
      console.log(JSON.stringify({ type: 'session.start' }));
      console.log(JSON.stringify({ type: 'assistant.message', data: { content: text } }));
      break;
    case 'cursor':
      console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { inputTokens: U.in, outputTokens: U.out, cacheReadTokens: U.cache } }));
      break;
    case 'opencode':
      console.log(JSON.stringify({ type: 'step_start', part: {} }));
      console.log(JSON.stringify({ type: 'text', part: { text } }));
      console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input: U.in, output: U.out, reasoning: 0, cache: { read: U.cache, write: 0 } }, cost: 0.02 } }));
      break;
    default:
      console.log(text);
  }
}
const ms = Number(process.env.FAKE_SLEEP_MS || 0);
const gate = process.env.FAKE_WORKER_GATE;
const barrier = process.env.FAKE_WORKER_BARRIER;
if (barrier) {
  const kind = prompt.startsWith('PERFORMANCE DISCOVERY') ? 'discovery' : prompt.startsWith('PERFORMANCE PATH AUDIT') ? 'path-audit' : 'work';
  const parties = JSON.parse(process.env.FAKE_WORKER_PARTIES || '{}')[kind] || 1;
  fs.mkdirSync(barrier, { recursive: true });
  fs.writeFileSync(path.join(barrier, `${kind}-${process.pid}`), '');
  const deadline = setTimeout(() => { console.error(`fake ${kind} barrier timed out`); process.exit(1); }, 10000);
  const poll = setInterval(() => {
    if (fs.readdirSync(barrier).filter((name) => name.startsWith(`${kind}-`)).length < parties) return;
    clearInterval(poll); clearTimeout(deadline); emit();
  }, 10);
} else if (gate && (!process.env.FAKE_WORKER_GATE_MATCH || prompt.includes(process.env.FAKE_WORKER_GATE_MATCH))) {
  fs.appendFileSync(`${gate}.started`, `${process.pid}\n`);
  const deadline = setTimeout(() => { console.error('fake worker gate timed out'); process.exit(1); }, 10000);
  const poll = setInterval(() => {
    if (!fs.existsSync(`${gate}.release`)) return;
    clearInterval(poll); clearTimeout(deadline); emit();
  }, 10);
} else if (ms) setTimeout(emit, ms); else emit();
