'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const STAGES = require('../bin/lib/stages');
const COST = require('../bin/lib/cost');
const LEGACY = require('../bin/lib/legacy-triage-migration');

function setupDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE scans (id INTEGER PRIMARY KEY, commit_sha TEXT NOT NULL, created TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE findings (
      id INTEGER PRIMARY KEY, fingerprint TEXT, first_scan INTEGER, last_scan INTEGER,
      commit_sha TEXT, path TEXT, line INTEGER, end_line INTEGER, severity TEXT, type TEXT,
      category TEXT, title TEXT, detail TEXT, evidence TEXT, snippet TEXT, confidence REAL,
      triage TEXT DEFAULT 'open', confirmation TEXT, triage_reopen_version INTEGER NOT NULL DEFAULT 0, note TEXT
    );
    CREATE TABLE filings (
      finding_id INTEGER NOT NULL, tracker TEXT NOT NULL, key TEXT NOT NULL, url TEXT, kind TEXT NOT NULL, filed_at TEXT
    );
    CREATE TABLE agent_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scan_id INTEGER, triage_run_id INTEGER,
      kind TEXT NOT NULL, runner TEXT NOT NULL, model TEXT, unit TEXT, pid INTEGER,
      started TEXT NOT NULL, ended TEXT, exit_code INTEGER, ok INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_write INTEGER,
      usd REAL, usd_estimated INTEGER NOT NULL DEFAULT 0, error TEXT,
      submission_session_id TEXT, submission_outcome TEXT
    );
    CREATE TABLE submission_descriptors (session_id TEXT PRIMARY KEY, kind TEXT NOT NULL, details_json TEXT NOT NULL);
    CREATE TABLE triage_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created TEXT NOT NULL, repo TEXT,
      group_size INTEGER NOT NULL, model TEXT, lanes INTEGER, status TEXT NOT NULL,
      task_id TEXT, runner TEXT, effort TEXT, trackers TEXT
    );
    CREATE TABLE triage_groups (
      run_id INTEGER NOT NULL, gid INTEGER NOT NULL, ids_json TEXT NOT NULL,
      state TEXT NOT NULL, claimed_at TEXT, done_at TEXT, owner TEXT, PRIMARY KEY (run_id, gid)
    );
    CREATE TABLE triage_results (
      run_id INTEGER NOT NULL, finding_id INTEGER NOT NULL, verdict TEXT NOT NULL,
      severity_old TEXT, severity_new TEXT, fix_loc INTEGER, issue TEXT, note TEXT,
      ts TEXT NOT NULL, type_old TEXT, type_new TEXT, issue_search TEXT,
      PRIMARY KEY (run_id, finding_id)
    );
  `);
  COST.migrate(db);
  STAGES.migrate(db);
  return db;
}

test('migrates single-scan and multi-scan legacy triage runs into stage_* and drops legacy tables', () => {
  const db = setupDb();
  db.exec(`
    INSERT INTO scans VALUES (1, 'aaa111', '2026-01-01', 'done'), (2, 'bbb222', '2026-01-02', 'done');
    INSERT INTO findings(id, fingerprint, first_scan, last_scan, commit_sha, path, line, severity, type, category, title, triage, confirmation) VALUES
      (1, 'fp1', 1, 1, 'aaa111', 'src/a.js', 10, 'medium', 'concurrency', 'race', 'race in a', 'confirmed', 'confirmed'),
      (2, 'fp2', 2, 2, 'bbb222', 'src/b.js', 20, 'high', 'leak', 'leak', 'leak in b', 'false_positive', 'not_confirmed'),
      (3, 'fp3', 2, 2, 'bbb222', 'src/c.js', 30, 'high', 'logic', 'bug', 'unfinished c', 'open', NULL);
    INSERT INTO filings VALUES (1, 'gh:acme/toy', '42', 'https://github.com/acme/toy/issues/42', 'linked_existing', '2026-01-03');
    INSERT INTO triage_runs(id, created, repo, group_size, model, lanes, status, runner, effort, trackers)
      VALUES (1, '2026-01-03', 'acme/toy', 5, 'claude-opus-5-5', 4, 'active', 'claude', 'high', '["gh:acme/toy","jira:PROJ"]');
    INSERT INTO triage_groups(run_id, gid, ids_json, state) VALUES (1, 1, '[1,2]', 'done'), (1, 2, '[3]', 'pending');
    INSERT INTO triage_results(run_id, finding_id, verdict, severity_old, severity_new, fix_loc, issue, note, ts, type_old, type_new, issue_search) VALUES
      (1, 1, 'real', 'high', 'medium', 4, 'gh:acme/toy#42', 'confirmed race', '2026-01-03T01:00:00Z', 'logic', 'concurrency',
       '{"gh:acme/toy":{"status":"done","queries":["race a","lock a"]},"jira:PROJ":{"status":"failed","error":"no tool"}}'),
      (1, 2, 'false_positive', 'high', 'high', 0, NULL, 'guarded by caller', '2026-01-03T01:01:00Z', 'leak', 'leak', '{}');
    INSERT INTO agent_runs(triage_run_id, kind, runner, model, unit, started, ok, input_tokens, output_tokens, usd) VALUES
      (1, 'triage', 'claude', 'claude-opus-5-5', '1', '2026-01-03', 1, 1001, 201, 4.0),
      (1, 'triage', 'claude', 'claude-opus-5-5', '2', '2026-01-03', 0, 500, 100, 1.5);
    INSERT INTO submission_descriptors VALUES ('s1', 'legacy-triage', '{}');
    INSERT INTO native_batches VALUES ('b1', -1, 2, '[]', '2026-01-03', NULL);
    INSERT INTO cost_stages(operation, stage, status, estimate_json, threshold_json, created) VALUES ('triage-1', 'triage', 'started', '{}', '{}', '2026-01-03');
  `);

  assert.equal(LEGACY.hasLegacyTables(db), true);
  const summary = LEGACY.migrate(db, { now: () => '2026-02-01T00:00:00Z' });
  assert.deepEqual(summary, { migratedRuns: 1, migratedJobs: 2, migratedResults: 2 });

  // Legacy tables and metadata are dropped/cleaned up.
  assert.equal(LEGACY.hasLegacyTables(db), false);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM submission_descriptors WHERE kind='legacy-triage'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM native_batches WHERE job_id < 0').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM cost_stages WHERE operation LIKE 'triage-%'").get().n, 0);

  // Two stage_jobs created (one per scan_id), deterministic ordering.
  const jobs = db.prepare('SELECT * FROM stage_jobs ORDER BY id').all();
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].scan_id, 1);
  assert.equal(jobs[0].commit_sha, 'aaa111');
  assert.equal(jobs[0].status, 'completed');
  assert.equal(jobs[1].scan_id, 2);
  assert.equal(jobs[1].commit_sha, 'bbb222');
  assert.equal(jobs[1].status, 'stopped'); // finding #3 was unfinished

  const cfg0 = JSON.parse(jobs[0].config_json);
  assert.equal(cfg0.stages.triage.protocolVersion, 0);
  assert.equal(cfg0.stages.triage.legacyRunId, 1);
  assert.deepEqual(cfg0.stages.triage.trackers, ['gh:acme/toy', 'jira:PROJ']);

  // Results preserve verdicts, severity_old, issue links, and issue_search.
  const tasks = db.prepare('SELECT t.*, r.payload_json FROM stage_tasks t LEFT JOIN stage_results r ON r.task_id=t.id ORDER BY t.finding_id').all();
  assert.equal(tasks.length, 3);
  const p1 = JSON.parse(tasks[0].payload_json);
  assert.equal(p1.verdict, 'real');
  assert.equal(p1.severity, 'medium');
  assert.equal(p1.original_severity, 'high');
  assert.equal(p1.type, 'concurrency');
  assert.equal(p1.fix_loc, 4);
  assert.deepEqual(p1.issues, [{ tracker: 'gh:acme/toy', key: '42', url: 'https://github.com/acme/toy/issues/42' }]);
  assert.equal(p1.issue_search['gh:acme/toy'].status, 'done');
  assert.equal(p1.issue_search['jira:PROJ'].status, 'failed');

  assert.equal(tasks[2].finding_id, 3);
  assert.equal(tasks[2].state, 'failed');
  assert.equal(tasks[2].payload_json, null);

  // Split group 1 spend (50/50 across job-1 and job-2) + unsplit group 2 spend on job-2.
  const agents = db.prepare('SELECT * FROM agent_runs ORDER BY cost_operation, id').all();
  assert.equal(agents.length, 3);
  assert.ok(agents.every((a) => a.triage_run_id === null && a.cost_stage === 'triage'));
  const job1Agents = agents.filter((a) => a.cost_operation === `job-${jobs[0].id}`);
  const job2Agents = agents.filter((a) => a.cost_operation === `job-${jobs[1].id}`);
  assert.equal(job1Agents.length, 1);
  assert.equal(job1Agents[0].unit, '1');
  assert.equal(job1Agents[0].usd, 2.0);
  assert.equal(job2Agents.length, 2);
  assert.equal(job2Agents.reduce((s, a) => s + a.usd, 0), 3.5);
  assert.equal(agents.reduce((s, a) => s + a.input_tokens, 0), 1501);
  assert.equal(agents.reduce((s, a) => s + a.output_tokens, 0), 301);

  // Running migrate() again is a no-op.
  assert.deepEqual(LEGACY.migrate(db), { migratedRuns: 0, migratedJobs: 0, migratedResults: 0 });
  db.close();
});

test('preserves unpriced (null) and recorded zero USD and handles missing older columns', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE scans (id INTEGER PRIMARY KEY, commit_sha TEXT NOT NULL, created TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE findings (id INTEGER PRIMARY KEY, first_scan INTEGER, last_scan INTEGER, commit_sha TEXT, path TEXT, line INTEGER, end_line INTEGER, severity TEXT, type TEXT, category TEXT, title TEXT);
    CREATE TABLE agent_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, scan_id INTEGER, triage_run_id INTEGER, kind TEXT NOT NULL, runner TEXT NOT NULL, model TEXT, unit TEXT, started TEXT NOT NULL, ended TEXT, ok INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_write INTEGER, usd REAL, usd_estimated INTEGER NOT NULL DEFAULT 0, error TEXT);
    CREATE TABLE triage_runs (id INTEGER PRIMARY KEY, created TEXT NOT NULL, repo TEXT, group_size INTEGER NOT NULL, model TEXT, lanes INTEGER, status TEXT NOT NULL);
    CREATE TABLE triage_results (run_id INTEGER NOT NULL, finding_id INTEGER NOT NULL, verdict TEXT NOT NULL, severity_old TEXT, severity_new TEXT, fix_loc INTEGER, issue TEXT, note TEXT, ts TEXT NOT NULL, PRIMARY KEY (run_id, finding_id));
    INSERT INTO findings(id, first_scan, last_scan, commit_sha, path, line, severity, category, title) VALUES (1, 1, 1, 'ccc', 'a.js', 1, 'low', 'bug', 't');
    INSERT INTO triage_runs VALUES (1, '2026-01-01', 'acme/old', 5, 'opus', 2, 'done'), (2, '2026-01-02', NULL, 5, 'opus', 2, 'done');
    INSERT INTO triage_results VALUES (1, 1, 'real', 'low', 'low', 1, NULL, 'ok', '2026-01-01'), (2, 1, 'wontfix', NULL, NULL, 0, NULL, 'ok', '2026-01-02');
    INSERT INTO agent_runs(triage_run_id, kind, runner, unit, started, usd) VALUES (1, 'triage', 'claude', 'legacy', '2026-01-01', 0), (2, 'triage', 'claude', 'legacy', '2026-01-02', NULL);
  `);
  COST.migrate(db);
  STAGES.migrate(db);

  const summary = LEGACY.migrate(db);
  assert.deepEqual(summary, { migratedRuns: 2, migratedJobs: 2, migratedResults: 2 });
  assert.equal(LEGACY.hasLegacyTables(db), false);

  const jobs = db.prepare('SELECT * FROM stage_jobs ORDER BY id').all();
  assert.deepEqual(JSON.parse(jobs[0].config_json).stages.triage.trackers, ['gh:acme/old']);
  assert.deepEqual(JSON.parse(jobs[1].config_json).stages.triage.trackers, []);

  const agents = db.prepare('SELECT cost_operation, unit, usd FROM agent_runs ORDER BY id').all().map((r) => ({ ...r }));
  assert.deepEqual(agents, [
    { cost_operation: `job-${jobs[0].id}`, unit: '1', usd: 0 },
    { cost_operation: `job-${jobs[1].id}`, unit: '1', usd: null },
  ]);
  db.close();
});
