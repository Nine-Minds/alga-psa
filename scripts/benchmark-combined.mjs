// Disposable benchmark only. The registry listens on this runner's loopback.
// BuildKit and the consumer Docker daemon have separate content stores.
import { execFileSync, execFile } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { recordDockerRegistryBuild } from './record-docker-registry-build.mjs';
import { verifyPulledDockerImage } from './verify-docker-archive-build.mjs';

const { GITHUB_SHA: revision, GITHUB_RUN_ID: runId, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: summary } = process.env;
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const git = (...args) => execFileSync('git', ['-C', process.env.TRIAL_SOURCE, ...args], { encoding: 'utf8' }).trim();
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_WORKFLOW !== 'CI build experiments' ||
    process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || git('rev-parse', 'HEAD') !== revision) {
  throw new Error('Expected a disposable benchmark checkout');
}
const dir = mkdtempSync(join(temp, 'pull-trial-'));
const namespace = '127.0.0.1:5000/ci';
const reference = namespace + '/server';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
const run = promisify(execFile);
const report = data => {
  const line = JSON.stringify({ revision, runId, attempt, ...data });
  console.log(line);
  appendFileSync(join(temp, 'combined.jsonl'), line + '\n');
};
const elapsed = start => Math.round(performance.now() - start) / 1000;
const size = layers => layers.reduce((sum, layer) => sum + layer.size, 0);
const registry = docker('run', '--rm', '-d', '-p', '127.0.0.1:5000:5000',
  '-e', 'REGISTRY_LOG_FORMATTER=json', '-e', 'REGISTRY_LOG_ACCESSLOG_DISABLED=true', 'registry:2.8.3');

async function publish(tag, ...options) {
  const start = performance.now();
  const meta = join(dir, tag + '.json');
  const dockerfile = 'Dockerfile';
  const image = reference + ':' + tag;
  const service = tag === 'runtime' ? 'runtime-dependencies' : 'server';
  const args = ['buildx', 'build', '--platform', 'linux/amd64', '--file', dockerfile, '--tag', image,
    '--metadata-file', meta, '--label', 'org.opencontainers.image.revision=' + revision,
    '--label', 'com.nineminds.source-tree=' + git('rev-parse', 'HEAD^{tree}'),
    '--provenance=false', '--sbom=false', '--output', 'type=image,push=true,compression=gzip,compression-level=1',
    ...options, '.'];
  await run('docker', args, { maxBuffer: 16 * 1024 * 1024 });
  const metadata = JSON.parse(readFileSync(meta));
  const digest = metadata['containerimage.digest'];
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error('Missing image digest');
  const res = await fetch('http://127.0.0.1:5000/v2/ci/server/manifests/' + digest, {
    redirect: 'error', headers: { Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' },
  });
  if (!res.ok) throw new Error('Registry response ' + res.status);
  const file = join(dir, tag + '.manifest');
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const record = await recordDockerRegistryBuild({ revision, runId, attempt, service, image, dockerfile,
    platform: 'linux/amd64', configImageId: metadata['containerimage.config.digest'], buildReportedDigest: digest,
    metadata, registry: { reference, tag } }, file, join(dir, tag + '.record'));
  const { layers } = JSON.parse(readFileSync(file));
  if (layers.some(l => !Number.isSafeInteger(l.size) || l.size <= 0)) throw new Error('Invalid layer size');
  report({ phase: 'build-' + tag, seconds: elapsed(start), digest, layers: layers.length, compressedBytes: size(layers) });
  return { record, layers, pinned: reference + '@' + digest };
}

async function compile() {
  const start = performance.now();
  await run('scripts/build-production-server.sh', ['community'], {
    env: { ...process.env, HOME: process.env.TRIAL_HOME }, maxBuffer: 32 * 1024 * 1024,
  });
  for (const name of ['next-server', 'next-minimal-server']) {
    if (!JSON.parse(readFileSync('server/.next/' + name + '.js.nft.json')).files?.length) throw new Error('Empty production trace');
  }
  report({ phase: 'compile', seconds: elapsed(start) });
}

async function pull(phase, { pinned, record, layers }) {
  const since = new Date().toISOString();
  const start = performance.now();
  docker('pull', '--quiet', pinned);
  verifyPulledDockerImage(record, JSON.parse(docker('image', 'inspect', pinned)), {
    revision, runId, attempt, service: record.service, registryNamespace: namespace,
  });
  const seconds = elapsed(start);
  // Check actual registry GETs independently of the expected layer overlap.
  const { stdout, stderr } = await run('docker', ['logs', '--since', since, registry], { maxBuffer: 16 * 1024 * 1024 });
  const blobs = new Set();
  for (const line of (stdout + '\n' + stderr).split('\n')) {
    if (!line.startsWith('{')) continue;
    const row = JSON.parse(line);
    if (row['http.request.method'] === 'GET' && row['http.response.status'] === 200) {
      blobs.add(row['http.request.uri']?.split('/blobs/')[1]);
    }
  }
  const fetched = layers.filter(l => blobs.has(l.digest));
  report({ phase, seconds, digest: record.buildReportedDigest, fetchedLayers: fetched.length, compressedBytes: size(fetched) });
  return { seconds, fetched };
}

try {
  const started = performance.now();
  async function prepare() {
    const runtime = await publish('runtime', '--target', 'runtime-dependencies');
    await sleep(Math.max(0, 480_000 - (performance.now() - started)));
    report({ phase: 'release', seconds: elapsed(started) });
    const staged = await pull('prefetch', runtime);
    report({ phase: 'ready-for-candidate', seconds: elapsed(started) });
    return { runtime, staged };
  }
  // BuildKit and Docker share only the disposable runner's CPU, RAM and disk.
  // Production would pull from a separate runner. Measure that contention.
  const outcomes = await Promise.allSettled([prepare(), compile()]);
  for (const result of outcomes) if (result.status === 'rejected') throw result.reason;
  const { runtime, staged } = outcomes[0].value;
  const app = await publish('candidate');
  const shared = new Set(runtime.layers.map(l => l.digest));
  const remaining = app.layers.filter(l => !shared.has(l.digest));
  report({ phase: 'overlap', sharedBytes: size(app.layers) - size(remaining), remainingBytes: size(remaining) });
  if (runtime.layers.length >= app.layers.length ||
      runtime.layers.some((l, i) => l.digest !== app.layers[i].digest || l.size !== app.layers[i].size)) {
    throw new Error('Runtime layers are not a prefix of the candidate');
  }
  const delta = await pull('incremental', app);
  report({ phase: 'verified-from-compile-start', seconds: elapsed(started) });
  // Release just the two loopback references created in this disposable job.
  // Require a complete cold read of the exact same candidate by digest.
  docker('image', 'rm', app.pinned, runtime.pinned);
  const cold = await pull('cold', app);
  if (size(cold.fetched) !== size(app.layers) || size(staged.fetched) !== size(runtime.layers) ||
      delta.fetched.some(l => shared.has(l.digest)) || size(delta.fetched) !== size(remaining)) {
    throw new Error('Registry reads do not confirm a cold control and isolated incremental pull');
  }
  appendFileSync(summary, '### Community image on loopback\n\nCold ' + cold.seconds + 's. Prefetch ' +
    staged.seconds + 's. Incremental ' + delta.seconds + 's. Both candidate pulls verified the same digest.\n' +
    'Excludes external network transfer and competing service pulls.\n');
} finally {
  docker('stop', registry);
}
