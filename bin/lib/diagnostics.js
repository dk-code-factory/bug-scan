'use strict';
// Failure capture stays local; the supervising agent owns tracker publication.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { processIdentity } = require('./runners');
const REPO = 'dk-code-factory/bug-scan';
const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');
const stamp = () => new Date().toISOString();
function fail(message) { const e = Error(message); e.code = 'diagnostic_error'; throw e; }
function migrate(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS diagnostic_events(event_key TEXT PRIMARY KEY, signature TEXT NOT NULL, phase TEXT NOT NULL,
    version TEXT NOT NULL, scan_id INTEGER, job_id TEXT, code TEXT, detail TEXT NOT NULL, created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS diagnostic_cases(signature TEXT PRIMARY KEY, classification TEXT NOT NULL DEFAULT 'unassessed',
    rationale TEXT, cause TEXT, outcome_json TEXT, updated TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS diagnostic_reports(cause TEXT PRIMARY KEY, draft_json TEXT NOT NULL, search_json TEXT,
    issue_json TEXT, state TEXT NOT NULL DEFAULT 'draft', owner TEXT, fix_ref TEXT, decision_json TEXT, updated TEXT NOT NULL);`);
}
function category(code, message) {
  if (['invalid_evidence','invalid_result','invalid_request','invalid_selection','version_conflict','not_found','approval_required','COST_APPROVAL'].includes(code)) return 'expected';
  if (code === 'daybreak_threshold' || /quota|rate.?limit|authentication|unauthorized|not on PATH|ENOENT|permission denied|soft.deny|sandbox|agent failed|timed out|timeout|cybersecurity[\s-]risk|daybreak/i.test(message)) return 'environment_or_model';
  return 'unassessed';
}
function version(v) {
  const m = String(v).replace(/^v/, '').match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/);
  if (!m) return null;
  const core=m.slice(1,4).map(Number),pre=m[4]?m[4].split('.'):[];
  if (core.some((n)=>!Number.isSafeInteger(n)) || pre.some((p)=>/^0\d+$/.test(p))) return null;
  return [...core,pre];
}
function compare(a,b) {
  for (let i=0;i<3;i++) if (a[i]!==b[i]) return a[i]-b[i];
  const x=a[3] || [],y=b[3] || [];
  if (!x.length || !y.length) return x.length===y.length?0:x.length?-1:1;
  for (let i=0;i<Math.max(x.length,y.length);i++) {
    if (x[i]===undefined || y[i]===undefined) return x.length-y.length;
    if (x[i]===y[i]) continue;
    const nx=/^\d+$/.test(x[i]),ny=/^\d+$/.test(y[i]);
    if (nx!==ny) return nx?-1:1;
    return nx?(BigInt(x[i])<BigInt(y[i])?-1:1):x[i]<y[i]?-1:1;
  }
  return 0;
}
function validURL(url) { return /^https:\/\/github\.com\/dk-code-factory\/bug-scan\/(issues|pull)\/[1-9]\d*$/.test(url); }
function create({db, installedVersion, provider = github(), identity = processIdentity}) {
  function record({key,phase,code='',message='',scanId=null,jobId=null,version:affected=installedVersion}) {
    const detail = String(message).slice(0,4000);
    // Normalize numeric task IDs. Path text remains part of this local grouping key.
    const normalized = detail.replace(/\b(?:task|chunk|finding|scan|job)[ -]*\d+/gi,'task N').replace(/\b\d+\b/g,'N');
    const signature=hash(`${affected}\n${phase}\n${code}\n${normalized}`);
    const c=category(code,detail);
    db().prepare('INSERT OR IGNORE INTO diagnostic_cases(signature,classification,updated) VALUES(?,?,?)').run(signature,c,stamp());
    db().prepare('INSERT OR IGNORE INTO diagnostic_events VALUES(?,?,?,?,?,?,?,?,?)').run(`${affected}:${key}`,signature,phase,affected,scanId,jobId,code,detail,stamp());
    return signature;
  }
  function list({scanId,jobId,all=false}={}) {
    return db().prepare(`SELECT c.*,e.phase,e.version,COUNT(*) occurrences,MIN(e.created) firstSeen,MAX(e.created) lastSeen,
      r.state reportState,r.issue_json FROM diagnostic_cases c JOIN diagnostic_events e USING(signature)
      LEFT JOIN diagnostic_reports r ON r.cause=c.cause WHERE 1=1 ${scanId?'AND e.scan_id=?':''} ${jobId?'AND e.job_id=?':''}
      ${all?'':"AND c.classification IN ('unassessed','environment_or_model','plugin_defect','unknown')"} GROUP BY c.signature,e.phase,e.version ORDER BY lastSeen DESC`)
      .all(...(scanId?[scanId]:[]),...(jobId?[jobId]:[])).map((r)=>({...r,issue:r.issue_json?JSON.parse(r.issue_json):null,outcome:r.outcome_json?JSON.parse(r.outcome_json):null,issue_json:undefined,outcome_json:undefined}));
  }
  function inspect(id) {
    const c=db().prepare('SELECT * FROM diagnostic_cases WHERE signature=?').get(id); if (!c) fail('unknown diagnostic signature');
    return {...c,events:db().prepare('SELECT * FROM diagnostic_events WHERE signature=? ORDER BY created').all(id)};
  }
  function assess(id,a) {
    db().exec('BEGIN IMMEDIATE');
    try {
    const current=inspect(id);
    if (current.cause && db().prepare('SELECT owner FROM diagnostic_reports WHERE cause=?').get(current.cause)?.owner) fail('report is owned by a supervisor; retry assessment after it finishes');
    if (!['plugin_defect','expected','model_output','environment','unknown'].includes(a.classification) || typeof a.rationale!=='string' || !a.rationale.trim()) fail('assessment needs classification and evidence-based rationale');
    if (a.classification==='plugin_defect') {
      if (!/^[a-z0-9][a-z0-9._-]{5,159}$/.test(a.cause || '')) fail('cause must be a stable public-safe component/trigger identifier');
      if (a.sanitized!==true || typeof a.report?.title!=='string' || !a.report.title.trim() || a.report.title.length>200 || typeof a.report.body!=='string' || !a.report.body.trim() || a.report.body.length>20000) fail('confirmed defect needs a sanitized title/body and sanitized:true');
      if (a.report.queries!==undefined && (!Array.isArray(a.report.queries) || a.report.queries.length>5 || a.report.queries.some((q)=>typeof q!=='string' || !q.trim() || q.length>200))) fail('search queries must be up to five public-safe distinctive trigger/component queries');
      const draft={title:a.report.title,body:a.report.body,queries:a.report.queries || []};
      db().prepare(`INSERT INTO diagnostic_reports(cause,draft_json,updated) VALUES(?,?,?) ON CONFLICT(cause) DO UPDATE
        SET draft_json=excluded.draft_json,search_json=NULL,updated=excluded.updated WHERE diagnostic_reports.state='draft' AND diagnostic_reports.owner IS NULL`).run(a.cause,JSON.stringify(draft),stamp());
    }
    const cause=a.classification==='plugin_defect'?a.cause:null;
    const outcome=current.classification===a.classification && current.cause===cause?current.outcome_json:null;
    db().prepare('UPDATE diagnostic_cases SET classification=?,rationale=?,cause=?,outcome_json=?,updated=? WHERE signature=?').run(a.classification,a.rationale,cause,outcome,stamp(),id);
    const result=inspect(id);
    db().exec('COMMIT');
    return result;
    } catch (e) { db().exec('ROLLBACK');throw e; }
  }
  function report(id) {
    const c=inspect(id); if (c.classification!=='plugin_defect') fail('only a supervisor-confirmed plugin defect can be reported');
    const r=db().prepare('SELECT * FROM diagnostic_reports WHERE cause=?').get(c.cause);
    return {...r,draft:JSON.parse(r.draft_json)};
  }
  const marker = (cause) => `bug-scan-defect-${hash(cause).slice(0,32)}`;
  async function search(id) {
    const r=report(id);
    try {
      const candidates=await provider.search({marker:marker(r.cause),title:r.draft.title,cause:r.cause,queries:r.draft.queries});
      if (!Array.isArray(candidates) || candidates.some((c)=>!validURL(c.url))) fail('invalid tracker search response');
      db().prepare('UPDATE diagnostic_reports SET search_json=?,updated=? WHERE cause=?').run(JSON.stringify(candidates),stamp(),r.cause);
      // Bind a supervisor's decision to the exact draft and candidates they saw,
      // even when another supervisor searches the same cause before resolution.
      const rows=candidates.map(c=>JSON.stringify([c.url,c.title,c.body,c.state,c.kind])).sort();
      const searchId=hash(JSON.stringify([id,r.cause,r.draft,rows]));
      return {status:'searched',searchId,candidates,draft:r.draft,marker:marker(r.cause)};
    } catch {
      db().prepare('UPDATE diagnostic_reports SET search_json=NULL,updated=? WHERE cause=?').run(stamp(),r.cause);
      return {status:'search_failed',message:'Duplicate search failed; draft retained. No issue was created.',draft:r.draft};
    }
  }
  async function releases(issue,fix,affected) {
    const unknown={status:'release_status_unknown',issue:issue.url,message:'Release status unknown; no upgrade is established.'};
    if (!fix) return {...unknown,status:issue.state==='OPEN'?'known_open_problem':unknown.status};
    let pr;
    try {
      const candidate=await provider.pull(fix);
      if (!candidate || typeof candidate.url!=='string' || !/^https:\/\/github\.com\/dk-code-factory\/bug-scan\/pull\/[1-9]\d*$/.test(candidate.url)) return unknown;
      pr=candidate;
      if (!pr.mergedAt || !pr.mergeCommit) return {status:'known_open_problem',issue:issue.url,fix:pr.url,message:'Known problem; the selected fix is not merged.'};
      const published=(await provider.releases()).filter((r)=>!r.draft && r.publishedAt);
      published.sort((a,b)=>{
        const va=version(a.tag),vb=version(b.tag);
        return va && vb?compare(va,vb):va?-1:vb?1:String(a.publishedAt).localeCompare(String(b.publishedAt));
      });
      const containing=[];
      for (const r of published) if (await provider.contains(pr.mergeCommit,r.tag)) containing.push(r);
      if (!containing.length) return {status:'fixed_but_unreleased',issue:issue.url,fix:pr.url,message:'The fix is merged but no published release contains it.'};
      const first=containing[0];
      if (!version(first.tag)) return {...unknown,fix:pr.url,release:first.url,fixedTag:first.tag,message:'A published release contains the fix, but its tag does not identify a comparable version. No upgrade is established.'};
      const installed=published.find((r)=>String(r.tag).replace(/^v/,'')===String(affected).replace(/^v/,''));
      if (installed && containing.some((r)=>r.tag===installed.tag)) return {status:'recurrence',issue:issue.url,fix:pr.url,release:first.url,fixedVersion:first.tag.replace(/^v/,''),message:'The installed release already contains the fix. Investigate a possible recurrence; upgrading is not an established remedy.'};
      const fixed=version(affected) && containing.find((r)=>version(r.tag) && compare(version(affected),version(r.tag))<0);
      if (fixed) return {status:'fixed_in_release',issue:issue.url,fix:pr.url,release:fixed.url,prerelease:!!fixed.prerelease,fixedVersion:fixed.tag.replace(/^v/,''),upgrade:`Upgrade bug-scan to ${fixed.tag.replace(/^v/,'')} or a later release that contains the fix, using your host plugin/extension update command. For a standalone clone: git fetch --tags origin, git checkout ${fixed.tag}, then node bin/bug-scan.js install. Preserve local edits before switching.${fixed.prerelease?' This is a prerelease; verify that your host can install this exact version.':''}`,message:'A published release contains the fix. Use the installation-specific instructions in report-issue; no upgrade was installed.'};
      return {...unknown,issue:issue.url,fix:pr.url,release:first.url,fixedVersion:first.tag.replace(/^v/,''),message:'A published release contains the fix, but containment in the installed build is unknown. Investigate recurrence before recommending an upgrade.'};
    } catch { return pr ? {...unknown,fix:pr.url} : unknown; }
  }
  async function resolve(id,{match,searchId,fix=null,authorized=false,rationale}={}) {
    let r=report(id);
    const birth=identity(process.pid);
    if (!birth) return {status:'owner_identity_unknown',message:'Cannot verify supervisor process identity; no publication claim was taken.'};
    const owner=JSON.stringify({pid:process.pid,birth,nonce:crypto.randomUUID()});
    // A dead supervisor may release its claim, but a recorded create intent is never reset.
    if (r.owner) {
      let saved; try { saved=JSON.parse(r.owner); } catch { return {status:'owner_identity_unknown',message:'Legacy owner identity is unverified; no claim was stolen.'}; }
      const liveBirth=identity(saved.pid);
      if (!liveBirth) {
        try { process.kill(saved.pid,0);return {status:'owner_identity_unknown',message:'Owner process identity is unavailable; no live claim was stolen.'}; }
        catch(e) { if (e.code!=='ESRCH') return {status:'owner_identity_unknown',message:'Owner liveness could not be established.'}; }
      }
      if (liveBirth!==saved.birth) db().prepare('UPDATE diagnostic_reports SET owner=NULL WHERE cause=? AND owner=?').run(r.cause,r.owner);
    }
    if (!db().prepare('UPDATE diagnostic_reports SET owner=? WHERE cause=? AND owner IS NULL').run(owner,r.cause).changes) return {status:'busy',message:'Another supervisor owns this report.'};
    try {
      // The claim protects this fresh snapshot, including any other supervisor's create intent.
      const current=inspect(id);
      if (current.classification!=='plugin_defect' || current.cause!==r.cause) return {status:'needs_assessment',message:'Diagnosis changed before the report claim was acquired.'};
      r=report(id);
      let issue=r.issue_json?JSON.parse(r.issue_json):null;
      if (issue && provider.get) issue=await provider.get(issue.url);
      if (!issue) {
        const found=await search(id);
        if (found.status!=='searched') return found;
        const exact=found.candidates.filter((c)=>(c.body || '').includes(marker(r.cause)));
        if (exact.length===1) issue=exact[0];
        else if (exact.length>1) {
          if (!r.search_json || searchId!==found.searchId || typeof rationale!=='string' || !rationale.trim() || !match || match==='none') {
            return {...found,status:'needs_assessment',message:'Multiple signature matches need supervisor reconciliation.',candidates:exact};
          }
          issue=found.candidates.find((c)=>c.url===match); if (!issue) fail('selected match is not in the current search results');
          db().prepare('UPDATE diagnostic_reports SET decision_json=? WHERE cause=?').run(JSON.stringify({searchId,match,rationale,fix}),r.cause);
        }
        else if (['creating','uncertain'].includes(r.state)) return {status:'uncertain',message:'A previous create may have succeeded. No matching issue is visible; retain the draft and do not retry creation.',draft:r.draft};
        else {
          if (!r.search_json || searchId!==found.searchId || typeof rationale!=='string' || !rationale.trim()) {
            return {...found,status:'needs_assessment',message:'Review the returned candidates and draft, then resolve with --search-id and a rationale.'};
          }
          db().prepare('UPDATE diagnostic_reports SET decision_json=? WHERE cause=?').run(JSON.stringify({searchId,match,rationale,fix}),r.cause);
          if (match && match!=='none') {
            issue=found.candidates.find((c)=>c.url===match); if (!issue) fail('selected match is not in the current search results');
          } else if (match==='none') {
            if (!authorized) return {status:'authorization_required',draft:r.draft};
            db().prepare("UPDATE diagnostic_reports SET state='creating',updated=? WHERE cause=?").run(stamp(),r.cause);
            try {
              issue=await provider.create({...r.draft,body:r.draft.body+`\n\n<!-- ${marker(r.cause)} -->`});
              if (!validURL(issue?.url)) throw Error('invalid create response');
            } catch {
              db().prepare("UPDATE diagnostic_reports SET state='uncertain',updated=? WHERE cause=?").run(stamp(),r.cause);
              return {status:'uncertain',message:'Issue creation outcome is uncertain. Reconcile by searching; do not create again.',draft:r.draft};
            }
          } else return {...found,status:'needs_assessment'};
        }
      }
      db().prepare("UPDATE diagnostic_reports SET issue_json=?,state='linked',updated=? WHERE cause=?").run(JSON.stringify(issue),stamp(),r.cause);
      const affected=inspect(id).events.at(-1).version;
      const outcome=await releases(issue,fix || r.fix_ref || (issue.kind==='pull'?issue.url:null),affected);
      if (fix && outcome.fix) db().prepare('UPDATE diagnostic_reports SET fix_ref=? WHERE cause=?').run(String(fix),r.cause);
      db().prepare('UPDATE diagnostic_cases SET outcome_json=?,updated=? WHERE signature=?').run(JSON.stringify(outcome),stamp(),id);
      return outcome;
    } finally { db().prepare('UPDATE diagnostic_reports SET owner=NULL WHERE cause=? AND owner=?').run(r.cause,owner); }
  }
  return {record,list,inspect,assess,search,resolve};
}
function github() {
  function gh(args) {
    const r=spawnSync('gh',args,{encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024});
    if (r.status!==0) throw Error('GitHub request failed');
    return JSON.parse(r.stdout);
  }
  const item=(x)=>({url:x.html_url,body:x.body || '',title:x.title,state:String(x.state).toUpperCase(),kind:x.pull_request?'pull':'issue'});
  return {
    search:async({marker,title,cause,queries=[]})=>{
      const rows=[];
      for (const query of [marker,title,cause.split(/[._-]/).slice(0,2).join(' '),...queries]) {
        const pages=gh(['api','--method','GET','search/issues','-f',`q=repo:${REPO} ${query} in:title,body`,'-f','per_page=100','--paginate','--slurp']);
        if (pages.some((p)=>p.incomplete_results)) throw Error('incomplete search');
        rows.push(...pages.flatMap((p)=>p.items).map(item));
      }
      return [...new Map(rows.map((r)=>[r.url,r])).values()];
    },
    get:async(url)=>{
      if (!validURL(url)) fail('invalid report URL');
      const parts=url.split('/');
      return item(gh(['api',`repos/${REPO}/issues/${parts.at(-1)}`]));
    },
    create:async({title,body})=>{
      const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bug-scan-report-'));
      try {
        const file=path.join(dir,'report.json'); fs.writeFileSync(file,JSON.stringify({title,body}),{mode:0o600});
        return item(gh(['api',`repos/${REPO}/issues`,'--input',file]));
      } finally { fs.rmSync(dir,{recursive:true,force:true}); }
    },
    pull:async(ref)=>{
      const n=String(ref).replace(/^https:\/\/github\.com\/dk-code-factory\/bug-scan\/pull\//,'');
      if (!/^[1-9]\d*$/.test(n)) fail('fix must be a pull request in dk-code-factory/bug-scan');
      const p=gh(['api',`repos/${REPO}/pulls/${n}`]);
      return {url:p.html_url,mergedAt:p.merged_at,mergeCommit:p.merge_commit_sha};
    },
    releases:async()=>gh(['api',`repos/${REPO}/releases?per_page=100`,'--paginate','--slurp']).flat().map((r)=>({tag:r.tag_name,url:r.html_url,publishedAt:r.published_at,draft:r.draft,prerelease:r.prerelease})),
    contains:async(sha,tag)=>['ahead','identical'].includes(gh(['api',`repos/${REPO}/compare/${encodeURIComponent(sha)}...${encodeURIComponent(tag)}`]).status),
  };
}
module.exports={migrate,create,category,github};
