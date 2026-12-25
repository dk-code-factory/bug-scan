'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

/** Keep the first store key as a checkout gains commits or unrelated history.
 * The marker lives in the common Git directory so linked worktrees share it too.
 * Exporters pass remember=false to leave source checkouts untouched.
 */
function repositoryKey(cwd, remember = true) {
  const git = (args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const common = git(['rev-parse', '--git-common-dir']);
  const marker = common && path.resolve(cwd, common, 'bug-scan-store-key');
  const saved = () => {
    if (!marker) return null;
    for (const file of [marker, path.resolve(cwd, common, 'code-scan-store-key')]) {
      try {
        const key = fs.readFileSync(file, 'utf8').trim();
        if (!/^[0-9a-f]{12}$/.test(key)) throw new Error(`invalid repository store key in ${file}`);
        return key;
      } catch (e) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(e.code)) throw e; }
    }
    return null;
  };
  const existing = saved();
  if (existing) return existing;
  const roots = (git(['rev-list', '--max-parents=0', 'HEAD']) || '').split('\n').filter(Boolean).sort();
  // Only pin the CLI's path fallback for a genuinely unborn branch. A failed
  // history lookup on an existing branch must not replace the commit-based key.
  if (!roots.length) {
    // An orphan branch can be unborn in a repository with established stores.
    const ref = marker && git(['symbolic-ref', '-q', 'HEAD']);
    if (!ref || spawnSync('git', ['show-ref', '--quiet'], { cwd }).status !== 1) return null;
  }
  const key = crypto.createHash('sha1').update(roots[0] || path.resolve(cwd)).digest('hex').slice(0, 12);
  if (remember && marker) {
    // A committed orphan can be the first branch visited after upgrading.
    // Keep unrelated branch histories independent when there is no prior pin.
    if (roots.length) {
      // Remote-tracking refs can include unrelated projects fetched for a
      // later merge. Only existing local branches can block this first pin.
      const local = git(['rev-list', '--max-parents=0', '--branches', 'HEAD']);
      if (local === null) return key;
      const localRoots = local.split('\n').filter(Boolean).sort();
      if (localRoots.join('\n') !== roots.join('\n')) {
        const shallow = new Set();
        try {
          for (const line of fs.readFileSync(path.resolve(cwd, common, 'shallow'), 'utf8').split(/\r?\n/)) {
            const sha = line.trim();
            if (sha) shallow.add(sha);
          }
        } catch (e) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(e.code)) throw e; }
        const commitParents = (sha) => {
          const raw = git(['cat-file', 'commit', sha]);
          if (!raw) return [];
          const header = raw.split(/\r?\n\r?\n/, 1)[0];
          return [...header.matchAll(/^parent ([0-9a-f]{40,64})$/gm)].map((m) => m[1]);
        };
        const headRoots = new Set(roots);
        const extra = localRoots.filter((sha) => !headRoots.has(sha));
        const headParents = new Set(roots.flatMap((sha) => shallow.has(sha) ? commitParents(sha) : []));
        // Multiple shallow tips can belong to the same history beyond the
        // shallow boundary; pin only when HEAD is truncated and every differing
        // local root is either HEAD's hidden parent or itself a truncated shallow tip.
        if (!headParents.size || !extra.every((sha) => headParents.has(sha) || (shallow.has(sha) && commitParents(sha).length > 0))) {
          return key;
        }
      }
    }
    // Publish complete contents at once, without overwriting another process's winning key.
    const tmp = `${marker}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, key + '\n', { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(tmp, marker); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    } catch (e) {
      if (!['EACCES', 'EROFS', 'EPERM'].includes(e.code)) throw e;
      return saved() || key;
    } finally { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }); }
    return saved() || key;
  }
  return key;
}

module.exports = { repositoryKey };
