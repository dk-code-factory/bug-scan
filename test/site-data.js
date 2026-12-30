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

function source() {
  const scan = (store, id, commit, usd) => ({ store, id, commit, profile: 'secret-profile', model: 'claude-opus-5-5', effort: 'high', runner: 'claude', usd, findings: 5, secretPath: '/home/alice/repo/a.c', severity: { high: 5 } });
  return { generated: '2026-12-02', secret: 'root secret', bench: { repo: 'acme/secret', commit: 'secretsha', sampleKb: 10, rows: [{ model: 'claude-opus-5-5', quality: .5, note: 'secret source note' }] },
    repos: [{ name: 'acme/secret', public: true, url: 'https://github.com/acme/secret', lang: 'ts+rust',
      scans: [scan('source-store-a', 7, 'secretsha', 1), scan('source-store-a', 8, 'secretsha', 2), scan('source-store-b', 7, 'secretsha2', 3), scan('source-store-b', 8, 'secretsha2', 4)],
      compares: ['source-store-a', 'source-store-b'].map((store) => ({ store, basisKb: 10, scans: [{ id: 7, model: 'claude-opus-5-5', findings: 5 }, { id: 8, model: 'claude-opus-5-5', findings: 6 }] })),
      inits: ['source-store-a', 'source-store-b'].map((store) => ({ store, id: 4, sampleKb: 10, issues: 5, created: '2026-01-01', rows: [] })),
      curves: ['source-store-a', 'source-store-b'].map((store) => ({ store, id: 4, model: 'claude-opus-5-5', init: 4, status: 'done', resultKb: 10, decision: 'secret decision', rounds: [{ kb: 10, score: .5, findings: 5 }] })),
      efforts: [{ store: 'source-store-b', repo: 'acme/secret', title: 'secret title', triagedBy: 'Codex gpt-6.1-sol auto-triage at high effort (25 findings confirmed earlier by hand)',
        basisKb: 10, rows: [{ id: 7, model: 'claude-opus-5-5', usd: 3 }], combos: [] }], triage: [] }] };
}

test('header-dominant C/C++ scans pass the publication language boundary', () => {
  const input = source(); input.repos[0].lang = 'c/c++';
  const data = anonymizeSiteData(input); validateSiteData(data);
  assert.equal(data.repos[0].lang, 'c/c++');
});

test('known source extensions without a language alias retain their labels', () => {
  const raw = source();
  for (const lang of ['vue', 'svelte', 'dart', 'hs', 'clj', 'exs', 'asm']) {
    raw.repos[0].lang = lang;
    const data = anonymizeSiteData(raw);
    assert.equal(data.repos[0].lang, lang);
    validateSiteData(data);
  }
});

test('publication reconstructs every object and strips public and private source metadata', () => {
  const original = source(), saved = structuredClone(original), data = anonymizeSiteData(original);
  validateSiteData(data);
  assert.deepEqual(original, saved, 'Source objects must remain intact');
  assert.equal(data.repos[0].name, 'Project A');
  assert.equal(data.bench.repo, 'Project A');
  const raw = JSON.stringify(data);
  for (const secret of ['acme', 'secret', 'source-store', '/home/', '2026-01-01', 'github.com']) assert.ok(!raw.includes(secret), secret);
  assert.deepEqual(data.repos[0].scans.map((s) => s.usd), [1, 2, 3, 4]);
  assert.deepEqual(data.repos[0].scans.map((s) => s.revision), [1, 1, 2, 2]);
  assert.equal(data.repos[0].efforts[0].triageModel, 'codex:gpt-6.1-sol');
  assert.equal(data.repos[0].efforts[0].handConfirmed, 25);
});

test('colliding store-local scan and calibration IDs retain their correct relationships', () => {
  const [r] = anonymizeSiteData(source()).repos;
  assert.deepEqual(r.scans.map((s) => s.id), [1, 2, 3, 4]);
  assert.deepEqual(r.compares.map((c) => c.scans.map((s) => s.id)), [[1, 2], [3, 4]]);
  assert.equal(r.efforts[0].rows[0].id, 3);
  assert.deepEqual(r.curves.map((c) => c.init), [1, 2]);
});

test('studies keep runs omitted by the full-scan size threshold', () => {
  const raw = source();
  raw.repos[0].efforts[0].rows.push({ id: 99, model: 'claude-opus-5-5', findings: 4 });
  const data = anonymizeSiteData(raw);
  validateSiteData(data);
  assert.equal(data.repos[0].scans.length, 4);
  assert.equal(data.repos[0].efforts[0].rows[1].id, 5);
  assert.equal(data.repos[0].efforts[0].rows[1].findings, 4);
});

test('model routing retains model identity while dropping intermediate account names', () => {
  const raw = source(); raw.repos[0].scans[0].model = 'opencode:private-account/gpt-6.2-sol';
  const data = anonymizeSiteData(raw);
  assert.equal(data.repos[0].scans[0].model, 'opencode:gpt-6.2-sol');
  assert.ok(!JSON.stringify(data).includes('private-account'));
  validateSiteData(data);
});

test('OpenCode variants survive publication without exposing routing namespaces', () => {
  const raw = source();
  raw.repos[0].scans[0].model = 'opencode:private-account/provider/gpt-6.2-sol#low';
  const data = anonymizeSiteData(raw);
  assert.equal(data.repos[0].scans[0].model, 'opencode:gpt-6.2-sol#low');
  assert.ok(!JSON.stringify(data).includes('private-account'));
  validateSiteData(data);
  for (const model of ['opencode:provider/model#', 'opencode:provider/model#low/private', 'codex:model#low']) {
    raw.repos[0].scans[0].model = model;
    assert.throws(() => anonymizeSiteData(raw), /Invalid site model/);
  }
});

test('completed benchmarks retain pruned candidates at the publication boundary', () => {
  const raw = source();
  raw.repos[0].inits[0].rows = [
    { model: 'claude-opus-5-5', status: 'done', quality: .5 },
    { model: 'codex:gpt-6.1-sol', status: 'pruned', quality: null },
  ];
  const data = anonymizeSiteData(raw);
  assert.equal(data.repos[0].inits[0].rows[1].status, 'pruned');
  validateSiteData(data);
});

