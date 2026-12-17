// Verify each exact on-disk trace against its independently computed contents.
// Keep paths, individual hashes and both dependency trees on the runner.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { inspectBuild } from './lib/compiler-benchmark.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');

export function reconcile(dist, rows) {
  const traces = new Map();
  const phases = {};
  for (const row of rows) {
    const { part, edges, name, digest } = row;
    assert(['graph','asset','membership','route','server'].includes(part));
    const phase = phases[part] ??= { count:0, edges:0, referenceMs:0, candidateMs:0 };
    ++phase.count;
    if (part === 'membership') {
      assert(row.chunks > 0 && Number.isSafeInteger(row.membership));
      phase.probes = row.membership;
      phase.chunks = row.chunks;
      continue;
    }
    assert(Number.isSafeInteger(edges) && edges >= 0);
    phase.edges += edges;
    if (part !== 'server') {
      assert(Number.isFinite(row.referenceMs) && Number.isFinite(row.candidateMs));
      phase.referenceMs += row.referenceMs;
      phase.candidateMs += row.candidateMs;
    }
    if (part === 'graph') {
      assert(row.entries > 0);
      phase.entries = (phase.entries || 0) + row.entries;
    }
    if (part === 'server' || part === 'route') {
      assert(!traces.has(name), 'Duplicate evidence');
      traces.set(name,{digest,edges,part});
    }
  }
  assert(phases.graph.edges > 0 && phases.asset.count > 0 && phases.route.count > 0);
  assert.equal(phases.membership.count,1);
  assert.equal(phases.server.count,2);
  const files = readdirSync(dist,{recursive:true}).filter(n=>n.endsWith('.nft.json')).sort();
  assert.equal(files.length,traces.size);
  const combined = createHash('sha256');
  for (const f of files) {
    const record = traces.get(hash(f));
    assert(record, 'Unobserved trace');
    const data = readFileSync(join(dist,f));
    assert.equal(hash(data),record.digest,'Trace bytes changed');
    assert.equal(JSON.parse(data).files.length,record.edges);
    const top = ['next-server.js.nft.json','next-minimal-server.js.nft.json'].includes(f);
    assert.equal(record.part, top ? 'server' : 'route');
    combined.update(JSON.stringify([f,record.digest]));
    traces.delete(hash(f));
  }
  assert.equal(traces.size,0);
  return {phases, count:files.length, digest:combined.digest('hex')};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_SHA:revision, EDITION_NAME:edition, RUNNER_TEMP:root, TRACE_AUDIT_LOG:log } = process.env;
  const dist = 'server/.next';
  const rows = readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s));
  const {routeCount,routeDigest} = inspectBuild(dist,'benchmark-profile-absent');
  const audit = reconcile(dist,rows);
  assert(audit.phases.route.count >= routeCount);
  assert(audit.phases.asset.count >= routeCount);
  const result = {revision,edition,routeCount,routeDigest,...audit};
  writeFileSync(join(root,'measurements','audit.json'),JSON.stringify(result));
  console.log(result);
}
