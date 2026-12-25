'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { cacheRoots } = require('./identity');

const JOURNAL = '.code-scan-upgrade.json';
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
  const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
}

const PROBE_IGNORE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM']);

function isFileFollowingLinks(file) {
  try { return fs.statSync(file).isFile(); }
  catch (e) { if (PROBE_IGNORE.has(e.code)) return false; throw e; }
}

function isSqliteFile(file) {
  let stat;
  try { stat = fs.statSync(file); }
  catch (e) { if (PROBE_IGNORE.has(e.code)) return false; throw e; }
  if (!stat.isFile()) return false;
  let fd;
  try { fd = fs.openSync(file, 'r'); }
  catch (e) { if (PROBE_IGNORE.has(e.code)) return false; throw e; }
  const header = Buffer.alloc(16);
  try {
    return fs.readSync(fd, header, 0, 16, 0) === 16 && header.toString() === 'SQLite format 3\0';
  } finally { fs.closeSync(fd); }
}

function containsStore(dir, visited = new Set(), isRoot = true) {
  let real;
  try { real = fs.realpathSync(dir); }
  catch (e) { if (PROBE_IGNORE.has(e.code)) return false; throw e; }
  if (visited.has(real)) return false;
  visited.add(real);
  const direct = path.join(dir, 'codescan.db');
  if (isRoot ? isFileFollowingLinks(direct) : isSqliteFile(direct)) return true;
  let entries;
  try { entries = fs.readdirSync(dir); }
  catch (e) { if (PROBE_IGNORE.has(e.code)) return false; throw e; }
  for (const name of entries.sort()) {
    if (name === 'codescan.db') continue;
    const child = path.join(dir, name);
    let stat;
    try { stat = fs.statSync(child); }
    catch (e) { if (PROBE_IGNORE.has(e.code)) continue; throw e; }
    if (stat.isDirectory() && containsStore(child, visited, false)) return true;
  }
  return false;
}

function isStoreDirLink(file) {
  let stat;
  try { stat = fs.statSync(file); }
  catch (e) { if (PROBE_IGNORE.has(e.code)) return false; throw e; }
  return stat.isDirectory() && containsStore(file);
}

function linkTargetInfo(sourceReal, entryName, file, relative, rawTarget) {
  if (path.isAbsolute(rawTarget)) return null;
  const linkDirInRoot = path.dirname(relative ? path.join(entryName, relative) : entryName);
  const expectedDirReal = path.resolve(sourceReal, linkDirInRoot);
  let actualDirReal;
  try { actualDirReal = fs.realpathSync(path.dirname(file)); }
  catch (e) { if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code)) return null; throw e; }
  if (actualDirReal !== expectedDirReal) return null;
  const resolved = path.resolve(actualDirReal, rawTarget);
  const relToRoot = path.relative(sourceReal, resolved);
  if (!relToRoot || relToRoot === '..' || relToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relToRoot)) return null;
  const [entry, ...rest] = relToRoot.split(path.sep);
  return { entry, rest, linkDirInRoot };
}

function makeLinkRewriter(entryName, sourceReal, entryDest) {
  return (file, relative, rawTarget) => {
    const info = linkTargetInfo(sourceReal, entryName, file, relative, rawTarget);
    if (!info || info.entry === entryName) return rawTarget;
    const mapped = entryDest.get(info.entry);
    if (!mapped || mapped === info.entry) return rawTarget;
    let rewritten = path.relative(info.linkDirInRoot, path.join(mapped, ...info.rest));
    if (rawTarget.endsWith(path.sep) && !rewritten.endsWith(path.sep)) rewritten += path.sep;
    return rewritten;
  };
}

function collectLinkDeps(sourceReal, entryName, rootFile, entrySet) {
  const deps = new Set();
  const scan = (file, relative) => {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      const info = linkTargetInfo(sourceReal, entryName, file, relative, fs.readlinkSync(file));
      if (info && info.entry !== entryName && entrySet.has(info.entry)) deps.add(info.entry);
      return;
    }
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) scan(path.join(file, child), path.join(relative, child));
    }
  };
  scan(rootFile, '');
  return [...deps].sort();
}

function walk(file, visit, relative = '', ancestors = new Set()) {
  let stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) {
    let targetStat = null;
    try { targetStat = fs.statSync(file); }
    catch (e) { if (!PROBE_IGNORE.has(e.code)) throw e; }
    if (targetStat && ((path.basename(file) === 'codescan.db' && targetStat.isFile()) ||
        (targetStat.isDirectory() && containsStore(file)))) {
      stat = targetStat;
    }
  }
  visit(file, relative, stat);
  if (stat.isDirectory()) {
    const real = fs.realpathSync(file);
    if (ancestors.has(real)) throw new Error(`cyclic store directory: ${file}`);
    const parents = new Set([...ancestors, real]);
    for (const name of fs.readdirSync(file).sort()) walk(path.join(file, name), visit, path.join(relative, name), parents);
  }
}

