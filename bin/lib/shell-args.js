'use strict';

/**
 * Split a CLI argument string into an argv array, honoring POSIX-style single quotes,
 * double quotes (with \", \\, \$, \`, and \<newline> escapes), and unquoted backslash escapes.
 * Empty quoted strings ("" / '') are preserved as empty-string tokens.
 * Throws an Error on unterminated quotes or a trailing unescaped backslash.
 */
function splitShellArgs(input) {
  const s = String(input ?? '');
  const args = [];
  let cur = '';
  let hasToken = false;
  let quote = null; // null | "'" | '"'
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue; }
      if (ch === '\\' && i + 1 < s.length) {
        const next = s[i + 1];
        if (next === '\n') { i++; continue; }
        if (next === '"' || next === '\\' || next === '$' || next === '`') { cur += next; i++; continue; }
      }
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) { args.push(cur); cur = ''; hasToken = false; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= s.length) throw new Error('unterminated escape in runner arguments');
      const next = s[++i];
      if (next === '\n') continue;
      cur += next;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (quote) throw new Error(`unterminated ${quote === "'" ? 'single' : 'double'} quote in runner arguments`);
  if (hasToken) args.push(cur);
  return args;
}

module.exports = { splitShellArgs };
