import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const servers = ['server', 'server-ee'];

// Only a scheduling hint. The aggregate still requires the entire build
// matrix to succeed, including post steps and the other edition.
function inspectBuilders(jobs) {
  const builders = new Map();
  for (const job of jobs) {
    const service = job.name.match(/(?:^| \/ )Candidate image \(([^)]+)\)$/)?.[1];
    if (!service) continue;
    if (builders.has(service)) throw new Error('Duplicate builder for ' + service);
    if (job.conclusion && job.conclusion !== 'success') throw new Error(service + ' build ' + job.conclusion);
    builders.set(service, job);
  }
  return builders;
}

const startStep = 'Build the production application on the runner';
const joinStep = 'Await production compiler exit';
const uploadStep = 'Record local runtime dependency export';

function readyServices(builders) {
  return servers.every(service => builders.has(service)) &&
    ['algasim', 'setup', 'email-service', 'email-service-ee', 'workflow-worker', 'temporal-worker', 'hocuspocus', 'redis', 'pgbouncer']
      .every(service => builders.get(service)?.conclusion === 'success') &&
    [...builders].every(([service, job]) => servers.includes(service) || job.conclusion === 'success');
}

function phase(builders, transport, now) {
  if (!readyServices(builders)) return 'building';
  const pending = [...builders].filter(([, job]) => job.conclusion !== 'success');
  if (!pending.length) return 'complete';
  if (transport !== 'registry') return 'building';

  // Without early receipts, pull shared layers while one edition compiles. At least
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
    const compile = job.steps?.find(s => s.name === startStep);
    const joining = job.steps?.some(s => s.name === joinStep && s.status === 'in_progress');
    const elapsed = now - Date.parse(compile?.started_at);
    if (!(compile?.status === 'in_progress' || joining) || !(elapsed >= 12 * 60_000)) return 'building';
  }
  return exporting ? 'packaging' : 'building';
}

export function buildPhase(jobs, transport, now = Date.now()) {
  return phase(inspectBuilders(jobs), transport, now);
}

