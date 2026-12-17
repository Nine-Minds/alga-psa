#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { predict, readBaseline } from './test-impact.mjs';
import { evaluate, nextState, observe, shardInventory } from './lib/impact-evidence.mjs';
import { readChangedFiles } from './lib/integration-selection.mjs';
import { readServerUnitDurations } from './lib/server-unit-durations.mjs';
import { repositoryTestFiles } from './lib/test-discovery.mjs';
import { isServerUnitCandidate } from './verify-server-unit-aggregate.mjs';
import { readServerUnitPlan } from './lib/server-unit-plan.mjs';

export async function planServerUnits({ root, revision, base, state, minimum }) {
  const tests = repositoryTestFiles(root).filter(isServerUnitCandidate);
  if (!Number.isInteger(minimum) || minimum < 1 || tests.length < minimum) throw new Error('Invalid server unit inventory or shard count');
  const durations = readServerUnitDurations(root)?.durationsMs ?? {};
  const changed = readChangedFiles({ cwd: root, base });
  let prior;
  let prediction;
  try {
    prior = readBaseline(root, state, base, revision);
    if (!prior?.inputs || !Object.keys(prior.inputs).length || !prior.durations) prior = null;
    prediction = await predict({ root, tests, durations, base, changed, prior, fraction: 0.2, minimum, requireBaseline: true });
  } catch (error) {
    console.warn('Impact analysis failed, running full inventory:', error.message);
    prediction = await predict({ root, tests, durations, base, changed, prior: null, fraction: 0.2, minimum, requireBaseline: true });
  }
  const { combined, budget15, budget10, budget5 } = prediction.plans;
  const plan = { ...prediction, version: 2, revision, base, plans: { combined, budget15, budget10, budget5 } };
  // Freeze fork timings only after ranking. The plan digest binds every shard
  // and the verifier to the same measurements even if the main cache changes.
  if (prediction.baseline && combined.length === tests.length) {
    const measured = combined.filter(file => Number.isSafeInteger(prior.durations[file]) && prior.durations[file] > 0);
    if (measured.length) plan.shardDurations = Object.fromEntries(measured.map(file => [file, prior.durations[file]]));
  }
  return plan;
}

export function compareBudgets(plan, observed) {
  const tests = Object.keys(observed.durations).sort();
  const reference = new Set(tests);
  if (!isDeepStrictEqual(tests, plan.plans.combined) || [...observed.failed, ...observed.retried].some(test => !reference.has(test))
    || tests.some(test => !Number.isFinite(observed.durations[test]) || observed.durations[test] <= 0)
    || Object.values(plan.plans).some(files => files.some(test => !reference.has(test)))) {
    throw new Error('Observation differs from frozen plan');
  }
  const unknown = plan.rows.length - tests.length;
  const comparison = evaluate(plan.plans, observed);
  const estimatedFullMs = plan.rows.reduce((total, row) => total + row.ms, 0);
  for (const [name, result] of Object.entries(comparison.results)) {
    const selected = new Set(plan.plans[name]);
    result.estimatedMs = plan.rows.reduce((total, row) => total + (selected.has(row.test) ? row.ms : 0), 0);
    result.missedRetries = observed.retried.filter(test => !selected.has(test));
  }
  return { revision: plan.revision, baseline: plan.baseline, base: plan.base, fallback: plan.fallback,
    reference: unknown ? 'combined' : 'full', unknown, estimatedFullMs, durations: observed.durations, ...comparison };
}

function summary(report) {
  const lines = ['### Server unit selection', '',
    'Reference run — ' + report.reference + '. ' + report.unknown + ' unexecuted files have unknown outcomes.',
    report.fallback ? 'Full run required by ' + report.fallback : 'Budgets include mandatory tests and may exceed their targets.',
    '', '| Plan | Files | Estimated share of full time | Observed worker time | Saved vs run | Missed failing files | Omitted retry passes |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |'];
  for (const [name, r] of Object.entries(report.results)) {
    lines.push('| ' + [name, r.files, (100 * r.estimatedMs / report.estimatedFullMs).toFixed(1) + '%',
      (r.selectedMs / 1000).toFixed(1) + 's', (100 * (1 - r.selectedMs / r.totalMs)).toFixed(1) + '%',
      report.failed.length ? r.missed.length + '/' + report.failed.length : 'n/a', r.missedRetries.length].join(' | ') + ' |');
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const root = process.cwd();
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (revision !== process.env.GITHUB_SHA) throw new Error('Wrong checkout for server unit selection');
  const output = path.join(root, 'test-results/test-impact');
  mkdirSync(output, { recursive: true });
  const state = path.join(output, 'state.json');
  const save = (name, data) => writeFileSync(path.join(output, name + '.json'), JSON.stringify(data) + '\n');
  if (process.argv[2] === 'plan') {
    const plan = await planServerUnits({ root, revision, base: process.env.IMPACT_BASE || null,
      state, minimum: Number(process.env.SERVER_UNIT_SHARD_TOTAL) });
    save('prediction', plan);
    console.log('Server units selected', plan.plans.combined.length, 'of', plan.rows.length, plan.fallback ?? '');
    return;
  }
  if (process.argv[2] !== 'observe') throw new Error('Expected plan or observe');
  const { inventory, plan, selected } = readServerUnitPlan(root, revision, process.env.SERVER_UNIT_PLAN_SHA);
  const shards = shardInventory(path.join(root, 'test-results/server-unit-shards'));
  if (!isDeepStrictEqual(shards.tests, selected)) throw new Error('Shards used a different plan');
  const observed = observe(root, revision, shards);
  const report = compareBudgets(plan, observed);
  save('observation', report);
  console.log(summary(report));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(report));
  if (process.env.GITHUB_EVENT_NAME !== 'push' || process.env.GITHUB_REF !== 'refs/heads/main') return;
  const prior = plan.baseline && readBaseline(root, state, plan.base, revision);
  if (plan.baseline && prior?.revision !== plan.baseline) throw new Error('Unable to restore the planning baseline');
  save('state', nextState({ revision, changed: plan.changed, inventory, prior }, observed));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