function exportFixture(t, configData, populate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-triage-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'stores', 'fixture');
  const root = path.resolve(__dirname, '..');
  const env = { ...process.env, BUGSCAN_HOME: store, BUGSCAN_READONLY_REPO: '1',
    TMPDIR: dir, TMP: dir, TEMP: dir,
    XDG_CONFIG_HOME: path.join(dir, 'config'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude') };
  const init = spawnSync(process.execPath, [path.join(root, 'bin/bug-scan.js'), 'scans', '--json'],
    { cwd: root, env, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
  assert.equal(init.status, 0, init.stderr);
  const db = new DatabaseSync(path.join(store, 'codescan.db'));
  try {
    populate(db, dir, env);
  } finally { db.close(); }
  const config = path.join(dir, 'config.json'), out = path.join(dir, 'data.json');
  fs.writeFileSync(config, JSON.stringify(configData));
  const exported = spawnSync(process.execPath, [path.join(root, 'bin/site-export.js'), '--home', path.dirname(store), '--config', config, '--out', out],
    { cwd: root, env, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
  assert.equal(exported.status, 0, exported.stderr);
  const data = JSON.parse(fs.readFileSync(out, 'utf8'));
  validateSiteData(data);
  return data;
}

test('triage export migrates legacy triage runs and keeps incomplete costs unknown per repository and preserves recorded zero', (t) => {
  const data = exportFixture(t, { stores: { fixture: { scans: { 1: 'repo-a', 2: 'repo-b' } } } }, (db) => {
    db.exec(`CREATE TABLE triage_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, created TEXT NOT NULL, repo TEXT, group_size INTEGER NOT NULL, model TEXT, lanes INTEGER, status TEXT NOT NULL, task_id TEXT, runner TEXT, effort TEXT, trackers TEXT);
      CREATE TABLE triage_groups (run_id INTEGER NOT NULL, gid INTEGER NOT NULL, ids_json TEXT NOT NULL, state TEXT NOT NULL, claimed_at TEXT, done_at TEXT, owner TEXT, PRIMARY KEY (run_id, gid));
      CREATE TABLE triage_results (run_id INTEGER NOT NULL, finding_id INTEGER NOT NULL, verdict TEXT NOT NULL, severity_old TEXT, severity_new TEXT, fix_loc INTEGER, issue TEXT, note TEXT, ts TEXT NOT NULL, type_old TEXT, type_new TEXT, issue_search TEXT, PRIMARY KEY (run_id, finding_id));`);
    const finding = db.prepare(`INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,severity,category,title,created,updated)
      VALUES(?,?,?,?,'revision','a.js','high','logic','fixture','2026-12-02','2026-12-02')`);
    for (const [id, scan] of [[1, 1], [2, 1], [3, 2]]) finding.run(id, `finding-${id}`, scan, scan);
    for (let id = 1; id <= 6; id++) {
      db.prepare("INSERT INTO triage_runs(id,created,group_size,model,status) VALUES(?,'2026-12-02',2,'codex:gpt-6.1-sol','done')").run(id);
      const ids = id === 1 ? [1, 2, 3] : [1];
      for (const fid of ids) db.prepare("INSERT INTO triage_results(run_id,finding_id,verdict,ts) VALUES(?,?,'real','2026-12-02')").run(id, fid);
      if (id !== 6) db.prepare("INSERT INTO triage_groups(run_id,gid,ids_json,state) VALUES(?,1,'[1]','done')").run(id);
    }
    db.exec("INSERT INTO triage_groups(run_id,gid,ids_json,state) VALUES(1,2,'[2,3]','done')");
    const agent = db.prepare(`INSERT INTO agent_runs(triage_run_id,kind,runner,unit,started,usd)
      VALUES(?,'triage','codex',?,'2026-12-02',?)`);
    for (const row of [[1, '1', 1], [1, '1', null], [1, '2', 4], [2, '1', null], [3, '1', 2],
      [3, '1', 1], [4, '1', 0], [6, 'legacy', 2], [6, 'legacy', null]]) agent.run(...row);
  });
  const [a, b] = data.repos;
  assert.deepEqual(a.triage.map((r) => [r.usd, r.usdPerFinding]), [[null, null], [null, null], [3, 3], [0, 0], [null, null], [null, null]]);
  assert.deepEqual(b.triage.map((r) => [r.usd, r.usdPerFinding]), [[2, 2]], 'Unknown attempts affect only their recipient repositories');
  assert.equal(a.triage[0].findings, 2, 'Verdict counts remain available even when cost is incomplete');
});

async function renderSite(data, ids, defaults = {}) {
  class Element {
    constructor() { this.children = []; this.style = {}; }
    appendChild(child) { this.children.push(child); }
    setAttribute() {}
    addEventListener() {}
    querySelectorAll() { return []; }
  }
  const elements = Object.fromEntries(ids.map((id) => [id, new Element()]));
  for (const [id, props] of Object.entries(defaults)) Object.assign(elements[id], props);
  const document = { getElementById: (id) => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
    createElement: () => new Element(), createElementNS: () => new Element() };
  await vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../docs/app.js'), 'utf8'), {
    document, window: { addEventListener() {} }, fetch: async () => ({ json: async () => data }), addEventListener() {},
  });
  return elements;
}

test('study tables display unknown prices and compare only recorded prices', async () => {
  const raw = source(), repo = raw.repos[0];
  const row = (effort, price, recall = .8, model = 'codex:gpt-6.1-sol') => ({ id: 7, model, effort,
    usd: price, usdPer100Kb: price, confirmedRecall: recall, confirmed: 1, falsePositive: 0, severity: {}, agents: 1 });
  const runs = [{ model: 'codex:gpt-6.1-sol', effort: 'xhigh' }, { model: 'claude-opus-5-5', effort: 'max' }];
  repo.efforts = [{ basisKb: 100, basisFiles: 1, issues: 1, confirmedIssues: 1,
    rows: [row('high', null), row('xhigh', 2, .79), row('max', 3, .7, 'claude-opus-5-5')],
    combos: [{ runs, usd: null, recall: 1 }, { runs: [runs[0]], usd: 5, recall: .9 }, { runs: [runs[1]], usd: 0, recall: .5 }] }];
  let elements = await renderSite(raw, ['effort-body', 'prov-sum', 'prov-effort', 'prov-effort-desc', 'prov-table']);
  const comboTable = elements['effort-body'].children[0].children.find((el) => el.innerHTML?.includes('<th>whole scan</th>'));
  assert.ok(comboTable);
  const rows = comboTable.innerHTML.match(/<tr>.*?<\/tr>/g);
  assert.match(rows[1], /xhigh.*\$2\.00/);
  assert.match(rows[2], /<td>–<\/td><td>–<\/td>/);
  assert.doesNotMatch(rows[3], /costs more than/);
  assert.match(rows[4], /\$0\.00/);
  assert.match(elements['prov-effort'].innerHTML, /merged.*data-l="\$\/100KB">–<\/td>/);
  repo.efforts[0].rows.forEach((r) => { r.usd = null; r.usdPer100Kb = null; });
  repo.efforts[0].combos[0].usd = 1;
  elements = await renderSite(raw, ['effort-body']);
  const allUnknown = elements['effort-body'].children[0].children.find((el) => el.innerHTML?.includes('<th>whole scan</th>')).innerHTML;
  assert.match(allUnknown, /high.*single run.*<td>–<\/td><td>–<\/td>/);
  assert.match(allUnknown, /costs more than/);
});

test('the deployment check rejects identifiers and unapproved fields added after export', () => {
  for (const change of [
    (d) => { d.repos[0].name = 'acme/secret'; },
    (d) => { d.repos[0].url = 'https://github.com/acme/secret'; },
    (d) => { d.repos[0].scans[0].profile = 'secret-profile'; },
    (d) => { d.bench.commit = 'secretsha'; },
    (d) => { d.repos[0].efforts[0].handConfirmed = 'secret prose'; },
  ]) {
    const data = anonymizeSiteData(source()); change(data);
    assert.throws(() => validateSiteData(data));
  }
});

test('anonymous labels extend beyond Z and do not encode repository identities', () => {
  const data = anonymizeSiteData({ generated: '2026-12-02', repos: Array.from({ length: 28 }, (_, i) => ({ name: `secret-${i}`, scans: [] })) });
  assert.equal(data.repos[25].name, 'Project Z');
  assert.equal(data.repos[26].name, 'Project AA');
  validateSiteData(data);
});

test('the committed publication passes validation and staging includes public files only', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bug-scan-publication-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'site');
  const r = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/site-check.js'), '--stage', dest], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(dest, 'site-config.json')), false);
  assert.equal(fs.readdirSync(dest).length, 10);
  validateSiteData(JSON.parse(fs.readFileSync(path.join(dest, 'data.json'))));
});

test('OpenCode efforts and numbered source extensions retain the publication boundary', () => {
  const raw = source(), repo = raw.repos[0];
  repo.lang = 'f90';
  Object.assign(repo.scans[0], { model: 'opencode:private/model', effort: 'thinking' });
  const data = anonymizeSiteData(raw);
  validateSiteData(data);
  assert.equal(data.repos[0].lang, 'f90');
  assert.equal(data.repos[0].scans[0].effort, 'thinking');
  repo.scans[0].effort = 'private/account';
  assert.throws(() => anonymizeSiteData(raw), /effort/);
});

test('full and study rows use scan-specific verdicts, costs and reviewed bytes across history', async (t) => {
  const data = exportFixture(t, { effortStudies: [{ store: 'fixture', scans: [1, 2], combos: [[1, 2]] }] }, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'old','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'new','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02');
      WITH RECURSIVE ids(i) AS (SELECT 3 UNION ALL SELECT i+1 FROM ids WHERE i<1002)
      INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      SELECT i,'new','a','a','{}','done','2026-12-02','2026-12-02' FROM ids;
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES
        (1,'a.js','sha','100644',30720,'js','reviewed'), (1,'b.js','b','100644',81920,'js','reviewed'),
        (2,'a.js','sha','100644',30720,'js','reviewed'), (2,'c.js','c','100644',61440,'js','reviewed');
      INSERT INTO agent_runs(scan_id,kind,runner,started,usd) VALUES
        (1,'review','codex','2026-12-02',0), (1,'triage','codex','2026-12-02',NULL),
        (2,'review','codex','2026-12-02',9), (2,'triage','codex','2026-12-02',30);
      UPDATE agent_runs SET ended=CASE scan_id WHEN 1 THEN '2026-12-02T00:11:00Z' ELSE '2026-12-02T00:18:00Z' END;
      INSERT INTO chunks(scan_id,ord,items_json,bytes,state,claimed_at,done_at) VALUES
        (1,1,'[]',112640,'done','2026-12-02','2026-12-02T00:11:00Z'),
        (2,1,'[]',92160,'done','2026-12-02','2026-12-02T00:09:00Z');
      INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated,triage,confirmation)
        VALUES (1,'a',1,2,'new','a.js',1,'low','logic','first','2026-12-02','2026-12-02','false_positive','not_confirmed'),
               (2,'b',1,2,'new','a.js',99,'low','logic','second','2026-12-02','2026-12-02','open','not_confirmed');
      INSERT INTO seen(finding_id,scan_id,severity) VALUES (1,1,'medium'),(1,2,'low'),(2,1,'low'),(2,2,'low');
      INSERT INTO stage_jobs(id,scan_id,commit_sha,type,target,selection_json,config_json,status,created,updated)
        VALUES(1,1,'old','bugs','triage','[]','{}','completed','2026-12-02','2026-12-02');
      INSERT INTO stage_tasks(id,job_id,scan_id,finding_id,stage,config_hash,config_json,state,created,updated)
        VALUES(1,1,1,1,'triage','hash','{}','completed','2026-12-02','2026-12-02');
      INSERT INTO stage_job_items VALUES(1,1,'triage',1);
      INSERT INTO stage_results VALUES(1,'{"verdict":"real","severity":"high"}','2026-12-02');`);
  });
  const [repo] = data.repos;
  assert.equal(repo.scans.length, 1);
  const [scan] = repo.scans, [study] = repo.efforts;
  assert.deepEqual([scan.confirmed, scan.falsePositive, scan.confirmedSeverity.high], [1, 0, 1]);
  assert.deepEqual([scan.usd, scan.usdPer100Kb, scan.usdPerConfirmed], [0, 0, 0]);
  assert.equal(study.combos[0].usd, 9);
  assert.equal(study.rows[1].usdPer100Kb, 10);
  assert.deepEqual(study.rows.map((x) => x.kb), [110, 90]);
  assert.deepEqual(study.rows.map((x) => x.agentMinutes), [11, 18]);
  assert.deepEqual(study.rows.map((x) => x.wallMinutes), [11, 18]);
  assert.match(await picker(data, 'quick'), /--model codex:a/);
  assert.deepEqual(study.combos[0].runs.map((x) => x.rowIndex), [0, 1]);
  study.combos[0].recall = 1;
  study.rows.forEach((x) => { x.confirmedRecall = .5; });
  const combined = await picker(data, 'most');
  assert.match(combined, /<b>\$10\.00<\/b>per 100KB/);
  assert.match(combined, /<b>30\.0<\/b>agent-minutes/);
  assert.match(combined, /scans sharing 30KB/);
  assert.match(await picker(data, 'cheap'), /<b>10\.0<\/b>agent-minutes/);
  assert.deepEqual(study.rows.map((r) => [r.confirmed, r.falsePositive, r.untriaged, r.precision]), [[1, 0, 1, 1], [1, 0, 1, 1]]);
});

test('headless samples preserve measured rates but require blobs for LOC', (t) => {
  let gitLog;
  const data = exportFixture(t, { minInitIssues: 1 }, (db, dir, env) => {
    // Check both the direct sample probe and blob reads in the CLI report.
    const preload = path.join(dir, 'observe-git.cjs');
    fs.writeFileSync(preload, `const cp = require('node:child_process'), spawn = cp.spawnSync;
      cp.spawnSync = (cmd, args, opts) => {
        if (cmd === 'git' && args.includes('cat-file')) {
          require('node:fs').appendFileSync(process.env.GIT_LOG, (opts.env || process.env).GIT_NO_LAZY_FETCH + '\\n');
        }
        return spawn(cmd, args, opts);
      };`);
    env.NODE_OPTIONS = '--require=' + preload;
    env.GIT_LOG = path.join(dir, 'git.log');
    gitLog = env.GIT_LOG;
    const sample = { a: [], b: [{ size: 1024, path: 'a.js', sha: 'f'.repeat(40) }] };
    db.prepare(`INSERT INTO calibrations(id,model,profile_name,commit_sha,sample_json,sample_bytes,medium_kb,status,result_kb,init_id,init_opts,created,updated)
      VALUES(1,'codex:a','default','rev',?,1024,40,'done',40,1,'{}','2026-12-02','2026-12-02')`).run(JSON.stringify(sample));
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,kind,cal_id,created,updated)
        VALUES (1,'rev','default','a','{"batch":"b","chunkKb":40}','done','cal',1,'2026-12-02','2026-12-02');
      INSERT INTO agent_runs(scan_id,kind,runner,started,usd) VALUES (1,'review','codex','2026-12-02',0);
      INSERT INTO cal_findings(scan_id,path,severity,title) VALUES(1,'a.js','high','fixture');`);
  });
  const [row] = data.repos[0].inits[0].rows;
  assert.deepEqual([row.usdPer100Kb, row.usdPer1kLoc, row.calibrationUsd], [0, null, 0]);
  assert.match(fs.readFileSync(gitLog, 'utf8'), /^(1\n){2,}$/);
});