// A PR's workflow head identifies the source branch. The compiler builds
// the merge revision. Verify both, and only read this attempt's uploads.
async function verifyWarmup(service, job, env, now, request) {
  const name = 'runtime-dependencies-' + service + '-1';
  const listing = JSON.parse(await request('runs/' + env.GITHUB_RUN_ID + '/artifacts?name=' + name));
  if (listing.total_count !== 1 || listing.artifacts.length !== 1) return false;
  const [artifact] = listing.artifacts;
  const uploaded = Date.parse(artifact.created_at);
  const step = job.steps.find(s => s.name === uploadStep);
  if (artifact.name !== name || artifact.expired !== false || !Number.isSafeInteger(artifact.id) ||
      artifact.workflow_run?.id !== job.run_id || artifact.workflow_run.head_sha !== job.head_sha ||
      !(artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 32768) ||
      !(uploaded >= Date.parse(step.started_at) - 5000 && uploaded <= Date.parse(step.completed_at) + 5000)) return false;
  const bytes = await request('artifacts/' + artifact.id + '/zip');
  if (bytes.length !== artifact.size_in_bytes ||
      'sha256:' + createHash('sha256').update(bytes).digest('hex') !== artifact.digest) return false;
  const dir = mkdtempSync(join(env.RUNNER_TEMP, 'runtime-receipt-'));
  try {
    const archive = join(dir, 'warm.zip');
    writeFileSync(archive, bytes);
    const read = args => execFileSync('unzip', args, { maxBuffer: 8192, encoding: 'utf8', timeout: 2000 });
    if (read(['-Z1', archive]) !== 'warm.json\n') return false;
    const { kind, id, start, finished, config, manifest } = JSON.parse(read(['-p', archive, 'warm.json']));
    const compile = job.steps.find(s => s.name === startStep);
    return kind === 'local-runtime-dependencies' && id.run === env.GITHUB_RUN_ID && id.attempt === '1' &&
      id.revision === env.GITHUB_SHA && id.service === service &&
      id.edition === (service === 'server' ? 'community' : 'enterprise') &&
      Number.isSafeInteger(start) && Number.isSafeInteger(finished) &&
      start >= Date.parse(compile.started_at) - 5000 && start < finished && finished <= uploaded + 5000 &&
      now - start >= 9 * 60_000 && [config, manifest].every(value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Metadata lookups are optional. Make at most four extra requests per run.
// A failed or late lookup leaves the original release rule in charge.
export function releaseCheck(env, request) {
  let checked = false;
  return async (jobs, now = Date.now()) => {
    const builders = inspectBuilders(jobs);
    const normal = phase(builders, env.IMAGE_TRANSPORT, now);
    if (normal !== 'building' || checked || env.IMAGE_TRANSPORT !== 'registry' ||
        env.GITHUB_RUN_ATTEMPT !== '1' || !readyServices(builders)) return normal;
    if (!/^[0-9a-f]{40}$/.test(env.CANDIDATE_HEAD) || !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA)) return normal;
    for (const job of builders.values()) {
      if (job.run_id !== Number(env.GITHUB_RUN_ID) || job.run_attempt !== 1 || job.head_sha !== env.CANDIDATE_HEAD) return normal;
    }
    for (const service of servers) {
      const job = builders.get(service);
      for (const name of [startStep, uploadStep]) {
        const steps = job.steps?.filter(s => s.name === name);
        if (steps?.length !== 1 || steps[0].conclusion !== 'success') return normal;
        if (name === startStep && !(now - Date.parse(steps[0].started_at) >= 9 * 60_000)) return normal;
      }
      if (!job.steps.some(s => s.name === joinStep && (s.status === 'in_progress' || s.conclusion === 'success'))) return normal;
    }
    checked = true;
    try {
      const warm = await Promise.all(servers.map(service => verifyWarmup(service, builders.get(service), env, now, request)));
      if (warm.every(Boolean)) return 'warming';
    } catch {
      console.warn('Optional runtime receipts unavailable. Waiting for packaging.');
    }
    return normal;
  };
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

export async function waitForImages(service, { env = process.env, request = api, now = Date.now, wait = sleep } = {}) {
  const run = 'runs/' + env.GITHUB_RUN_ID;
  const check = releaseCheck(env, path => execFileSync('gh', ['api', 'repos/' + env.GITHUB_REPOSITORY + '/actions/' + path],
    { timeout: 5000, maxBuffer: 65536, stdio: 'pipe' }));
  if (service && !servers.includes(service)) throw new Error('Unexpected server ' + service);
  // One poller for the matrix. A shard only polls if its server record
  // was still absent at checkout, while the other pulls are running.
  const start = now();
  // Shards are released up to 12 minutes before a server image is exported,
  // and its push, inspection and tag can each wait minutes for the registry.
  const deadline = start + (service ? 35 : 65) * 60000;
  const listJobs = async () => JSON.parse(await request(run + '/attempts/' + env.GITHUB_RUN_ATTEMPT + '/jobs?per_page=100', '--paginate', '--slurp'))
    .flatMap(page => page.jobs);
  let nextBuilderCheck = start + 10 * 60000;
  // Service pulls take several minutes. Avoid eleven immediate lookups
  // for an artifact the initial download has just found to be absent.
  if (service) await wait(60000);
  while (now() < deadline) {
    if (!service) {
      const phase = await check(await listJobs());
      console.log('Candidate images: ' + phase);
      if (phase !== 'building') return;
    } else {
      const name = 'fresh-install-build-record-' + service;
      const { artifacts } = JSON.parse(await request(run + '/artifacts?name=' + name));
      if (artifacts.length > 1) throw new Error('Ambiguous build record ' + name);
      if (artifacts.length === 1) {
        const artifact = artifacts[0];
        if (artifact.name !== name || artifact.expired || !Number.isSafeInteger(artifact.id)) throw new Error('Invalid artifact ' + name);
        const record = verifyRecord(await request('artifacts/' + artifact.id + '/zip'), artifact.digest, service, env);
        writeFileSync(join(env.BUILD_RECORD_DIRECTORY, service + '-build.json'), JSON.stringify(record), { flag: 'wx' });
        console.log('Received ' + name + ' after ' + Math.round((now() - start) / 1000) + 's');
        return;
      }
      // Stop when a builder failed. Rarely, as every shard shares the API
      // quota, and a failed lookup only means waiting for the record.
      if (now() >= nextBuilderCheck) {
        nextBuilderCheck = now() + 5 * 60000;
        const jobs = await listJobs().catch(() => []);
        inspectBuilders(jobs);
      }
    }
    // Check less often during the long compilation and any extended
    // registry stall. Keep the usual packaging window responsive.
    const elapsed = now() - start;
    const slow = service ? elapsed > 8 * 60000 : elapsed < 10 * 60000;
    await wait(slow ? 60000 : 20000);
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
