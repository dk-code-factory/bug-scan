'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UPGRADE_JOURNAL = '.code-scan-upgrade.json';

function envValue(name, env = process.env) {
  return env[`BUGSCAN_${name}`] ?? env[`CODESCAN_${name}`];
}

function normalizeEnv(env = process.env) {
  for (const name of Object.keys(env)) {
    if (!name.startsWith('CODESCAN_')) continue;
    const canonical = name.replace(/^CODESCAN_/, 'BUGSCAN_');
    if (env[canonical] === undefined) env[canonical] = env[name];
  }
}

function cacheRoots(env = process.env) {
  const base = env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return ['bug-scan', 'code-scan'].map((name) => path.join(base, name));
}

function legacyImported(root, key) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(root, UPGRADE_JOURNAL), 'utf8'));
    if (saved?.version !== 1 || !Array.isArray(saved.entries)) return false;
    return !!saved.complete || saved.entries.some((entry) => entry?.name === key);
  } catch { return false; }
}

function storeDirectory(key, env = process.env) {
  const [canonicalRoot, legacyRoot] = cacheRoots(env);
  const canonical = path.join(canonicalRoot, key);
  if (fs.existsSync(path.join(canonical, 'codescan.db'))) return canonical;
  if (fs.lstatSync(canonical, { throwIfNoEntry: false }) || legacyImported(canonicalRoot, key)) return canonical;
  const legacy = path.join(legacyRoot, key);
  return fs.existsSync(path.join(legacy, 'codescan.db')) ? legacy : canonical;
}

module.exports = { envValue, normalizeEnv, cacheRoots, storeDirectory };
