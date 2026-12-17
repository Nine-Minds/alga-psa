import audit from './benchmark-roots.cjs';
import actionOrder from './benchmark-actions.cjs';
import { inspectStock, explain, allocationReport } from './benchmark-stock.mjs';
// Summarize a local Next build without publishing profiles, sources, or routes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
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
      if (phase !== 'add-entry' && (duration >= 2e6 || /trac(e|ed)|webpack-compil|entrypoint/.test(phase) && duration >= 1e5))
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
    const bytes = readFileSync(join(root,name));
    hash.update(createHash('sha256').update(bytes).digest());
    const trace = JSON.parse(bytes);
    assert(Array.isArray(trace.files) && trace.files.every(file=>typeof file === 'string'));
    references += trace.files.length;
    hash.update(JSON.stringify([name,trace.version,trace.files.sort()]));
  }
  return {count:files.length,references,digest:hash.digest('hex')};
}


function routeFiles(dist) {
  return ['app-paths-manifest','pages-manifest'].map(name => {
    const manifest = JSON.parse(readFileSync(join(dist,'server',name+'.json')));
    return Object.entries(manifest).sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0);
  });
}

export function compareTrees(control,candidate,paths = [new Set(),new Set()]) {
  const routesEqual = JSON.stringify(routeFiles(control)) === JSON.stringify(routeFiles(candidate));
  const names = dist => readdirSync(dist,{recursive:true}).filter(n=>n.endsWith('.nft.json')).sort();
  const left = new Set(names(control)), right = new Set(names(candidate));
  const diff = {routesEqual,missing:0,extra:0,versions:0,changed:0,removedEdges:0,addedEdges:0,
    onlyOrder:0,changedChunks:0,otherChanges:0};
  const read = (dist,file)=>JSON.parse(readFileSync(join(dist,file),'utf8'));
  for (const name of new Set([...left,...right])) {
    if (!left.has(name)) { ++diff.extra; continue; }
    if (!right.has(name)) { ++diff.missing; continue; }
    const a = read(control,name), b = read(candidate,name);
    if (a.version !== b.version) ++diff.versions;
    if (JSON.stringify(a.files) === JSON.stringify(b.files)) continue;
    const counts = new Map();
    for (const file of a.files) add(counts,file,1);
    for (const file of b.files) add(counts,file,-1);
    let changed = false;
    for (const [file,count] of counts) {
      if (!count) continue;
      if (count > 0) diff.removedEdges += count;
      else diff.addedEdges -= count;
      if (/(^|\/)chunks\//.test(file)) diff.changedChunks += Math.abs(count);
      else diff.otherChanges += Math.abs(count);
      const key = relative(control,join(control,dirname(name),file));
      if (/^(server|static)\/chunks\//.test(key)) paths[count>0 ? 0 : 1].add(key);
      changed = true;
    }
    if (changed) ++diff.changed;
    else ++diff.onlyOrder;
  }
  for (const [i, kind] of ['lost','gained'].entries()) {
    const [own, peer] = i ? [candidate,control] : [control,candidate];
    const files = [...paths[i]];
    diff[kind+'StaticChunks'] = files.filter(f=>f.startsWith('static/')).length;
    diff[kind+'ServerChunks'] = files.filter(f=>f.startsWith('server/')).length;
    diff[kind+'InBothBuilds'] = files.filter(f=>existsSync(join(peer,f)) && existsSync(join(own,f))).length;
    diff[kind+'MissingOnDisk'] = files.filter(f=>!existsSync(join(own,f))).length;
  }
  return diff;
}

export function matched(diff) {
  return diff.routesEqual && !diff.missing && !diff.extra && !diff.versions && !diff.onlyOrder && !diff.changed;
}

async function main() {
  const {GITHUB_SHA:revision,RUNNER_TEMP:root,GITHUB_EVENT_NAME:event,EDITION_NAME:edition} = process.env;
  assert(event === 'workflow_dispatch' && /^[0-9a-f]{40}$/.test(revision));
  const [mode,a,b] = process.argv.slice(2);
  const path = name => join(root,'measurements',name+'.json');
  const result = {mode,revision,edition};
  const save = () => writeFileSync(path(mode),JSON.stringify(result));
  if (mode === 'compare') {
    const builds = ['stock','combined'].map(name => JSON.parse(readFileSync(path(name))));
    for (const item of builds) {
      assert.equal(item.revision,revision);
      assert.equal(item.edition,edition);
    }
    const [x,y] = builds;
    const [first,second] = [x,y];
    assert(first.start < first.end && first.end < second.start && second.start < second.end);
    const paths = [new Set(),new Set()];
    result.diff = compareTrees(join(a,'stock/server/.next'),join(a,'combined/server/.next'),paths);
    const left = inspectStock(a,'stock'), right = inspectStock(a,'combined');
    result.stock = explain(left,right,paths[0]);
    result.combined = explain(right,left,paths[1]);
    result.actionOrder = actionOrder.report(process.env.ACTION_ORDER_DIR);
    result.allocation=[allocationReport(left,right),allocationReport(right,left)];
    result.roots=[audit.summarize(left,right),audit.summarize(right,left)];
    result.saved = x.elapsed - y.elapsed;
    result.equivalent = matched(result.diff) && x.traces.digest === y.traces.digest && x.routeDigest === y.routeDigest;
    save();
    console.log(result);
    for(const facts of result.roots) assert(facts.checked>0 && !facts.shapeChanges && !facts.rootChanges);
    assert(result.equivalent,'Trace or route mismatch');
    for (const summary of [result.stock,result.combined]) {
      for (const key of ['missing','body','dependencies','reassigned']) assert.deepEqual(summary[key],{});
      assert.equal(summary.sameNameDifferentMembers,0);
      assert.equal(summary.sameNameDifferentContent,0);
    }
    for (const stats of result.allocation) {
      assert(stats.observed>0,'Missing allocator data');
      assert(stats.sameInventory && !stats.missingChunkPaths,'Changed chunk inventory');
    }
    assert.equal(x.id,y.id);
    assert.equal(x.id,process.env.FIXED_ID);
    return;
  }
  assert(['stock','combined'].includes(mode));
  const dist = 'server/.next';
  const {routeCount,routeDigest} = inspectBuild(dist,'benchmark-profile-absent');
  const id = readFileSync(join(dist,'BUILD_ID'),'utf8').trim();
  assert.equal(id,process.env.FIXED_ID);
  const collector = JSON.parse(readFileSync(process.env.TRACE_TIMES,'utf8'));
  assert.deepEqual(Object.keys(collector),['setup','nft','merge','ancestors','servers','routes','manifests','includeExclude']);
  assert(Object.values(collector).every(n=>Number.isFinite(n) && n>=0));
  Object.assign(result,{id,collector});
  const timing = await spans(join(dist,'trace'));
  Object.assign(result,{start:Number(a),end:Number(b),elapsed:Number(b)-Number(a),routeCount,routeDigest,traces:traces(dist),timing,workers:[]});
  save();
  const runtime=JSON.parse(readFileSync(process.env.TRACE_RUNTIME,'utf8'));
  assert(runtime.revision===revision && runtime.edition===edition && runtime.mode===mode);
  assert(runtime.run===process.env.GITHUB_RUN_ID && runtime.attempt===Number(process.env.GITHUB_RUN_ATTEMPT));
  assert(result.start<=runtime.cold.begin && runtime.cold.begin<runtime.cold.end);
  assert(runtime.cold.end<result.end && result.end<=runtime.repeat.begin && runtime.repeat.begin<runtime.repeat.end);
  for(const field of ['manifest','config']) {
    assert(/^sha256:[0-9a-f]{64}$/.test(runtime.cold[field]));
    assert.equal(runtime.cold[field],runtime.repeat[field]);
  }
  result.runtime=runtime;
  result.fs=JSON.parse(readFileSync(process.env.TRACE_COUNTS,'utf8'));
  save();
  console.log(mode,result.elapsed,routeCount,result.traces,result.workers.map(w=>w.name));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
