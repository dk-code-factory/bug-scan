'use strict';

const duplicates = require('./discovery-duplicates');
const {challenge, assess, validateWording, rank} = require('./triage-checklist');

const instructions = [
  'Include severity_justification for every bug, explaining the trigger, impact and limits.',
  'Use neutral titles and describe only supported impact. Submit initially without reassessment.',
  'On reassessment_required, revisit each listed candidate and resubmit only unresolved files.',
  'Keep each file’s complete array in order with the original title, detail and line.',
  'Answer duplicate_checks when present, even for Low severity.',
  'Use revised_title and revised_detail for changes. A checklist request does not consume an attempt.',
].join(' ');

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS discovery_checks(
    chunk_id INTEGER NOT NULL, item TEXT NOT NULL, owner TEXT NOT NULL, candidates TEXT NOT NULL,
    PRIMARY KEY(chunk_id,item))`);
}

function claimKey(chunk) {
  return chunk.claimed_at ? `${chunk.owner ?? ''}\0${chunk.claimed_at}` : (chunk.owner ?? '');
}

function matchSnapshot(list) {
  return (list || []).map(({ ref, title, detail, evidence }) => ({
    ref,
    title: title ?? null,
    detail: detail ?? null,
    evidence: evidence ?? null,
  }));
}

// File receipts are atomic. Bind each checklist to the original candidate so edits
// cannot move a severity decision onto a different finding in the same file.
function review(db, chunk, key, rows, raw, enabled, fail) {
  const ownerKey = claimKey(chunk);
  const saved=db.prepare('SELECT candidates FROM discovery_checks WHERE chunk_id=? AND item=? AND owner=?')
    .get(chunk.id,key,ownerKey);
  if (!enabled && !saved) return; // Legacy imports without a reviewer session.
  const originals=saved ? JSON.parse(saved.candidates) : rows.map(({line,title,detail,severity})=>
    ({line,title,detail,severity,requested:severity}));
  if (rows.length!==originals.length) fail('resubmit every finding in the original order');
  const checks=[];
  let request=false;
  for (const [i,row] of rows.entries()) {
    const original=originals[i];
    if (original.title!==row.title || original.detail!==row.detail || original.line!==row.line)
      fail('finding '+i+': preserve the original title, detail and line. Use revised_title and revised_detail for changes');
    if (rank(row.severity)>rank(original.requested)) {
      original.requested=row.severity;
      request=true;
    }
    if (original.requested!=='low') {
      const {severity,checklist}=challenge(key,original.requested);
      checks.push({index:i,title:row.title,severity,checklist});
      if (!saved || raw[i].reassessment===undefined) request=true;
    }
  }
  const matches=duplicates.comparisons(db,rows,originals);
  const byIndex=new Map(matches.map(item=>[item.index,item]));
  for (const [i,original] of originals.entries()) {
    const currentMatches=matchSnapshot(byIndex.get(i)?.matches);
    const refs=currentMatches.map(m=>m.ref);
    const prevMatches=original.matches!==undefined ? original.matches : (original.refs || []).map(ref=>({ref}));
    if (JSON.stringify(prevMatches)!==JSON.stringify(currentMatches)) request=true;
    original.refs=refs;
    original.matches=currentMatches;
  }
  if (request) {
    db.prepare('INSERT OR REPLACE INTO discovery_checks VALUES(?,?,?,?)')
      .run(chunk.id,key,ownerKey,JSON.stringify(originals));
    return {status:'reassessment_required',taskId:key,checklist:checks,duplicate_checks:matches,
      instructions:[instructions,'Each index is zero-based.',checks.length?challenge(key,'medium').instructions:'',
        matches.length?duplicates.instructions:''].join(' ')};
  }
  for (const [i,row] of rows.entries()) {
    const original=originals[i], answer=raw[i];
    const reject=message=>fail('finding '+i+': '+message);
    if (typeof answer.severity_justification!=='string' || !answer.severity_justification.trim())
      reject('severity_justification is required');
    if (original.requested==='low' && answer.reassessment!==undefined) reject('unexpected reassessment');
    const {error,ceiling}=assess(original.requested,answer.reassessment ?? []);
    if (error) reject(error);
    if (rank(row.severity)>rank(ceiling))
      reject('reassessment supports at most '+ceiling+' severity');
    validateWording(original,answer,(_,message)=>reject(message));
    row.discovery={original_severity:original.severity,original_title:original.title,original_detail:original.detail,
      severity:row.severity,severity_justification:answer.severity_justification,reassessment:answer.reassessment};
    const decision=duplicates.validate(byIndex.get(i),answer.duplicate_check,reject);
    if (decision) row.discovery.duplicate_check=decision;
    if (answer.revised_title) {
      row.title=answer.revised_title;
      row.detail=answer.revised_detail;
    }
  }
  if (saved) db.prepare('DELETE FROM discovery_checks WHERE chunk_id=? AND item=?').run(chunk.id,key);
}

module.exports={migrate,review,instructions};
