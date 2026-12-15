#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyFlakyPolicy, resetFlakyPublication } from './lib/flaky-policy.mjs';
import { normalizeTestFile } from './lib/test-execution-evidence.mjs';
import { collectedTestsFromJournal } from './lib/vitest-progress-reporter.mjs';
import { partitionTestFiles } from './lib/test-sharding.mjs';
import { readServerUnitDurations } from './lib/server-unit-durations.mjs';
import { readServerUnitPlan, requiredFiles } from './lib/server-unit-plan.mjs';
import { testRevision } from './lib/test-revision.mjs';
import { captureServerUnitSource, verifyServerUnitExecution } from './verify-server-unit-execution.mjs';

// One partition of the planned server unit suite with coverage. Every shard
// collects the complete inventory, takes its partition (the same partitioning
// the enterprise unit shards use), proves the shard config selects exactly
// that partition, then runs it with a fresh forked process per file; the
// test inventory the verifier checks comes from the run's own collection.
// The forks run in parallel: per-file recycling keeps files from sharing
// process state, and parallelism is what makes recycling affordable.
// scripts/merge-server-unit-shards.mjs reunites the partitions.
export const serverUnitSelection = ['src/test/unit', '../packages', '../shared', '../ee/packages/workflows/src/actions'];
/** The merge step in unit-tests.yml passes these same two flags; the shard test reuses them. */
export const coverageProviderArgs = root => ['--coverage.provider=custom',
  `--coverage.customProviderModule=${path.join(root, 'scripts/lib/vitest-coverage-provider.mjs')}`];

