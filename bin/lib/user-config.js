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
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data)+'\n', { mode:0o600 });
  fs.renameSync(tmp,file);
}
module.exports = { file, read, write };
