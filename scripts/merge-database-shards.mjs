#!/usr/bin/env node
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { citusRuntimeFiles } from './lib/citus-runtime-inventory.mjs';
import { isWorkspaceDbTest, reconcileDiscovery, repositoryTestFiles } from './lib/test-discovery.mjs';
import { compareExecutionEvidence, reconcileExecution } from './lib/test-execution-evidence.mjs';
import { testRevision } from './lib/test-revision.mjs';
import { partitionTestFiles, reconcileTestShards } from './lib/test-sharding.mjs';

// Reconstruct the full bundle consumed by the independent gates, repository
// inventory and shadow comparison. A complete failing run still carries its
// assertion failures. Missing partitions must never look like a full run.
export function mergeDatabaseShards({ root, suite, revision, candidates, total, input, output, jobResult }) {
  const names = Array.from({ length: total }, (_, i) => suite + '-shard-' + (i + 1));
  if (!isDeepStrictEqual(readdirSync(input).sort(), [...names].sort())) throw new Error('Missing or unexpected database shard');
  const collected = [], collectedTests = [], shards = [], journals = [];
  const report = { success: true, numTotalTests: 0, numRuntimeErrorTestSuites: 0, testResults: [] };
  const inventory = [...candidates].sort();
  for (const [position, name] of names.entries()) {
    const read = file => readFileSync(path.join(input, name, file), 'utf8');
    const json = file => JSON.parse(read(file + '.json'));
    const evidence = json('evidence');
    const { selection, source } = evidence;
    if (evidence.schemaVersion !== 1 || evidence.suite !== suite || evidence.revision !== revision ||
        selection?.mode !== 'partition' || selection.shard?.index !== position + 1 || selection.shard.total !== total ||
        !isDeepStrictEqual(selection.filters, []) || !isDeepStrictEqual(selection.allFiles, inventory)) {
      throw new Error(name + ': wrong suite, revision or partition');
    }
    if (evidence.workingTreeDirty !== false || !['before', 'after'].every(phase =>
      source?.[phase]?.revision === revision && source[phase].dirty === false && isDeepStrictEqual(source[phase].changes, []))) {
      throw new Error(name + ': missing, dirty or stale source');
    }
    const raw = { collected: json('collected'), collectedTests: json('collected-tests'), report: json('results') };
    const checked = reconcileExecution({ root, suite, revision, ...raw, exitCode: evidence.status === 'passed' ? 0 : 1 });
    const errors = compareExecutionEvidence(evidence, checked, name);
    if (errors.length) throw new Error(errors.join('\n'));
    const required = partitionTestFiles(inventory, position + 1, total);
    if (!isDeepStrictEqual([...checked.expectedFiles].sort(), required) ||
        !isDeepStrictEqual([...checked.executedFiles].sort(), required)) {
      throw new Error(name + ': raw report does not cover exactly its assigned files');
    }
    shards.push(evidence);
    collected.push(...raw.collected);
    collectedTests.push(...raw.collectedTests);
    report.success &&= checked.status === 'passed';
    report.numTotalTests += raw.report.numTotalTests;
    report.numRuntimeErrorTestSuites += raw.report.numRuntimeErrorTestSuites ?? 0;
    report.testResults.push(...raw.report.testResults);
    if (suite === 'workspace-db') {
      const journal = read('progress.jsonl');
      const start = JSON.parse(journal.split('\n', 1)[0]);
      if (start.event !== 'initialized' || start.revision !== revision || start.root !== path.join(root, 'server')) {
        throw new Error(name + ': wrong progress journal');
      }
      journals.push(journal.trimEnd() + '\n');
    }
  }
  const gate = reconcileTestShards({ shards, suite, revision, mode: 'partition', total, jobResult });
  const discovery = reconcileDiscovery({ root, candidates, collections: [{ runner: suite, status: 'passed', files: collected }] });
  const evidence = reconcileExecution({ root, suite, revision, collected, collectedTests, report, exitCode: gate.status === 'passed' ? 0 : 1 });
  evidence.failures.push(...gate.failures, ...discovery.failures);
  evidence.status = evidence.failures.length ? 'failed' : 'passed';
  evidence.source = shards[0].source;
  evidence.workingTreeDirty = false;
  evidence.selection = { mode: 'full', filters: [] };
  mkdirSync(output, { recursive: true });
  for (const [key, data] of Object.entries({ collected, 'collected-tests': collectedTests, results: report, discovery, evidence })) {
    writeFileSync(path.join(output, key + '.json'), JSON.stringify(data, null, 2) + '\n');
  }
  if (journals.length) writeFileSync(path.join(output, 'progress.jsonl'), journals.join(''));
  return evidence;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const { revision, dirty } = testRevision(root);
  if (dirty || revision !== process.env.GITHUB_SHA) throw new Error('Database gate checkout is dirty or stale');
  const [, , suite, output] = process.argv;
  if (!['workspace-db', 'citus-runtime'].includes(suite)) throw new Error('Unknown database suite');
  const candidates = suite === 'workspace-db' ? repositoryTestFiles(root).filter(isWorkspaceDbTest) : citusRuntimeFiles;
  const evidence = mergeDatabaseShards({ root, suite, revision, candidates, total: 2,
    input: path.join(root, 'test-results', suite + '-shards'), output: path.resolve(root, output),
    jobResult: process.env.DB_SHARD_RESULT || 'missing' });
  for (const failure of evidence.failures) console.error(failure);
  if (evidence.status !== 'passed') process.exitCode = 1;
}