async function picker(data, goal, claudeOnly = false, language = 'any') {
  const elements = await renderSite(data, ['pick-lang', 'pick-goal', 'pick-claude', 'pick-out'], {
    'pick-lang': { value: language }, 'pick-goal': { value: goal }, 'pick-claude': { checked: claudeOnly },
  });
  return elements['pick-out'].innerHTML;
}

test('picker selects measured goals, scopes combinations and leaves unknown durations blank', async () => {
  const data = structuredClone(require('../docs/data.json'));
  const study = data.repos.flatMap((r) => r.efforts)[0];
  const profile = async (goal) => {
    const html = await picker(data, goal);
    const name = html.match(/profile register ([a-zA-Z][\w.-]*) /)[1];
    assert.equal(html.match(/start --profile ([^\n]+)/)[1], name);
    return name;
  };
  const cheapProfile = await profile('cheap');
  assert.notEqual(cheapProfile, await profile('value'));
  assert.equal(cheapProfile, await profile('cheap'));
  assert.match(await picker(data, 'cheap'), /--model codex:gpt-6.1-sol --effort low/);
  assert.match(await picker(data, 'value'), /--model codex:gpt-6.1-sol --effort medium/);
  assert.match(await picker(data, 'quick'), /--model claude-opus-5-5 --effort low/);
  const most = await picker(data, 'most');
  assert.equal(most.match(/profile register/g).length, 6);
  assert.match(most, /<b>0.76<\/b>recall/);
  const claude = await picker(data, 'most', true, 'Go');
  assert.equal(claude.match(/profile register/g).length, 4);
  assert.doesNotMatch(claude, /--model codex:/);
  const names = [...claude.matchAll(/profile register (\S+__40kb) [^\n]* --chunk-kb 40/g)].map((m) => m[1]);
  assert.equal(names.length, 4);
  assert.equal(claude.match(/start --profile ([^\n]+)/)[1], names.join(','));
  assert.match(claude, /including failed attempts/);
  assert.match(claude, /known-bug benchmark/);
  data.bench = null;
  for (const r of data.repos.filter((r) => r.lang === 'go')) r.inits = r.compares = [];
  const go = await picker(data, 'value', false, 'Go');
  assert.match(go, /No two models were compared on Go/);
  assert.doesNotMatch(go, /Codex found share/);
  const row = study.rows.find((r) => r.model.startsWith('codex:') && r.effort === 'high');
  Object.assign(row, { usdPer100Kb: 0, agentMinutes: null, wallMinutes: 20 });
  const cheap = await picker(data, 'cheap');
  assert.match(cheap, /--effort high/);
  assert.match(cheap, /<b>–<\/b>agent-minutes/);
  assert.doesNotMatch(cheap, /reviewers busy on average/);
});

