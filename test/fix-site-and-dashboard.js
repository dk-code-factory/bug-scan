'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const vm = require('node:vm');
const { anonymizeSiteData, validateSiteData } = require('../bin/lib/site-data');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin/bug-scan.js');
const EXPORT = path.join(ROOT, 'bin/site-export.js');
const APP_JS = fs.readFileSync(path.join(ROOT, 'docs/app.js'), 'utf8');

function setupStore(dir, name, populate) {
  const store = path.join(dir, 'stores', name);
  const env = {
    ...process.env,
    BUGSCAN_HOME: store,
    BUGSCAN_READONLY_REPO: '1',
    TMPDIR: dir, TMP: dir, TEMP: dir,
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
  };
  const init = spawnSync(process.execPath, [CLI, 'scans', '--json'],
    { cwd: ROOT, env, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
  assert.equal(init.status, 0, init.stderr);
  const db = new DatabaseSync(path.join(store, 'codescan.db'));
  try {
    populate(db, store, env);
  } finally {
    db.close();
  }
  return { store, env };
}

function runExport(t, configData, populate, { preload = null, expectFail = false, existingOut = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-fix-site-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { store, env } = setupStore(dir, 'fixture', populate);
  const config = path.join(dir, 'config.json');
  const out = path.join(dir, 'data.json');
  fs.writeFileSync(config, JSON.stringify(configData));
  if (existingOut !== null) fs.writeFileSync(out, existingOut);
  const args = [];
  if (preload) {
    const preloadFile = path.join(dir, 'preload.cjs');
    fs.writeFileSync(preloadFile, preload);
    args.push('--require', preloadFile);
  }
  args.push(EXPORT, '--home', path.dirname(store), '--config', config, '--out', out);
  const res = spawnSync(process.execPath, args,
    { cwd: ROOT, env, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' });
  if (expectFail) return { res, out, dir };
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(fs.readFileSync(out, 'utf8'));
  validateSiteData(data);
  return { data, res, out, dir };
}

async function renderSite(data, ids, defaults = {}, { buttons = [] } = {}) {
  class Element {
    constructor(tag = 'div') {
      this.tag = tag;
      this.children = [];
      this.attrs = {};
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.innerHTML = '';
      this.textContent = '';
      this.classList = { toggle() {}, remove() {}, add() {} };
    }
    appendChild(child) { this.children.push(child); return child; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    trigger(ev) { for (const fn of this.listeners[ev] || []) fn(); }
    querySelectorAll() { return []; }
    contains() { return false; }
  }
  const elements = Object.fromEntries(ids.map((id) => [id, new Element()]));
  for (const [id, props] of Object.entries(defaults)) Object.assign(elements[id], props);
  const presetButtons = buttons.map((preset) => {
    const el = new Element('button');
    el.dataset.preset = preset;
    return el;
  });
  const doc = {
    getElementById: (id) => elements[id] || null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-preset]' ? presetButtons : []),
    createElement: (tag) => new Element(tag),
    createElementNS: (_ns, tag) => new Element(tag),
  };
  await vm.runInNewContext(APP_JS, {
    document: doc,
    window: { addEventListener() {} },
    fetch: async () => ({ ok: true, json: async () => structuredClone(data) }),
    addEventListener() {},
  });
  return { elements, presetButtons };
}

function collectSvgTree(el, out = []) {
  if (!el) return out;
  out.push(el);
  for (const ch of el.children || []) collectSvgTree(ch, out);
  return out;
}

// Finding #471
test('#471: bench.repo lookup never matches an unnamed repository entry', () => {
  const raw = {
    generated: '2026-12-02',
    bench: { repo: null, sampleKb: 10, rows: [{ model: 'claude-opus-5-5', quality: 0.5 }] },
    repos: [{ repo: null, lang: 'go', scans: [] }, { repo: 'acme/real', lang: 'rust', scans: [] }],
  };
  const data = anonymizeSiteData(raw);
  assert.equal(data.bench.repo, null);
  validateSiteData(data);

  const rawUndef = {
    generated: '2026-12-02',
    bench: { sampleKb: 10, rows: [{ model: 'claude-opus-5-5', quality: 0.5 }] },
    repos: [{ lang: 'go', scans: [] }],
  };
  const dataUndef = anonymizeSiteData(rawUndef);
  assert.equal(dataUndef.bench.repo, null);
  validateSiteData(dataUndef);
});

// Finding #401
test('#401: failed compare or report subprocess aborts export and preserves previous snapshot', (t) => {
  const preload = `
    const cp = require('node:child_process');
    const orig = cp.spawnSync;
    cp.spawnSync = (cmd, args, opts) => {
      if (Array.isArray(args) && args.includes('compare')) {
        return { status: null, signal: null, stdout: '', stderr: 'simulated ENOBUFS', error: new Error('spawnSync ENOBUFS') };
      }
      return orig(cmd, args, opts);
    };
  `;
  const { res, out } = runExport(t, {}, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'rev','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES
        (1,'a.js','sha','100644',110000,'js','reviewed'),
        (2,'a.js','sha','100644',110000,'js','reviewed');`);
  }, { preload, expectFail: true, existingOut: 'existing-good-snapshot' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /ENOBUFS/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'existing-good-snapshot');
});

// Finding #473
test('#473: exportStore closes staged DatabaseSync handle on exception', (t) => {
  const preload = `
    const sqlite = require('node:sqlite');
    const cp = require('node:child_process');
    const OrigDB = sqlite.DatabaseSync;
    let openCount = 0;
    sqlite.DatabaseSync = class TrackedDB extends OrigDB {
      constructor(...args) {
        super(...args);
        openCount++;
      }
      close() {
        openCount--;
        return super.close();
      }
    };
    process.on('exit', () => {
      process.stderr.write('OPEN_DB_COUNT=' + openCount + '\\n');
    });
    const origSpawn = cp.spawnSync;
    cp.spawnSync = (cmd, args, opts) => {
      if (Array.isArray(args) && args.includes('scans')) {
        return { status: 1, signal: null, stdout: '', stderr: 'simulated scans failure' };
      }
      return origSpawn(cmd, args, opts);
    };
  `;
  const { res } = runExport(t, {}, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02');`);
  }, { preload, expectFail: true });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /OPEN_DB_COUNT=0/);
});

// Finding #402
test('#402: export with no qualifying projects fails without overwriting existing snapshot', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-empty-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'data.json');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(out, 'precious-snapshot');
  fs.writeFileSync(config, '{}');
  const res = spawnSync(process.execPath, [EXPORT, '--home', dir, '--config', config, '--out', out],
    { cwd: ROOT, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Site data has no projects/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'precious-snapshot');
});

// Finding #399
test('#399: lineage and zero-overlap effort studies are dropped without suppressing valid pairs', (t) => {
  const { data } = runExport(t, {
    effortStudies: [
      // Same profile across different commits -> lineage report (no basis)
      { store: 'fixture', scans: [1, 2] },
      // Different profiles with zero shared files -> basis.files === 0
      { store: 'fixture', scans: [3, 4] },
    ],
  }, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev1','same','h1','{"model":"codex:a"}','done','2026-12-01','2026-12-01'),
             (2,'rev2','same','h1','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (3,'rev1','other','h2','{"model":"claude-opus-5-5"}','done','2026-12-02','2026-12-02'),
             (4,'rev1','disjoint','h3','{"model":"codex:b"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES
        (1,'a.js','sha1','100644',110000,'js','reviewed'),
        (2,'a.js','sha1','100644',110000,'js','reviewed'),
        (3,'a.js','sha1','100644',110000,'js','reviewed'),
        (4,'b.js','sha2','100644',110000,'js','reviewed');`);
  });
  const [repo] = data.repos;
  assert.equal(repo.efforts.length, 0, 'Unusable studies (lineage and zero-overlap) must not be exported');
  // Scans 1 & 2 should now be eligible for head-to-head comparison with scan 3
  assert.equal(repo.compares.length, 2);
  assert.ok(repo.compares.every((c) => c.basisFiles === 1));
});

// Finding #400
test('#400: effort studies reject scans listed in excludeScans', (t) => {
  const { data } = runExport(t, {
    stores: { fixture: { excludeScans: [1] } },
    effortStudies: [{ store: 'fixture', scans: [1, 2] }],
  }, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'rev','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02'),
             (3,'rev','c','c','{"model":"claude-opus-5-5"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES
        (1,'a.js','sha','100644',110000,'js','reviewed'),
        (2,'a.js','sha','100644',110000,'js','reviewed'),
        (3,'a.js','sha','100644',110000,'js','reviewed');`);
  });
  const [repo] = data.repos;
  assert.equal(repo.scans.length, 2, 'Excluded scan 1 omitted from full scans');
  assert.equal(repo.efforts.length, 0, 'Effort study containing excluded scan 1 must be rejected');
  assert.equal(repo.compares.length, 1, 'Non-excluded scans 2 and 3 still compare head-to-head');
});

// Finding #472
test('#472: backup or alias stores do not leak excluded effort-study pairs into compares', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-fix-472-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { store: liveStore, env } = setupStore(dir, 'live', (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'rev','b','b','{"model":"claude-opus-5-5"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES
        (1,'a.js','sha','100644',110000,'js','reviewed'),
        (2,'a.js','sha','100644',110000,'js','reviewed');`);
  });
  // Create an imported backup store referencing live as its linked database
  const backupStore = path.join(dir, 'stores', 'backup');
  fs.mkdirSync(backupStore, { recursive: true });
  fs.copyFileSync(path.join(liveStore, 'codescan.db'), path.join(backupStore, 'codescan.db'));
  const bdb = new DatabaseSync(path.join(backupStore, 'codescan.db'));
  try {
    bdb.prepare("INSERT OR REPLACE INTO config(key,value) VALUES('_upgrade_origins',?)")
      .run(JSON.stringify([{ home: liveStore, maxScanId: 2 }]));
    bdb.prepare("INSERT OR REPLACE INTO config(key,value) VALUES('_upgrade_import',?)")
      .run(JSON.stringify({ source: 'import', linkedHome: liveStore, linkedDatabase: path.join(liveStore, 'codescan.db') }));
  } finally {
    bdb.close();
  }
  const config = path.join(dir, 'config.json');
  const out = path.join(dir, 'data.json');
  // Test both: study configured on live, and study configured on backup
  for (const studyStore of ['live', 'backup']) {
    fs.writeFileSync(config, JSON.stringify({
      stores: { live: { repo: 'repo-x' }, backup: { repo: 'repo-x' } },
      effortStudies: [{ store: studyStore, scans: [1, 2] }],
    }));
    const res = spawnSync(process.execPath, [EXPORT, '--home', path.dirname(liveStore), '--config', config, '--out', out],
      { cwd: ROOT, env, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' });
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(fs.readFileSync(out, 'utf8'));
    validateSiteData(data);
    const [repo] = data.repos;
    assert.equal(repo.efforts.length, 1, `study configured on ${studyStore} should export`);
    assert.equal(repo.compares.length, 0, `study configured on ${studyStore} must not leak pairs via alias/backup`);
  }
});

// Finding #398
test('#398: batched init curves reuse batch A by layout and avoid duplicate points or fake drops', (t) => {
  // Large file (100KB) in batch A packs identically at 40KB and 90KB.
  const sample = {
    a: [{ path: 'big.js', size: 102400, sha: 'a'.repeat(40), mode: '100644' }],
    b: [{ path: 's1.js', size: 10240, sha: 'b'.repeat(40), mode: '100644' },
        { path: 's2.js', size: 10240, sha: 'c'.repeat(40), mode: '100644' }],
    repo: { bytes: 204800, big: [102400] },
  };
  // Case 1: Identical effective coverage at 40KB and 90KB -> flat curve (filtered out, not a fake drop 1 -> 0.5)
  const { data: flatData } = runExport(t, { minInitIssues: 1 }, (db) => {
    db.prepare(`INSERT INTO calibrations(id,model,profile_name,commit_sha,sample_json,sample_bytes,medium_kb,status,result_kb,init_id,init_opts,created,updated)
      VALUES(1,'codex:gpt-6.1-sol','default','rev',?,122880,40,'done',90,1,'{"screen":[40,90]}','2026-12-02','2026-12-02')`)
      .run(JSON.stringify(sample));
    db.prepare("INSERT OR REPLACE INTO config(key,value) VALUES('init_sizes:1','[40,90]')").run();
    // A40 runs once (reused at 90KB), B40 and B90 each run and find the same 3 B issues
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,kind,cal_id,created,updated) VALUES
      (1,'rev','default','h','{"batch":"a","chunkKb":40,"layout":"big.js"}','done','cal',1,'2026-12-02','2026-12-02'),
      (2,'rev','default','h','{"batch":"b","chunkKb":40}','done','cal',1,'2026-12-02','2026-12-02'),
      (3,'rev','default','h','{"batch":"b","chunkKb":90}','done','cal',1,'2026-12-02','2026-12-02');
      INSERT INTO cal_findings(scan_id,path,line,severity,category,title) VALUES
        (1,'big.js',10,'high','logic','alpha bug one'),
        (1,'big.js',40,'high','logic','beta bug two'),
        (1,'big.js',80,'high','logic','gamma bug three'),
        (2,'s1.js',10,'high','logic','delta issue four'),
        (2,'s1.js',40,'high','logic','epsilon issue five'),
        (2,'s2.js',10,'high','logic','zeta issue six'),
        (3,'s1.js',10,'high','logic','delta issue four'),
        (3,'s1.js',40,'high','logic','epsilon issue five'),
        (3,'s2.js',10,'high','logic','zeta issue six');`);
  });
  assert.equal(flatData.repos[0].curves.length, 0, 'Identical effective coverage with reused batch A must not appear as a drop');

  // Case 2: B90 degrades to 1 of 3 issues while A40 is reused -> 2 points: 40KB=1.0, 90KB=0.67 (not 3 points, not 0.5)
  const { data: dropData } = runExport(t, { minInitIssues: 1 }, (db) => {
    db.prepare(`INSERT INTO calibrations(id,model,profile_name,commit_sha,sample_json,sample_bytes,medium_kb,status,result_kb,init_id,init_opts,created,updated)
      VALUES(1,'codex:gpt-6.1-sol','default','rev',?,122880,40,'done',40,1,'{"screen":[40,90]}','2026-12-02','2026-12-02')`)
      .run(JSON.stringify(sample));
    db.prepare("INSERT OR REPLACE INTO config(key,value) VALUES('init_sizes:1','[40,90]')").run();
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,kind,cal_id,created,updated) VALUES
      (1,'rev','default','h','{"batch":"a","chunkKb":40,"layout":"big.js"}','done','cal',1,'2026-12-02','2026-12-02'),
      (2,'rev','default','h','{"batch":"b","chunkKb":40}','done','cal',1,'2026-12-02','2026-12-02'),
      (3,'rev','default','h','{"batch":"b","chunkKb":90}','done','cal',1,'2026-12-02','2026-12-02');
      INSERT INTO cal_findings(scan_id,path,line,severity,category,title) VALUES
        (1,'big.js',10,'high','logic','alpha bug one'),
        (1,'big.js',40,'high','logic','beta bug two'),
        (1,'big.js',80,'high','logic','gamma bug three'),
        (2,'s1.js',10,'high','logic','delta issue four'),
        (2,'s1.js',40,'high','logic','epsilon issue five'),
        (2,'s2.js',10,'high','logic','zeta issue six'),
        (3,'s1.js',10,'high','logic','delta issue four');`);
  });
  assert.equal(dropData.repos[0].curves.length, 1);
  assert.deepEqual(dropData.repos[0].curves[0].rounds, [
    { kb: 40, score: 1, findings: 6 },
    { kb: 90, score: 0.67, findings: 4 },
  ]);
});

// Finding #397
test('#397: advance workflow triage jobs export verdicts, severity changes, and job costs once', async (t) => {
  const { data } = runExport(t, {}, (db) => {
    const jobCfg = JSON.stringify({
      groupSize: 5,
      stages: { triage: { runner: 'codex', model: 'codex:gpt-6.1-sol', effort: 'high' } },
    });
    const taskCfg = JSON.stringify({ runner: 'codex', model: 'codex:gpt-6.1-sol', effort: 'high' });
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"claude-opus-5-5"}','done','2026-12-02','2026-12-02'),
             (2,'rev','b','b','{"model":"codex:gpt-6.1-sol"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES
        (1,'a.js','sha','100644',110000,'js','reviewed'),
        (2,'a.js','sha','100644',110000,'js','reviewed');
      INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated,triage)
        VALUES (1,'f1',1,2,'rev','a.js',1,'high','logic','bug one','2026-12-02','2026-12-02','confirmed'),
               (2,'f2',1,1,'rev','a.js',20,'medium','logic','bug two','2026-12-02','2026-12-02','false_positive');
      INSERT INTO seen(finding_id,scan_id,severity) VALUES (1,1,'low'),(1,2,'low'),(2,1,'medium');`);
    db.prepare(`INSERT INTO stage_jobs(id,scan_id,commit_sha,type,target,selection_json,config_json,status,created,updated)
      VALUES (1,1,'rev','bugs','triage','[]',?,'completed','2026-12-02','2026-12-02'),
             (2,2,'rev','bugs','triage','[]',?,'completed','2026-12-03','2026-12-03')`).run(jobCfg, jobCfg);
    db.prepare(`INSERT INTO stage_tasks(id,job_id,scan_id,finding_id,stage,config_hash,config_json,state,created,updated)
      VALUES (1,1,1,1,'triage','h',?,'completed','2026-12-02','2026-12-02'),
             (2,1,1,2,'triage','h',?,'completed','2026-12-02','2026-12-02')`).run(taskCfg, taskCfg);
    // Task 1 is owned by job 1 and reused in job 2 via stage_job_items
    db.exec(`INSERT INTO stage_job_items VALUES (1,1,'triage',1),(1,2,'triage',2),(2,1,'triage',1);
      INSERT INTO stage_results VALUES
        (1,'{"verdict":"real","severity":"high"}','2026-12-02'),
        (2,'{"verdict":"false_positive","severity":"medium"}','2026-12-02');
      INSERT INTO agent_runs(scan_id,kind,runner,model,unit,started,usd,cost_operation,cost_stage)
        VALUES (1,'triage','codex','codex:gpt-6.1-sol','1,2','2026-12-02',0.40,'job-1','triage');`);
  });
  const [repo] = data.repos;
  assert.equal(repo.triage.length, 1, 'Reused task in job 2 must not create a duplicate verdict record');
  assert.deepEqual(repo.triage[0], {
    model: 'codex:gpt-6.1-sol',
    runner: 'codex',
    effort: 'high',
    groupSize: 5,
    findings: 2,
    verdicts: { real: 1, false_positive: 1 },
    severityChanged: 1,
    usd: 0.4,
    usdPerFinding: 0.2,
  });
  const { elements } = await renderSite(data, ['triage-table', 'triage-summary']);
  assert.match(elements['triage-summary'].innerHTML, /Agents recorded 2 verdicts/);
  assert.match(elements['triage-summary'].innerHTML, /Severity changed on 50%/);
  assert.match(elements['triage-table'].innerHTML, /\$0\.200/);

  // Mixed job: one task covered by a priced headless worker, one completed via native worker without agent_runs -> cost incomplete (null)
  const { data: mixedData } = runExport(t, {}, (db) => {
    const jobCfg = JSON.stringify({
      groupSize: 5,
      stages: { triage: { model: 'codex:gpt-6.1-sol' } }, // runner omitted -> inferred from model prefix
    });
    const taskCfg = JSON.stringify({ model: 'codex:gpt-6.1-sol' });
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"claude-opus-5-5"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES (1,'a.js','sha','100644',110000,'js','reviewed');
      INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated,triage)
        VALUES (1,'f1',1,1,'rev','a.js',1,'high','logic','bug one','2026-12-02','2026-12-02','confirmed'),
               (2,'f2',1,1,'rev','a.js',20,'medium','logic','bug two','2026-12-02','2026-12-02','confirmed');
      INSERT INTO seen(finding_id,scan_id,severity) VALUES (1,1,'high'),(2,1,'medium');`);
    db.prepare(`INSERT INTO stage_jobs(id,scan_id,commit_sha,type,target,selection_json,config_json,status,created,updated)
      VALUES (1,1,'rev','bugs','triage','[]',?,'completed','2026-12-02','2026-12-02')`).run(jobCfg);
    db.prepare(`INSERT INTO stage_tasks(id,job_id,scan_id,finding_id,stage,config_hash,config_json,state,created,updated)
      VALUES (1,1,1,1,'triage','h',?,'completed','2026-12-02','2026-12-02'),
             (2,1,1,2,'triage','h',?,'completed','2026-12-02','2026-12-02')`).run(taskCfg, taskCfg);
    db.exec(`INSERT INTO stage_job_items VALUES (1,1,'triage',1),(1,2,'triage',2);
      INSERT INTO stage_results VALUES
        (1,'{"verdict":"real","severity":"high"}','2026-12-02'),
        (2,'{"verdict":"real","severity":"medium"}','2026-12-02');
      INSERT INTO agent_runs(scan_id,kind,runner,model,unit,started,usd,cost_operation,cost_stage)
        VALUES (1,'triage','codex','codex:gpt-6.1-sol','1','2026-12-02',0.20,'job-1','triage');`);
  });
  const [mixedTriage] = mixedData.repos[0].triage;
  assert.equal(mixedTriage.findings, 2);
  assert.equal(mixedTriage.runner, 'codex');
  assert.equal(mixedTriage.usd, null, 'Partial worker coverage must keep job cost unknown');
  assert.equal(mixedTriage.usdPerFinding, null);
});

// Finding #413
test('#413: missing benchmark lines does not crash Models page rendering', async () => {
  const data = anonymizeSiteData({
    generated: '2026-12-02',
    bench: {
      repo: 'acme/go',
      sampleKb: 50,
      // lines intentionally omitted
      knownBugs: 4,
      distinctIssues: 10,
      rows: [{ model: 'claude-opus-5-5', chunkKb: 40, bugsFound: 3, quality: 0.75, usdPer100Kb: 1.2 }],
    },
    repos: [{
      name: 'acme/go', lang: 'go',
      scans: [{ id: 1, model: 'claude-opus-5-5', kb: 120, findings: 5, triaged: 5, confirmed: 5, falsePositive: 0, untriaged: 0, precision: 1 }],
      inits: [{ id: 1, sampleKb: 20, issues: 6, rows: [{ model: 'claude-opus-5-5', chunkKb: 40, quality: 0.8, findings: 6, status: 'done' }] }],
      curves: [], compares: [], efforts: [], triage: [],
    }],
  });
  validateSiteData(data);
  const { elements } = await renderSite(data, ['bench-desc', 'bench-chart', 'bench-table', 'cal-charts', 'cal-legend', 'init-body', 'lang-table']);
  assert.match(elements['bench-desc'].innerHTML, /50KB of Go/);
  assert.doesNotMatch(elements['bench-desc'].innerHTML, /lines/);
  assert.match(elements['bench-table'].innerHTML, /Opus 5\.5/);
  assert.match(elements['init-body'].innerHTML, /40KB/);
  assert.match(elements['lang-table'].innerHTML, /Go/);

  // Also verify bench.repo === null renders grammatically without a dangling leading colon
  data.bench.repo = null;
  const { elements: anonEl } = await renderSite(data, ['bench-desc', 'bench-chart', 'bench-table']);
  assert.match(anonEl['bench-desc'].innerHTML, /^Anonymous sample: 50KB of Go/);
});

// Findings #414 and #452
test('#414 & #452: scatter filters non-finite benchmark points and handles empty/zero price ranges safely', async () => {
  const makeData = (rows) => anonymizeSiteData({
    generated: '2026-12-02',
    bench: { repo: 'acme/go', sampleKb: 50, lines: 1000, knownBugs: 5, distinctIssues: 10, rows },
    repos: [{ name: 'acme/go', lang: 'go', scans: [], inits: [], curves: [], compares: [], efforts: [], triage: [] }],
  });

  // Mix of finite, null price, undefined price, and null quality
  const mixed = makeData([
    { model: 'claude-opus-5-5', chunkKb: 20, bugsFound: 5, quality: 0.8, usdPer100Kb: 1.5 },
    { model: 'claude-sonnet-5-5', chunkKb: 20, bugsFound: 3, quality: 0.5, usdPer100Kb: null },
    { model: 'claude-haiku-5-5', chunkKb: 40, bugsFound: 2, quality: 0.3 }, // usdPer100Kb omitted
    { model: 'codex:gpt-6.1-sol', chunkKb: 40, bugsFound: 4, quality: null, usdPer100Kb: 0.9 },
  ]);
  let { elements } = await renderSite(mixed, ['bench-desc', 'bench-chart', 'bench-table']);
  const nodes = collectSvgTree(elements['bench-chart']);
  const circles = nodes.filter((n) => n.tag === 'circle' && !n.attrs.class);
  assert.equal(circles.length, 1, 'Only the single finite (price, quality) point should be plotted');
  for (const n of nodes) {
    for (const [k, v] of Object.entries(n.attrs || {})) {
      assert.doesNotMatch(v, /NaN|Infinity/, `SVG attr ${k}=${v} must be finite`);
    }
  }
  assert.match(elements['bench-table'].innerHTML, /Sonnet 5\.5.*–/);
  assert.match(elements['bench-table'].innerHTML, /Haiku 5\.5/);
  assert.match(elements['bench-table'].innerHTML, /Codex gpt-6\.1-sol/);

  // Zero-price point (x = 0) must not divide by 0
  const zeroPrice = makeData([
    { model: 'claude-opus-5-5', chunkKb: 20, bugsFound: 5, quality: 0.8, usdPer100Kb: 0 },
  ]);
  ({ elements } = await renderSite(zeroPrice, ['bench-desc', 'bench-chart', 'bench-table']));
  for (const n of collectSvgTree(elements['bench-chart'])) {
    for (const [k, v] of Object.entries(n.attrs || {})) {
      assert.doesNotMatch(v, /NaN|Infinity/, `Zero-price SVG attr ${k}=${v} must be finite`);
    }
  }

  // No plottable points at all -> graceful empty state, no broken SVG
  const emptyPlot = makeData([
    { model: 'claude-opus-5-5', chunkKb: 20, bugsFound: 5, quality: null, usdPer100Kb: null },
  ]);
  ({ elements } = await renderSite(emptyPlot, ['bench-desc', 'bench-chart', 'bench-table']));
  assert.equal(elements['bench-chart'].children.length, 0);
  assert.match(elements['bench-chart'].innerHTML, /No plottable data/);
});

// Finding #412
test('#412: models present only in effort studies appear in headline totals and language table', async () => {
  const data = anonymizeSiteData({
    generated: '2026-12-02',
    repos: [{
      name: 'acme/rust', lang: 'rust',
      scans: [{ id: 1, model: 'claude-opus-5-5', kb: 110, findings: 4, triaged: 4, confirmed: 4, falsePositive: 0, untriaged: 0, precision: 1 }],
      efforts: [{
        basisKb: 90, basisFiles: 5, issues: 4, confirmedIssues: 4,
        rows: [
          { id: 1, model: 'claude-opus-5-5', effort: 'high', kb: 110, confirmedRecall: 0.8, usdPer100Kb: 1.0 },
          { id: 2, model: 'codex:gpt-6.1-sol', effort: 'high', kb: 90, confirmedRecall: 0.7, usdPer100Kb: 0.5 },
        ],
        combos: [],
      }],
      inits: [], curves: [], compares: [], triage: [],
    }],
  });
  validateSiteData(data);
  const { elements } = await renderSite(data, ['headline', 'method-scope', 'method-permodel', 'lang-table']);
  assert.match(elements.headline.innerHTML, /models compared<\/div><div class="v">2/);
  assert.match(elements['method-permodel'].textContent, /Codex gpt-6\.1-sol ran only in effort studies/);
  assert.match(elements['lang-table'].innerHTML, /Opus, Codex|Codex, Opus/);
});

// Finding #415
test('#415: language comparisons include measured calibration rows marked pruned', async () => {
  const data = anonymizeSiteData({
    generated: '2026-12-02',
    repos: [{
      name: 'acme/go', lang: 'go',
      scans: [],
      inits: [{
        id: 1, sampleKb: 30, issues: 8,
        rows: [
          { model: 'claude-opus-5-5', status: 'done', chunkKb: 40, quality: 0.85, findings: 7 },
          { model: 'codex:gpt-6.1-sol', status: 'pruned', chunkKb: 40, quality: 0.45, findings: 4 },
        ],
      }],
      curves: [], compares: [], efforts: [], triage: [],
    }],
  });
  const { elements } = await renderSite(data, ['lang-table', 'pick-lang', 'pick-goal', 'pick-claude', 'pick-out'], {
    'pick-lang': { value: 'Go' }, 'pick-goal': { value: 'cheap' }, 'pick-claude': { checked: false },
  });
  assert.match(elements['lang-table'].innerHTML, /data-l="models run"[^>]*>Opus, Codex/);
  assert.match(elements['lang-table'].innerHTML, /data-l="compared">yes/);
  assert.match(elements['pick-out'].innerHTML, /Codex gpt-6\.1-sol.*0\.45/);
});

// Finding #416
test('#416: model picker recognizes multi-model effort studies even with no confirmed issues', async () => {
  const data = anonymizeSiteData({
    generated: '2026-12-02',
    repos: [{
      name: 'acme/go', lang: 'go',
      scans: [
        { id: 1, model: 'claude-opus-5-5', kb: 110, findings: 2, triaged: 0, confirmed: 0, falsePositive: 0, untriaged: 2 },
        { id: 2, model: 'codex:gpt-6.1-sol', kb: 110, findings: 3, triaged: 0, confirmed: 0, falsePositive: 0, untriaged: 3 },
      ],
      efforts: [{
        basisKb: 110, basisFiles: 5, issues: 4, confirmedIssues: 0,
        rows: [
          { id: 1, model: 'claude-opus-5-5', effort: 'high', kb: 110, confirmedRecall: null, usd: 2, usdPer100Kb: 1.8 },
          { id: 2, model: 'codex:gpt-6.1-sol', effort: 'high', kb: 110, confirmedRecall: null, usd: 1, usdPer100Kb: 0.9 },
        ],
        combos: [],
      }],
      inits: [], curves: [], compares: [], triage: [],
    }],
  });
  const { elements } = await renderSite(data, ['lang-table', 'pick-lang', 'pick-goal', 'pick-claude', 'pick-out'], {
    'pick-lang': { value: 'Go' }, 'pick-goal': { value: 'cheap' }, 'pick-claude': { checked: false },
  });
  assert.match(elements['lang-table'].innerHTML, /data-l="compared">yes/);
  assert.match(elements['pick-out'].innerHTML, /models compared on this language/);
  assert.doesNotMatch(elements['pick-out'].innerHTML, /No two models were compared on Go/);
  assert.match(elements['pick-out'].innerHTML, /recall unavailable/);
});

// Finding #417
test('#417: completed init calibrations populate Opus chunk even when no curve is exported', async () => {
  const data = anonymizeSiteData({
    generated: '2026-12-02',
    repos: [{
      name: 'acme/go', lang: 'go',
      scans: [],
      inits: [{
        id: 1, sampleKb: 30, issues: 8,
        rows: [{ model: 'claude-opus-5-5', status: 'done', chunkKb: 40, quality: 0.9, findings: 8 }],
      }],
      curves: [], compares: [], efforts: [], triage: [],
    }],
  });
  const { elements } = await renderSite(data, ['lang-table']);
  assert.match(elements['lang-table'].innerHTML, /data-l="Opus chunk">40KB/);
  assert.doesNotMatch(elements['lang-table'].innerHTML, /not calibrated/);
});

// Finding #418
test('#418: explorer breaks cent-rounded $/confirmed ties using exact usd / confirmed', async (t) => {
  const published = require('../docs/data.json');
  const ids = 'table repo lang model effort view x y chart-repo chart cap note'.split(' ').map((x) => 'ex-' + x);
  const defaults = Object.fromEntries(ids.map((id) => [id, { value: 'any' }]));
  defaults['ex-repo'].value = 'Project E';
  defaults['ex-model'].value = 'Opus 5.5';
  defaults['ex-view'].value = 'overview';
  const { elements, presetButtons } = await renderSite(published, ids, defaults, { buttons: ['value'] });
  presetButtons[0].trigger('click');
  const html = elements['ex-table'].innerHTML;
  const lowPos = html.indexOf('>low<');
  const medPos = html.indexOf('>medium<');
  assert.ok(lowPos > 0 && medPos > 0, 'Both low and medium Opus rows should appear');
  assert.ok(lowPos < medPos, 'Opus low ($7.72/29 = $0.2662) must sort before Opus medium ($10.09/37 = $0.2727)');

  // Also verify fresh exports preserve unrounded usdPerConfirmed on full scans
  const { data } = runExport(t, {}, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"claude-opus-5-5"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES (1,'a.js','sha','100644',110000,'js','reviewed');
      INSERT INTO agent_runs(scan_id,kind,runner,started,usd) VALUES (1,'review','claude','2026-12-02',1);
      INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated,triage)
        VALUES (1,'f1',1,1,'rev','a.js',1,'high','logic','a','2026-12-02','2026-12-02','confirmed'),
               (2,'f2',1,1,'rev','a.js',2,'high','logic','b','2026-12-02','2026-12-02','confirmed'),
               (3,'f3',1,1,'rev','a.js',3,'high','logic','c','2026-12-02','2026-12-02','confirmed');
      INSERT INTO seen(finding_id,scan_id,severity) VALUES (1,1,'high'),(2,1,'high'),(3,1,'high');`);
  });
  assert.equal(data.repos[0].scans[0].usdPerConfirmed, 1 / 3);
});

