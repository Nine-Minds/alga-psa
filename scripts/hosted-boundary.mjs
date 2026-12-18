import boundary from './benchmark-boundary.cjs';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { inspectBuild } from './lib/compiler-benchmark.mjs';

const { RUNNER_TEMP: temp, EDITION_NAME: edition, SERVICE: service, GITHUB_RUN_ATTEMPT: attempt,
  GITHUB_SHA: revision, GITHUB_RUN_ID: run } = process.env;
const mode = process.argv[2];
assert.equal(mode, 'candidate');
assert.equal(attempt, '1');
const id = { edition, service, attempt, revision, run };
const read = p => readFileSync(join(temp, p), 'utf8');
const json = p => JSON.parse(read(p));
const stamp = name => Number(read(mode + '-' + name));
const start = stamp('start'), compiled = stamp('compiled'), end = stamp('end');
assert.ok(start < compiled && compiled < end);
function digests(path) {
  const meta = json(path);
  const manifest = meta['containerimage.digest'], config = meta['containerimage.config.digest'];
  for (const hash of [manifest, config]) assert.match(hash, /^sha256:[a-f0-9]{64}$/);
  return { manifest, config };
}
const prefix = digests('server-compiler/metadata.json');
assert.deepEqual(prefix, digests(mode + '-repeat.json'));
const packaged = digests(mode + '-packed.json');
assert.notEqual(prefix.manifest, packaged.manifest);
const dist = 'server/.next';
const { routeCount, routeDigest } = inspectBuild(dist, 'experiment-marker-absent');
const files = readdirSync(dist, {recursive: true}).sort();
function inventory(paths, trace) {
  const digest = createHash('sha256');
  let references = 0;
  assert.ok(paths.length > 0);
  for (const p of paths) {
    const bytes = readFileSync(join(dist,p));
    if (trace) {
      const list = JSON.parse(bytes).files;
      assert.ok(Array.isArray(list) && list.every(s => typeof s === 'string'));
      references += list.length;
    }
    digest.update(JSON.stringify([p, createHash('sha256').update(bytes).digest('hex')]));
  }
  return { count: paths.length, references, digest: digest.digest('hex') };
}
const traces = inventory(files.filter(p => p.endsWith('.nft.json')), true);
const chunks = inventory(files.filter(p => p.startsWith('server/chunks/') && p.endsWith('.js')), false);
assert.ok(traces.count >= routeCount + 2 && routeCount > 0);
const outputs = {routeCount, routeDigest, traces, chunks};
const measurement = {id, mode, start, compiled, end, prefix, packaged, outputs};
console.log(JSON.stringify(measurement));
{
  const warm = json('server-compiler/warm.json');
  const exit = json('server-compiler/exit');
  const started = json('server-compiler/started');
  for (const v of [warm, exit, started]) assert.deepEqual(v.id, id);
  assert.equal(warm.kind, 'local-runtime-dependencies');
  assert.equal(started.start, warm.start);
  assert.equal(started.pid, exit.pid);
  assert.equal(exit.code, 0);
  assert.equal(exit.signal, null);
  for (const key of ['config','manifest']) assert.equal(prefix[key], warm[key]);
  const finished = statSync(join(temp,'server-compiler/exit')).mtimeMs;
  assert.ok(start <= warm.start && warm.start < warm.finished && warm.finished < finished && finished <= compiled);
  const [entries, assets, worker] = ['entries','assets','worker'].map(part => {
    const item = json('measurements/' + part + '.json');
    assert.equal(item.part,part);
    assert.equal(item.edition,edition);
    assert.equal(item.revision,revision);
    return item;
  });
  const { x, y } = entries;
  for (const item of [x,y]) {
    assert.deepEqual(item.live,item.paired);
    assert.ok(item.live.edges > 0 && item.live.entries > 0);
  }
  assert.equal(x.graph,y.graph);
  assert.equal(x.signature,y.signature);
  assert.equal(x.live.content,y.live.content);
  if (x.ordered === y.ordered) assert.deepEqual(x.live,y.live);
  const disk = boundary.measure(dist);
  assert.deepEqual(worker.originalChunks,chunks);
  assert.deepEqual(disk,worker.candidate);
  assert.deepEqual(disk,worker.reference);
  assert.equal(disk.count,traces.count);
  assert.equal(disk.files,traces.references);
  assert.equal(disk.count,assets.count+2);
  assert.ok(assets.count > 0);
  writeFileSync(join(temp,'boundary.json'), JSON.stringify({measurement,warm,finished,entries,assets,worker,disk}), {flag:'wx'});
}
