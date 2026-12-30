'use strict';
// Automatic one-time migration from legacy `auto-triage` tables (`triage_runs`,
// `triage_groups`, `triage_results`) into the stage-job schema (`stage_jobs`,
// `stage_tasks`, `stage_job_items`, `stage_results`, `stage_triage_snapshots`,
// `finding_observations`, and `agent_runs`).
//
// Retirement note: drop this entire module (and its hook in `initDb()`) after
// a couple of releases once existing local and benchmark stores have migrated.
// See documentation/legacy-triage-migration.md.

const crypto = require('node:crypto');

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function hasLegacyTables(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('triage_runs','triage_groups','triage_results') LIMIT 1").get();
}

function sha256Json(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function parseTrackers(run) {
  if (run.trackers) {
    try {
      const parsed = JSON.parse(run.trackers);
      if (Array.isArray(parsed)) return [...new Set(parsed.filter((t) => typeof t === 'string' && t.trim()))].sort();
    } catch {}
  }
  return run.repo ? [`gh:${run.repo}`] : [];
}

function parseIssueSearch(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}

function parseLegacyIssue(db, hasFilings, findingId, issueStr) {
  if (!issueStr || typeof issueStr !== 'string') return [];
  const m = /^(gh:[^#]+|jira:[^#]+)#(.+)$/.exec(issueStr.trim());
  if (!m) return [];
  const tracker = m[1], key = m[2];
  let url = '';
  if (hasFilings) {
    const filing = db.prepare('SELECT url FROM filings WHERE finding_id=? AND tracker=? AND key=? LIMIT 1').get(findingId, tracker, key);
    if (filing?.url) url = filing.url;
  }
  if (!url && tracker.startsWith('gh:')) url = `https://github.com/${tracker.slice(3)}/issues/${key}`;
  return [{ tracker, key, url }];
}

function splitInt(total, weights) {
  if (total == null) return weights.map(() => null);
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!sum) return weights.map(() => 0);
  let assigned = 0;
  return weights.map((w, idx) => {
    if (idx === weights.length - 1) return total - assigned;
    const share = Math.round((total * w) / sum);
    assigned += share;
    return share;
  });
}

function insertAgentRun(db, cols, row) {
  const present = cols.filter((c) => c !== 'id' && Object.hasOwn(row, c));
  const placeholders = present.map(() => '?').join(',');
  db.prepare(`INSERT INTO agent_runs(${present.join(',')}) VALUES(${placeholders})`)
    .run(...present.map((c) => row[c]));
}

function migrate(db, { now = () => new Date().toISOString(), workflowTriageRows = null } = {}) {
  if (!hasLegacyTables(db)) return { migratedRuns: 0, migratedJobs: 0, migratedResults: 0 };

  let migratedRuns = 0, migratedJobs = 0, migratedResults = 0;
  const tsNow = now();

  db.exec('BEGIN IMMEDIATE');
  try {
    if (!hasLegacyTables(db)) {
      db.exec('COMMIT');
      return { migratedRuns: 0, migratedJobs: 0, migratedResults: 0 };
    }

    const haveRuns = hasTable(db, 'triage_runs');
    const haveGroups = hasTable(db, 'triage_groups');
    const haveResults = hasTable(db, 'triage_results');
    const haveFilings = hasTable(db, 'filings');
    const haveScans = hasTable(db, 'scans');
    const haveFindings = hasTable(db, 'findings');
    const haveAgentRuns = hasTable(db, 'agent_runs');
    const haveSnapshots = hasTable(db, 'stage_triage_snapshots');
    const haveObs = hasTable(db, 'finding_observations');

    const runs = haveRuns ? db.prepare('SELECT * FROM triage_runs ORDER BY id').all() : [];
    const runIds = new Set(runs.map((r) => r.id));

    // Synthesize minimal run headers for orphaned triage_results rows whose run_id has no triage_runs header.
    if (haveResults) {
      for (const orphan of db.prepare('SELECT DISTINCT run_id, MIN(ts) AS created FROM triage_results GROUP BY run_id ORDER BY run_id').all()) {
        if (!runIds.has(orphan.run_id)) {
          runs.push({ id: orphan.run_id, created: orphan.created || tsNow, repo: null, group_size: 5, model: null, lanes: 10, status: 'done', runner: null, effort: null, trackers: null });
          runIds.add(orphan.run_id);
        }
      }
    }

    const agentCols = haveAgentRuns ? db.prepare('PRAGMA table_info(agent_runs)').all().map((c) => c.name) : [];
    const hasTriageRunIdCol = agentCols.includes('triage_run_id');
    const hasCostOpCol = agentCols.includes('cost_operation');
    const hasCostStageCol = agentCols.includes('cost_stage');

    const findingCols = haveFindings ? new Set(db.prepare('PRAGMA table_info(findings)').all().map((c) => c.name)) : new Set();

    const insJob = db.prepare(`INSERT INTO stage_jobs(scan_id,commit_sha,type,target,selection_json,config_json,status,runner_task,error,created,updated)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    const insTask = db.prepare(`INSERT INTO stage_tasks(job_id,scan_id,finding_id,stage,parent_id,config_hash,config_json,state,owner,error,created,updated)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
    const insItem = db.prepare('INSERT OR IGNORE INTO stage_job_items(job_id,finding_id,stage,task_id) VALUES(?,?,?,?)');
    const insResult = db.prepare('INSERT OR REPLACE INTO stage_results(task_id,payload_json,completed) VALUES(?,?,?)');
    const insSnap = haveSnapshots ? db.prepare('INSERT OR REPLACE INTO stage_triage_snapshots(task_id,reopen_version,annotations_json) VALUES(?,?,?)') : null;
    const insObs = haveObs ? db.prepare('INSERT OR IGNORE INTO finding_observations(scan_id,finding_id,payload_json) VALUES(?,?,?)') : null;

    for (const r of runs) {
      migratedRuns++;
      const trackers = parseTrackers(r);
      const groupRows = haveGroups ? db.prepare('SELECT * FROM triage_groups WHERE run_id=? ORDER BY gid').all(r.id) : [];
      const resultRows = haveResults ? db.prepare('SELECT * FROM triage_results WHERE run_id=? ORDER BY finding_id').all(r.id) : [];

      const groups = new Map();
      const allFindingIds = new Set();
      for (const g of groupRows) {
        let ids = [];
        try {
          const parsed = JSON.parse(g.ids_json || '[]');
          if (Array.isArray(parsed)) ids = parsed.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
        } catch {}
        groups.set(String(g.gid), ids);
        for (const id of ids) allFindingIds.add(id);
      }

      const resultByFinding = new Map();
      for (const res of resultRows) {
        resultByFinding.set(res.finding_id, res);
        allFindingIds.add(res.finding_id);
      }

      // Partition findings by owning scan_id (matching legacy site-export attribution via first_scan).
      const byScan = new Map();
      const findingMeta = new Map();
      for (const fid of [...allFindingIds].sort((a, b) => a - b)) {
        const f = haveFindings ? db.prepare('SELECT * FROM findings WHERE id=?').get(fid) : null;
        if (!f) continue;
        findingMeta.set(fid, f);
        const scanId = f.first_scan ?? f.last_scan ?? 0;
        if (!byScan.has(scanId)) byScan.set(scanId, []);
        byScan.get(scanId).push(fid);
      }

      const findingJob = new Map();
      const jobFindings = new Map();

      for (const [scanId, fids] of [...byScan.entries()].sort((a, b) => a[0] - b[0])) {
        const scanRow = haveScans && scanId ? db.prepare('SELECT id, commit_sha FROM scans WHERE id=?').get(scanId) : null;
        const firstFinding = findingMeta.get(fids[0]);
        const commitSha = scanRow?.commit_sha || firstFinding?.commit_sha || '';

        const triageCfg = {
          runner: r.runner || null,
          model: r.model || null,
          effort: r.effort || null,
          runnerArgs: [],
          prompt: '',
          protocolVersion: 0,
          trackers,
          legacyRunId: r.id,
        };
        const configHash = sha256Json(triageCfg);
        const triageCfgJson = JSON.stringify(triageCfg);
        const jobConfig = {
          stages: { triage: triageCfg },
          concurrency: r.lanes || 10,
          groupSize: r.group_size || 5,
          maxUsd: null,
        };
        const selection = fids.map((fid) => ({
          findingId: fid,
          stage: 'triage',
          parentId: 0,
          blocked: null,
          remaining: [],
          action: 'run',
        }));

        const allHaveResult = fids.every((fid) => resultByFinding.has(fid));
        const jobStatus = r.status === 'done' || allHaveResult ? 'completed' : 'stopped';
        let updated = r.created || tsNow;
        for (const fid of fids) {
          const ts = resultByFinding.get(fid)?.ts;
          if (ts && ts > updated) updated = ts;
        }

        const jobId = Number(insJob.run(
          scanId,
          commitSha,
          'bugs',
          'triage',
          JSON.stringify(selection),
          JSON.stringify(jobConfig),
          jobStatus,
          null,
          null,
          r.created || tsNow,
          updated,
        ).lastInsertRowid);

        migratedJobs++;
        jobFindings.set(jobId, fids);
        for (const fid of fids) findingJob.set(fid, jobId);

        for (const fid of fids) {
          const f = findingMeta.get(fid);
          const res = resultByFinding.get(fid);
          if (res) {
            const taskId = Number(insTask.run(
              jobId, scanId, fid, 'triage', 0, configHash, triageCfgJson, 'completed', null, null, r.created || tsNow, res.ts || updated,
            ).lastInsertRowid);
            insItem.run(jobId, fid, 'triage', taskId);

            const issueSearch = parseIssueSearch(res.issue_search);
            const issues = parseLegacyIssue(db, haveFilings, fid, res.issue);
            const payload = {
              verdict: res.verdict,
              severity: res.severity_new ?? null,
              ...(res.severity_old != null ? { original_severity: res.severity_old } : {}),
              type: res.type_new || res.type_old || f.type || 'other',
              fix_loc: res.fix_loc ?? null,
              note: res.note || '',
              evidence: [],
              issue_search: issueSearch,
              issues,
              legacy_run_id: r.id,
            };
            insResult.run(taskId, JSON.stringify(payload), res.ts || updated);
            migratedResults++;

            if (insSnap) {
              const annotations = JSON.stringify([
                f.triage || 'open',
                f.confirmation ?? null,
                res.severity_new ?? f.severity ?? null,
                res.type_new || f.type || null,
                f.note || '',
              ]);
              insSnap.run(taskId, findingCols.has('triage_reopen_version') ? (f.triage_reopen_version ?? 0) : 0, annotations);
            }
            if (insObs && scanId) {
              const obs = {
                id: fid,
                scanId,
                commit_sha: commitSha,
                path: f.path,
                line: f.line,
                end_line: f.end_line,
                severity: res.severity_old ?? f.severity,
                type: res.type_old || f.type || 'other',
                category: f.category,
                title: f.title,
                detail: f.detail ?? null,
                evidence: f.evidence ?? null,
                snippet: f.snippet ?? null,
                confidence: f.confidence ?? null,
                historyIncomplete: true,
              };
              insObs.run(scanId, fid, JSON.stringify(obs));
            }
          } else {
            const taskState = r.status === 'done' ? 'completed' : 'failed';
            const errMsg = taskState === 'failed' ? 'migrated from unfinished legacy auto-triage group' : null;
            const taskId = Number(insTask.run(
              jobId, scanId, fid, 'triage', 0, configHash, triageCfgJson, taskState, null, errMsg, r.created || tsNow, updated,
            ).lastInsertRowid);
            insItem.run(jobId, fid, 'triage', taskId);
          }
        }
      }

      // Re-attribute existing agent_runs rows for this legacy triage_run.
      const allResultIds = [...resultByFinding.keys()];
      const existingAgents = haveAgentRuns && hasTriageRunIdCol
        ? db.prepare('SELECT * FROM agent_runs WHERE triage_run_id=? ORDER BY id').all(r.id)
        : [];

      for (const a of existingAgents) {
        const groupIds = groups.get(String(a.unit));
        const recipients = (groupIds || allResultIds).filter((fid) => findingJob.has(fid));
        const byJob = new Map();
        for (const fid of recipients) {
          const jid = findingJob.get(fid);
          if (!byJob.has(jid)) byJob.set(jid, []);
          byJob.get(jid).push(fid);
        }

        if (byJob.size === 0) {
          db.prepare('UPDATE agent_runs SET triage_run_id=NULL WHERE id=?').run(a.id);
        } else if (byJob.size === 1) {
          const [[jid, fids]] = byJob.entries();
          if (hasCostOpCol && hasCostStageCol) {
            db.prepare("UPDATE agent_runs SET cost_operation=?, cost_stage='triage', unit=?, triage_run_id=NULL WHERE id=?")
              .run(`job-${jid}`, fids.join(','), a.id);
          } else {
            db.prepare('UPDATE agent_runs SET unit=?, triage_run_id=NULL WHERE id=?')
              .run(fids.join(','), a.id);
          }
        } else {
          const entries = [...byJob.entries()];
          const weights = entries.map(([, fids]) => fids.length);
          const total = weights.reduce((x, y) => x + y, 0);
          const inSplits = splitInt(a.input_tokens, weights);
          const outSplits = splitInt(a.output_tokens, weights);
          const crSplits = splitInt(a.cache_read, weights);
          const cwSplits = splitInt(a.cache_write, weights);
          for (let i = 0; i < entries.length; i++) {
            const [jid, fids] = entries[i];
            const share = fids.length / total;
            insertAgentRun(db, agentCols, {
              ...a,
              triage_run_id: null,
              unit: fids.join(','),
              input_tokens: inSplits[i],
              output_tokens: outSplits[i],
              cache_read: crSplits[i],
              cache_write: cwSplits[i],
              usd: a.usd == null ? null : a.usd * share,
              ...(hasCostOpCol ? { cost_operation: `job-${jid}` } : {}),
              ...(hasCostStageCol ? { cost_stage: 'triage' } : {}),
            });
          }
          db.prepare('DELETE FROM agent_runs WHERE id=?').run(a.id);
        }
      }

      // Materialize historical native Claude workflow transcripts into agent_runs on migrated jobs.
      if (workflowTriageRows && r.status === 'done' && jobFindings.size > 0 && haveAgentRuns && hasCostOpCol && hasCostStageCol) {
        let wfRows = [];
        try { wfRows = workflowTriageRows(r) || []; } catch { wfRows = []; }
        if (wfRows.length) {
          const entries = [...jobFindings.entries()];
          const weights = entries.map(([, fids]) => fids.length);
          const total = weights.reduce((x, y) => x + y, 0);
          for (const w of wfRows) {
            const inSplits = splitInt(w.input_tokens ?? null, weights);
            const outSplits = splitInt(w.output_tokens ?? null, weights);
            const crSplits = splitInt(w.cache_read ?? null, weights);
            const cwSplits = splitInt(w.cache_write ?? null, weights);
            for (let i = 0; i < entries.length; i++) {
              const [jid, fids] = entries[i];
              const share = fids.length / total;
              insertAgentRun(db, agentCols, {
                scan_id: null,
                triage_run_id: null,
                kind: 'triage',
                runner: r.runner || 'claude',
                model: w.model || r.model || null,
                unit: fids.join(','),
                pid: null,
                started: w.started || r.created || tsNow,
                ended: w.ended || r.created || tsNow,
                exit_code: 0,
                ok: 1,
                input_tokens: inSplits[i],
                output_tokens: outSplits[i],
                cache_read: crSplits[i],
                cache_write: cwSplits[i],
                usd: w.usd == null ? null : w.usd * share,
                usd_estimated: 0,
                error: null,
                cost_operation: `job-${jid}`,
                cost_stage: 'triage',
                submission_session_id: null,
                submission_outcome: 'accepted',
                usd_source: w.usd_source || 'list',
              });
            }
          }
        }
      }
    }

    // Clean up legacy metadata rows tied to triage-<id> runs.
    if (hasTable(db, 'cost_stages')) db.exec("DELETE FROM cost_stages WHERE operation LIKE 'triage-%'");
    if (hasTable(db, 'cost_observations')) db.exec("DELETE FROM cost_observations WHERE operation LIKE 'triage-%'");
    if (hasTable(db, 'submission_descriptors')) db.exec("DELETE FROM submission_descriptors WHERE kind='legacy-triage'");
    if (hasTable(db, 'native_batches')) db.exec('DELETE FROM native_batches WHERE job_id < 0');

    // Drop legacy auto-triage tables and index now that all data lives in stage_*.
    db.exec(`DROP TABLE IF EXISTS triage_results;
      DROP TABLE IF EXISTS triage_groups;
      DROP TABLE IF EXISTS triage_runs;
      DROP INDEX IF EXISTS agent_runs_tr;`);

    db.exec('COMMIT');
    return { migratedRuns, migratedJobs, migratedResults };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

module.exports = { hasLegacyTables, migrate };
