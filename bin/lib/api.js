'use strict';
const limits = require('./failure-limits');
const fs = require('node:fs');
const SUBMISSIONS = require('./submissions');
const VIEW = require('./performance-findings');
const { fail, checkSelection } = require('./stages');
function create(h) {
  const {db,stages,getScan,isPerf,scanSpec} = h;
  const envelope = (x) => ({apiVersion:1,jobs:[],nextActions:[],...x});
  const scanOf = (f) => {
    if (!f.scan) fail('scan_required','--scan is required');
    const s = h.scanByRef(f.scan); if (!s || s.status === 'deleted') fail('not_found',`unknown scan ${f.scan}`); return s;
  };
  const scanLabel = (f) => {
    const labels = h.listFlag(f.label) || [];
    if (labels.some((l) => /^\d+$/.test(l))) fail('invalid_label','--label: a label cannot be a number (numbers are scan ids)');
    return labels[0] || null;
  };
  function scanStatus(scan) {
    const approvals=db().prepare("SELECT operation,stage FROM cost_stages WHERE operation=? AND status='pending' ORDER BY created")
      .all(`scan-${scan.id}`).map(r=>({command:'cost',args:['approve',r.operation,r.stage]}));
    const jobs=stages.list(scan);
    const jobApprovals=jobs.flatMap((j) => j.nextActions.filter((a) => a.command==='cost'));
    const opts = JSON.parse(scan.options_json || '{}');
    return {scanId:scan.id,type:isPerf(scan)?'perf':'bugs',commit:scan.commit_sha,status:scan.status,
      ...(opts.ingestion ? {ingestion:opts.ingestion} : {}),
      submissions:h.submissions.inspect({operation:`scan-${scan.id}`}),profile:scan.profile_name,files:db().prepare('SELECT state,COUNT(*) count FROM files WHERE scan_id=? GROUP BY state').all(scan.id),
      ...(isPerf(scan) ? {performance:h.perf.areas(scan)} : {
        duplicates:db().prepare(`SELECT x.finding_id findingId,COALESCE(f.manual_duplicate_of,json_extract(o.payload_json,'$.discovery.duplicate_of')) duplicate_of
          FROM seen x JOIN findings f ON f.id=x.finding_id LEFT JOIN finding_observations o USING(scan_id,finding_id)
          WHERE x.scan_id=? AND f.triage='duplicate' ORDER BY x.finding_id`).all(scan.id),
      }),
      findings:db().prepare('SELECT COUNT(*) count FROM seen WHERE scan_id=?').get(scan.id).count,jobs,
      nextActions:['closed','superseded'].includes(scan.status) ? [] : isPerf(scan) && h.perf.areas(scan).selection_required ? h.perf.areas(scan).nextActions : scan.status === 'done' ? [...jobApprovals,...(jobApprovals.length ? [{command:'resume',args:['--scan',String(scan.id)]}] : []),{command:'findings',args:['list','--scan',String(scan.id)]}] : [...approvals,...jobApprovals,{command:'resume',args:['--scan',String(scan.id)]}]};
  }
  async function scan(a) {
    h.rejectSpecFlags(a.f,'scan');
    const type = a.f.type || 'bugs';
    if (!['bugs','perf'].includes(type)) fail('invalid_type','--type must be bugs or perf');
    const label = scanLabel(a.f);
    let p,template;
    if (a.f.profile) p=h.runnableProfile(a.f.profile);
    else {
      const def = h.defaultProfileRef();
      if (def) { const candidate=h.runnableProfile(def); template=candidate.spec; if ((isPerf({profile_id:candidate.id})?'perf':'bugs') === type) p=candidate; }
      if (!p) {
        const rr=h.hostModel();
        if (!template?.model && !rr.model) fail('configuration_required','configure a scan profile or select a host runner/model; benchmarking is optional');
        const spec=h.specFromFlags({prompt:type==='perf'?'performance':'default',model:template?.model || rr.model,effort:template?.effort || rr.effort,type,stage:'scan'}).spec;
        if (template) {
          spec.chunkKb=template.chunkKb;spec.scope=structuredClone(template.scope);spec.runnerArgs=structuredClone(template.runnerArgs || []);
          spec.dismissedContext=template.dismissedContext;spec.validationConcurrency=template.validationConcurrency;
        }
        p = a.f['dry-run'] ? {name:`${type}-${spec.runner}`,spec} : h.registerSpec(`${type}-${spec.runner}`,spec,{promptSource:type==='perf'?'performance':'default'}).p;
      }
    }
    if ((!!p.spec.performance !== (type==='perf')) || (p.spec.stage && p.spec.stage !== 'scan')) fail('invalid_profile',`profile is not a ${type} scan profile`);
    const commit=h.git(['rev-parse','--verify',`${a.f.commit || 'HEAD'}^{commit}`]).trim();
    const extraScanArgs = ['--type', type, ...(p.id ? ['--profile', `#${p.id}`] : [])];
    let ing = null;
    if (type === 'bugs') {
      ing = h.ingestion.resolve(db, { runner: p.spec.runner, model: p.spec.model, effort: p.spec.effort || null, flag: a.f.ingestion, extraScanArgs });
      if (ing.assessment_required) {
        if (a.f['require-ingestion']) {
          fail('ingestion_assessment_required', ing.advisory, { ingestion: ing, choices: ing.choices, nextActions: ing.nextActions });
        }
        if (!a.f.json && !a.f['dry-run'] && !a.f.prepare && process.stdin.isTTY && process.stdout.isTTY) {
          const choice = await h.promptIngestionChoice(ing);
          if (choice === 'run_benchmark') {
            await h.runIngestionBenchmark({ pos: ['benchmark'], f: { commit, user: true } }, { runner: p.spec.runner, model: p.spec.model, effort: p.spec.effort || null });
            ing = h.ingestion.resolve(db, { runner: p.spec.runner, model: p.spec.model, effort: p.spec.effort || null, extraScanArgs });
          } else {
            a = { ...a, f: { ...a.f, ingestion: 'default' } };
            ing = h.ingestion.resolve(db, { runner: p.spec.runner, model: p.spec.model, effort: p.spec.effort || null, flag: 'default', extraScanArgs });
          }
        }
      }
    }
    const opts=h.optsFromProfile(p,a.f);
    if (a.f['dry-run']) {
      // Keep these replay flags in sync with optsFromProfile, createScan and
      // runScan. The action substitutes pinned identifiers and omits --dry-run.
      const args=['--type',type,'--commit',commit];
      if (p.id) args.push('--profile',`#${p.id}`);
      for (const key of ['label','force-path','incremental-from','hot-paths','concurrency','max-usd','max-5h-pct','threshold-usd','ingestion',...limits.names]) {
        for (const value of [].concat(a.f[key] ?? [])) args.push(key==='threshold-usd'?'--approval-threshold-usd':`--${key}`,String(value));
      }
      for (const key of ['force','replan','prepare','detach','json','require-ingestion']) if (a.f[key]) args.push(`--${key}`);
      return {type,commit,profile:p.name,status:'preview',...(ing?{ingestion:ing}:{}),nextActions:[{command:'scan',args},...(ing?.assessment_required?ing.nextActions:[])]};
    }
    let created;
    h.tx(() => {
      const existing=db().prepare("SELECT * FROM scans WHERE kind='scan' AND profile_hash=? AND status IN ('active','stopped') ORDER BY id DESC LIMIT 1").get(p.hash);
      if (existing) fail('already_exists',`scan ${existing.id} already exists at ${existing.commit_sha}`,{scanId:existing.id,nextActions:[{command:'resume',args:['--scan',String(existing.id)]},{command:'restart',args:['--scan',String(existing.id)]}]});
      created=h.createScan(a.f,opts,p,{commit,label});
    });
    const s=created.scan;
    if (!a.f.prepare && s.status==='active') { try { await h.runScan(s,a.f); } catch(e) { e.details={...(e.details || {}),scanId:s.id,nextActions:[...(e.details?.nextActions || []),{command:'resume',args:['--scan',String(s.id)]}]}; throw e; } }
    return scanStatus(getScan(s.id));
  }
  async function copyScan(command,a) {
    const label = scanLabel(a.f);
    const source=scanOf(a.f), p=h.runnableProfile(`#${source.profile_id}`);
    const commit=command==='repeat'?source.commit_sha:h.git(['rev-parse','--verify',`${a.f.commit || 'HEAD'}^{commit}`]).trim();
    if (a.f['dry-run']) return {scanId:source.id,type:isPerf(source)?'perf':'bugs',commit,status:'preview'};
    if (h.pidAlive(source.workflow_task)) fail('already_running','stop the source scan before restarting or repeating it');
    const created=command==='repeat'?{scan:h.repeatScan(source,a.f)}:h.tx(() => {
      const current=getScan(source.id);
      if (current.status==='deleted') fail('not_found',`unknown scan ${source.id}`);
      if (h.pidAlive(current.workflow_task)) fail('already_running','stop the source scan before restarting it');
      const other=db().prepare("SELECT id FROM scans WHERE kind='scan' AND profile_hash=? AND id!=? AND status IN ('active','stopped') LIMIT 1").get(p.hash,source.id);
      if (other) fail('already_exists',`scan ${other.id} already exists for this profile`);
      const opts=h.optsFromProfile(p,a.f,JSON.parse(current.options_json));
      const replacement=h.createScan(a.f,opts,p,{commit,label});
      db().prepare("UPDATE scans SET status='superseded',updated=? WHERE id=? AND status IN ('active','stopped')").run(h.now(),source.id);
      return replacement;
    });
    if (!a.f.prepare) await h.runScan(created.scan,a.f);
    return scanStatus(getScan(created.scan.id));
  }
  async function advance(a) {
    const s=scanOf(a.f), result=stages.prepare(s,a.f);
    if (a.f['dry-run']) return result;
    const j=(!a.f.prepare && result.status!=='completed') ? await stages.run(result.jobId,a.f) : result;
    return {scanId:s.id,selection:j.selection,jobs:[j],nextActions:j.nextActions};
  }
  async function control(command,a) {
    if (!!a.f.job === !!a.f.scan) fail('target_required',`use ${command} --job job-N or --scan N`);
    if (a.f.job) {
      const j=command==='status'?stages.status(a.f.job):command==='stop'?stages.stop(a.f.job,!!a.f.now):await stages.run(a.f.job,a.f);
      return {scanId:j.scanId,jobs:[j],nextActions:j.nextActions};
    }
    let s=scanOf(a.f);
    if (command==='resume' && isPerf(s) && a.f['hot-paths']) { h.perf.selectAreas(s,a.f['hot-paths']); s=getScan(s.id); }
    if (command==='stop') {
      await h.legacy('stop',{...a,pos:[]});
    } else if (command==='resume') {
      let launched=false;
      if (s.status!=='done' && !h.pidAlive(s.workflow_task)) {
        await h.legacy('continue',{pos:[],f:{...a.f,scan:String(s.id)}});
        if (!a.f.prepare) { await h.runScan(getScan(s.id),a.f); launched=true; }
      }
      const blocked=[];
      for (const j of stages.list(s)) if (j.status!=='completed' && j.status!=='running') {
        try {
          const res=await stages.run(j.jobId,a.f);
          if (!a.f.detach || ['queued','running','completed'].includes(res.status)) launched=true;
        } catch (e) {
          if (e.code !== 'approval_required') throw e;
          blocked.push(e);
        }
      }
      if (blocked.length && !launched) {
        const actions=blocked.flatMap((e) => (e.details?.nextActions || []).filter((n) => n.command==='cost'));
        fail('approval_required',blocked.map((e) => e.message).join('; '),{
          scanId:s.id,
          blocked:blocked.map((e) => ({jobId:e.details?.jobId,stage:e.details?.stage})),
          nextActions:[...actions,{command:'resume',args:['--scan',String(s.id)]}]
        });
      }
    }
    return scanStatus(getScan(s.id));
  }
  async function findings(a) {
    const [sub='list',id]=a.pos;
    const aliases={update:'triage',confirm:'confirm',retype:'retype',link:'link',unlink:'unlink','sync-issues':'issues-sync'};
    if (aliases[sub]) {
      const f={...a.f}; let pos=a.pos.slice(1);
      if (sub==='update') {f.set=h.listFlag(f.triage)?.[0]; delete f.triage;}
      if (['confirm','retype'].includes(sub)) {f.set=pos.shift() || f.set;}
      return legacy(aliases[sub],{pos,f});
    }
    if (sub==='duplicates') return legacy('dupes',{pos:a.pos.slice(1),f:a.f});
    if (!['list','show'].includes(sub)) fail('invalid_command','findings list|show|update|confirm|retype|duplicates|link|unlink|sync-issues');
    const s=scanOf(a.f);
    const triageReady = !isPerf(s) && a.f['ready-for']==='triage';
    const {profile,...flags} = {...a.f,...(sub==='show'?{ids:id}:{})};
    const config = triageReady ? stages.profile(s,{...flags,profile},'triage') : undefined;
    if (sub==='show' && id===undefined) fail('invalid_selection','findings show requires a finding ID');
    let rows=stages.load(s,{...flags,profile},config);
    if (sub==='show' && !rows.length) fail('not_found',`finding ${id} not observed in scan ${s.id}`);
    if (isPerf(s)) rows=VIEW.select(rows.map((r)=>h.perf.findingView({...stages.observe(s,r.id),...r},h.perf.details(r.id,s.id))),a.f);
    checkSelection(flags.ids,rows);
    if (a.f.limit !== undefined) {
      const limit=Number(a.f.limit); if (!Number.isInteger(limit)||limit<1) fail('invalid_selection','--limit must be positive'); rows=rows.slice(0,limit);
    }
    const manual=db().prepare('SELECT triage,confirmation FROM findings WHERE id=?');
    const results=rows.map((r) => {
      const m=manual.get(r.id);
      const state=stages.state(s,r.id,{...flags,profile:triageReady?profile:undefined},config,r);
      const verdict=({real:'confirmed',false_positive:'false_positive',wontfix:'wontfix',unsure:'open'})[state.triage?.result?.verdict];
      return {...stages.observe(s,r.id),...r,triage:m.triage==='duplicate'?m.triage:verdict || m.triage,
        annotations:{triage:m.triage,confirmation:m.confirmation,type:r.type},reported_as:r.reported_as,stages:state,
        ...(sub==='show'?{history:stages.history(s,r.id)}:{})};
    });
    return {scanId:s.id,type:isPerf(s)?'perf':'bugs',results,count:results.length};
  }
  function config(a) {
    const [sub='show',key,value]=a.pos;
    if (!['show','set','unset'].includes(sub)) fail('invalid_command','config show|set|unset');
    const flags = {json:true};
    if (sub!=='show') {
      if (!!a.f.user===!!a.f.repo) fail('invalid_configuration','choose --user or --repo');
      if (a.pos.length !== (sub==='set'?3:2)) fail('invalid_configuration','config set requires a key and value, unset requires a key');
      const setting = sub==='unset'?'inherit':value;
      if (key==='cost.approval-threshold-usd') Object.assign(flags,{user:a.f.user,repo:a.f.repo,'threshold-usd':setting});
      else {
        const name = limits.names.find(name => key==='run.'+name);
        if (!name) fail('invalid_configuration','supported keys: cost.approval-threshold-usd, '+limits.names.map(n=>'run.'+n).join(', '));
        limits.set(db,name,setting,a.f.user);
      }
    }
    return legacy('cost-config',{pos:[],f:flags,includeLimits:true});
  }
  async function cost(a) {
    const [sub='status',ref,stage]=a.pos;
    if (sub==='estimate') {
      const s=scanOf(a.f);
      if (!a.f.to) a.f.to='end';
      const result=stages.prepare(s,{...a.f,'dry-run':true}); return result;
    }
    if (sub==='approve' && /^job-\d+$/.test(ref || '')) {
      const j=stages.job(ref);
      const rows=db().prepare("SELECT * FROM cost_stages WHERE operation=? AND status='pending'").all(ref);
      if (stage && !rows.some((r) => r.stage===stage)) fail('not_found','no pending approval for that stage');
      if (!stage && rows.length!==1) fail('stage_required','name the pending stage to approve',rows.map((r) => r.stage));
      const selected=stage || rows[0].stage;
      db().prepare("UPDATE cost_stages SET status='approved',approved=? WHERE operation=? AND stage=? AND status='pending'").run(h.now(),ref,selected);
      return {scanId:j.scan_id,approved:{jobId:ref,stage:selected},nextActions:[{command:'resume',args:['--job',ref]}]};
    }
    if (sub==='status' && (a.f.job || a.f.scan)) {
      const operations=a.f.job?[`job-${stages.job(a.f.job).id}`]:[`scan-${scanOf(a.f).id}`,...stages.list(scanOf(a.f)).map((j) => j.jobId)];
      return {results:operations.flatMap((op) => db().prepare('SELECT * FROM cost_stages WHERE operation=?').all(op)).map((r) => ({...r,estimate:JSON.parse(r.estimate_json),config:JSON.parse(r.threshold_json),estimate_json:undefined,threshold_json:undefined}))};
    }
    return legacy('cost',a);
  }
  async function legacy(command,a) {
    const lines=await h.legacy(command,a);
    try { return {results:JSON.parse(lines)}; } catch { return {output:lines}; }
  }
  async function execute(command,a) {
    // Canonical approval flag is also accepted on all legacy paid commands.
    if (a.f['approval-threshold-usd']!==undefined) a.f['threshold-usd']=a.f['approval-threshold-usd'];
    let result;
    if (command==='scan') result=await scan(a);
    else if (['restart','repeat'].includes(command)) result=await copyScan(command,a);
    else if (command==='advance') result=await advance(a);
    else if (['resume','status','stop'].includes(command)) result=await control(command,a);
    else if (command==='findings') result=await findings(a);
    else if (command==='config') result=await config(a);
    else if (command==='cost') result=await cost(a);
    else if (command==='ingestion') result=await h.ingestionCommand(a);
    else if (command==='job') {
      const [sub,ref]=a.pos;
      if(sub==='batch') result=stages.batch(ref);
      else if(sub==='batch-status') {
        if(!a.pos[2]) fail('invalid_request','job batch-status requires a batch ID');
        result=stages.batch(ref,a.pos[2]);
      }
      else if (sub==='plan') result=stages.work(ref);
      else if (sub==='claim') {
        const tasks=a.f.group ? stages.claimGroup(ref,a.f.owner,a.f.stage) : [stages.claim(ref,a.f.owner,a.f.stage)].filter(Boolean);
        const t=tasks[0];
        const claimed=t?{taskId:t.id,findingId:t.finding_id,stage:t.stage,owner:t.owner,configuration:JSON.parse(t.config_json),prompt:stages.groupPrompt(tasks),
          tasks:tasks.map((t) => ({taskId:t.id,findingId:t.finding_id})),
          ...stages.nativeSession(ref,t.owner,tasks)}:null;
        result={task:claimed};
      } else if (sub==='submit') {
        if(a.f.session) result={result:stages.nativeSubmit(ref,a.f.owner,a.f.session,SUBMISSIONS.readResult(a.f.file || 0))};
        else {
          const payload=JSON.parse(fs.readFileSync(a.f.file || 0,'utf8'));
          result={result:a.pos[2]==='group'?stages.submitGroup(ref,a.f.owner,payload):stages.submit(ref,a.pos[2],a.f.owner,payload)};
        }
      }
      else if (sub==='release') { stages.release(ref,a.f.owner); result={released:true}; }
      else fail('invalid_command','job plan|claim|submit|release');
    } else if (command==='benchmark') {
      const [kind,sub,...rest]=a.pos; if (kind!=='models') fail('invalid_command','benchmark models start|status|resume|report|pick');
      result=await legacy('init',{pos:[({resume:'run',report:'report'})[sub]||sub,...rest],f:a.f});
    } else if (command==='report') {
      const [sub,...rest]=a.pos;
      const map={prepare:'render',show:'drafts',publish:'file-gh'};
      if (!map[sub]) fail('invalid_command','report prepare|show|publish');
      result=await legacy(map[sub],{pos:rest,f:a.f});
    } else if (command==='verify') {
      const s=scanOf(a.f), rows=stages.selection(s,a.f);
      // This script API prepares fresh upstream verification; the skill supplies the independent agents.
      const results=[];
      for (const r of rows) {
        const prepared=await legacy('verify-prompt',{pos:[String(r.id)],f:a.f,observation:stages.observe(s,r.id)});
        results.push({findingId:r.id,scanId:s.id,commit:s.commit_sha,prompt:prepared.output});
      }
      result={scanId:s.id,results};
    } else if (command==='scans' && a.pos[0]==='remove') result=await legacy('scans',{...a,pos:['rm',...a.pos.slice(1)]});
    else if (command==='prompt' && a.pos[0]==='remove') result=await legacy('prompt',{...a,pos:['rm',...a.pos.slice(1)]});
    else if (command==='compare' && a.f.scans) result=await legacy('compare',{...a,pos:h.listFlag(a.f.scans)});
    else if (command==='calibrate' && a.pos[0]==='resume') result=await legacy('calibrate',{...a,pos:['run',...a.pos.slice(1)]});
    else if (command==='uninstall') result=await legacy('install',{pos:[],f:{...a.f,uninstall:true}});
    else if (command==='doctor') result=await legacy('runners',a);
    else result=await legacy(command,a);
    return envelope(result);
  }
  function duplicateLabel(row) {
    if (row.triage!=='duplicate') return '';
    const target=row.manual_duplicate_of ?? row.discovery?.duplicate_of;
    return target ? 'duplicate of #'+target : 'duplicate';
  }
  function print(result,f) {
    const format=f.format || (f.json?'json':null);
    let content;
    if (result.type==='perf' && Array.isArray(result.results) && format!=='json' && !(!format && f.out)) {
      content=VIEW.list(result.results,format || 'table');
      if (result.results.length===1 && result.results[0].history && !['csv','md'].includes(format)) content+='\n\n'+VIEW.observation(result.results[0],'Assessment');
    } else if (format==='csv' && Array.isArray(result.results)) {
      const fields=['id','scanId','commit_sha','severity','type','path','line','title','detail','evidence','triage','stages','history']; const cell=(v)=>`"${(typeof v==='object' && v!==null?JSON.stringify(v):String(v??'')).replace(/"/g,'""')}"`;
      content=[fields.join(','),...result.results.map((r)=>fields.map((k)=>cell(r[k])).join(','))].join('\n');
    } else if (format==='md' && Array.isArray(result.results)) content=['| ID | Severity | Path | Title |','| --- | --- | --- | --- |',...result.results.map((r)=>`| ${r.id} | ${r.severity} | ${r.path}:${r.line} | ${String(r.title).replace(/\|/g,'\\|')}${duplicateLabel(r)?' ('+duplicateLabel(r)+')':''} |`)].join('\n');
    else if (format==='json' || (!format && f.out)) content=JSON.stringify(result,null,2);
    else if (result.jobs.length) content=result.jobs.flatMap((j)=>[
      `${j.jobId} scan ${j.scanId}: ${j.status}; ${j.counts.completed}/${j.counts.selected} findings completed${j.counts.blocked?`; ${j.counts.blocked} inconclusive`:''}`,
      ...j.selection.filter((p) => p.source || p.action==='skip').map((p) => p.source
        ? `  #${p.findingId} ${p.action} triage from scan ${p.source.scanId} @ ${p.source.commit}, ${p.source.jobId} task ${p.source.taskId}`
        : `  #${p.findingId} skip triage (duplicate)`)
    ]).join('\n');
    else if (Array.isArray(result.results)) content=result.results.map((r)=>r.id?`${r.id}\t${r.severity}\t${r.path}:${r.line}\t${r.title}\t${duplicateLabel(r) || r.stages?.next || 'end'}`:JSON.stringify(r)).join('\n') || 'No results';
    else content=result.output || JSON.stringify(result,null,2);
    if (f.out) fs.writeFileSync(f.out,content+'\n'); else process.stdout.write(content+'\n');
  }
  return {execute,print,scanStatus};
}
module.exports={create};
