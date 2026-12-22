#!/usr/bin/env node
// Only run in the ephemeral benchmark checkout. Never publish images or caches.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { boundedBuild } from './lib/compiler-capacity.mjs';
import { compareBuilds, inspectBuild } from './lib/compiler-benchmark.mjs';

const { GITHUB_SHA: revision, NEXT_PUBLIC_EDITION: edition, RUNNER_TEMP: temp } = process.env;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_WORKFLOW !== 'CI build experiments' ||
    process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || process.env.USE_PREBUILT !== 'true' ||
    !['enterprise', 'community'].includes(edition) || git('rev-parse', 'HEAD') !== revision) {
  throw new Error('Expected a disposable benchmark checkout and a completed production build');
}
const output = join(temp, 'benchmark');
const phase = process.argv[2];
if (!['control', 'candidate'].includes(phase)) throw new Error('Expected control or candidate');
if (phase === 'control') mkdirSync(output);
const checkpoint = join(output, 'control.json');
const dist = 'server/.next';
const source = 'server/src/app/api/health/route.ts';
const original = readFileSync(source, 'utf8');
const marker = 'build-probe-' + randomUUID();
const edited = original.replace("version: '1.0.0'", "version: '" + marker + "'");
if (edited === original || git('status', '--porcelain', '--', 'server/src')) throw new Error('Unexpected health probe source');
const trials = phase === 'control' ? [] : [JSON.parse(readFileSync(checkpoint, 'utf8'))];
const write = obj => writeFileSync(join(output, 'compiler.json'), JSON.stringify({ revision, edition, trials, ...obj }, null, 2));
const report = text => writeFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n', { flag: 'a' });
report('### Compiler ' + phase + ' · ' + edition + ' · ' + revision.slice(0, 10));
report('Compiler phase only. Route parity and a source edit are smoke checks. Required regression tests still use Webpack.\n');
report('| Build | Seconds | Routes | Cache KiB |\n|---|---:|---:|---:|');

function record(name, seconds, samples) {
  const cache = join(dist, 'cache/turbopack');
  const cacheKiB = existsSync(cache) ? Number(execFileSync('du', ['-sk', cache], { encoding: 'utf8' }).split(/\s/)[0]) : 0;
  const observation = inspectBuild(dist, marker);
  trials.push({ name, revision, edition, seconds, cacheKiB, samples, ...observation });
  if (phase === 'control') writeFileSync(checkpoint, JSON.stringify(trials[0]));
  else write({ status: 'incomplete' });
  report('| ' + [name, seconds, observation.routeCount, cacheKiB].join(' | ') + ' |');
  if (observation.routeDigest !== trials[0].routeDigest) throw new Error('Route inventory changed');
}

if (phase === 'control') {
  const log = readFileSync(join(temp, 'webpack.log'), 'utf8');
  const match = log.match(/^== next build --webpack \((community|enterprise)\) finished in (\d+)s$/m);
  if (match?.[1] !== edition) throw new Error('Missing production compiler timing');
  record('webpack', Number(match[2]));
  process.exit(0);
}

try {
  const [control] = trials;
  if (control.name !== 'webpack' || control.revision !== revision || control.edition !== edition ||
      control.routeDigest !== inspectBuild(dist, marker).routeDigest) throw new Error('Stale Webpack checkpoint');
  for (const name of ['turbopack-cold', 'turbopack-warm', 'turbopack-edit']) {
    // Retain no emitted code. Only the candidate's compiler cache crosses trials.
    const previous = join(temp, 'previous-' + trials.at(-1).name);
    renameSync(dist, previous);
    if (name !== 'turbopack-cold') {
      if (!trials.at(-1).cacheKiB) throw new Error('No Turbopack cache to reuse');
      mkdirSync(join(dist, 'cache'), { recursive: true });
      renameSync(join(previous, 'cache/turbopack'), join(dist, 'cache/turbopack'));
    }
    if (name === 'turbopack-edit') writeFileSync(source, edited);
    const start = performance.now();
    console.log('Starting', name);
    const samples = await boundedBuild('npm', ['exec', '--', 'next', 'build', '--turbopack'], {
      cwd: 'server', env: { ...process.env, ALGA_TURBOPACK_BUILD_CACHE: '1' },
    });
    record(name, Math.round((performance.now() - start) / 1000), samples);
  }
  const comparison = compareBuilds(trials);
  write({ status: 'passed', comparison });
  report('\nCold compiler saving ' + comparison.coldDeltaSeconds + 's. Warm cache saving ' + comparison.warmDeltaSeconds + 's.');
} catch (error) {
  write({ status: 'failed', failedAfter: trials.at(-1)?.name ?? 'preparation' });
  throw error;
} finally {
  if (readFileSync(source, 'utf8') === edited) writeFileSync(source, original);
}
