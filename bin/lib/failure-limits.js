'use strict';
const config = require('./user-config');
const DEFAULT_STAGE_FAILURES = 3;
const settings = {
  'max-consecutive-failures': { min:1, max:Number.MAX_SAFE_INTEGER, fallback:2 },
  'max-stage-failures': { min:0, max:9, fallback:DEFAULT_STAGE_FAILURES },
  'daybreak-max-pct': { min:1, max:100, fallback:30 },
};
const names = Object.keys(settings);
const userFile = () => config.file('failure-limits.json');

function parse(name, value) {
  if (value === undefined || value === 'inherit') return undefined;
  if (value === null || value === 'off') return null;
  const {min,max} = settings[name];
  if (!/^\d+$/.test(String(value)) || Number(value) < min || Number(value) > max) {
    throw Object.assign(Error(`${name} must be an integer from ${min} to ${max}, off, or inherit`), {code:'invalid_configuration'});
  }
  return Number(value);
}

function set(db, name, value, user) {
  const parsed = parse(name,value);
  if (user) {
    const file = userFile(), data = config.read(file);
    data[name] = parsed;
    config.write(file,data);
  } else if (parsed === undefined) {
    db().prepare('DELETE FROM config WHERE key=?').run('run.'+name);
  } else {
    db().prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').run('run.'+name,JSON.stringify(parsed));
  }
}

function resolve(db, flags = {}) {
  const data = config.read(userFile());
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

function overrides(flags) {
  return Object.fromEntries(names.filter(name => flags[name] !== undefined).map(name => [name,flags[name]]));
}

module.exports = { names, parse, set, resolve, args, overrides, DEFAULT_STAGE_FAILURES };
