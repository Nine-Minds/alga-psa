// File identities are strict. Module and dependency comparisons are diagnostic only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const digest = data => createHash('sha256').update(data).digest('hex');
const inc = (counts, key) => { counts[key] = (counts[key] || 0) + 1; };

export function inspectStock(root, mode) {
  const data = JSON.parse(readFileSync(join(root,'graph-'+mode+'.json')));
  assert(data.chunks.length && Object.keys(data.modules).length);
  const byFile = new Map();
  for (const chunk of data.chunks) {
    for (const name of chunk.files) {
      const key = join('server/chunks', name);
      if (!key.startsWith('server/chunks/')) continue;
      assert(!byFile.has(key));
      const bytes = readFileSync(join(root, mode, 'server/.next',key));
      byFile.set(key,{...chunk,content:digest(bytes)});
    }
  }
  assert(byFile.size>0);
  return {...data,byFile};
}

export function explain(a,b,changed) {
  const stats = {chunks:a.chunks.length, serverChunkFiles:a.byFile.size, modules:Object.keys(a.modules).length,
    edges:0, missing:{}, body:{}, reassigned:{}, dependencies:{}, absentSources:0,
    lostMemberships:{}, movedMemberships:{}, changedPaths:0, unmatchedPaths:0,
    identicalFile:0, identicalModules:0, identicalBytesUnderAnotherName:0,
    sameNameDifferentMembers:0, sameNameDifferentContent:0, sameModulesDifferentId:0};
  const byMembers = new Map(), byContent = new Set(), locations = new Map();
  for (const [name,chunk] of b.byFile) {
    if (!byMembers.has(chunk.signature)) byMembers.set(chunk.signature,new Set());
    byMembers.get(chunk.signature).add(chunk.id);
    byContent.add(chunk.content);
    for (const key of chunk.members) {
      if (!locations.has(key)) locations.set(key,new Set());
      locations.get(key).add(name);
    }
  }
  for (const [key,mod] of Object.entries(a.modules)) {
    stats.edges += mod.degree;
    if (mod.source === null) ++stats.absentSources;
    const other = b.modules[key];
    if (!other) { inc(stats.missing,mod.kind); continue; }
    if (mod.source !== other.source) inc(stats.body,mod.kind);
    if (mod.id !== other.id) inc(stats.reassigned,mod.kind);
    if (mod.edges !== other.edges) inc(stats.dependencies,mod.kind);
  }
  for (const [file,chunk] of a.byFile) {
    const other = b.byFile.get(file);
    if (other && chunk.signature !== other.signature) ++stats.sameNameDifferentMembers;
    if (other && chunk.content !== other.content) ++stats.sameNameDifferentContent;
  }
  for (const path of changed) {
    ++stats.changedPaths;
    const current = a.byFile.get(path);
    if (!current) { ++stats.unmatchedPaths; continue; }
    if (b.byFile.get(path)?.content===current.content) ++stats.identicalFile;
    else if (byContent.has(current.content)) ++stats.identicalBytesUnderAnotherName;
    const matches=byMembers.get(current.signature);
    if (matches) {
      ++stats.identicalModules;
      if (!matches.has(current.id)) ++stats.sameModulesDifferentId;
    }
    for (const key of current.members) {
      const next=locations.get(key);
      if (!next) inc(stats.lostMemberships,a.modules[key].kind);
      else if (!next.has(path)) inc(stats.movedMemberships,a.modules[key].kind);
    }
  }
  return stats;
}