function hashFile(file, hash = crypto.createHash('sha256')) {
  const fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(65536);
  try { let n; while ((n = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return hash;
}

function databases(source) {
  const files = new Set();
  walk(source, (file, relative, stat) => {
    if (!stat.isFile() || path.basename(file) !== 'codescan.db') return;
    // The store's database must be valid. Deeper artifacts can have the same filename.
    if (relative === '' || relative === 'codescan.db') { files.add(file); return; }
    const fd = fs.openSync(file, 'r'), header = Buffer.alloc(16);
    try {
      fs.readSync(fd, header, 0, 16, 0);
      if (header.toString() === 'SQLite format 3\0') files.add(file);
    } finally { fs.closeSync(fd); }
  });
  return files;
}

function signature(source, rewriteLink = (_file, _relative, target) => target) {
  const hash = crypto.createHash('sha256'), dbs = databases(source);
  walk(source, (file, relative, stat) => {
    if (file.endsWith('-shm') && dbs.has(file.slice(0, -4))) return;
    if (file.endsWith('-wal') && stat.isFile() && stat.size === 0 && dbs.has(file.slice(0, -4))) return;
    hash.update(JSON.stringify([relative, stat.mode, stat.isDirectory() ? null : stat.size,
      stat.isDirectory() ? null : stat.mtimeMs, stat.isSymbolicLink() ? rewriteLink(file, relative, fs.readlinkSync(file)) : null]));
    if (stat.isFile()) hashFile(file, hash);
    if (dbs.has(file)) {
      const real = fs.realpathSync(file);
      for (const suffix of ['-wal', '-journal']) {
        const sidecarPath = real + suffix;
        if (!exists(sidecarPath)) continue;
        const linkStat = fs.lstatSync(sidecarPath);
        let sidecar;
        if (linkStat.isSymbolicLink()) {
          try { sidecar = fs.statSync(sidecarPath); }
          catch (e) { if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code)) continue; throw e; }
        } else {
          if (!linkStat.isFile()) continue;
          sidecar = fs.statSync(sidecarPath);
        }
        if (!sidecar.isFile()) continue;
        if (suffix === '-wal' && sidecar.size === 0) continue;
        hash.update(JSON.stringify([suffix, sidecar.size, sidecar.mtimeMs]));
        hashFile(sidecarPath, hash);
      }
    }
  });
  return hash.digest('hex');
}

function snapshot(source, dest, logicalSource, stamp, legacyRoot, linkedHome, rewriteLink = (_file, _relative, target) => target) {
  const dbs = databases(source);
  // Compare committed images before adding import metadata. A WAL checkpoint
  // rewrites the main file without changing the snapshot that SQLite exports.
  const digest = crypto.createHash('sha256');
  const dirs = [];
  walk(source, (file, relative, stat) => {
    if (dbs.has(file) || (!stat.isDirectory() && SIDECAR.test(path.basename(file)) && dbs.has(file.replace(/-(?:wal|shm|journal)$/, '')))) return;
    const target = path.join(dest, relative);
    const linkTarget = stat.isSymbolicLink() ? rewriteLink(file, relative, fs.readlinkSync(file)) : null;
    digest.update(JSON.stringify([relative, stat.mode, linkTarget]));
    if (stat.isDirectory()) { fs.mkdirSync(target, { recursive: true }); dirs.push({ target, stat }); }
    else if (stat.isSymbolicLink()) {
      fs.symlinkSync(linkTarget, target);
      try { fs.lutimesSync(target, stat.atime, stat.mtime); } catch { /* ignore unsupported platforms */ }
    } else {
      fs.cpSync(file, target, { preserveTimestamps: true, verbatimSymlinks: true });
      if (stat.isFile()) digest.update(hashFile(target).digest());
    }
  });
  walk(source, (file, relative, stat) => {
    if (!dbs.has(file)) return;
    const target = path.join(dest, relative);
    const db = new DatabaseSync(file, { readOnly: true, timeout: 30000 });
    try {
      db.exec('PRAGMA busy_timeout=30000');
      db.prepare('VACUUM INTO ?').run(target);
    } finally { db.close(); }
    digest.update(JSON.stringify([relative, stat.mode])).update(hashFile(target).digest());
    const copy = new DatabaseSync(target);
    try {
      const tables = new Set(copy.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
      if (tables.has('scans') && tables.has('config')) {
        const maxScanId = copy.prepare('SELECT MAX(id) n FROM scans').get().n || 0;
        const prior = copy.prepare("SELECT value FROM config WHERE key='_upgrade_origins'").get();
        const origins = prior ? JSON.parse(prior.value) : [];
        const homes = new Set([path.dirname(path.join(logicalSource, relative)), path.dirname(fs.realpathSync(file))]);
        if (linkedHome) homes.add(path.dirname(path.join(linkedHome, relative)));
        for (const home of homes) origins.push({ home, maxScanId,
          defaultKey: path.dirname(home) === legacyRoot && /^[0-9a-f]{12}$/.test(path.basename(home)) ? path.basename(home) : null });
        const put = copy.prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)');
        put.run('_upgrade_origins', JSON.stringify(origins));
        const linkedDatabase = fs.realpathSync(file);
        put.run('_upgrade_import', JSON.stringify({ source: logicalSource, stamp, linkedHome: path.dirname(linkedDatabase), linkedDatabase }));
      }
    } finally { copy.close(); }
    fs.chmodSync(target, (stat.mode & 0o777) | 0o600);
  });
  for (const { target, stat } of dirs.reverse()) {
    fs.chmodSync(target, (stat.mode & 0o777) | 0o700); fs.utimesSync(target, stat.atime, stat.mtime);
  }
  return digest.digest('hex');
}

function hasStores(source, dest) {
  if (!exists(dest)) return false;
  for (const file of databases(source)) {
    let target = dest;
    const relative = path.relative(source, file);
    if (relative) for (const name of relative.split(path.sep)) {
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return false;
      target = path.join(target, name);
    }
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) return false;
  }
  return true;
}

