import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readImpactJournal } from '../../scripts/lib/impact-evidence.mjs';
import { buildImportGraph, functionsAtLines } from '../../scripts/lib/impact-graph.mjs';
import { durationsFromProgressJournal } from '../../scripts/lib/server-unit-durations.mjs';
import { planImpact } from '../../scripts/test-impact.mjs';
import { referenceTests, scoreMutations, summarize } from './impact-report.mjs';
import { modules, suites } from './impact-scope.mjs';
import config from './impact.stryker.config.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
process.chdir(root);
const fraction = 0.2;
const directory = 'reports/mutation/impact';
const read = file => readFileSync(file, 'utf8');
const revision = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const start = revision();
const env = { ...process.env };
delete env.TEST_IMPACT_JOURNAL;
mkdirSync(directory, { recursive: true });
const journal = directory + '/clean.jsonl';
const progress = directory + '/progress.jsonl';
for (const file of [journal, progress, config.jsonReporter.fileName, directory + '/selection.json', directory + '/summary.md']) {
  rmSync(file, { force: true });
}

// Never learn dependencies from a mutated run.
execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', config.vitest.configFile,
  '--coverage.enabled=true', '--coverage.provider=custom', '--coverage.customProviderModule=./scripts/lib/vitest-coverage-provider.mjs',
  '--reporter=default', '--reporter=./scripts/lib/vitest-progress-reporter.mjs'],
{ stdio: 'inherit', env: { ...env, TEST_IMPACT_JOURNAL: journal, TEST_PROGRESS_PATH: progress } });
const prior = { revision: start, ...readImpactJournal(read(journal), suites) };
const durations = durationsFromProgressJournal(read(progress), '.');
const clean = Object.fromEntries(suites.map(file => [file, []]));
for (const event of read(progress).trim().split('\n').map(JSON.parse)) {
  if (event.event !== 'test-finished') continue;
  assert.equal(event.state, 'passed', 'Incomplete baseline');
  clean[event.file].push(event.name.replaceAll(' > ', ' '));
}
for (const file of suites) {
  assert.ok(clean[file].length && prior.inputs[file] && durations[file] > 0, 'Missing clean evidence for ' + file);
}
const distances = buildImportGraph(root, suites);
execFileSync(process.execPath, ['node_modules/@stryker-mutator/core/bin/stryker.js', 'run', 'tools/mutation/impact.stryker.config.mjs'],
  { stdio: 'inherit', env });
assert.equal(revision(), start, 'Revision changed during campaign');
const report = JSON.parse(read(config.jsonReporter.fileName));
assert.deepEqual(Object.keys(report.files).sort(), [...modules].sort(), 'Wrong mutation scope');
const predictions = new Map();
const mutants = [];
for (const file of modules) {
  const source = report.files[file];
  assert.equal(source.source, read(file), 'Wrong source for ' + file);
  assert.ok(source.mutants.length, 'Empty mutation set for ' + file);
  const changed = [file];
  const graph = distances(changed);
  const byRange = new Map();
  // Only the original location and clean evidence are visible to the planner.
  for (const { id, location } of source.mutants) {
    const range = [location.start.line, location.end.line];
    const key = range.join('-');
    if (!byRange.has(key)) {
      const names = functionsAtLines(root, new Map([[file, [range]]]));
      const { plans } = await planImpact({ tests: suites, changed, fraction, names, distances: graph, prior, durations });
      byRange.set(key, plans);
    }
    predictions.set(id, byRange.get(key));
  }
  for (const row of source.mutants) mutants.push({ ...row, file });
}
const ids = referenceTests(report, clean);
const result = { version: 1, revision: start, fraction, suites, tests: ids.size, durations,
  ...scoreMutations(mutants, predictions, ids, durations) };
const summary = summarize(result);
writeFileSync(directory + '/selection.json', JSON.stringify(result, null, 2) + '\n');
writeFileSync(directory + '/summary.md', summary);
console.log(summary);
if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