// Finding #419
test('#419: explorer note accurately explains how unique changes with more comparison scans', async () => {
  const published = require('../docs/data.json');
  const ids = 'table repo lang model effort view x y chart-repo chart cap note'.split(' ').map((x) => 'ex-' + x);
  const defaults = Object.fromEntries(ids.map((id) => [id, { value: 'any' }]));
  defaults['ex-view'].value = 'overview';
  const { elements } = await renderSite(published, ids, defaults);
  assert.doesNotMatch(elements['ex-note'].innerHTML, /unique<\/b> grows/);
  assert.match(elements['ex-note'].innerHTML, /unique<\/b> shrinks/);
});

// Finding #453
test('#453: studySize rejects ambiguous colliding scan IDs in legacy snapshots', async () => {
  const legacy = {
    repos: [{
      name: 'Project A', lang: 'go',
      scans: [
        { id: 7, model: 'claude-opus-5-5', kb: 100, findings: 1, triaged: 1, confirmed: 1, falsePositive: 0, untriaged: 0 },
        { id: 7, model: 'codex:gpt-6.1-sol', kb: 200, findings: 1, triaged: 1, confirmed: 1, falsePositive: 0, untriaged: 0 },
      ],
      efforts: [{
        basisKb: 100, basisFiles: 1, issues: 1, confirmedIssues: 1,
        // kb omitted on effort row -> must look up in repo.scans, which has two id=7 scans!
        rows: [{ id: 7, model: 'claude-opus-5-5', effort: 'high', usd: 2, usdPer100Kb: 1, confirmedRecall: 0.8, agentMinutes: 10, wallMinutes: 5 }],
        combos: [],
      }],
      compares: [], inits: [], curves: [], triage: [],
    }],
  };
  const { elements } = await renderSite(legacy, ['pick-lang', 'pick-goal', 'pick-claude', 'pick-out'], {
    'pick-lang': { value: 'any' }, 'pick-goal': { value: 'cheap' }, 'pick-claude': { checked: false },
  });
  // Because studySize is ambiguous (null), agent-minutes per 100KB must be '–', not 10.0 from the first colliding scan
  assert.match(elements['pick-out'].innerHTML, /<b>–<\/b>agent-minutes/);
});

