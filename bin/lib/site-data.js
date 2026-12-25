'use strict';

// This is the publication boundary. Rebuild every object from approved fields;
// copying objects and deleting known secrets would expose new source fields.
const assert = require('node:assert/strict');
const fields = (source, names) => Object.fromEntries(names.split(' ').filter((k) => source[k] !== undefined).map((k) => {
  const value = source[k];
  assert.ok(value === null || (typeof value === 'number' && Number.isFinite(value)), `Invalid site metric: ${k}`);
  return [k, value];
}));
const text = (value, pattern, field) => {
  if (value == null) return null;
  assert.ok(typeof value === 'string' && pattern.test(value), `Invalid site ${field}`);
  return value;
};
const model = (value) => {
  if (value == null) return null;
  // Model routing can contain provider namespaces. Keep the runner and model,
  // while excluding any intermediate account or local model directory names.
  const match = /^(?:(claude|codex|gemini|agy|copilot|cursor|opencode):)?([a-z0-9./_-]+)((?::[a-z0-9][a-z0-9._-]*)?(?:#[a-z0-9._-]+)?)$/i.exec(value);
  assert.ok(match && (!match[3] || match[1]?.toLowerCase() === 'opencode'), 'Invalid site model');
  const id = match[2].split('/').pop() + (match[3] || '');
  return text((match[1] ? `${match[1]}:` : '') + id, /^(?:[a-z]+:)?[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*)?(?:#[a-z0-9._-]+)?$/i, 'model');
};
const effort = (value) => text(value, /^(minimal|low|medium|high|xhigh|max|ultra)$/, 'effort');
const status = (value) => text(value, /^(done|failed|abandoned|running|pending|pruned)$/, 'status');
const setup = (r) => ({ model: model(r.model), effort: /^opencode:/i.test(r.model)
  ? text(r.effort, /^[a-z0-9._-]+$/i, 'OpenCode effort') : effort(r.effort) });
const counts = (r, keys) => fields(r || {}, keys);
const severity = (r) => counts(r, 'critical high medium low');
const rowMetrics = 'findings unique share confirmed falsePositive untriaged precision confirmedRecall highPlus usd usdPer100Kb usdPerConfirmed agents failedAgents outputTokens inputTokens agentMinutes wallMinutes';
const scanMetrics = 'chunkKb files kb findings triaged precision usd usdPer100Kb hours confirmed falsePositive untriaged usdPerConfirmed agentMinutes agentMinPer100Kb wallMinutes unique uniqueConfirmed uniqueAgainst uniqueBasisKb';

// Explicit includes may assign an arbitrary filename extension to files.lang.
// Only publish known language labels, including supported mixed-language projects.
const languages = new Set([
  'python', 'cython', 'js', 'ts', 'go', 'rust', 'java', 'kotlin', 'scala', 'c', 'c/c++', 'c++', 'c#',
  'ruby', 'php', 'swift', 'objc', 'shell', 'lua', 'sql', 'zig', 'cuda', 'ts+rust', 'f90', 'script', 'other',
  // CODE_EXT entries without a LANG mapping retain the lower-case suffix.
  'pl', 'pm', 'r', 'jl', 'ex', 'exs', 'erl', 'hrl', 'hs', 'ml', 'mli', 'dart', 'vue', 'svelte',
  'nim', 'groovy', 'clj', 'cljs', 'fs', 'd', 'asm', 's',
]);

function projectLabel(index) {
  let suffix = '';
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) suffix = String.fromCharCode(65 + (n - 1) % 26) + suffix;
  return `Project ${suffix}`;
}

function anonymizeSiteData(source) {
  const names = new Map((source.repos || []).flatMap((r, i) => {
    const key = r.repo || r.name;
    return key ? [[key, projectLabel(i)]] : [];
  }));
  const repos = (source.repos || []).map((r, index) => {
    const revisions = new Map();
    const scans = r.scans || [];
    const key = (store, id) => JSON.stringify([store ?? null, id]);
    const sourceScanKeys = scans.map((s) => key(s.store, s.id));
    assert.equal(new Set(sourceScanKeys).size, scans.length, 'Duplicate source scans');
    const sourceKey = (id, store) => {
      assert.ok(Number.isSafeInteger(id) && id > 0, 'Invalid source scan ID');
      if (store != null) return key(store, id);
      const matches = scans.filter((s) => s.id === id);
      assert.ok(matches.length <= 1, 'Ambiguous comparison scan');
      return key(matches[0]?.store, id);
    };
    // Studies can include scans below the full-scan size threshold. Include
    // their references even when no full-scan row is published for that run.
    const references = new Map(scans.map((s) => [sourceKey(s.id, s.store), s]));
    for (const group of [...(r.compares || []), ...(r.efforts || []).map((e) => ({ store: e.store, scans: e.rows }))]) {
      for (const s of group.scans) {
        const store = s.store ?? group.store;
        const k = sourceKey(s.id, store);
        if (!references.has(k)) references.set(k, { store, id: s.id });
      }
    }
    const storeOrder = new Map();
    for (const s of references.values()) if (!storeOrder.has(s.store)) storeOrder.set(s.store, storeOrder.size);
    // Source queries may return newest first. Preserve order within a source as
    // well as cross-table relationships without publishing its original IDs.
    const ordered = [...references.values()].sort((a, b) => storeOrder.get(a.store) - storeOrder.get(b.store) || a.id - b.id);
    const scanIds = new Map(ordered.map((s, i) => [key(s.store, s.id), i + 1]));
    const scanId = (id, store) => scanIds.get(sourceKey(id, store));
    const initIds = new Map((r.inits || []).map((i, n) => [key(i.store, i.id), n + 1]));
    const revision = (s) => {
      const original = s.commit ?? s.revision;
      if (original == null) return null;
      if (!revisions.has(original)) revisions.set(original, revisions.size + 1);
      return revisions.get(original);
    };
    return {
      name: projectLabel(index),
      lang: languages.has(r.lang) ? r.lang : null,
      scans: scans.map((s) => ({ id: scanIds.get(key(s.store, s.id)), ...setup(s),
        runner: text(s.runner, /^(claude|codex|gemini|agy|copilot|cursor|opencode)$/, 'runner'),
        revision: revision(s), ...fields(s, scanMetrics), severity: severity(s.severity),
        triage: counts(s.triage, 'confirmed false_positive open wontfix fixed duplicate'), confirmedSeverity: severity(s.confirmedSeverity) })),
      compares: (r.compares || []).map((c) => ({ ...fields(c, 'basisKb basisFiles both'),
        scans: c.scans.map((s) => ({ id: scanId(s.id, s.store ?? c.store), model: model(s.model),
          ...fields(s, rowMetrics), severity: severity(s.severity) })) })),
      inits: (r.inits || []).map((i, n) => ({ id: n + 1, ...fields(i, 'sampleKb issues'),
        rows: i.rows.map((x) => ({ ...setup(x), ...fields(x, 'chunkKb quality qA qB usdPer100Kb usdPer1kLoc findings calibrationUsd'), status: status(x.status) })) })),
      curves: (r.curves || []).map((c, n) => ({ id: n + 1, ...setup(c),
        init: c.init == null ? null : initIds.get(key(c.store, c.init)) ?? null,
        ...fields(c, 'resultKb'), status: status(c.status), rounds: c.rounds.map((x) => fields(x, 'kb score findings')) })),
      triage: (r.triage || []).map((t) => ({ ...setup(t),
        runner: text(t.runner, /^(claude|codex|gemini|agy|copilot|cursor|opencode)$/, 'runner'),
        ...fields(t, 'groupSize findings severityChanged usd usdPerFinding'), verdicts: counts(t.verdicts, 'real false_positive unsure wontfix') })),
      efforts: (r.efforts || []).map((e) => {
        // Accept only this structured legacy provenance, never arbitrary source prose.
        const judge = /^(Codex gpt-[a-z0-9.-]+) auto-triage at (minimal|low|medium|high|xhigh|max|ultra) effort(?: \((\d+) findings confirmed earlier by hand\))?$/.exec(e.triagedBy || '');
        // A study-local position keeps repeated setups distinct after redaction.
        // Older snapshots carry just the model and effort.
        const member = (x) => {
          if (x.rowIndex === undefined) return setup(x);
          assert.ok(Number.isSafeInteger(x.rowIndex) && x.rowIndex >= 0 && x.rowIndex < e.rows.length, 'Invalid study row');
          const row = e.rows[x.rowIndex];
          assert.ok(x.model === row.model && x.effort === row.effort, 'Mismatched study row');
          return { ...setup(row), rowIndex: x.rowIndex };
        };
        return { ...fields(e, 'basisKb basisFiles issues confirmedIssues'),
          triageModel: model(e.triageModel ?? (judge ? `codex:${judge[1].replace('Codex ', '')}` : null)),
          triageEffort: effort(e.triageEffort ?? judge?.[2]), ...fields({ handConfirmed: e.handConfirmed ?? Number(judge?.[3] || 0) }, 'handConfirmed'),
          rows: e.rows.map((x) => ({ id: scanId(x.id, x.store ?? e.store), ...setup(x), ...fields(x, 'kb ' + rowMetrics),
            severity: severity(x.severity), confirmedSeverity: severity(x.confirmedSeverity) })),
          combos: (e.combos || []).map((c) => ({ runs: c.runs.map(member), ...fields(c, 'recall usd') })) };
      }),
    };
  });
  const b = source.bench;
  const bench = b ? { repo: (b.repo && names.get(b.repo)) || null, ...fields(b, 'sampleKb lines knownBugs distinctIssues'),
    rows: b.rows.map((r) => ({ model: model(r.model), ...fields(r, 'chunkKb bugsFound quality usdPer100Kb usdPer1kLoc calibrationUsd') })) } : null;
  return { schemaVersion: 2, generated: text(source.generated, /^\d{4}-\d{2}-\d{2}$/, 'snapshot date'), bench, repos };
}

function validateSiteData(data) {
  assert.equal(data.schemaVersion, 2, 'The site requires anonymized data');
  assert.ok(data.repos?.length, 'Site data has no projects');
  assert.deepEqual(data, anonymizeSiteData(data), 'Site data contains unapproved fields or identifiers');
}

module.exports = { anonymizeSiteData, validateSiteData };
