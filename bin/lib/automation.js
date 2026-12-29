'use strict';
const config = require('./user-config');

const settings = {
  'report-infra-issues': { kind: 'bool', fallback: false },
  'publish-findings': { kind: 'bool', fallback: false },
  'advance': { kind: 'enum', values: ['off', 'next', 'end'], aliases: { on: 'end', true: 'end', false: 'off' }, fallback: 'off' },
};

const names = Object.keys(settings);
const flagName = (name) => 'auto-' + name;
const flagNames = names.map(flagName);
const userFile = (env) => config.file('automation.json', env);

function parse(name, value) {
  const spec = settings[name];
  if (!spec) {
    throw Object.assign(Error(`unknown automation setting '${name}'`), { code: 'invalid_configuration' });
  }
  if (value === undefined || value === 'inherit') return undefined;
  if (spec.kind === 'bool') {
    if (value === true) return true;
    if (value === false) return false;
    const norm = String(value).trim().toLowerCase();
    if (norm === 'on' || norm === 'true') return true;
    if (norm === 'off' || norm === 'false') return false;
    throw Object.assign(Error(`${name} must be on, off, or inherit`), { code: 'invalid_configuration' });
  }
  if (typeof value === 'boolean') return value ? 'end' : 'off';
  const norm = String(value).trim().toLowerCase();
  if (Object.hasOwn(spec.aliases, norm)) return spec.aliases[norm];
  if (spec.values.includes(norm)) return norm;
  throw Object.assign(Error(`${name} must be ${spec.values.join(', ')}, on, or inherit`), { code: 'invalid_configuration' });
}

function set(db, name, value, user, env) {
  const parsed = parse(name, value);
  if (user) {
    config.update(userFile(env), (raw) => {
      const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
      if (parsed === undefined) delete data[name];
      else data[name] = parsed;
      return data;
    });
  } else if (parsed === undefined) {
    db().prepare('DELETE FROM config WHERE key=?').run('auto.' + name);
  } else {
    db().prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').run('auto.' + name, JSON.stringify(parsed));
  }
}

function resolve(db, flags = {}, env) {
  const data = config.read(userFile(env));
  const query = db?.().prepare('SELECT value FROM config WHERE key=?');
  return Object.fromEntries(names.map((name) => {
    const raw = query?.get('auto.' + name);
    const repo = raw && parse(name, JSON.parse(raw.value));
    const user = parse(name, data[name]);
    const run = parse(name, flags[flagName(name)]);
    const choices = { run, repo, user, default: settings[name].fallback };
    const source = Object.keys(choices).find((key) => choices[key] !== undefined);
    return [name, {
      value: choices[source],
      source,
      user: user === undefined ? 'inherit' : user,
      repo: repo === undefined ? 'inherit' : repo,
    }];
  }));
}

function args(flags = {}) {
  return names.flatMap((name) => {
    const k = flagName(name);
    return flags[k] === undefined ? [] : ['--' + k, String(flags[k])];
  });
}

function overrides(flags = {}) {
  return Object.fromEntries(names
    .map((name) => flagName(name))
    .filter((k) => flags[k] !== undefined)
    .map((k) => [k, flags[k]]));
}

module.exports = { names, flagName, flagNames, userFile, parse, set, resolve, args, overrides };