export function runServerUnitShard({ root, index, total, workers, env = process.env }) {
  const server = path.join(root, 'server');
  const output = path.join(root, 'test-results/server-coverage');
  mkdirSync(output, { recursive: true });
  const file = name => path.join(output, name);
  const paths = {
    collectedAll: file('collected-all.json'), shard: file('shard.json'), shardFiles: file('shard-files.json'),
    collected: file('collected.json'), collectedTests: file('collected-tests.json'), results: file('results.json'),
    blob: file('blob.json'), progress: file('progress.jsonl'), evidence: file('evidence.json'),
    flaky: file('flaky-tests.json'),
  };
  // Remove stale evidence even if the next process cannot start.
  for (const target of Object.values(paths)) writeFileSync(target, 'null\n');
  const flakyUpload = path.join(root, 'test-results/server-unit-flaky');
  resetFlakyPublication(flakyUpload);
  // VITEST_RECYCLE_FORKS lifts server/vitest.config.ts's one-worker cap so the
  // CLI --maxWorkers below reaches the jsdom/node projects; isolate: true gives
  // each file a fresh fork.
  const runEnv = { ...env, SERVER_UNIT_SHARD_FILES: paths.shardFiles, TEST_PROGRESS_PATH: paths.progress,
    VITEST_RECYCLE_FORKS: '1',
    FLAKY_TESTS_PATH: paths.flaky, FLAKY_SUITE: 'server-unit', FLAKY_JOB: `server-unit shard ${index}/${total}`,
    FLAKY_SHARD_INDEX: String(index), FLAKY_SHARD_TOTAL: String(total),
    SERVER_UNIT_SHARD_INDEX: String(index), SERVER_UNIT_SHARD_TOTAL: String(total) };
  const vitest = args => spawnSync(process.execPath, [path.join(root, 'node_modules/vitest/vitest.mjs'), ...args],
    { cwd: server, env: runEnv, stdio: 'inherit' });
  const shardArgs = ['--config', 'vitest.server-unit-shard.config.ts'];
  const parallelForks = ['--fileParallelism=true', `--maxWorkers=${workers}`];
  const normalized = collected => collected.map(entry => normalizeTestFile(typeof entry === 'string' ? entry : entry.file, root)).sort();
  let before;
  let evidence;
  let phase = 'Revision inspection';
  const fail = message => ({ schemaVersion: 1, suite: 'server-unit', revision: before?.revision, status: 'failed',
    failures: [`${phase}: ${message}`], selection: { mode: 'full', filters: [], shard: { index, total } } });
  try {
    before = captureServerUnitSource(root);
    phase = 'File collection';
    if (vitest(['list', ...serverUnitSelection, '--filesOnly', `--json=${paths.collectedAll}`]).status !== 0) throw new Error('Collection failed');
    const inventory = normalized(JSON.parse(readFileSync(paths.collectedAll, 'utf8')));
    const selection = readServerUnitPlan(root, before.revision, env.SERVER_UNIT_PLAN_SHA);
    const allFiles = requiredFiles(selection, inventory);
    if (!allFiles.length) throw new Error('Server unit suite collected no files');
    phase = 'Partition';
    // Balanced by the committed main-run durations; the merge job reads the
    // same file, so the partitions it verifies are the ones taken here.
    const durations = readServerUnitDurations(root);
    const assigned = partitionTestFiles(allFiles, index, total, durations?.durationsMs ?? null);
    writeFileSync(paths.shard, JSON.stringify({ index, total, allFiles, assigned,
      weights: durations ? { generatedAt: durations.generatedAt, source: durations.source } : null }, null, 2) + '\n');
    writeFileSync(paths.shardFiles, JSON.stringify(assigned.map(entry => path.relative(server, path.join(root, entry)).split(path.sep).join('/'))) + '\n');
    if (vitest(['list', ...shardArgs, '--filesOnly', `--json=${paths.collected}`]).status !== 0) throw new Error('Shard file collection failed');
    const collected = normalized(JSON.parse(readFileSync(paths.collected, 'utf8')));
    if (JSON.stringify(collected) !== JSON.stringify(assigned)) throw new Error('Shard collection differs from its assigned partition');
    console.log(`server-unit shard ${index}/${total}: ${collected.length} of ${allFiles.length} required files`);
    phase = 'Execution';
    // Each file reports its registrations from inside the run (the progress
    // reporter's module-collected event), so the run is the only import of the
    // partition; collected-tests.json is derived from the journal below.
    // A shard remaps only the modules it loaded; scripts/lib/vitest-coverage-provider.mjs
    // leaves the untested-file crawl and every report to the merge job's
    // --merge-reports pass over the blob coverage maps.
    // --retry=1 on the command line, never in the shared server vitest config:
    // a fail-then-pass now leaves the shard green and lands in flaky-tests.json
    // instead of disappearing into a rerun. `it.fails` is incompatible with this:
    // Vitest inverts the result after the retry loop, so it always records a
    // retry-only pass. Assert the failure explicitly instead.
    const result = vitest(['run', ...shardArgs, ...parallelForks, '--retry=1',
      '--coverage.enabled=true', ...coverageProviderArgs(root),
      '--reporter=default', '--reporter=json', '--reporter=blob', `--reporter=${path.join(root, 'scripts/lib/vitest-progress-reporter.mjs')}`,
      `--reporter=${path.join(root, 'scripts/lib/vitest-flaky-reporter.mjs')}`,
      `--outputFile.json=${paths.results}`, `--outputFile.blob=${paths.blob}`]);
    phase = 'Test collection';
    writeFileSync(paths.collectedTests, JSON.stringify(collectedTestsFromJournal(readFileSync(paths.progress, 'utf8'), { root: server })) + '\n');
    // A retry-only pass warns on a pull request and fails everywhere else, so
    // the shard's own evidence carries the verdict instead of a green log line.
    const flaky = applyFlakyPolicy({ documentPath: paths.flaky, directory: flakyUpload, eventName: env.GITHUB_EVENT_NAME });
    phase = 'Execution verification';
    let after;
    let sourceError;
    try { after = testRevision(root); } catch (error) { sourceError = error.message; }
    evidence = verifyServerUnitExecution({ root, revision: before.revision, candidateRevision: env.GITHUB_SHA,
      outcome: result.status === 0 ? 'success' : 'failure', sourceAfter: after, sourceError, sourceDirty: after?.dirty,
      reportPath: paths.results, selection, shard: { index, total, allFiles }, extraFailures: flaky.failures });
  } catch (error) {
    evidence = fail(error.message);
    writeFileSync(paths.evidence, JSON.stringify(evidence, null, 2) + '\n');
  }
  return evidence;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const evidence = runServerUnitShard({ root,
    index: Number(process.env.SERVER_UNIT_SHARD_INDEX || '1'),
    total: Number(process.env.SERVER_UNIT_SHARD_TOTAL || '1'),
    workers: Number(process.env.SERVER_UNIT_WORKERS || '4') });
  for (const failure of evidence.failures) console.error(failure);
  console.log(`Server unit shard execution: ${evidence.status}`);
  process.exitCode = evidence.status === 'passed' ? 0 : 1;
}
