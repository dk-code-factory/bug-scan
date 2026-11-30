'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { cacheRoots } = require('./identity');

const JOURNAL = '.code-scan-upgrade.json';
const ORIGIN = '.code-scan-import.json';
const STAGE = '.code-scan-upgrade-stage-';
const SIDECAR = /^codescan\.db-(?:wal|shm|journal)$/;

function exists(file) {
  try { fs.lstatSync(file); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function walk(file, visit, relative = '') {
  const stat = fs.lstatSync(file);
  visit(file, relative, stat);
  if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) {
    if (name === 'codescan.db-shm') continue;
    walk(path.join(file, name), visit, path.join(relative, name));
  }
}

function signature(source) {
  const hash = crypto.createHash('sha256');
  walk(source, (file, relative, stat) => {
    hash.update(JSON.stringify([relative, stat.mode, stat.isDirectory() ? null : stat.size,
      stat.isDirectory() ? null : stat.mtimeMs, stat.isSymbolicLink() ? fs.readlinkSync(file) : null]));
    if (relative === '' && stat.isFile() && path.basename(file) === 'codescan.db') {
      for (const suffix of ['-wal', '-journal']) if (exists(file + suffix)) {
        const sidecar = fs.statSync(file + suffix);
        hash.update(JSON.stringify([suffix, sidecar.size, sidecar.mtimeMs]));
      }
    }
  });
  return hash.digest('hex');
}

function snapshot(source, dest) {
  fs.cpSync(source, dest, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true,
    filter: (file) => fs.lstatSync(file).isSymbolicLink() ||
      (path.basename(file) !== 'codescan.db' && !SIDECAR.test(path.basename(file))) });
  walk(source, (file, relative, stat) => {
    if (!stat.isFile() || path.basename(file) !== 'codescan.db') return;
    const target = path.join(dest, relative);
    const db = new DatabaseSync(file, { readOnly: true, timeout: 30000 });
    try {
      db.exec('PRAGMA busy_timeout=30000');
      db.prepare('VACUUM INTO ?').run(target);
      fs.chmodSync(target, stat.mode & 0o777);
    } finally { db.close(); }
  });
}

function sameFile(source, dest) {
  if (!exists(dest)) return false;
  const a = fs.lstatSync(source), b = fs.lstatSync(dest);
  if (a.isSymbolicLink() && b.isSymbolicLink()) return fs.readlinkSync(source) === fs.readlinkSync(dest);
  return a.isFile() && b.isFile() && a.size === b.size && fs.readFileSync(source).equals(fs.readFileSync(dest));
}

function importedHomes(dir) {
  const origin = readJson(path.join(dir, ORIGIN));
  return origin?.source ? [path.resolve(dir), path.resolve(origin.source)] : [];
}

/** Import complete legacy cache entries without overwriting a canonical store or changing its source. */
function upgradeCache({ automatic = false, env = process.env } = {}) {
  const [destination, source] = cacheRoots(env);
  const result = { source, destination, imported: [], skipped: 0 };
  if (!fs.existsSync(source)) return result;
  if (fs.existsSync(destination) && fs.realpathSync(source) === fs.realpathSync(destination)) return result;
  const journal = path.join(destination, JOURNAL);
  const previous = readJson(journal);
  if (automatic && previous?.version === 1 && Array.isArray(previous.entries) && previous.complete) return result;
  fs.mkdirSync(destination, { recursive: true });
  // SQLite owns the process lock, including automatic release if an importer exits unexpectedly.
  const lock = new DatabaseSync(path.join(destination, '.code-scan-upgrade-lock.db'), { timeout: 30000 });
  try {
    lock.exec('PRAGMA busy_timeout=30000; BEGIN IMMEDIATE');
    const saved = readJson(journal);
    if (saved && (saved.version !== 1 || !Array.isArray(saved.entries))) throw new Error(`invalid upgrade journal: ${journal}`);
    if (automatic && saved?.complete) return result;
    const entries = new Map((saved?.entries || []).map((entry) => [entry.name, entry]));
    const save = (complete) => writeJson(journal, { version: 1, complete, entries: [...entries.values()] });
    save(false);
    for (const name of fs.readdirSync(destination)) {
      if (name.startsWith(STAGE)) fs.rmSync(path.join(destination, name), { recursive: true, force: true });
    }
    for (const name of fs.readdirSync(source).sort()) {
      if (SIDECAR.test(name)) continue;
      const from = path.join(source, name), stamp = signature(from), prior = entries.get(name);
      if (prior?.stamp === stamp && typeof prior.dest === 'string' && path.basename(prior.dest) === prior.dest && exists(path.join(destination, prior.dest))) {
        result.skipped++; continue;
      }
      let dest = name;
      const ownImport = (entry) => {
        const dir = path.join(destination, entry);
        if (!exists(dir)) return false;
        if (!fs.lstatSync(dir).isDirectory()) return sameFile(from, dir);
        const origin = readJson(path.join(dir, ORIGIN));
        return origin?.source === from && origin.stamp === stamp;
      };
      if (exists(path.join(destination, dest)) && !ownImport(dest)) dest = `legacy-${name}-${stamp.slice(0, 12)}`;
      const target = path.join(destination, dest);
      if (ownImport(dest)) {
        entries.set(name, { name, stamp, dest }); save(false); result.skipped++; continue;
      }
      if (exists(target)) throw new Error(`upgrade destination already exists: ${target}`);
      const stageDir = fs.mkdtempSync(path.join(destination, STAGE)), staged = path.join(stageDir, 'entry');
      try {
        snapshot(from, staged);
        if (fs.lstatSync(staged).isDirectory()) writeJson(path.join(staged, ORIGIN), { source: from, stamp });
        // Directory publication is atomic; files use a no-replace link so a new destination is preserved.
        if (fs.lstatSync(staged).isDirectory()) fs.renameSync(staged, target);
        else fs.linkSync(staged, target);
        entries.set(name, { name, stamp, dest }); save(false);
        result.imported.push({ name, destination: target, archived: dest !== name });
      } finally { fs.rmSync(stageDir, { recursive: true, force: true }); }
    }
    save(true);
    return result;
  } finally { lock.close(); }
}

module.exports = { upgradeCache, importedHomes };