test('calibrations, rechecks and same-model pairs do not imply extra coverage', async () => {
  const [repo] = anonymizeSiteData(source()).repos;
  const data = { repos: [repo] };
  repo.efforts = [];
  repo.inits = [{ sampleKb: 7, rows: ['medium','high'].map((effort) => ({ model: 'claude-opus-5-5', effort, status: 'done', quality: .8 })) }];
  repo.triage = [1, 2].map(() => ({ model: 'codex:m', groupSize: 1, findings: 1, severityChanged: 0, usd: 1, verdicts: {real: 1} }));
  const output = await renderSite(data, ['h2h-body','triage-table','triage-summary']);
  assert.match(output['h2h-body'].innerHTML, /No head-to-head/);
  assert.match(output['triage-table'].innerHTML, /data-l="verdicts">2/);
  assert.match(output['triage-summary'].innerHTML, /2 verdicts \(including rechecks\)/);
  repo.efforts = [{ basisKb: 10, rows: [{ model: 'claude-opus-5-5', effort: 'high', usdPer100Kb: 1, confirmedRecall: .3 }] }];
  const html = await picker(data, 'cheap', false, 'Rust');
  assert.doesNotMatch(html, /models compared on this language/);
  assert.match(html, /calibration score.*<code>medium<\/code>.*<code>high<\/code>/);
  repo.scans = [];
  const method = await renderSite(data, ['method-scope','method-verdicts']);
  assert.match(method['method-scope'].textContent, /0 full scans, 0 findings/);
  assert.doesNotMatch(method['method-verdicts'].textContent, /NaN/);
});

