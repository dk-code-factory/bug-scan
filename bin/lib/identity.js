'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

function storeDirectory(key, env = process.env) {
  const dirs = cacheRoots(env).map((root) => path.join(root, key));
  return dirs.find((dir) => fs.existsSync(path.join(dir, 'codescan.db'))) || dirs[0];
}

module.exports = { envValue, normalizeEnv, cacheRoots, storeDirectory };
