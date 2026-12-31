import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { durationsFromProgressJournal } from './server-unit-durations.mjs';
import { normalizeTestFile } from './test-execution-evidence.mjs';

const read = (dir, file) => readFileSync(path.join(dir, file), 'utf8');
const json = (dir, file) => JSON.parse(read(dir, file));

export function shardInventory(directory) {
  const shards = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => path.join(directory, entry.name)).sort();
  if (!shards.length) throw new Error('No unit shards');
  const { allFiles: tests, total } = json(shards[0], 'shard.json');
  if (!tests?.length || new Set(tests).size !== tests.length || shards.length !== total) throw new Error('Incomplete unit inventory');
  return { tests, shards };
}

export function readImpactJournal(journal, assigned) {
  const expected = new Set(assigned);
  const hits = Object.create(null);
  const inputs = Object.create(null);
  for (const line of journal.split('\n')) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (!expected.delete(row.test) || !Array.isArray(row.hits)) throw new Error('Invalid impact journal');
    hits[row.test] = row.hits;
    if (row.inputs) {
      const traces = row.inputs.child ? [row.inputs, row.inputs.child] : [row.inputs];
      if (!traces.flatMap(reads => [reads.files, reads.directories]).every(entries =>
        Array.isArray(entries) && entries.every(entry => typeof entry === 'string'))) throw new Error('Invalid input trace');
      inputs[row.test] = row.inputs;
    }
  }
  if (expected.size) throw new Error('Incomplete impact journal');
  return { hits, inputs };
}

// Read only after prediction. A missing shard, stale report or a collection
// error must never become a successful observation or a new baseline.
export function observe(root, revision, { tests, shards }) {
  const hits = Object.create(null);
  const inputs = Object.create(null);
  const durations = Object.create(null);
  const failed = [];
  const retried = new Set();
  const seen = new Set();
  for (const dir of shards) {
    const evidence = json(dir, 'evidence.json');
    if (evidence.revision !== revision || evidence.suite !== 'server-unit') throw new Error('Wrong shard revision or suite');
    const { assigned } = json(dir, 'shard.json');
    const expected = new Set(assigned);
    const report = json(dir, 'results.json');
    for (const entry of report.testResults) {
      const test = normalizeTestFile(entry.name, root);
      if (!expected.delete(test) || seen.has(test)) throw new Error('Unexpected test result for ' + test);
      seen.add(test);
      const failedAssertion = entry.assertionResults.some(assertion => assertion.status === 'failed');
      if (failedAssertion) failed.push(test);
      else if (entry.status === 'failed' || entry.message) throw new Error('Non-assertion failure in ' + test);
    }
    if (expected.size) throw new Error('Incomplete test report');
    for (const entry of json(dir, 'flaky-tests.json').tests) {
      retried.add(normalizeTestFile(path.resolve(root, 'server', entry.file), root));
    }
    Object.assign(durations, durationsFromProgressJournal(read(dir, 'progress.jsonl')));
    const trace = readImpactJournal(read(dir, 'impact.jsonl'), assigned);
    Object.assign(hits, trace.hits);
    Object.assign(inputs, trace.inputs);
  }
  if (seen.size !== tests.length || tests.some(test => !seen.has(test) || !hits[test] || !durations[test])) {
    throw new Error('Incomplete results, runtime map or timings');
  }
  return { hits, inputs, durations, failed: failed.sort(), retried: [...retried].sort() };
}

export function evaluate(plans, { failed, retried, durations }) {
  const totalMs = Object.values(durations).reduce((sum, ms) => sum + ms, 0);
  const results = {};
  for (const [name, tests] of Object.entries(plans)) {
    const selected = new Set(tests);
    const selectedMs = tests.reduce((sum, test) => sum + durations[test], 0);
    const missed = failed.filter(test => !selected.has(test));
    results[name] = { files: selected.size, selectedMs, totalMs, missed,
      detected: failed.length ? missed.length < failed.length : null };
  }
  return { failed, retried, results };
}

export function nextState({ revision, changed, prior, inventory }, { hits, inputs, durations, failed }) {
  const failures = [...prior?.failures ?? []];
  if (failed.length && changed?.length) failures.unshift({ revision, changed, failed });
  // Replace observations for executed files only. Keep the last known edges
  // for unselected files and evict tests removed from the repository.
  function refresh(old, current) {
    if (!inventory) return current;
    return Object.fromEntries(inventory.map(test => {
      const value = Object.hasOwn(hits, test) ? current[test] : old?.[test];
      if (value == null) throw new Error('Missing runtime evidence for ' + test);
      return [test, value];
    }));
  }
  return { version: 1, revision, hits: refresh(prior?.hits, hits), inputs: refresh(prior?.inputs, inputs),
    durations: refresh(prior?.durations, durations), failures: failures.slice(0, 50) };
}