function sameFile(source, dest, rewriteLink = (_file, _relative, target) => target) {
  if (!exists(dest)) return false;
  const a = fs.lstatSync(source), b = fs.lstatSync(dest);
  if (a.isSymbolicLink() && b.isSymbolicLink()) return rewriteLink(source, '', fs.readlinkSync(source)) === fs.readlinkSync(dest);
  return a.isFile() && b.isFile() && a.size === b.size && hashFile(source).digest('hex') === hashFile(dest).digest('hex');
}

function databaseImport(file, source, stamp) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 30000 });
    const row = db.prepare("SELECT value FROM config WHERE key='_upgrade_import'").get();
    const origin = row && JSON.parse(row.value);
    return origin?.source === source && origin.stamp === stamp;
  } catch { return false; }
  finally { if (db) db.close(); }
}

function archiveName(name, stamp) {
  let label = name;
  if (Buffer.byteLength(label) > 235) {
    label = '';
    for (const char of name) { if (Buffer.byteLength(label + char) > 220) break; label += char; }
    label += '-' + crypto.createHash('sha256').update(name).digest('hex').slice(0, 10);
  }
  return `legacy-${label}-${stamp.slice(0, 12)}`;
}

function removeStage(dir) {
  if (!exists(dir)) return;
  const writable = (file) => {
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory()) return;
    fs.chmodSync(file, (stat.mode & 0o777) | 0o700);
    for (const name of fs.readdirSync(file)) writable(path.join(file, name));
  };
  writable(dir); fs.rmSync(dir, { recursive: true, force: true });
}

