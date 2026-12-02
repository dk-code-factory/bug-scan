#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { validateSiteData } = require('./lib/site-data');
const root = path.resolve(__dirname, '..');
const docs = path.join(root, 'docs');
const files = ['.nojekyll', 'index.html', 'compare.html', 'provider.html', 'model.html', 'effort.html', 'method.html', 'style.css', 'app.js', 'data.json'];

validateSiteData(JSON.parse(fs.readFileSync(path.join(docs, 'data.json'), 'utf8')));
assert.deepEqual(fs.readdirSync(docs).sort(), [...files].sort(), 'Unexpected file in published site');
for (const name of files.filter((f) => /\.(html|js|css)$/.test(f))) {
  const content = fs.readFileSync(path.join(docs, name), 'utf8');
  // The product's installation/source links are intentional; corpus source links are not.
  for (const match of content.matchAll(/https?:\/\/github\.com\/[^\s"'<>`)}]+/g)) {
    assert.match(match[0], /^https:\/\/github\.com\/dk-code-factory\/bug-scan(?:#readme)?$/, `Corpus link in ${name}`);
  }
}
if (process.argv[2] === '--stage') {
  assert.ok(process.argv[3], '--stage needs a destination');
  const dest = path.resolve(process.argv[3]);
  assert.ok(!fs.existsSync(dest), 'Stage destination must not exist');
  fs.mkdirSync(dest, { recursive: true });
  for (const name of files) fs.copyFileSync(path.join(docs, name), path.join(dest, name));
}
console.log(`Verified anonymous data and ${files.length} public site files.`);
