'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cost = require('./cost');

const settings = {
  'max-consecutive-failures': { min:1, max:Number.MAX_SAFE_INTEGER, fallback:2 },
  'max-stage-failures': { min:0, max:9, fallback:3 },
  'daybreak-max-pct': { min:1, max:100, fallback:30 },
};
const names = Object.keys(settings);
const userFile = () => path.join(path.dirname(cost.userFile()), 'failure-limits.json');

function parse(name, value) {
  if (value === undefined || value === 'inherit') return undefined;
  if (value === null || value === 'off') return null;
  const {min,max} = settings[name];
  if (!/^\d+$/.test(String(value)) || Number(value) < min || Number(value) > max) {
    throw Object.assign(Error(`${name} must be an integer from ${min} to ${max}, off, or inherit`), {code:'invalid_configuration'});
  }
  return Number(value);
}

function readUser() {
  try { return JSON.parse(fs.readFileSync(userFile(),'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}

function set(db, name, value, user) {
  const parsed = parse(name,value);
  if (user) {
    const file = userFile(), data = readUser();
    data[name] = parsed;
    fs.mkdirSync(path.dirname(file), { recursive:true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data)+'\n', { mode:0o600 });
    fs.renameSync(tmp,file);
  } else if (parsed === undefined) {
    db().prepare('DELETE FROM config WHERE key=?').run('run.'+name);
  } else {
    db().prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').run('run.'+name,JSON.stringify(parsed));
  }
}

function resolve(db, flags = {}) {
  const data = readUser();
  const query = db?.().prepare('SELECT value FROM config WHERE key=?');
  return Object.fromEntries(names.map(name => {
    const raw = query?.get('run.'+name);
    const repo = raw && parse(name,JSON.parse(raw.value));
    const user = parse(name,data[name]);
    const choices = {run:parse(name,flags[name]),repo,user,default:settings[name].fallback};
    const source = Object.keys(choices).find(key => choices[key] !== undefined);
    return [name,{value:choices[source],source,user:user===undefined?'inherit':user,repo:repo===undefined?'inherit':repo}];
  }));
}

function args(flags) {
  return names.flatMap(name => flags[name] === undefined ? [] : ['--'+name,String(flags[name])]);
}

module.exports = { names, parse, set, resolve, args, userFile };
