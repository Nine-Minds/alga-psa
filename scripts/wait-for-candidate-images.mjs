import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const servers = ['server', 'server-ee'];

// Only a scheduling hint. The aggregate still requires the entire build
// matrix to succeed, including post steps and the other edition.
export function buildPhase(jobs, transport) {
  const builders = new Map();
  for (const job of jobs) {
    const service = job.name.match(/(?:^| \/ )Candidate image \(([^)]+)\)$/)?.[1];
    if (!service) continue;
    if (builders.has(service)) throw new Error('Duplicate builder for ' + service);
    if (job.conclusion && job.conclusion !== 'success') throw new Error(service + ' build ' + job.conclusion);
    builders.set(service, job);
  }
  if (!servers.every(service => builders.has(service))) return 'building';
  // A matrix can be queued in waves. Never release a partial service set.
  for (const service of ['algasim', 'setup', 'email-service', 'workflow-worker', 'temporal-worker', 'hocuspocus', 'redis', 'pgbouncer']) {
    if (!builders.has(service)) return 'building';
  }
  let packaging = false;
  for (const [service, job] of builders) {
    if (job.conclusion === 'success') continue;
    if (transport !== 'registry' || !servers.includes(service)) return 'building';
    const step = job.steps?.find(s => s.name === 'Build and export ' + service);
    if (!step || (step.status !== 'in_progress' && step.conclusion !== 'success')) return 'building';
    packaging = true;
  }
  return packaging ? 'packaging' : 'complete';
}

export function verifyRecord(bytes, digest, service, env) {
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error('Candidate record archive digest mismatch');
  }
  const file = service + '-build.json';
  const archive = join(mkdtempSync(join(env.RUNNER_TEMP, 'image-record-')), 'record.zip');
  writeFileSync(archive, bytes);
  // Read exactly the named entry. Never unpack paths from the archive.
  const record = JSON.parse(execFileSync('unzip', ['-p', archive, file], { maxBuffer: 1024 * 1024 }));
  if (record.kind !== 'docker-registry-build' || record.service !== service ||
      record.revision !== env.GITHUB_SHA || record.build?.runId !== env.GITHUB_RUN_ID ||
      record.build.attempt !== Number(env.GITHUB_RUN_ATTEMPT)) throw new Error('Wrong candidate for ' + file);
  return record;
}

function api(path, ...options) {
  return execFileSync('gh', ['api', ...options, 'repos/' + process.env.GITHUB_REPOSITORY + '/actions/' + path],
    { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
}

async function waitForImages(service) {
  const env = process.env;
  const run = 'runs/' + env.GITHUB_RUN_ID;
  if (service && !servers.includes(service)) throw new Error('Unexpected server ' + service);
  // One poller for the matrix. A shard only polls if its server record
  // was still absent at checkout, while the other pulls are running.
  const start = Date.now();
  const deadline = start + (service ? 15 : 65) * 60000;
  // Service pulls take several minutes. Avoid eleven immediate lookups
  // for an artifact the initial download has just found to be absent.
  if (service) await sleep(60000);
  let errors = 0;
  while (Date.now() < deadline) {
    try {
      if (!service) {
        const pages = JSON.parse(api(run + '/attempts/' + env.GITHUB_RUN_ATTEMPT + '/jobs?per_page=100', '--paginate', '--slurp'));
        const phase = buildPhase(pages.flatMap(page => page.jobs), env.IMAGE_TRANSPORT);
        console.log('Candidate images: ' + phase);
        if (phase !== 'building') return;
      } else {
        const name = 'fresh-install-build-record-' + service;
        const { artifacts } = JSON.parse(api(run + '/artifacts?name=' + name));
        if (artifacts.length > 1) throw new Error('Ambiguous build record ' + name);
        if (artifacts.length === 1) {
          const artifact = artifacts[0];
          if (artifact.name !== name || artifact.expired || !Number.isSafeInteger(artifact.id)) throw new Error('Invalid artifact ' + name);
          const record = verifyRecord(api('artifacts/' + artifact.id + '/zip'), artifact.digest, service, env);
          writeFileSync(join(env.BUILD_RECORD_DIRECTORY, service + '-build.json'), JSON.stringify(record), { flag: 'wx' });
          console.log('Received ' + name + ' after ' + Math.round((Date.now() - start) / 1000) + 's');
          return;
        }
      }
      errors = 0;
    } catch (error) {
      if (error.path !== 'gh' && !error.cmd?.startsWith('gh api ')) throw error;
      if (++errors >= 3) throw error;
    }
    // Check less often during the long compilation and any extended
    // registry stall. Keep the usual packaging window responsive.
    const elapsed = Date.now() - start;
    const slow = service ? elapsed > 4 * 60000 : elapsed < 10 * 60000;
    await sleep(slow ? 60000 : 20000);
  }
  throw new Error('Timed out waiting for ' + (service || 'candidate image builders'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await waitForImages(process.argv[2]);