test('partial triage marks confirmed low and unique confirmed and identifies residuals', async () => {
  const [repo] = anonymizeSiteData(source()).repos;
  repo.scans = [{ ...repo.scans[0], kb: 100, confirmed: 1, confirmedSeverity: { low: 1 }, falsePositive: 0,
    unique: 2, uniqueConfirmed: 1, uniqueAgainst: 1, untriaged: 4, triage: { duplicate: 3, open: 1 } }];
  const ids = 'table repo lang model effort view x y chart-repo chart cap note'.split(' ').map((x) => 'ex-' + x);
  const defaults = Object.fromEntries(ids.map((id) => [id, { value: 'any' }]));
  defaults['ex-view'].value = 'findings';
  const out = await renderSite({ repos: [repo] }, ids, defaults);
  assert.equal(out['ex-table'].innerHTML.match(/class="shaky[^"]*"[^>]*>1\*<\/td>/g).length, 2);
  assert.match(out['ex-note'].innerHTML, /including duplicates and unsure results/);
});

test('effort summaries separate pending issues and manual verdicts and require both wall times', async () => {
  const data = structuredClone(require('../docs/data.json'));
  const study = data.repos.flatMap((r) => r.efforts)[0];
  study.issues++;
  study.rows.find((x) => x.effort === 'xhigh').wallMinutes = null;
  const out = await renderSite(data, ['effort-body','prov-sum','prov-effort','prov-effort-desc','prov-table','prov-prec-note']);
  assert.match(out['effort-body'].children[0].innerHTML, /unresolved findings.*25 findings confirmed earlier by hand/);
  assert.match(out['prov-effort'].innerHTML, /merged.*data-l="wall">–<\/td>/);
});

test('current manual confirmation and severity take precedence over an earlier unsure task', (t) => {
  const data = exportFixture(t, {}, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES (1,'a.js','sha','100644',110000,'js','reviewed');
      INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated)
        VALUES (1,'a',1,1,'rev','a.js',1,'low','logic','first','2026-12-02','2026-12-02');
      INSERT INTO seen(finding_id,scan_id,severity) VALUES (1,1,'low');
      INSERT INTO stage_jobs(id,scan_id,commit_sha,type,target,selection_json,config_json,status,created,updated)
        VALUES(1,1,'rev','bugs','triage','[]','{}','completed','2026-12-02','2026-12-02');
      INSERT INTO stage_tasks(id,job_id,scan_id,finding_id,stage,config_hash,config_json,state,created,updated)
        VALUES(1,1,1,1,'triage','hash','{}','completed','2026-12-02','2026-12-02');
      INSERT INTO stage_job_items VALUES(1,1,'triage',1);
      INSERT INTO stage_results VALUES(1,'{"verdict":"unsure","severity":"low"}','2026-12-02');
      UPDATE findings SET triage='confirmed',severity='high',severity_locked=1,updated='2026-12-03' WHERE id=1;`);
  });
  const [scan] = data.repos[0].scans;
  assert.deepEqual([scan.confirmed, scan.confirmedSeverity.high, scan.triage.confirmed], [1, 1, 1]);
});

test('picker keeps OpenCode configuration redacted without emitting incomplete commands', async () => {
  const raw = source();
  Object.assign(raw.repos[0].efforts[0].rows[0], { model: 'opencode:private/sonnet', effort: 'thinking', usdPer100Kb: 1 });
  const html = await picker(anonymizeSiteData(raw), 'cheap');
  assert.match(html, /full provider\/model identifier/);
  assert.doesNotMatch(html, /profile register|--model opencode:|private/);
});

test('a sub-cent benchmark retains its independently measured LOC rate', (t) => {
  const data = exportFixture(t, { minInitIssues: 1 }, (db, dir) => {
    const git = (args, input) => {
      const result = spawnSync('git', args, { cwd: dir, input, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git(['init', '--quiet']);
    const sha = git(['hash-object', '-w', '--stdin'], 'a'.repeat(1023) + '\n');
    db.exec('CREATE TABLE IF NOT EXISTS spend_files2(path TEXT PRIMARY KEY, size INTEGER NOT NULL, scan_key TEXT, usd REAL NOT NULL, last_id TEXT)');
    db.prepare("INSERT INTO spend_files2 VALUES('cached',0,?,0,NULL)").run(`${dir}||99`);
    const sample = { a: [], b: [{ size: 1024, path: 'a.js', sha }] };
    db.prepare(`INSERT INTO calibrations(id,model,profile_name,commit_sha,sample_json,sample_bytes,medium_kb,status,result_kb,init_id,init_opts,created,updated)
      VALUES(1,'codex:a','default','rev',?,1024,40,'done',40,1,'{}','2026-12-02','2026-12-02')`).run(JSON.stringify(sample));
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,kind,cal_id,created,updated)
        VALUES (1,'rev','default','a','{"batch":"b","chunkKb":40}','done','cal',1,'2026-12-02','2026-12-02');
      INSERT INTO agent_runs(scan_id,kind,runner,started,usd) VALUES (1,'review','codex','2026-12-02',0.00003);
      INSERT INTO cal_findings(scan_id,path,severity,title) VALUES(1,'a.js','high','fixture');`);
  });
  const [row] = data.repos[0].inits[0].rows;
  assert.deepEqual([row.usdPer100Kb, row.usdPer1kLoc, row.calibrationUsd], [0, .03, 0]);
});

test('historical triage follows all four CLI dispositions and ignores unpriced transcript placeholders', (t) => {
  const data = exportFixture(t, {}, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'old','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'new','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02');
      CREATE TABLE IF NOT EXISTS spend_files2(path TEXT PRIMARY KEY, size INTEGER NOT NULL, scan_key TEXT, usd REAL NOT NULL, last_id TEXT);
      INSERT INTO spend_files2 VALUES('pending',0,'absent||1',0,NULL);
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES (1,'a.js','sha','100644',110000,'js','reviewed');
      INSERT INTO stage_jobs(id,scan_id,commit_sha,type,target,selection_json,config_json,status,created,updated)
        VALUES(1,1,'old','bugs','triage','[]','{}','completed','2026-12-02','2026-12-02');`);
    for (const [i, verdict] of ['real','false_positive','wontfix','unsure'].entries()) {
      const id = i + 1;
      db.prepare(`INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated)
        VALUES(?,?,1,2,'new','a.js',1,'medium','logic','first','2026-12-02','2026-12-02')`).run(id, verdict);
      db.prepare('INSERT INTO seen(finding_id,scan_id,severity) VALUES (?,1,\'medium\'),(?,2,\'medium\')').run(id, id);
      db.prepare(`INSERT INTO stage_tasks(id,job_id,scan_id,finding_id,stage,config_hash,config_json,state,created,updated)
        VALUES(?,1,1,?,'triage','hash','{}','completed','2026-12-02','2026-12-02')`).run(id, id);
      db.prepare("INSERT INTO stage_job_items VALUES(1,?,'triage',?)").run(id, id);
      db.prepare("INSERT INTO stage_results VALUES(?,?,'2026-12-02')").run(id, JSON.stringify({ verdict, severity: 'high' }));
    }
  });
  const [scan] = data.repos[0].scans;
  assert.deepEqual(scan.triage, { confirmed: 1, false_positive: 1, wontfix: 1, open: 1 });
  assert.deepEqual([scan.confirmed, scan.falsePositive, scan.untriaged, scan.confirmedSeverity.high], [2, 1, 1, 2]);
  assert.deepEqual([scan.usd, scan.usdPer100Kb, scan.usdPerConfirmed], [null, null, null]);
});

test('combinations retain distinct members even when model routing is removed', async () => {
  const raw = source(), study = raw.repos[0].efforts[0];
  study.rows = ['accountA','accountB','accountC'].map((account, i) => ({
    id: i + 7, model: `opencode:${account}/sonnet`, effort: 'high', confirmedRecall: .1,
    kb: 100, usd: 1, agentMinutes: i + 1,
  }));
  study.combos = [{ runs: [2, 1].map((rowIndex) => ({ ...study.rows[rowIndex], rowIndex })), usd: 2, recall: .8 }];
  const data = anonymizeSiteData(raw);
  validateSiteData(data);
  assert.doesNotMatch(JSON.stringify(data), /account[ABC]/);
  const html = await picker(data, 'most');
  assert.match(html, /<b>5\.0<\/b>agent-minutes/);
  assert.doesNotMatch(html, /--model opencode:/);
  const [published] = data.repos[0].efforts;
  published.combos[0].runs.forEach((r) => { delete r.rowIndex; });
  published.rows.shift();
  assert.match(await picker(data, 'most'), /<b>5\.0<\/b>agent-minutes/);
  study.combos[0].runs[0].rowIndex = 99;
  assert.throws(() => anonymizeSiteData(raw), /Invalid study row/);
});

test('cross-profile re-reports bind manual and duplicate decisions to the latest scan revision', (t) => {
  const data = exportFixture(t, {}, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'old','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'new','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES
        (1,'a.js','sha','100644',110000,'js','reviewed'), (2,'a.js','sha','100644',110000,'js','reviewed');
      INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,profile_name,path,line,severity,severity_locked,category,title,created,updated,triage,confirmation)
        VALUES (1,'a',1,2,'old','a','a.js',1,'high',1,'logic','first','2026-12-02','2026-12-03','confirmed',NULL),
               (2,'b',1,2,'old','a','a.js',99,'low',0,'logic','second','2026-12-02','2026-12-03','duplicate','confirmed'),
               (3,'c',1,2,'old','a','a.js',200,'low',0,'logic','third','2026-12-02','2026-12-03','confirmed',NULL);
      INSERT INTO seen(finding_id,scan_id,severity) VALUES
        (1,1,'medium'),(1,2,'low'),(2,1,'low'),(2,2,'low'),(3,1,'low'),(3,2,'critical');
      INSERT INTO stage_jobs(id,scan_id,commit_sha,type,target,selection_json,config_json,status,created,updated)
        VALUES(1,1,'old','bugs','triage','[]','{}','completed','2026-12-02','2026-12-02');
      INSERT INTO stage_tasks(id,job_id,scan_id,finding_id,stage,config_hash,config_json,state,created,updated)
        VALUES(1,1,1,2,'triage','hash','{}','completed','2026-12-02','2026-12-02');
      INSERT INTO stage_job_items VALUES(1,2,'triage',1);
      INSERT INTO stage_results VALUES(1,'{"verdict":"real","severity":"medium"}','2026-12-02');`);
  });
  const [latest, older] = data.repos[0].scans;
  assert.deepEqual(latest.triage, { confirmed: 2, duplicate: 1 });
  assert.equal(latest.confirmed, 2);
  assert.deepEqual(latest.confirmedSeverity, { high: 1, critical: 1 });
  assert.deepEqual(older.triage, { open: 2, confirmed: 1 });
  assert.deepEqual(older.confirmedSeverity, { medium: 1 });
  assert.deepEqual(older.severity, { low: 2, medium: 1 });
});

