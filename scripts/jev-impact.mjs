#!/usr/bin/env node
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changeContext, compareJev, scoreWithJev, strategies } from './lib/impact-ranking.mjs';
import { evaluate } from './lib/impact-evidence.mjs';

// This runs on the default branch without installing the candidate's dependencies.
// Never include response bodies, raw requests or API keys in diagnostics.
export function jevClient(key, send = fetch) {
  return { async systemOne(request) {
    if (!key) throw new Error('TYPESAFE_API_KEY is missing');
    const response = await send('https://api.typesafe.ai/v1/systemone', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    if (!response.ok) throw new Error('TypeSafe returned HTTP ' + response.status);
    return response.json();
  } };
}

const validPath = value => typeof value === 'string' && value.length > 0 && value.length <= 512
  && !/[\x00-\x1f]/.test(value) && !value.startsWith('/') && !value.split('/').includes('..');

export async function runShadow(prediction, readObservation, client) {
  const { revision, version, rows, fraction, changed, fallback, plans } = prediction;
  if (version !== 1 || !/^[0-9a-f]{40}$/.test(revision) || !Array.isArray(rows) || !rows.length || rows.length > 50000) {
    throw new Error('Invalid impact prediction');
  }
  if (fallback) return { revision, status: 'full-selection' };
  const inventory = new Set(rows.map(row => row.test));
  if (inventory.size !== rows.length || !Array.isArray(plans.combined) || !plans.combined.every(test => inventory.has(test))
    || !Array.isArray(changed) || !changed.every(validPath) || !rows.every(row => validPath(row.test)
      && Number.isFinite(row.ms) && row.ms > 0 && Number.isInteger(row.overlap) && row.overlap >= 0
      && (row.distance === undefined || Number.isInteger(row.distance))
      && [row.changed, row.loaded, row.called, row.previousFailure].every(value => typeof value === 'boolean')
      && [row.input, row.relatedInput, row.runtimeFloor].every(value => value === undefined || typeof value === 'boolean')
      && row.jev === undefined)) throw new Error('Invalid candidate evidence');
  const paths = new Set(changed);
  const changes = prediction.changes ?? changeContext(changed, new Map());
  if (!Array.isArray(changes) || changes.length > 30 || !changes.every(item => paths.has(item.file)
    && Array.isArray(item.functions) && item.functions.length <= 15
    && item.functions.every(name => typeof name === 'string' && name.length <= 128))) {
    throw new Error('Invalid change context');
  }
  if (!changes.length) return { revision, status: 'no-changes' };
  const scored = rows.map(row => ({ ...row }));
  const { models, usage } = await scoreWithJev(client,
    changes.map(({ file, functions }) => ({ file, functions })), scored);
  if (!usage.candidates) return { revision, status: 'no-candidates' };
  const comparisons = compareJev(scored, plans.combined);
  comparisons.jevRanked = strategies(scored, fraction, false).combined;
  const scores = scored.filter(row => row.jev !== undefined).map(({ test, jev }) => ({ test, jev }));

  // Only read the actual timings and outcomes once all predictions are frozen.
  const observed = readObservation();
  if (observed.revision !== revision || !Array.isArray(observed.failed) || !observed.failed.every(test => inventory.has(test))) {
    throw new Error('Mismatched observation');
  }
  const durations = observed.durations;
  if (durations && (Object.keys(durations).length !== inventory.size ||
    !rows.every(row => Number.isFinite(durations[row.test]) && durations[row.test] > 0))) {
    throw new Error('Incomplete observed durations');
  }
  // Older reports allow detection replay, but lack actual per-file timings.
  const weights = durations ?? Object.fromEntries(rows.map(row => [row.test, row.ms]));
  const { results } = evaluate(comparisons, { failed: observed.failed, durations: weights });
  const shortlisted = new Set(scores.map(row => row.test));
  const retrieval = { failed: observed.failed.length,
    shortlisted: observed.failed.filter(test => shortlisted.has(test)).length,
    outsideCombined: results.combined.missed.length,
    shortlistedOutsideCombined: results.combined.missed.filter(test => shortlisted.has(test)).length };
  return { revision, status: 'scored', models, usage, scores, retrieval, plans: comparisons, results,
    timing: durations ? 'observed' : 'estimated', failed: observed.failed };
}

function summary(report) {
  const lines = ['### Jev server unit shadow comparison', '', 'Source run ' + report.run + ' · ' + report.status];
  if (report.status === 'scored') {
    const { candidates, requests, inputTokens, outputTokens, elapsedMs } = report.usage;
    const counts = report.retrieval;
    lines.push('', 'Shortlisted failing files ' + counts.shortlisted + '/' + counts.failed
      + ' · shortlisted combined misses ' + counts.shortlistedOutsideCombined + '/' + counts.outsideCombined);
    lines.push('', candidates + ' candidates · ' + requests + ' requests · ' + inputTokens + ' input tokens · '
      + outputTokens + ' output tokens · ' + elapsedMs + ' ms', '',
      '| Plan | Files | Worker time retained (' + report.timing + ') | Detected failure |',
      '| --- | ---: | ---: | --- |');
    for (const [name, result] of Object.entries(report.results)) {
      lines.push('| ' + [name, result.files, (100 * result.selectedMs / result.totalMs).toFixed(1) + '%',
        result.detected === null ? 'n/a' : result.detected ? 'yes' : 'no'].join(' | ') + ' |');
    }
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, destination, run] = process.argv.slice(2);
  if (!/^\d+$/.test(run)) throw new Error('Expected a numeric run ID');
  const read = name => {
    const file = path.join(directory, name + '.json');
    if (statSync(file).size > 16 * 1024 * 1024) throw new Error('Oversized impact evidence');
    return JSON.parse(readFileSync(file, 'utf8'));
  };
  const report = { run, ...await runShadow(read('prediction'), () => read('observation'), jevClient(process.env.TYPESAFE_API_KEY)) };
  writeFileSync(destination, JSON.stringify(report) + '\n');
  console.log(summary(report));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(report));
}
