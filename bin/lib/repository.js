'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

/** Preserve the existing root-commit store key when a shallow checkout gains history.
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
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return null;
  };
  const existing = saved();
  if (existing) return existing;
  const roots = (git(['rev-list', '--max-parents=0', 'HEAD']) || '').split('\n').filter(Boolean).sort();
  if (!roots.length) return null;
  const key = crypto.createHash('sha1').update(roots[0]).digest('hex').slice(0, 12);
  if (remember && marker && git(['rev-parse', '--is-shallow-repository']) === 'true') {
    // Publish complete contents at once, without overwriting another process's winning key.
    const tmp = `${marker}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, key + '\n', { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(tmp, marker); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    } finally { fs.rmSync(tmp, { force: true }); }
    return saved();
  }
  return key;
}

module.exports = { repositoryKey };