test('rounded unit price ties use dollars per confirmed issue before total spend', async () => {
  const raw = source(), study = raw.repos[0].efforts[0];
  study.rows = [
    { id: 7, model: 'codex:a', usd: 1.04, confirmed: 10, usdPerConfirmed: .10 },
    { id: 8, model: 'codex:b', usd: 1.92, confirmed: 20, usdPerConfirmed: .10 },
  ];
  const html = await picker(anonymizeSiteData(raw), 'value');
  assert.match(html, /--model codex:b/);
  assert.doesNotMatch(html, /--model codex:a/);
  assert.match(html, /excluding gaps and counting overlapping intervals once/);
});

test('latest surviving reports honor attached verdicts, manual decisions and reopenings', (t) => {
  const data = exportFixture(t, {}, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'old','a','a','{}','done','2026-12-01','2026-12-01'),
             (2,'new','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02'),
             (3,'gone','c','c','{}','done','2026-12-03','2026-12-03');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES (2,'a.js','sha','100644',110000,'js','reviewed');
      INSERT INTO stage_jobs(id,scan_id,commit_sha,type,target,selection_json,config_json,status,created,updated)
        VALUES(1,1,'old','bugs','triage','[]','{}','completed','2026-12-02','2026-12-02'),
              (2,2,'new','bugs','triage','[]','{}','completed','2026-12-03','2026-12-03');
      INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated)
        SELECT id, CAST(id AS TEXT),1,2,'old','a.js',id,'low','logic','fixture','2026-12-02','2026-12-02'
        FROM (SELECT 1 id UNION SELECT 2 UNION SELECT 3 UNION SELECT 4);
      INSERT INTO seen(finding_id,scan_id,severity) SELECT f.id,s.id,'low' FROM findings f, scans s WHERE s.id<=2;
      INSERT INTO stage_tasks(id,job_id,scan_id,finding_id,stage,config_hash,config_json,state,created,updated)
        SELECT id,1,1,id,'triage','hash','{}','completed','2026-12-02','2026-12-02' FROM findings WHERE id<4;
      INSERT INTO stage_results SELECT id,'{"verdict":"real","severity":"high"}','2026-12-02' FROM stage_tasks;
      INSERT INTO stage_triage_snapshots SELECT id,0,'[]' FROM stage_tasks;
      INSERT INTO stage_job_items SELECT j.id,t.finding_id,'triage',t.id FROM stage_jobs j, stage_tasks t;
      UPDATE findings SET triage='false_positive' WHERE id=2;
      UPDATE findings SET triage='confirmed' WHERE id IN (3,4);
      UPDATE findings SET triage='open' WHERE id=3;
      UPDATE findings SET last_scan=3,commit_sha='gone' WHERE id=4;
      INSERT INTO seen(finding_id,scan_id,severity) VALUES(4,3,'low');
      DELETE FROM seen WHERE scan_id=3;
      DELETE FROM scans WHERE id=3;`);
  });
  const [scan] = data.repos[0].scans;
  assert.deepEqual(scan.triage, {confirmed: 2, false_positive: 1, open: 1});
  assert.deepEqual(scan.confirmedSeverity, {high: 1, low: 1});
});

test('most findings ranks single runs and combinations before rounding recall', async (t) => {
  const studyConfig = { store: 'fixture', scans: [1, 2, 3], combos: [[1, 2], [1, 3]] };
  const data = exportFixture(t, { effortStudies: [studyConfig] }, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'rev','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02'),
             (3,'rev','c','c','{"model":"codex:c"}','done','2026-12-02','2026-12-02');
      INSERT INTO agent_runs(scan_id,kind,runner,started,usd) SELECT id,'review','codex','2026-12-02',id FROM scans;
      WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<250)
      INSERT INTO findings(id,fingerprint,first_scan,last_scan,commit_sha,path,line,severity,category,title,created,updated,triage)
        SELECT i,CAST(i AS TEXT),CASE WHEN i=250 THEN 3 ELSE 1 END,CASE WHEN i=250 THEN 3 WHEN i=1 THEN 2 ELSE 1 END,
          'rev',i||'.js',1,'low','logic','finding','2026-12-02','2026-12-02','confirmed' FROM ids;
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state)
        SELECT s.id,f.path,'sha','100644',1024,'js','reviewed' FROM findings f, scans s;
      INSERT INTO seen(finding_id,scan_id,severity) SELECT id,first_scan,'low' FROM findings;
      INSERT INTO seen(finding_id,scan_id,severity) VALUES (1,2,'low');`);
  });
  const [study] = data.repos[0].efforts;
  assert.equal(study.rows[0].confirmedRecall, 249 / 250);
  assert.deepEqual(study.combos.map((c) => c.recall), [249 / 250, 1]);
  const html = await picker(data, 'most');
  assert.match(html, /--model codex:c/);
  assert.doesNotMatch(html, /--model codex:b/);
});

