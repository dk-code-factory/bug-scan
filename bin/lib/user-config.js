'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function file(name, env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'bug-scan', name);
}
function read(file) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive:true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2,8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data)+'\n', { mode:0o600 });
  fs.renameSync(tmp,file);
}
function update(file, mutator) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + 5000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lock);
        if (Date.now() - st.mtimeMs > 30000) { fs.unlinkSync(lock); continue; }
      } catch { continue; }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for lock ${lock}`);
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, 15);
    }
  }
  try {
    const current = read(file);
    const next = mutator(current);
    write(file, next === undefined ? current : next);
    return next === undefined ? current : next;
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lock); } catch {}
  }
}
module.exports = { file, read, write, update };
