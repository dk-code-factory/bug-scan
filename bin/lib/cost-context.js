'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const C = require('./cost');
const COST_WORKFLOW = require('./cost-workflow');
const MEMO = require('./memo');
const { reviewComponents } = require('./performance');
const SHW_RE = String.raw`(?:'(?:[^']|'\\{1,2}'')*'|\S+)`;
const NATIVE_SUBMIT_RE = new RegExp(`(?:(?:BUGSCAN|CODESCAN)_HOME=(${SHW_RE}) )?node ${SHW_RE} -C (${SHW_RE}) 'auto-triage' 'validated-submit' (${SHW_RE}) '--owner' (${SHW_RE})`);
function unshw(t) { return t.startsWith("'") ? t.slice(1, -1).replace(/'\\{1,2}''/g, "'") : t; }
function create(h) {
  const { db, tx, cfgGet, cfgSet, catBlob, getScan, scanSpec, price, emit } = h;
  function config(operation, flag) {
    const key = `cost_threshold:${operation}`;
    if (flag !== undefined) {
      const value = C.threshold(flag, true);
      if (value === undefined) db().prepare('DELETE FROM config WHERE key=?').run(key);
      else cfgSet(key, JSON.stringify(value));
    }
    const stored = cfgGet(key), repo = cfgGet('cost_threshold_usd');
    return C.effective(stored === null ? undefined : JSON.parse(stored), repo === null ? undefined : JSON.parse(repo), C.readUser());
  }
  function loc(sha, historical = false) {
    const row = db().prepare('SELECT loc FROM cost_loc WHERE blob=?').get(sha);
    if (row) return row.loc;
    let n;
    if (h.countBlobs) {
      n=h.countBlobs([sha], { historical }).get(sha);
      if (n == null) {
        const error=Error(`source Git blob unavailable: ${sha}`); error.code='COST_BLOB_UNAVAILABLE'; throw error;
      }
    } else {
      const text=catBlob(sha); n=text ? text.split('\n').length - +text.endsWith('\n') : 0;
    }
    db().prepare('INSERT OR IGNORE INTO cost_loc(blob,loc) VALUES(?,?)').run(sha,n); return n;
  }
  function scanLoc(id, pending = false, discovery = false, historical = false, weights = null) {
    const files=db().prepare('SELECT * FROM files WHERE scan_id=?').all(id).filter((f) =>
      f.state !== 'unchanged' && (f.state !== 'excluded' || discovery && f.reason === 'performance: not selected') && (!pending || f.state !== 'reviewed'));
    if (h.countBlobs) {
      const known=new Set(db().prepare('SELECT blob FROM cost_loc').all().map((r) => r.blob));
      const missing=files.filter((f) => { if (known.has(f.blob_sha)) return false; known.add(f.blob_sha); return true; });
      let batch=[],bytes=0;
      const flush=() => {
        if (!batch.length) return;
        const counts=h.countBlobs(batch.map((f) => f.blob_sha), { historical });
        tx((d) => { const put=d.prepare('INSERT OR IGNORE INTO cost_loc(blob,loc) VALUES(?,?)'); for (const [sha,n] of counts) if (n != null) put.run(sha,n); });
        batch=[];bytes=0;
      };
      for (const f of missing) { if (batch.length >= 64 || bytes+(f.bytes || 0) > 8*1024*1024) flush(); batch.push(f);bytes+=f.bytes || 0; }
      flush();
    }
    return files.reduce((n,f) => {
      if (f.state === 'unchanged' || (f.state === 'excluded' && !(discovery && f.reason === 'performance: not selected'))) return n;
      if (pending && f.state === 'reviewed') return n;
      let lines = loc(f.blob_sha, historical);
      if (pending && f.slices_json) {
        const slices = JSON.parse(f.slices_json), done = JSON.parse(f.slices_done || '[]');
        if (slices.length) lines *= (slices.length - done.length) / slices.length;
      }
      return n + lines * (weights?.get(f.path) ?? 1);
    },0);
  }
  function scanMeta(s, stage) {
    const spec = scanSpec(s) || {}, o = JSON.parse(s.options_json), p = spec.performance;
    // Old ensemble history used one discovery pass and every review perspective
    // per file. Read-only stores cannot be reharvested with the new denominators.
    const weighted = p?.strategy === 'ensemble' && ['discovery','review'].includes(stage);
    // Old plan history used the post-plan file scope as its denominator.
    // Read-only stores cannot be reharvested with admission scope units.
    const planProtocol = !p && stage === 'plan'
      ? h.hash({ ...(spec.prompt ? { prompt:spec.prompt, reviewer:spec.reviewer } : { profile:s.profile_hash }), planScope:2 })
      : null;
    return { stage, model: spec.model || o.model, runner: spec.runner || o.runner || h.runnerOf(o.model), effort: spec.effort || null,
      mode: p ? 'perf' : 'bug', strategy: p?.strategy || null,
      protocol: p ? h.hash({ version:p.version, instructions:p.instructions, review:p.review, assessment:p.assessmentVersion, components:p.components, prompt:spec.prompt, reviewer:spec.reviewer, ...(weighted ? {ensembleUnits:2} : {}) }) : (planProtocol || (spec.prompt ? h.hash({ prompt:spec.prompt, reviewer:spec.reviewer }) : s.profile_hash)) };
  }
  function parent(ctx, kind) {
    if (ctx.costOperation) return { operation: ctx.costOperation, stage: ctx.costStage || kind };
    if (ctx.triageRunId) return { operation: `triage-${ctx.triageRunId}`, stage: 'triage' };
    if (ctx.scanId) {
      const s = getScan(ctx.scanId);
      const trial = db().prepare('SELECT benchmark_id,round FROM perf_trials WHERE scan_id=?').get(s.id);
      if (trial) return { operation: `perf-benchmark-${trial.benchmark_id}-round-${trial.round}`, stage:'benchmark' };
      if (s.cal_id) {
        const c = db().prepare('SELECT * FROM calibrations WHERE id=?').get(s.cal_id);
        return { operation: c.init_id ? `init-${c.init_id}` : `calibration-${c.id}`, stage: c.init_id ? 'benchmark' : 'calibration' };
      }
      return { operation: `scan-${s.id}`, stage: kind === 'discovery-fix' ? 'discovery' : kind === 'fix' ? 'review' : kind };
    }
    throw Error('paid worker needs an operation for cost attribution');
  }
  function descriptor(operation, stage, historical = false) {
    const benchmark=operation.match(/^perf-benchmark-(\d+)(?:-round-(\d+))?$/);
    const id = benchmark ? Number(benchmark[1]) : Number(operation.split('-').at(-1));
    if (operation.startsWith('job-')) return h.jobDescriptor(id,stage,historical);
    if (operation.startsWith('scan-')) {
      const s = getScan(id), meta = scanMeta(s,stage), p = scanSpec(s)?.performance;
      const ensemble = p?.strategy === 'ensemble';
      let passes = 1;
      if (ensemble && stage === 'discovery') {
        // Historical work must use the original provenance, never today's cache.
        const components = historical && s.plan_json && JSON.parse(s.plan_json).components;
        passes = historical ? (components || p.components).filter((c) => !c.reused_from).length
          : p.components.filter((c) => !h.cachedComponent(s,c)).length;
      }
      let units, productionLoc, scopeLoc;
      if (historical && stage === 'plan') {
        const saved = db().prepare("SELECT estimate_json FROM cost_stages WHERE operation=? AND stage='plan'").get(operation);
        const savedEst = saved && JSON.parse(saved.estimate_json);
        if (savedEst && Number.isFinite(savedEst.units)) {
          units = savedEst.units;
          productionLoc = Number.isFinite(savedEst.productionLoc) ? savedEst.productionLoc : units;
          scopeLoc = Number.isFinite(savedEst.scopeLoc) ? savedEst.scopeLoc : units;
        } else {
          const plan = s.plan_json ? JSON.parse(s.plan_json) : null;
          const mutated = Boolean(plan?.include?.length || plan?.exclude?.length)
            || !!db().prepare("SELECT 1 FROM files WHERE scan_id=? AND reason LIKE 'plan:%' LIMIT 1").get(id);
          if (mutated) {
            const error = Error(`pre-plan inventory scope unavailable for ${operation}`);
            error.code = 'COST_PLAN_SCOPE_UNAVAILABLE';
            throw error;
          }
          units = scanLoc(id, false, false, true);
        }
      } else {
        units = scanLoc(id, !historical && stage === 'review', stage === 'discovery', historical);
      }
      if (ensemble && stage === 'review' && units) {
        // Before discovery a benchmark has no chunk plan. Reserve all perspectives.
        const plan = s.plan_json && JSON.parse(s.plan_json), coverage = Number(!!p.review);
        passes = p.components.length + coverage;
        if (plan?.targets) {
          const weights = new Map();
          for (const row of db().prepare("SELECT items_json FROM chunks WHERE scan_id=? AND state!='void' ORDER BY id").all(id)) {
            const items=JSON.parse(row.items_json);
            const count=reviewComponents(p.components,plan,items).length + coverage;
            for (const item of items) weights.set(item.path,count);
          }
          if (weights.size) passes = scanLoc(id,!historical,false,historical,weights) / units;
        }
      }
      if (!historical && stage === 'discovery' && ['done','awaiting_selection'].includes(db().prepare('SELECT discovery_state FROM perf_scans WHERE scan_id=?').get(id)?.discovery_state)) units=0;
      if (!historical && stage === 'path-audit' && db().prepare('SELECT path_audit_json FROM perf_trials WHERE scan_id=?').get(id)?.path_audit_json) units=0;
      let workload = `${Math.round(units)} scoped source LOC × ${Number.isInteger(passes) ? passes : passes.toFixed(2)+' weighted'} pass(es)`;
      if (stage === 'assessment') {
        const counts = db().prepare("SELECT COUNT(*) n FROM perf_details WHERE scan_id=? AND (? OR state!='done')").get(id,+historical).n;
        // Candidate density uses only completed comparable repository scans,
        // counting only candidates from files included in the historical LOC denominator.
        const hasFindingPaths = db().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='findings'").get()
          && db().prepare('PRAGMA table_info(perf_details)').all().some((c) => c.name === 'finding_id');
        const candidateCountSql = hasFindingPaths
          ? `SELECT COUNT(*) FROM perf_details pd
              JOIN findings fnd ON fnd.id=pd.finding_id
              JOIN files fl ON fl.scan_id=pd.scan_id AND fl.path=fnd.path
              WHERE pd.scan_id=s.id AND fl.state NOT IN ('unchanged','excluded')`
          : 'SELECT COUNT(*) FROM perf_details WHERE scan_id=s.id';
        const density = db().prepare(`SELECT s.*,(${candidateCountSql}) candidates FROM scans s
          WHERE s.status='done' AND s.kind='scan' AND s.id!=? AND s.id IN (SELECT scan_id FROM perf_scans)`).all(id)
          .filter((old) => C.signature(scanMeta(old,'assessment')) === C.signature(meta))
          .flatMap((old) => {
            try { return [{ n:old.candidates, loc:scanLoc(old.id,false,false,true) }]; }
            catch (e) { if (e.code !== 'COST_BLOB_UNAVAILABLE') throw e; return []; }
          }).filter((x) => x.loc > 0);
        const rate = density.length ? density.reduce((n,x) => n+x.n,0)/density.reduce((n,x) => n+x.loc,0) : C.EMPIRICAL.assessmentCandidatesPerLoc;
        units = historical ? counts : counts + scanLoc(id,true) * rate;
        workload = `${units.toFixed(1)} forecast candidates (${counts} queued; ${density.length ? 'historical' : 'bundled'} candidate density)`;
      } else units *= passes;
      return { operation, ...meta, units, workload,
        productionLoc: productionLoc ?? scanLoc(id,false,stage === 'discovery',historical),
        scopeLoc: scopeLoc ?? scanLoc(id,false,true,historical), passes };
    }
    if (operation.startsWith('triage-')) {
      const r = db().prepare('SELECT * FROM triage_runs WHERE id=?').get(id);
      const groups = db().prepare('SELECT * FROM triage_groups WHERE run_id=?').all(id).filter((x) => historical || x.state !== 'done');
      const units = groups.reduce((n,g) => n + JSON.parse(g.ids_json).length,0);
      return { operation, stage:'triage', units, workload:`${units} findings in ${groups.length} groups`, model:r.model, runner:r.runner, effort:r.effort, protocol:`group-size:${r.group_size}` };
    }
    if (operation.startsWith('init-') || operation.startsWith('calibration-')) {
      let cals = operation.startsWith('init-') ? db().prepare('SELECT * FROM calibrations WHERE init_id=?').all(id)
        : db().prepare('SELECT * FROM calibrations WHERE id=?').all(id);
      if (historical && operation.startsWith('init-')) cals=cals.filter((c) => c.role !== 'refine');
      const candidates = [];
      for (const c of cals) {
        const sample = JSON.parse(c.sample_json), files = Array.isArray(sample) ? sample : [...sample.a, ...sample.b];
        const lines = files.filter((f) => !h.isTest(f.path)).reduce((n,f) => n+loc(f.sha,historical),0);
        const io = JSON.parse(c.init_opts || '{}');
        // Cover all size-search rounds and possible effort refinement in one forecast.
        const rounds = io.fixed ? io.sizes.length : c.single ? 1 : Math.max(3, Math.ceil(Math.log(Math.max(c.sample_bytes/1024, c.medium_kb)/8)/Math.log(1.5)) + 2);
        const expansion = c.init_opts && c.role === 'bracket' && !io.matrix ? 2 : 1;
        const completed=historical ? 0 : db().prepare('SELECT id FROM scans WHERE cal_id=?').all(c.id).reduce((n,s) => n+scanLoc(s.id)-scanLoc(s.id,true),0);
        const frozen=historical ? db().prepare('SELECT options_json,profile_hash FROM scans WHERE cal_id=? ORDER BY id LIMIT 1').get(c.id) : null;
        const protocol=historical ? (frozen ? JSON.parse(frozen.options_json).costProtocol || `legacy-cal:${frozen.profile_hash}` : `unavailable-cal:${c.profile_name}`) : h.calProtocol(c.profile_name);
        candidates.push({ ...scanMeta({ options_json:JSON.stringify({ model:c.model }), profile_hash:protocol },'review'), effort:c.effort, units:!historical && c.status !== 'running' ? 0 : Math.max(0,lines*rounds*expansion-completed) });
      }
      return { operation, stage, units:candidates.reduce((n,c) => n+c.units,0), workload:`${cals.length} model/effort candidates, all forecast rounds and refinement`, candidates };
    }
    if (operation.startsWith('perf-benchmark-')) {
      const trials = db().prepare('SELECT scan_id FROM perf_trials WHERE benchmark_id=? AND (? IS NULL OR round=?)').all(id,benchmark?.[2] ? Number(benchmark[2]) : null,benchmark?.[2] ? Number(benchmark[2]) : null);
      const candidates = trials.flatMap((t) => ['discovery','review','assessment','path-audit'].map((s) => descriptor(`scan-${t.scan_id}`,s,historical)));
      return { operation, stage:'benchmark', units:candidates.reduce((n,c) => n+c.units,0), workload:`${trials.length} trials: discovery, review, assessment and path audits`, candidates };
    }
    throw Error(`unknown cost operation ${operation}`);
  }
  function observations() {
    return db().prepare('SELECT * FROM cost_observations').all();
  }
  function shared() {
    const rows = [], seen = new Set([path.resolve(h.stateDir(),'codescan.db')]);
    const visit=(root,depth=0) => {
      if (!fs.existsSync(root)) return;
      for (const ent of fs.readdirSync(root,{withFileTypes:true})) {
        if (!ent.isDirectory() || ['scans','runs','prompts','sources'].includes(ent.name)) continue;
        const dir=path.join(root,ent.name),file=path.join(dir,'codescan.db');
        if (!fs.existsSync(file)) { if (depth < 3) visit(dir,depth+1); continue; }
        if (seen.has(file)) continue; seen.add(file);
        let d;
        try { d = new DatabaseSync(file,{readOnly:true}); rows.push(...d.prepare('SELECT * FROM cost_observations').all()); }
        catch { /* Old stores without compatible summaries are not inferred compatible. */ }
        finally { if (d) d.close(); }
      }
    };
    for (const root of h.cacheRoots()) visit(root);
    // Imported snapshots and legacy aliases can contain the same observation. Count it once.
    const unique=new Set();
    return rows.filter((r) => { const key=JSON.stringify([r.signature,r.units,r.usage_json,r.usd,r.ended]); if (unique.has(key)) return false; unique.add(key); return true; });
  }
  function forecast(desc) {
    harvest();
    const local = observations(), other = shared();
    if (!desc.candidates) return C.estimate(desc,local,other,price);
    const es = desc.candidates.map((x) => C.estimate(x,local,other,price));
    const usage = Object.fromEntries(['input','output','cacheRead','cacheWrite'].map((k) => [k,es.reduce((n,e) => n+e.usage[k],0)]));
    return { ...desc, signature:C.signature(desc), usage, tokens:es.reduce((n,e) => n+e.tokens,0), usd:es.reduce((n,e) => n+e.usd,0),
      range:[es.reduce((n,e) => n+e.range[0],0),es.reduce((n,e) => n+e.range[1],0)], basis:es.map((e) => e.basis).filter((v,i,a) => a.indexOf(v) === i).join('; '), components:es };
  }
  // Harvest old headless ledgers as well as new explicitly attributed runs. Missing usage stays missing.
  let harvestVersion=null;
  function harvest() {
    const d = db();
    const version=JSON.stringify([h.jobDescriptor ? d.prepare("SELECT COUNT(*) n FROM stage_jobs WHERE status='completed'").get().n : 0,d.prepare(`SELECT (SELECT COUNT(*) FROM agent_runs) a,
      (SELECT COUNT(*) FROM scans WHERE status='done') s,(SELECT COUNT(*) FROM triage_runs WHERE status='done') t,
      (SELECT COUNT(*) FROM calibrations WHERE status='done') c,
      (SELECT COUNT(*) FROM calibrations WHERE status='abandoned') abandoned,
      (SELECT COUNT(*) FROM submission_receipts r JOIN submission_sessions s ON s.id=r.session_id WHERE s.stage='verification') v,
      (SELECT COUNT(*) FROM perf_benchmarks WHERE status IN ('awaiting-decision','done')) b`).get()]);
    if (version === harvestVersion) return;
    d.exec(`DELETE FROM cost_observations WHERE operation IN
      (SELECT 'calibration-' || id FROM calibrations WHERE status!='done'
       UNION SELECT 'init-' || init_id FROM calibrations WHERE status='abandoned' AND init_id IS NOT NULL)`);
    const scans = d.prepare("SELECT * FROM scans WHERE status='done' OR cal_id IS NOT NULL OR id IN (SELECT scan_id FROM perf_trials)").all();
    const entries = [], jobs=new Map();
    for (const s of scans) {
    const workflow=h.workflowRows ? h.workflowRows(s) : [];
    for (const stage of ['plan','discovery','review','assessment','path-audit']) {
      const kinds = stage === 'review' ? ['review','fix'] : stage === 'discovery' ? ['discovery','discovery-fix'] : [stage];
      const rows = [...d.prepare(`SELECT * FROM agent_runs WHERE scan_id=? AND (cost_operation IS NULL OR cost_operation NOT LIKE 'job-%') AND kind IN (${kinds.map(() => '?')})`).all(s.id,...kinds), ...workflow.filter((r) => kinds.includes(r.kind))];
      if (rows.length) {
        const at=parent({scanId:s.id},stage);
        if (at.operation !== `scan-${s.id}`) {
          if (!jobs.has(at.operation)) jobs.set(at.operation,{stage:at.stage,rows:[]});
          jobs.get(at.operation).rows.push(...rows);
        }
        if (s.status !== 'done') continue;
        try {
          const desc=descriptor(`scan-${s.id}`,stage,true);
          desc.sampleOnly=at.operation !== desc.operation; desc.parentOperation=at.operation; desc.parentStage=at.stage;
          entries.push({ desc,rows });
        }
        catch (e) {
          if (e.code === 'COST_PLAN_SCOPE_UNAVAILABLE') {
            d.prepare("DELETE FROM cost_observations WHERE operation=? AND stage='plan'").run(`scan-${s.id}`);
          }
          /* Missing historical Git blobs or mutated pre-plan scope cannot supply a LOC denominator. */
        }
      }
    }
    }
    if (h.jobDescriptor) for (const j of d.prepare("SELECT * FROM stage_jobs WHERE status='completed'").all()) {
      for (const stage of ['triage','review','alternatives']) {
        const rows=h.jobRows ? h.jobRows(j.id,stage) : d.prepare('SELECT * FROM agent_runs WHERE cost_operation=? AND cost_stage=?').all(`job-${j.id}`,stage);
        if (!rows.length) continue;
        const desc=descriptor(`job-${j.id}`,stage,true);
        if (stage==='alternatives') {
          const saved=d.prepare('SELECT estimate_json FROM cost_stages WHERE operation=? AND stage=?').get(desc.operation,stage);
          if (saved) desc.admissionUnits=JSON.parse(saved.estimate_json).units;
        }
        entries.push({desc,rows});
      }
    }
    const sessionCols = new Set(d.prepare('PRAGMA table_info(submission_sessions)').all().map((c) => c.name));
    const hasSessionOwner = sessionCols.has('owner') && sessionCols.has('repository');
    const agentCols = new Set(d.prepare('PRAGMA table_info(agent_runs)').all().map((c) => c.name));
    const hasAgentSession = agentCols.has('submission_session_id');
    for (const r of d.prepare("SELECT * FROM triage_runs WHERE status='done'").all()) {
      const agentRows = d.prepare('SELECT * FROM agent_runs WHERE triage_run_id=?').all(r.id);
      const workflowRows = h.workflowTriageRows ? h.workflowTriageRows(r) : [];
      const rows = [...agentRows, ...workflowRows];
      if (!rows.length) continue;
      let missingSessions = 0;
      const acceptedSessions = hasSessionOwner
        ? d.prepare(`SELECT DISTINCT s.id, s.repository, s.owner FROM submission_sessions s
            JOIN submission_receipts rc ON rc.session_id=s.id
            WHERE s.operation=? AND s.stage='triage'`).all(`triage-${r.id}`)
        : d.prepare(`SELECT DISTINCT s.id FROM submission_sessions s
            JOIN submission_receipts rc ON rc.session_id=s.id
            WHERE s.operation=? AND s.stage='triage'`).all(`triage-${r.id}`);
      const headlessSessions = new Set(hasAgentSession ? agentRows.map((a) => a.submission_session_id).filter(Boolean) : []);
      const nativeSessions = acceptedSessions.filter((s) => !headlessSessions.has(s.id));
      if (nativeSessions.length) {
        const byId = new Map(nativeSessions.map((s) => [s.id, s]));
        const byMarker = new Map();
        for (const s of nativeSessions) {
          if (s.repository && s.owner) {
            byMarker.set(COST_WORKFLOW.triageMarker(s.repository, h.stateDir(), s.id, s.owner), s.id);
          }
        }
        const covered = new Set();
        for (const wr of workflowRows) {
          if (wr.session_id && byId.has(wr.session_id)) { covered.add(wr.session_id); continue; }
          if (!wr.path) continue;
          const task = COST_WORKFLOW.task(wr.path);
          const marker = COST_WORKFLOW.readTriageMarker(task);
          if (marker && byMarker.size) {
            const sid = byMarker.get(marker);
            if (sid) covered.add(sid);
            continue;
          }
          const m = task.match(NATIVE_SUBMIT_RE);
          if (m) {
            const sid = unshw(m[3]), owner = unshw(m[4]);
            if (byId.has(sid) && (!hasSessionOwner || byId.get(sid).owner === owner)) covered.add(sid);
          }
        }
        missingSessions = nativeSessions.length - covered.size;
      }
      entries.push({ desc:descriptor(`triage-${r.id}`,'triage',true), rows, missingSessions });
    }
    for (const [operation,job] of jobs) {
      const id=Number(operation.match(/^perf-benchmark-(\d+)/)?.[1] || operation.split('-').at(-1));
      const finished=operation.startsWith('init-') ? !d.prepare("SELECT 1 FROM calibrations WHERE init_id=? AND status IN ('running','abandoned')").get(id)
        : operation.startsWith('calibration-') ? d.prepare("SELECT 1 FROM calibrations WHERE id=? AND status='done'").get(id)
        : d.prepare("SELECT 1 FROM perf_benchmarks WHERE id=? AND status IN ('awaiting-decision','done')").get(id);
      if (finished) {
        try { entries.push({desc:descriptor(operation,job.stage,true),rows:job.rows}); }
        catch (e) { if (e.code !== 'COST_BLOB_UNAVAILABLE') throw e; }
      }
    }
    for (const stage of d.prepare("SELECT * FROM cost_stages WHERE stage='verification'").all()) {
      const rows=d.prepare('SELECT * FROM agent_runs WHERE cost_operation=? AND cost_stage=? ORDER BY id').all(stage.operation,stage.stage);
      const sessions=d.prepare(`SELECT s.id,r.id receipt FROM submission_sessions s LEFT JOIN submission_receipts r ON r.session_id=s.id
        WHERE s.operation=? AND s.stage='verification'`).all(stage.operation);
      // Plain agent prompts have no validated submission contract.
      const complete=sessions.length ? sessions.some((s) => s.receipt) : rows.at(-1)?.ok;
      if (rows.length && complete) {
        const desc = JSON.parse(stage.estimate_json);
        if (desc.protocol !== MEMO.PROTOCOL) desc.protocol = C.verificationProtocol(sessions.length > 0);
        entries.push({desc,rows});
      }
      else if (sessions.length && !complete) d.prepare("DELETE FROM cost_observations WHERE operation=? AND stage='verification'").run(stage.operation);
    }
    for (const { desc, rows, missingSessions = 0 } of entries) {
      const usage = { input:0,output:0,cacheRead:0,cacheWrite:0 }; let missing=missingSessions,usd=0;
      for (const r of rows) {
        if (r.input_tokens === null || r.output_tokens === null || r.usd === null) missing++;
        usage.input+=r.input_tokens||0; usage.output+=r.output_tokens||0; usage.cacheRead+=r.cache_read||0; usage.cacheWrite+=r.cache_write||0; usd+=r.usd||0;
      }
      if (desc.operation.startsWith('scan-')) {
        const s=getScan(Number(desc.operation.slice(5)));
        if (s.cal_id) { const cal=d.prepare('SELECT * FROM calibrations WHERE id=?').get(s.cal_id); desc.effort=cal?.effort; desc.protocol=JSON.parse(s.options_json).costProtocol || `legacy-cal:${s.profile_hash}`; }
      }
      const sig = C.signature(desc);
      if (desc.stage === 'triage') {
        if (missing === 0) {
          desc.triageReconciled = true;
        } else {
          const prev = d.prepare('SELECT signature,units,usd,missing,payload_json FROM cost_observations WHERE operation=? AND stage=?').get(desc.operation, desc.stage);
          let prevReconciled = false;
          try { prevReconciled = !!(prev?.payload_json && JSON.parse(prev.payload_json)?.triageReconciled); } catch {}
          if (prev && prev.missing === 0 && prevReconciled && prev.signature === sig && prev.units === desc.units && Number.isFinite(prev.usd)) continue;
        }
      }
      d.prepare(`INSERT OR REPLACE INTO cost_observations(operation,stage,signature,units,usage_json,usd,missing,ended,production_loc,started,sample_only,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(desc.operation,desc.stage,sig,desc.units,JSON.stringify(usage),usd,missing,rows.map((r) => r.ended || r.started).sort().at(-1),desc.productionLoc ?? null,rows.map((r) => r.started).filter(Boolean).sort()[0] || rows[0].ended,+!!desc.sampleOnly,JSON.stringify(desc));
    }
    harvestVersion=version;
  }
  function ensure(operation, stage, { flag, start = true, desc } = {}) {
    if (flag !== undefined) config(operation,flag);
    const row=db().prepare('SELECT status,estimate_json FROM cost_stages WHERE operation=? AND stage=?').get(operation,stage);
    const saved=row && JSON.parse(row.estimate_json);
    if (row?.status==='started') return saved;
    const conf = config(operation);
    if (!row && conf.thresholdUsd !== null) emit(`Estimating cost for ${operation} / ${stage}`);
    const current=desc || descriptor(operation,stage);
    const e = saved && C.sameWorkload(saved,current) ? saved : forecast(current);
    if (e.operation !== operation || e.stage !== stage) throw Error(`cost stage for ${operation} is ${e.stage}, not ${stage}`);
    const {allowed,estimate} = tx((d) => {
      const allowed=C.admit(d,e,conf,emit,start);
      const estimate=d.prepare('SELECT estimate_json FROM cost_stages WHERE operation=? AND stage=?').get(operation,stage);
      return {allowed,estimate};
    });
    if (!allowed) throw new C.ApprovalRequired(operation,stage);
    return JSON.parse(estimate.estimate_json);
  }
  return { config, loc, scanLoc, parent, descriptor, forecast, harvest, ensure, observations };
}
module.exports={ create };
