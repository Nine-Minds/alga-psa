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

// Explain changes without rewriting any filename or substituting any module.
export function allocationReport(a,b) {
  const index=new Map();
  for (const chunk of b.chunks) {
    const group=index.get(chunk.signature)??[];
    group.push(chunk);
    index.set(chunk.signature,group);
  }
  const counts={observed:0,collisions:0,noMatchingMembers:0,ambiguous:0,missingAllocation:0,
    changedId:0,changedInput:0,changedRootSet:0,changedRootOrder:0,changedFirstHash:0,
    collisionDrift:0,missingChunkPaths:0};
  for (const file of a.byFile.keys()) if (!b.byFile.has(file)) ++counts.missingChunkPaths;
  for (const x of a.chunks) {
    if (!x.allocation) continue;
    ++counts.observed;
    if (x.allocation.attempts>1) ++counts.collisions;
    const matches=index.get(x.signature)??[];
    if (!matches.length) { ++counts.noMatchingMembers;continue; }
    if (matches.length>1) { ++counts.ambiguous;continue; }
    const y=matches[0];
    if (!y.allocation) { ++counts.missingAllocation;continue; }
    const u=x.allocation,v=y.allocation;
    if (x.id!==y.id) ++counts.changedId;
    if (u.input!==v.input) ++counts.changedInput;
    if (u.rootSet!==v.rootSet) ++counts.changedRootSet;
    else if (u.roots!==v.roots) ++counts.changedRootOrder;
    if (u.first!==v.first) ++counts.changedFirstHash;
    if (x.id!==y.id && u.input===v.input && u.first===v.first && (u.attempts>1||v.attempts>1))
      ++counts.collisionDrift;
  }
  // Retain multiplicity for chunks with indistinguishable membership.
  const keys=data=>data.chunks.map(c=>JSON.stringify([c.id,c.signature,c.files,c.allocation?.input??null])).sort();
  counts.sameInventory=JSON.stringify(keys(a))===JSON.stringify(keys(b));
  return counts;
}