test('picker uses unrounded per-size prices for single scans and combinations', async (t) => {
  const config = { store: 'fixture', scans: [1, 2, 3, 4], combos: [[3, 4]] };
  const data = exportFixture(t, { effortStudies: [config] }, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'rev','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02'),
             (3,'rev','c','c','{"model":"codex:c"}','done','2026-12-02','2026-12-02'),
             (4,'rev','d','d','{"model":"codex:d"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state)
        SELECT id,'shared.js','sha','100644',1024,'js','reviewed' FROM scans;
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state)
        VALUES (1,'one.js','one','100644',101376,'js','reviewed'),(2,'two.js','two','100644',203776,'js','reviewed');
      INSERT INTO agent_runs(scan_id,kind,runner,started,usd)
        SELECT id,'review','codex','2026-12-02',CASE id WHEN 1 THEN 1 WHEN 2 THEN 1.992 ELSE .004 END FROM scans;`);
  });
  const [study] = data.repos[0].efforts;
  assert.deepEqual(study.rows.map((x) => x.usdPer100Kb), [1, .996, .4, .4]);
  assert.equal(study.combos[0].usd, .008);
  study.combos[0].recall = .9;
  study.combos[0].usd = 0; // Older snapshots added rounded scan totals.
  const html = await picker(data, 'most');
  assert.match(html, /<b>\$0\.80<\/b>per 100KB/);
  assert.match(html, /Run each RUN line/);
  study.rows.splice(2);
  study.combos = [];
  assert.match(await picker(data, 'cheap'), /--model codex:b/);
  Object.assign(study.rows[1], { usd: 1.99, usdPer100Kb: 1 });
  assert.match(await picker(data, 'cheap'), /--model codex:b/);
});

test('unavailable goals retain language evidence and show OpenCode variants as efforts', async () => {
  const raw = source(), repo = raw.repos[0];
  repo.compares = []; repo.scans = []; repo.efforts = []; repo.curves = [];
  repo.inits = [{ sampleKb: 10, rows: ['low', 'high'].map((effort) => ({
    model: 'opencode:provider/sonnet#' + effort, quality: .55, status: 'done', usdPer100Kb: .25,
  })) }];
  const data = anonymizeSiteData(raw);
  const cal = await picker(data, 'value', false, 'Rust');
  assert.match(cal, /No matching effort study recorded price per confirmed finding/);
  assert.match(cal, /calibration sample.*sonnet <code>low<\/code>.*sonnet <code>high<\/code>/);
  assert.doesNotMatch(cal, /default effort|sonnet#|models compared on this language/);
  const langs = await renderSite(anonymizeSiteData(raw), ['lang-table']);
  assert.match(langs['lang-table'].innerHTML, /data-l="compared"><span class="muted">no/);
  data.repos[0].efforts.push({ basisKb: 100, rows: [{ id: 1, model: 'codex:m', usdPer100Kb: .49, confirmedRecall: .63 }] });
  const quick = await picker(data, 'quick', false, 'Rust');
  assert.match(quick, /No matching effort study recorded wall time/);
  assert.match(quick, /recall .*0\.63.*\$0\.49/);
  assert.match(quick, /calibration sample/);
  assert.doesNotMatch(quick, /price, timing and recall are unavailable/i);
});

test('tagged OpenCode models retain tags while private extensions and namespaces stay out', () => {
  const raw = source(), r = raw.repos[0];
  r.lang = 'clientname';
  r.scans[0].model = 'opencode:clientname/ollama/qwen3:8b#high';
  const data = anonymizeSiteData(raw);
  validateSiteData(data);
  assert.equal(data.repos[0].scans[0].model, 'opencode:qwen3:8b#high');
  assert.equal(data.repos[0].lang, null);
  assert.doesNotMatch(JSON.stringify(data), /clientname/);
  data.repos[0].lang = 'clientname';
  assert.throws(() => validateSiteData(data));
  for (const model of ['codex:model:tag', 'opencode:qwen3:tag/path', 'opencode:qwen3:']) {
    r.scans[0].model = model;
    assert.throws(() => anonymizeSiteData(raw), /Invalid site model/);
  }
});

test('study members can reference a preferred live scan alongside backup-only scans', () => {
  const raw = source(), study = raw.repos[0].efforts[0];
  study.rows.unshift({ id: 8, store: 'source-store-a', model: 'claude-opus-5-5' });
  const data = anonymizeSiteData(raw);
  validateSiteData(data);
  assert.deepEqual(data.repos[0].efforts[0].rows.map((r) => r.id), [2, 3]);
});

test('study prices include historical repairs and timing covers overlapping failed attempts', (t) => {
  const data = exportFixture(t, { effortStudies: [{ store: 'fixture', scans: [1, 2] }] }, (db) => {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02'),
             (2,'rev','b','b','{"model":"codex:b"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES
        (1,'a.js','sha','100644',102400,'js','reviewed'),(2,'a.js','sha','100644',102400,'js','reviewed');
      INSERT INTO chunks(scan_id,ord,items_json,bytes,state,claimed_at,done_at)
        VALUES(1,1,'[]',102400,'done','2026-12-02T00:09:00Z','2026-12-02T00:11:00Z');
      INSERT INTO agent_runs(scan_id,kind,runner,started,ended,ok,submission_outcome,usd) VALUES
        (1,'review','codex','2026-12-02','2026-12-02T00:10:00Z',1,'incomplete',1),
        (1,'review','codex','2026-12-02T00:10:00Z','2026-12-02T00:11:00Z',1,'accepted',2),
        (1,'fix','codex','2026-12-02',NULL,1,NULL,3),
        (2,'review','codex','2026-12-02',NULL,0,NULL,4),
        (2,'fix','codex','2026-12-02',NULL,0,NULL,NULL);`);
  });
  const [repo] = data.repos;
  const [a, b] = repo.efforts[0].rows;
  assert.deepEqual([a.usd, a.wallMinutes, a.agents, a.failedAgents, b.usd, b.failedAgents], [6, 11, 2, 1, null, 1]);
  assert.deepEqual(repo.scans.find((s) => s.id === a.id).usd, 6);
  assert.equal(repo.scans.find((s) => s.id === b.id).usd, null);
});

