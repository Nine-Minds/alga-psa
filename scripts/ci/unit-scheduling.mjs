import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readServerUnitDurations } from '../lib/server-unit-durations.mjs';
import { serverUnitMatrix } from '../lib/server-unit-scheduling.mjs';

// Use committed worker timings as a proxy for package size. Start expensive
// suites together so they can't sit behind dozens of small projects in Nx.
const baseExclusions = 'server,sebastian-ee,temporal-workflows';
export function nxPartition(lane, durations, graph) {
  if (!['long', 'standard'].includes(lane)) throw new Error('Unknown Nx lane');
  const full = graph(baseExclusions);
  const expected = new Set();
  const exclude = [baseExclusions];
  const files = Object.entries(durations);
  for (const { id, target, projectRoot } of Object.values(full.tasks)) {
    if (target.target !== 'test') continue;
    const ms = files.reduce((sum, [file, time]) => file.startsWith(projectRoot + '/') ? sum + time : sum, 0);
    const assigned = ms >= 300_000 ? 'long' : 'standard';
    if (assigned === lane) {
      expected.add(id);
    } else {
      if (!/^[@a-zA-Z0-9_./-]+$/.test(target.project)) throw new Error('Invalid project name: ' + target.project);
      exclude.push('name:' + target.project);
    }
  }
  // Preserve the complete dependency closure, including shared builds on
  // both runners. Verify Nx's actual interpretation of its filter before use.
  for (const id of expected) {
    for (const dep of [...full.dependencies[id], ...full.continuousDependencies[id]]) expected.add(dep);
  }
  const filter = exclude.join(',');
  const actual = new Set(Object.keys(graph(filter).tasks));
  if (!isDeepStrictEqual(expected, actual)) {
    throw new Error('Nx task mismatch for ' + lane + ': ' + JSON.stringify({
      missing: [...expected.difference(actual)], extra: [...actual.difference(expected)],
    }));
  }
  console.error(lane + ' Nx tasks:', [...actual].sort().join(', '));
  return filter;
}

function nxGraph(exclude) {
  const { NX_BASE, NX_HEAD } = process.env;
  if (!NX_BASE || !NX_HEAD) throw new Error('Missing Nx base/head');
  const dir = mkdtempSync(path.join(tmpdir(), 'unit-graph-'));
  try {
    const file = path.join(dir, 'graph.json');
    execFileSync('node_modules/.bin/nx', ['affected', '-t', 'test', '--base=' + NX_BASE, '--head=' + NX_HEAD,
      '--parallel=3', '--exclude=' + exclude, '--graph=' + file], { stdio: ['ignore', 'ignore', 'inherit'] });
    return JSON.parse(readFileSync(file, 'utf8')).tasks;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , lane, file] = process.argv;
  if (lane === 'server') {
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    const shards = serverUnitMatrix(plan);
    console.log('mode=' + (plan.rows.length === plan.plans.combined.length ? 'full' : 'impact'));
    console.log('shards=' + JSON.stringify(shards));
    console.log('total=' + shards.length);
  } else {
    const durations = readServerUnitDurations(process.cwd())?.durationsMs ?? {};
    console.log('exclude=' + nxPartition(lane, durations, nxGraph));
  }
}
