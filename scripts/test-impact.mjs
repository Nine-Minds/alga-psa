#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readChangedFiles } from './lib/integration-selection.mjs';
import { readServerUnitDurations } from './lib/server-unit-durations.mjs';
import { changedFunctions, buildImportGraph } from './lib/impact-graph.mjs';
import { changedDirectories } from './lib/impact-inputs.mjs';
import { changeContext, rankTests, scoreWithJev, strategies } from './lib/impact-ranking.mjs';
import { evaluate, nextState, observe, shardInventory } from './lib/impact-evidence.mjs';

export function readBaseline(root, file, base, revision) {
  if (!file || !existsSync(file) || !base) return null;
  const prior = JSON.parse(readFileSync(file, 'utf8'));
  if (prior.version !== 1 || !/^[a-f0-9]{40}$/.test(prior.revision) || !prior.hits || !Array.isArray(prior.failures)) {
    throw new Error('Invalid test impact baseline');
  }
  if (prior.revision === revision || spawnSync('git', ['merge-base', '--is-ancestor', prior.revision, base], { cwd: root }).status !== 0) {
    console.warn('Ignoring unrelated or unverifiable baseline');
    return null;
  }
  return prior;
}

export async function predict({ root, tests, durations, base, changed, prior, fraction, client }) {
  const fallback = changed === null ? 'missing diff' : changed.find(file =>
    /(^|\/)(package(-lock)?\.json|tsconfig[^/]*\.json|vitest[^/]*|nx\.json)$|^server\/src\/test\/setup[./]/.test(file));
  const files = changed ?? [];
  const names = fallback ? new Map() : changedFunctions(root, base, files);
  const distances = fallback ? new Map() : buildImportGraph(root, tests)(files);
  const directories = prior?.inputs && !fallback ? changedDirectories(root, base, files) : new Set();
  return planImpact({ tests, durations, changed, prior, fraction, client, names, distances, directories, fallback });
}

export async function planImpact({ tests, durations, changed, prior, fraction, client, names, distances, directories, fallback }) {
  const files = changed ?? [];
  const rows = rankTests({ tests, changed: files, names, distances, directories, prior, durations });
  const changes = fallback ? [] : changeContext(files, names);
  const { models, usage } = client && !fallback ? await scoreWithJev(client, changes, rows) : { models: [] };
  const plans = strategies(rows, fraction, fallback);
  if (prior) {
    // Preserve the historical plan name in longitudinal comparisons.
    plans.runtimeFloor = plans.combined;
    plans.runtime = rows.filter(row => fallback || row.changed || row.loaded).map(row => row.test);
    if (prior.inputs && Object.keys(prior.inputs).length) {
      plans.inputs = rows.filter(row => fallback || row.changed || row.input).map(row => row.test);
    }
    plans.union = rows.filter(row => fallback || row.changed || row.loaded || row.input || row.distance).map(row => row.test);
  }
  return { fallback: fallback ?? null, baseline: prior?.revision ?? null, changed, changes, fraction, models, usage, plans, rows };
}

function summarize(report) {
  const lines = ['### Server unit test selection (shadow)', '',
    'All required checks are unchanged. ' + (report.fallback ? 'Full selection due to diff or configuration.' :
      report.baseline ? 'Prior runtime map available.' : 'Cold start without a prior runtime map.'), '',
    '| Strategy | Files | Observed worker time retained | Caught a failing file |',
    '| --- | ---: | ---: | --- |'];
  for (const [name, tests] of Object.entries(report.plans)) {
    const outcome = report.observation?.results[name];
    const cost = outcome ? (100 * outcome.selectedMs / outcome.totalMs).toFixed(1) + '%' : 'unmeasured';
    const caught = outcome?.detected == null ? 'n/a' : outcome.detected ? 'yes' : 'no';
    lines.push('| ' + [name, tests.length + ' / ' + report.rows.length, cost, caught].join(' | ') + ' |');
  }
  lines.push('', 'Final assertion failures only. Worker time excludes shared setup and coverage processing.', '');
  return lines.join('\n');
}

async function main() {
  const { values } = parseArgs({ options: {
    base: { type: 'string' }, state: { type: 'string' }, shards: { type: 'string' },
    output: { type: 'string', default: 'test-results/test-impact' },
    fraction: { type: 'string', default: '0.2' }, jev: { type: 'boolean' },
  } });
  const root = process.cwd();
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const changed = readChangedFiles({ cwd: root, base: values.base });
  const base = changed === null ? null : execFileSync('git', ['rev-parse', '--verify', '--end-of-options', values.base + '^{commit}'], { encoding: 'utf8' }).trim();
  const prior = readBaseline(root, values.state, base, revision);
  const durations = readServerUnitDurations(root)?.durationsMs ?? {};
  const inventory = values.shards && shardInventory(values.shards);
  // Local previews can use the last recorded inventory without installing or
  // running the application. CI always uses the actual collected file list.
  const tests = inventory?.tests ?? Object.keys(durations).filter(file => existsSync(file));
  if (!tests.length) throw new Error('No server unit inventory');
  let client;
  if (values.jev) {
    if (process.env.GITHUB_ACTIONS || !process.env.TYPESAFE_API_KEY) throw new Error('--jev requires a local TYPESAFE_API_KEY');
    const { TypeSafeClient } = await import('@typesafe-ai/sdk');
    client = new TypeSafeClient({ apiKey: process.env.TYPESAFE_API_KEY, timeout: 20000, retry: { maxRetries: 0 } });
  }
  const report = { version: 1, revision, base, inventory: inventory ? 'collected' : 'duration sample',
    ...await predict({ root, tests, durations, base, changed, prior, fraction: Number(values.fraction), client }) };
  mkdirSync(values.output, { recursive: true });
  const save = (name, data) => writeFileSync(path.join(values.output, name + '.json'), JSON.stringify(data) + '\n');
  save('prediction', report);
  if (inventory) {
    const observed = observe(root, revision, inventory);
    report.observation = evaluate(report.plans, observed);
    save('observation', { revision, base, durations: observed.durations, baseline: report.baseline, fallback: report.fallback, ...report.observation });
    save('state', nextState({ revision, changed, prior }, observed));
  }
  const summary = summarize(report);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