/** Import complete legacy cache entries without overwriting a canonical store or changing its source. */
function importCache({ automatic = false, env = process.env } = {}) {
  const [destination, source] = cacheRoots(env).map((dir) => path.resolve(dir));
  const result = { source, destination, imported: [], skipped: 0 };
  if (!fs.existsSync(source)) return result;
  const realPath = (p) => fs.existsSync(p) ? fs.realpathSync(p) : path.join(realPath(path.dirname(p)), path.basename(p));
  const sourceReal = realPath(source), destReal = realPath(destination);
  if (sourceReal === destReal) return result;
  const contains = (parent, child) => { const r = path.relative(parent, child); return r === '' || r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r); };
  if (contains(sourceReal, destReal) || contains(destReal, sourceReal)) throw new Error('legacy and destination cache roots overlap');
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
    // A restored backup may match an older snapshot of this same store.
    const entries = new Map(), latest = new Map();
    const receiptKey = (name, stamp) => JSON.stringify([name, stamp]);
    const record = (entry) => {
      entries.set(receiptKey(entry.name, entry.stamp), entry);
      latest.set(entry.name, entry);
    };
    for (const entry of saved?.entries || []) record(entry);
    let stage = saved?.stage || null, pending = saved?.pending || null;
    const save = (complete) => writeJson(journal, { version: 1, complete, stage, pending, entries: [...entries.values()] });
    // Only remove the exact staging directory recorded by this import, never a name-prefix match.
    if (typeof stage === 'string' && path.basename(stage) === stage && stage.startsWith(STAGE)) {
      removeStage(path.join(destination, stage));
    }
    // Recover publication before another entry can replace the pending receipt,
    // even if the source changed or disappeared after the rename.
    if (typeof pending?.dest === 'string' && path.basename(pending.dest) === pending.dest &&
        !['', '.', '..'].includes(pending.dest)) {
      const { name, stamp, dest, digest, targetStamp } = pending;
      const target = path.join(destination, dest);
      if (exists(target) && signature(target) === targetStamp) record({ name, stamp, dest, digest });
    }
    pending = null; stage = null; save(false);
    const hasRootDb = isFileFollowingLinks(path.join(source, 'codescan.db'));
    const entryDest = new Map();
    const candidates = [];
    for (const name of fs.readdirSync(source).sort()) {
      const from = path.join(source, name);
      if (SIDECAR.test(name) && !fs.lstatSync(from).isDirectory() && hasRootDb) continue;
      candidates.push(name);
    }
    // Order entries target-first across both directories and top-level symlinks
    // so cross-entry relative links can rewrite archived destination names.
    const entrySet = new Set(candidates);
    const deps = new Map(candidates.map((name) => [name, collectLinkDeps(sourceReal, name, path.join(source, name), entrySet)]));
    const ordered = [], placed = new Set(), visiting = new Set();
    const place = (name) => {
      if (placed.has(name) || visiting.has(name)) return;
      visiting.add(name);
      for (const dep of deps.get(name)) place(dep);
      visiting.delete(name);
      placed.add(name);
      ordered.push(name);
    };
    for (const name of candidates) place(name);
    for (const name of ordered) {
      const from = path.join(source, name);
      const content = fs.lstatSync(from).isSymbolicLink() && isStoreDirLink(from)
        ? fs.realpathSync(from) : from;
      // Followed store links can leave the legacy root, including links nested inside a group.
      walk(content, (file, relative, stat) => {
        if (!stat.isDirectory()) return;
        const contentReal = fs.realpathSync(file);
        if (contains(contentReal, destReal) || contains(destReal, contentReal)) {
          throw new Error(`legacy store and destination cache roots overlap: ${from}`);
        }
      });
      const rewriteLink = makeLinkRewriter(name, sourceReal, entryDest);
      const stamp = signature(content, rewriteLink), prior = entries.get(receiptKey(name, stamp)) || latest.get(name);
      const intact = typeof prior?.dest === 'string' && path.basename(prior.dest) === prior.dest &&
        hasStores(content, path.join(destination, prior.dest));
      if (intact && prior.stamp === stamp) {
        entryDest.set(name, prior.dest);
        result.skipped++; continue;
      }
      let dest = name;
      const ownImport = (entry) => {
        const dir = path.join(destination, entry);
        if (!exists(dir)) return false;
        if (!fs.lstatSync(dir).isDirectory()) return name === 'codescan.db' ? databaseImport(dir, from, stamp) : sameFile(content, dir, rewriteLink);
        return false;
      };
      if (exists(path.join(destination, dest)) && !ownImport(dest)) dest = archiveName(name, stamp);
      // An interrupted publication can leave an edited archive without a
      // matching receipt. Never overwrite it or assume we own its contents.
      for (let n = 1; dest !== name && exists(path.join(destination, dest)) && !ownImport(dest); n++) {
        dest = archiveName(name, crypto.createHash('sha256').update(JSON.stringify([stamp, n])).digest('hex'));
      }
      const target = path.join(destination, dest);
      if (ownImport(dest)) {
        entryDest.set(name, dest);
        record({ name, stamp, dest }); save(false); result.skipped++; continue;
      }
      const stageDir = fs.mkdtempSync(path.join(destination, STAGE)), staged = path.join(stageDir, 'entry');
      try {
        stage = path.basename(stageDir); save(false);
        // Another key may point to this same external store. Record the
        // origin even when the destination name itself has no conflict.
        const linkedHome = content !== from ? content : undefined;
        const digest = snapshot(content, staged, from, stamp, source, linkedHome, rewriteLink);
        if (intact && prior.digest === digest) {
          entryDest.set(name, prior.dest);
          record({ ...prior, stamp }); result.skipped++; continue;
        }
        if (exists(target)) throw new Error(`upgrade destination already exists: ${target}`);
        pending = { name, stamp, dest, digest, targetStamp: signature(staged) }; save(false);
        // Directory publication is atomic; files use a no-replace link so a new destination is preserved.
        if (fs.lstatSync(staged).isDirectory()) fs.renameSync(staged, target);
        else fs.linkSync(staged, target);
        entryDest.set(name, dest);
        record({ name, stamp, dest, digest }); pending = null; save(false);
        result.imported.push({ name, destination: target, archived: dest !== name });
      } finally { removeStage(stageDir); stage = null; save(false); }
    }
    save(true);
    return result;
  } finally { lock.close(); }
}

function upgradeCache(options) {
  for (let attempt = 0; ; attempt++) {
    try { return importCache(options); }
    catch (e) { if (e.code !== 'ENOENT' || attempt === 2) throw e; }
  }
}

module.exports = { upgradeCache };
