// Summarize a local Next build without publishing profiles, sources, or routes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { inspectBuild } from './lib/compiler-benchmark.mjs';

const seconds = us => Math.round(us / 1000) / 1000;
const add = (map, key, value) => map.set(key, (map.get(key) ?? 0) + value);
const ranked = (map, limit = 24) => [...map].sort((a,b) => b[1] - a[1]).slice(0, limit)
  .map(([key, value]) => [key, seconds(value)]);
const sanitize = value => /^[a-zA-Z_.$0-9 ()-]{1,75}$/.test(value) ? value : '(other)';

export function profile({nodes, samples, timeDeltas, startTime, endTime}) {
  assert(samples.length > 0 && samples.length === timeDeltas.length);
  const frames = new Map();
  const parent = new Map();
  for (const {id, callFrame: {functionName, url, lineNumber}, children = []} of nodes) {
    const source = url.startsWith('node:') ? url.slice(5).split('/').pop()
      : url.includes('/next/dist/compiled/') ? 'compiled.' + url.split('/next/dist/compiled/')[1].split('/')[0]
      : url.includes('/node_modules/') ? url.split('/').pop() : '(local)';
    const fn = sanitize(functionName || '(anonymous)');
    frames.set(id, sanitize(source) + ':' + (lineNumber + 1) + ' ' + fn);
    for (const child of children) parent.set(child, id);
  }
  const totals = new Map(), self = new Map(), inclusive = new Map();
  for (let i=0; i<samples.length; ++i) {
    assert(frames.has(samples[i]));
    add(totals, samples[i], timeDeltas[i]);
  }
  for (const [id, value] of totals) {
    add(self, frames.get(id), value);
    const stack = new Set();
    for (let k = id; k != null; k = parent.get(k)) stack.add(frames.get(k));
    for (const key of stack) add(inclusive, key, value);
  }
  return { duration: seconds(endTime-startTime), self: ranked(self), inclusive: ranked(inclusive, 40) };
}

export async function spans(path) {
  const totals = new Map(), maxima = new Map(), counts = new Map(), selected = [];
  let earliest = Infinity;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    for (const {name,duration,timestamp} of JSON.parse(line)) {
      if (!Number.isFinite(duration) || !Number.isFinite(timestamp)) continue;
      earliest = Math.min(earliest,timestamp);
      const phase = sanitize(name);
      add(totals,phase,duration);
      add(counts,phase,1);
      maxima.set(phase,Math.max(maxima.get(phase) || 0,duration));
      if (duration >= 2e6 || /trac(e|ed)|webpack-compil|entrypoint/.test(phase) && duration >= 1e5)
        selected.push([phase,timestamp,duration]);
    }
  }
  assert(Number.isFinite(earliest));
  // Nested spans overlap. Never add their durations to estimate elapsed time.
  return { longest: ranked(maxima,50), total: ranked(totals,40).map(row=>[...row,counts.get(row[0])]),
    timeline: selected.sort((a,b)=>b[2]-a[2]).slice(0,100).sort((a,b)=>a[1]-b[1])
      .map(([name,t,d])=>[name,seconds(t-earliest),seconds(d)]) };
}

export function traces(root) {
  const files = readdirSync(root,{recursive:true}).filter(name=>name.endsWith('.nft.json')).sort();
  assert(files.includes('next-server.js.nft.json') && files.includes('next-minimal-server.js.nft.json'));
  const hash = createHash('sha256');
  let references = 0;
  for (const name of files) {
    const trace = JSON.parse(readFileSync(join(root,name)));
    assert(Array.isArray(trace.files) && trace.files.every(file=>typeof file === 'string'));
    references += trace.files.length;
    hash.update(JSON.stringify([name,trace.version,trace.files.sort()]));
  }
  return {count:files.length,references,digest:hash.digest('hex')};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {GITHUB_SHA:revision,RUNNER_TEMP:root,GITHUB_EVENT_NAME:event} = process.env;
  assert(event === 'workflow_dispatch' && /^[0-9a-f]{40}$/.test(revision));
  const dist = 'server/.next';
  const {routeCount,routeDigest} = inspectBuild(dist,'benchmark-profile-absent');
  const timing = await spans(join(dist,'trace'));
  const result = {revision,routeCount,routeDigest,traces:traces(dist),timing,workers:[]};
  const output = join(root,'profile-summary.json');
  writeFileSync(output,JSON.stringify(result));
  for (const name of readdirSync(join(root,'cpu'))) {
    const m = /^(build-webpack-server|build-webpack-edge-server|build-webpack-client|build-static-worker|build-trace-worker|cpu-profile)-.*\.cpuprofile$/.exec(name);
    if (!m) continue;
    const stats = profile(JSON.parse(readFileSync(join(root,'cpu',name))));
    result.workers.push({name:m[1],...stats});
    writeFileSync(output,JSON.stringify(result));
  }
  console.log('Validated',routeCount,'routes,',result.traces.count,'trace inventories and',result.workers.length,'CPU summaries');
}