test('missing and unfinished study members leave valid pairs available and disjoint uniqueness unknown', (t) => {
  const data = exportFixture(t, { effortStudies: [[1, 3], [2, 99]].map((scans) => ({ store: 'fixture', scans })) }, (db) => {
    for (let i = 1; i <= 4; i++) {
      db.prepare(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
        VALUES (?,'rev',?,?,?,?,'2026-12-02','2026-12-02')`).run(i, String(i), String(i), JSON.stringify({model: 'codex:m' + i}), i === 3 ? 'active' : 'done');
      db.prepare("INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES(?,?,'sha','100644',102400,'js','reviewed')")
        .run(i, i === 4 ? 'b.js' : 'a.js');
    }
  });
  const [repo] = data.repos;
  assert.equal(repo.efforts.length, 0);
  assert.equal(repo.compares.length, 1);
  assert.ok(repo.scans.every((s) => s.unique == null && s.uniqueConfirmed == null));
});

test('first export discovers a Workflow launcher owned by another checkout', (t) => {
  const data = exportFixture(t, {}, (db, dir) => {
    const checkout = path.join(dir, 'checkout');
    assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
    const workflows = path.join(dir, 'claude/projects/p/s/subagents/workflows/wf_x');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(path.join(workflows, 'agent-launch.jsonl'), [
      { type: 'user', message: { content: `BUGSCAN_HOME=${dir}/stores/fixture node x -C ${checkout} run 1` } },
      { type: 'assistant', message: { id: 'launch', model: 'claude-opus-5-5', usage: { output_tokens: 60000 } } },
    ].map(JSON.stringify).join('\n') + '\n');
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES(1,'rev','a','a','{"model":"codex:a"}','done','2025-01-01','2025-01-01');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES(1,'a.js','sha','100644',102400,'js','reviewed');
      INSERT INTO agent_runs(scan_id,kind,runner,started,usd) VALUES(1,'review','codex','2025-01-01',2);`);
  });
  assert.equal(data.repos[0].scans[0].usd, 3.2);
});

test('sample counts include benchmark-only models, exclude failures and display pruned measurements', async () => {
  const data = anonymizeSiteData(source());
  data.bench.rows = [{ model: 'bench' }];
  data.repos[0].inits[0].rows = [
    { model: 'screened', status: 'pruned', chunkKb: 40, quality: .25, findings: 7 },
    { model: 'broken', status: 'failed' }, { model: 'broken2', status: 'failed' },
  ];
  const out = await renderSite(data, ['headline', 'method-scope', 'method-permodel', 'init-body']);
  assert.match(out.headline.innerHTML, /models compared<\/div><div class="v">3/);
  assert.match(out['method-permodel'].textContent, /screened and bench/);
  assert.match(out['init-body'].innerHTML, /\(pruned\).*40KB.*0\.25.*<td>7<\/td>/);
});

test('unrecorded triage models keep batch sizes, efforts and judge counts separate', async () => {
  const data = anonymizeSiteData(source());
  data.repos[0].triage = [[null, 3, 'low'], [null, 5, 'low'], [null, 3, 'high'], ['codex:gpt-6.1-sol', 3], ['claude-opus-5-5', 5]]
    .map(([model, groupSize, effort]) => ({ model, groupSize, effort, findings: 1, usd: 1, verdicts: {}, severityChanged: 0 }));
  const out = await renderSite(data, ['triage-table', 'prov-sum', 'prov-table', 'prov-prec-note']);
  assert.equal(out['triage-table'].innerHTML.match(/model not recorded/g).length, 3);
  assert.match(out['prov-prec-note'].innerHTML, /model not recorded \(3\).*Codex.*\(1\).*Opus.*\(1\)/);
});

test('provider comparison skips unrelated studies and excludes other max-effort partners', async () => {
  const data = anonymizeSiteData(source()), r = data.repos[0];
  const ids = ['prov-sum', 'prov-effort', 'prov-effort-sec', 'prov-effort-desc', 'prov-table'];
  assert.equal((await renderSite(data, ids))['prov-effort-sec'].hidden, true);
  const rows = [{model:'codex:gpt-6.1-sol', effort:'xhigh'}, {model:'claude-fable-5-2', effort:'max'}, {model:'claude-opus-5-5', effort:'max'}];
  r.efforts.push({ rows, combos: [{ runs: rows.slice(0, 2), recall: .8 }] });
  const html = (await renderSite(data, ids))['prov-effort'].innerHTML;
  assert.match(html, /Codex.*Opus/);
  assert.doesNotMatch(html, /Fable|merged/);
});

test('unknown recall cannot win, tie or establish dominance', async () => {
  const data = structuredClone(require('../docs/data.json'));
  const study = data.repos.flatMap((r) => r.efforts)[0];
  for (const row of study.rows) row.confirmedRecall = null;
  for (const c of study.combos) c.recall = null;
  const out = await renderSite(data, ['effort-body']);
  const html = out['effort-body'].children[0].children.at(-1).innerHTML;
  assert.match(html, /whole scan/);
  assert.doesNotMatch(html, /single run|within noise|no more recall/);
});

test('configuration explorer orders minimal before low and ultra', async () => {
  const [repo] = anonymizeSiteData(source()).repos;
  repo.scans.forEach((s, i) => { s.effort = ['low', null, 'ultra', 'minimal'][i]; });
  const ids = 'table repo lang model effort view x y chart-repo chart cap note'.split(' ').map((x) => 'ex-' + x);
  const defaults = Object.fromEntries(ids.map((id) => [id, { value: 'any' }]));
  defaults['ex-view'].value = 'findings';
  const out = await renderSite({ repos: [repo] }, ids, defaults);
  assert.match(out['ex-table'].innerHTML, />minimal<.*>low<.*>ultra<.*>default</);
});

test('partial output writes preserve the previous snapshot and clean up temporary files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.resolve(__dirname, '..');
  const storesDir = path.join(dir, 'stores');
  const store = path.join(storesDir, 'fixture');
  const env = { ...process.env, BUGSCAN_HOME: store, BUGSCAN_READONLY_REPO: '1',
    TMPDIR: dir, TMP: dir, TEMP: dir,
    XDG_CONFIG_HOME: path.join(dir, 'config'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude') };
  const init = spawnSync(process.execPath, [path.join(root, 'bin/bug-scan.js'), 'scans', '--json'],
    { cwd: root, env, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
  assert.equal(init.status, 0, init.stderr);
  const db = new DatabaseSync(path.join(store, 'codescan.db'));
  try {
    db.exec(`INSERT INTO scans(id,commit_sha,profile_name,profile_hash,options_json,status,created,updated)
      VALUES (1,'rev','a','a','{"model":"codex:a"}','done','2026-12-02','2026-12-02');
      INSERT INTO files(scan_id,path,blob_sha,mode,bytes,lang,state) VALUES (1,'a.js','sha','100644',110000,'js','reviewed');`);
  } finally { db.close(); }
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, 'data.json'), preload = path.join(dir, 'fail-write.cjs');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, '{}');
  fs.writeFileSync(out, 'previous snapshot');
  fs.writeFileSync(preload, `const fs = require('node:fs'), write = fs.writeFileSync;
    fs.writeFileSync = (file, data) => {
      write(file, data.slice(0, 5));
      throw new Error('simulated short write');
    };`);
  const result = spawnSync(process.execPath, ['--require', preload, path.join(root, 'bin/site-export.js'), '--home', storesDir, '--config', config, '--out', out],
    { cwd: root, env, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /simulated short write/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'previous snapshot');
  assert.deepEqual(fs.readdirSync(outDir).sort(), ['data.json']);
});
