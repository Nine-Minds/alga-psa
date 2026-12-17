import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const servers = ['server', 'server-ee'];

// Only a scheduling hint. The aggregate still requires the entire build
// matrix to succeed, including post steps and the other edition.
export function buildPhase(jobs, transport, now = Date.now()) {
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
  const pending = [...builders].filter(([, job]) => job.conclusion !== 'success');
  if (!pending.length) return 'complete';
  if (transport !== 'registry') return 'building';

  // Pull shared layers while the slower edition finishes compiling. At least
  // one server must be exporting and both must be well into their builds.
  // Twelve minutes of compilation kept the record within 441s on 27
  // replays. A freshly scheduled builder could outlast the 15-minute wait.
  let exporting = servers.some(service => builders.get(service).conclusion === 'success');
  for (const [service, job] of pending) {
    if (!servers.includes(service)) return 'building';
    const step = job.steps?.find(s => s.name === 'Build and export ' + service);
    if (step?.status === 'in_progress' || step?.conclusion === 'success') {
      exporting = true;
      continue;
    }
    const compile = job.steps?.find(s => s.name === 'Build the production application on the runner');
    const elapsed = now - Date.parse(compile?.started_at);
    if (compile?.status !== 'in_progress' || !(elapsed >= 12 * 60_000)) return 'building';
  }
  return exporting ? 'packaging' : 'building';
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

// Keep retries at the transport boundary. execFileSync errors for a nonzero
// exit have status and stderr but need not have a command or path property.
// The Actions list can expose a record seconds before its ZIP is readable.
export async function transfer(command, args, run = execFileSync, wait = sleep) {
  const archive = command === 'gh' && /\/artifacts\/\d+\/zip$/.test(args.at(-1));
  const metadata = command === 'gh' && /\/runs\/\d+\/(?:attempts\/\d+\/jobs|artifacts)\?/.test(args.at(-1));
  const delays = [2000, 6000, 12000];
  for (let attempt = 0; ; attempt++) {
    try {
      return run(command, args, {
        timeout: command === 'gh' ? 30000 : 0,
        maxBuffer: 16 * 1024 * 1024,
        stdio: 'pipe',
      });
    } catch (error) {
      const message = String(error.stderr ?? '');
      const transient = /context deadline exceeded|timed out|timeout|connection reset|unexpected EOF|HTTP (?:429|50[0234])\b/i.test(message)
        // gh can exit 1 on a truncated Actions list before returning any
        // metadata. Never treat errors parsing the actual build record as transient.
        || (metadata && message.trim() === 'unexpected end of JSON input')
        || (archive && /HTTP 404\b/.test(message));
      if (attempt === delays.length || error.signal || error.status !== 1 || !transient) throw error;
      console.warn(`Retrying ${command} transfer in ${delays[attempt]}ms after a temporary failure`);
      await wait(delays[attempt]);
    }
  }
}

function api(path, ...options) {
  return transfer('gh', ['api', ...options, 'repos/' + process.env.GITHUB_REPOSITORY + '/actions/' + path]);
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
  while (Date.now() < deadline) {
    if (!service) {
      const pages = JSON.parse(await api(run + '/attempts/' + env.GITHUB_RUN_ATTEMPT + '/jobs?per_page=100', '--paginate', '--slurp'));
      const phase = buildPhase(pages.flatMap(page => page.jobs), env.IMAGE_TRANSPORT);
      console.log('Candidate images: ' + phase);
      if (phase !== 'building') return;
    } else {
      const name = 'fresh-install-build-record-' + service;
      const { artifacts } = JSON.parse(await api(run + '/artifacts?name=' + name));
      if (artifacts.length > 1) throw new Error('Ambiguous build record ' + name);
      if (artifacts.length === 1) {
        const artifact = artifacts[0];
        if (artifact.name !== name || artifact.expired || !Number.isSafeInteger(artifact.id)) throw new Error('Invalid artifact ' + name);
        const record = verifyRecord(await api('artifacts/' + artifact.id + '/zip'), artifact.digest, service, env);
        writeFileSync(join(env.BUILD_RECORD_DIRECTORY, service + '-build.json'), JSON.stringify(record), { flag: 'wx' });
        console.log('Received ' + name + ' after ' + Math.round((Date.now() - start) / 1000) + 's');
        return;
      }
    }
    // Check less often during the long compilation and any extended
    // registry stall. Keep the usual packaging window responsive.
    const elapsed = Date.now() - start;
    const slow = service ? elapsed > 8 * 60000 : elapsed < 10 * 60000;
    await sleep(slow ? 60000 : 20000);
  }
  throw new Error('Timed out waiting for ' + (service || 'candidate image builders'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , operation, image] = process.argv;
  if (operation === '--pull') {
    if (!/^ghcr\.io\/[^@]+@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Expected a pinned candidate image');
    await transfer('docker', ['pull', '--quiet', image]);
  } else {
    await waitForImages(operation);
  }
}
