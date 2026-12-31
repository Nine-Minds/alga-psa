#!/usr/bin/env node
// Compare proposed schedule changes against the SAME recorded executions.
// No artifacts or code from the measured revision are executed.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function requireData(condition, reason) {
  if (!condition) throw new Error(reason);
}

function one(items, name) {
  const found = items.filter(item => item.name === name);
  requireData(found.length === 1 && found[0].conclusion === 'success', 'Missing or ambiguous ' + name);
  return found[0];
}

export function replay(run, jobs, { browserSeconds, overlapDiscovery }) {
  requireData(run.path === '.github/workflows/production-regression.yml' &&
    ['push', 'pull_request'].includes(run.event) && run.conclusion === 'success' && run.run_attempt === 1,
  'Expected a green first-attempt production push or PR');
  requireData(Number.isFinite(browserSeconds) && browserSeconds >= 0, 'Invalid browser savings');
  const start = Date.parse(run.created_at);
  const elapsed = stamp => (Date.parse(stamp) - start) / 1000;
  const end = job => elapsed(job.completed_at);
  const duration = job => end(job) - elapsed(job.started_at);
  const passed = jobs.filter(job => job.conclusion === 'success');
  requireData(passed.length && jobs.every(job => job.run_id === run.id &&
    job.head_sha === run.head_sha && job.run_attempt === 1 && ['success', 'skipped'].includes(job.conclusion)) &&
    passed.every(job => elapsed(job.started_at) >= 0 && duration(job) >= 0), 'Mixed or invalid job evidence');
  const readiness = one(passed, 'Production regression readiness');
  const inventory = one(passed, 'Repository test inventory');
  const integration = one(passed, 'integration / Integration execution complete');
  const shards = passed.filter(job => /^integration \/ Integration shard \d+$/.test(job.name));
  const tier1 = shards.some(job => job.steps.some(step =>
    step.name === 'Run Tier-1 integration subset' && step.conclusion === 'success'));
  requireData(shards.length === (tier1 ? 1 : 4), 'Unexpected integration matrix');
  for (let i = 1; i <= shards.length; i++) {
    const job = one(shards, 'integration / Integration shard ' + i);
    one(job.steps, tier1 ? 'Run Tier-1 integration subset' : 'Run full integration suite');
  }
  const lanes = passed.filter(job => job.name.startsWith('browser / Production ') &&
    !job.name.startsWith('browser / Production browser ('));
  requireData(lanes.length === 11 && new Set(lanes.map(j => j.name)).size === 11,
    'Expected all 11 production lanes');
  const acquisitions = lanes.map(job => one(job.steps, 'Acquire and verify candidate images'));
  const lastLane = lanes.reduce((a, b) => end(a) > end(b) ? a : b);
  const browser = Math.max(...['Production browser (community)', 'Production browser (enterprise)', 'fresh-install-e2e']
    .map(name => end(one(passed, 'browser / ' + name))));
  const other = Math.max(...passed.filter(job => job !== readiness && job !== inventory && job !== integration &&
    !shards.includes(job) && !job.name.startsWith('browser /') &&
    !['Compare integration and browser predictions', 'Predict integration and browser tests'].includes(job.name)).map(end));
  const barrier = Math.max(browser, end(integration), other);
  const lastShard = Math.max(...shards.map(end));
  requireData(end(inventory) >= barrier && end(readiness) >= end(inventory) &&
    browser >= end(lastLane) && end(integration) >= lastShard, 'Inconsistent workflow timeline');

  // Hold the inventory/readiness tail, queues and all competing gates fixed.
  // Model only checkout + installation on Tier 1. Leave independent Vitest
  // collection, artifact downloads and all final checks on the critical path.
  const prepare = tier1 ? ['Run actions/checkout@v4', 'Install tooling for independent affected collection']
    .reduce((sum, name) => sum + duration(one(integration.steps, name)), 0) : 0;
  requireData(prepare >= 0 && prepare <= duration(integration), 'Invalid verification timing');
  const hidden = overlapDiscovery ? Math.min(prepare, lastShard - Math.min(...shards.map(j => elapsed(j.started_at)))) : 0;
  // This scenario requires *all* lanes to be ready earlier. A faster compiler
  // alone may simply move the wait to service builds or registry transfers.
  const advance = Math.min(browserSeconds, ...acquisitions.map(end));
  const saved = barrier - Math.max(browser - advance, end(integration) - hidden, other);
  return {
    runId: run.id, head: run.head_sha, event: run.event, suite: tier1 ? 'tier1' : 'full',
    measured: {
      readinessSeconds: end(readiness), runnerSeconds: passed.reduce((sum, job) => sum + duration(job), 0),
      browserSeconds: browser, lastLane: lastLane.name, acquisitionFinishedSeconds: end(acquisitions[lanes.indexOf(lastLane)]),
      integrationSeconds: end(integration), verifierPreparationSeconds: prepare, otherSeconds: other,
    },
    modeled: { savedSeconds: saved, readinessSeconds: end(readiness) - saved, percent: 100 * saved / end(readiness) },
  };
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  requireData(sorted.length && sorted.every(Number.isFinite), 'Missing or invalid measurements');
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

export function summarize(records, scenario) {
  const seen = new Set();
  const rows = records.map(({ run, jobs }) => {
    requireData(!seen.has(run.id), 'Duplicate run');
    seen.add(run.id);
    return replay(run, jobs, scenario);
  });
  return {
    scenario, runs: rows.length,
    medianReadinessSeconds: median(rows.map(r => r.measured.readinessSeconds)),
    medianRunnerMinutes: median(rows.map(r => r.measured.runnerSeconds)) / 60,
    medianModeledPercent: median(rows.map(r => r.modeled.percent)),
    modeledOverTenPercent: rows.filter(r => r.modeled.percent > 10).length, rows,
  };
}

function fetchRun(id) {
  requireData(/^[1-9]\d*$/.test(id), 'Expected a numeric Actions run ID');
  const api = suffix => JSON.parse(execFileSync('gh', ['api',
    'repos/{owner}/{repo}/actions/runs/' + id + suffix], { maxBuffer: 16 * 1024 * 1024 }));
  const run = api('');
  const page = api('/jobs?per_page=100');
  const jobs = page.jobs;
  for (let n = 2; n <= Math.ceil(page.total_count / 100); n++) jobs.push(...api('/jobs?per_page=100&page=' + n).jobs);
  requireData(String(run.id) === id && jobs.length === page.total_count &&
    new Set(jobs.map(j => j.id)).size === jobs.length, 'Incomplete job pages');
  return { run, jobs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const records = process.argv.slice(2).map(fetchRun);
  const scenarios = [
    { browserSeconds: 0, overlapDiscovery: true },
    { browserSeconds: 240, overlapDiscovery: false },
    { browserSeconds: 240, overlapDiscovery: true },
  ];
  console.log(JSON.stringify(scenarios.map(scenario => summarize(records, scenario)), null, 2));
}
