'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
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