// Finding #456
test('#456: calibration curve legend includes models outside MODELS and uses exact prefix matching', async () => {
  const data = anonymizeSiteData({
    generated: '2026-12-02',
    repos: [{
      name: 'acme/go', lang: 'go',
      scans: [], compares: [], inits: [], efforts: [], triage: [],
      curves: [
        { id: 1, model: 'gemini:gemini-2.5-pro', status: 'done', resultKb: 40, rounds: [{ kb: 40, score: 1, findings: 5 }, { kb: 90, score: 0.5, findings: 3 }] },
        { id: 2, model: 'custom-claude-opus-5-5', status: 'done', resultKb: 40, rounds: [{ kb: 40, score: 1, findings: 5 }, { kb: 90, score: 0.6, findings: 3 }] },
      ],
    }],
  });
  const { elements } = await renderSite(data, ['cal-charts', 'cal-legend']);
  assert.match(elements['cal-legend'].innerHTML, /gemini-2\.5-pro/);
  assert.match(elements['cal-legend'].innerHTML, /custom-claude-opus-5-5/);
  assert.doesNotMatch(elements['cal-legend'].innerHTML, /Opus 5\.5/);
});

// Finding #454
test('#454: recommendation prefers known exact unit rate over missing usd on score ties', async () => {
  const mk = (rows) => anonymizeSiteData({
    generated: '2026-12-02',
    repos: [{
      name: 'acme/go', lang: 'go',
      scans: [], compares: [], inits: [], curves: [], triage: [],
      efforts: [{ basisKb: 100, basisFiles: 2, issues: 10, confirmedIssues: 10, rows, combos: [] }],
    }],
  });
  const missingUsd = { id: 1, model: 'codex:a', effort: 'low', kb: 100, confirmed: 10, usd: null, usdPerConfirmed: 0.50 };
  const knownHigh = { id: 2, model: 'codex:b', effort: 'medium', kb: 100, confirmed: 10, usd: 5.04, usdPerConfirmed: 0.50 };
  const knownLow = { id: 3, model: 'codex:c', effort: 'high', kb: 100, confirmed: 10, usd: 4.96, usdPerConfirmed: 0.50 };

  // Known unit (0.504) must beat unknown unit (null) regardless of input order
  for (const order of [[missingUsd, knownHigh], [knownHigh, missingUsd]]) {
    const { elements } = await renderSite(mk(order), ['pick-lang', 'pick-goal', 'pick-claude', 'pick-out'], {
      'pick-lang': { value: 'any' }, 'pick-goal': { value: 'value' }, 'pick-claude': { checked: false },
    });
    assert.match(elements['pick-out'].innerHTML, /--model codex:b/);
    assert.doesNotMatch(elements['pick-out'].innerHTML, /--model codex:a/);
  }
  // Across all three in any permutation, knownLow (0.496) must always win
  for (const order of [
    [missingUsd, knownHigh, knownLow],
    [knownHigh, missingUsd, knownLow],
    [knownLow, missingUsd, knownHigh],
  ]) {
    const { elements } = await renderSite(mk(order), ['pick-lang', 'pick-goal', 'pick-claude', 'pick-out'], {
      'pick-lang': { value: 'any' }, 'pick-goal': { value: 'value' }, 'pick-claude': { checked: false },
    });
    assert.match(elements['pick-out'].innerHTML, /--model codex:c/);
  }
});

// Finding #455
test('#455: comboLabel checks distinct effort levels and no repeats for "all N levels"', async () => {
  const row = (id, effort, recall) => ({
    id, model: 'codex:gpt-6.1-sol', effort, kb: 100, usd: 1, usdPer100Kb: 1,
    confirmedRecall: recall, confirmed: 5, falsePositive: 0, severity: {}, agents: 1,
  });
  const rows = [row(1, 'low', 0.4), row(2, 'medium', 0.6), row(3, 'high', 0.8)];
  const data = anonymizeSiteData({
    generated: '2026-12-02',
    repos: [{
      name: 'acme/go', lang: 'go',
      scans: [], compares: [], inits: [], curves: [], triage: [],
      efforts: [{
        basisKb: 100, basisFiles: 2, issues: 5, confirmedIssues: 5, rows,
        combos: [
          // 3 repeated runs of 'high' -> NOT "all 3 levels"
          { runs: [2, 2, 2].map((rowIndex) => ({ ...rows[rowIndex], rowIndex })), recall: 0.85, usd: 3 },
          // 3 distinct levels low + medium + high -> "all 3 levels"
          { runs: [0, 1, 2].map((rowIndex) => ({ ...rows[rowIndex], rowIndex })), recall: 0.95, usd: 3 },
          // 4 runs (all 3 distinct + extra repeat) -> list all 4, do not hide repeat behind "all 3 levels"
          { runs: [0, 1, 2, 2].map((rowIndex) => ({ ...rows[rowIndex], rowIndex })), recall: 0.96, usd: 4 },
        ],
      }],
    }],
  });
  const { elements } = await renderSite(data, ['effort-body']);
  const comboTable = elements['effort-body'].children[0].children.find((el) => el.innerHTML?.includes('<th>whole scan</th>'));
  assert.ok(comboTable);
  const trs = comboTable.innerHTML.match(/<tr>.*?<\/tr>/g);
  // trs[0] header, trs[1] single-run baseline, trs[2] 3x high, trs[3] low+medium+high, trs[4] low+medium+high+high
  assert.doesNotMatch(trs[2], /all 3 levels/);
  assert.match(trs[2], /high.*high.*high/);
  assert.match(trs[3], /all 3 levels/);
  assert.doesNotMatch(trs[4], /all 3 levels/);
  assert.match(trs[4], /low.*medium.*high.*high/);
});
