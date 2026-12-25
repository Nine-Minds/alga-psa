#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planTestPartition } from './lib/test-sharding.mjs';
import { normalizeTestFile, reconcileExecution } from './lib/test-execution-evidence.mjs';
import { isWorkspaceDbTest, reconcileDiscovery, repositoryTestFiles } from './lib/test-discovery.mjs';
import { collectedTestsFromJournal } from './lib/vitest-progress-reporter.mjs';
import { testRevision } from './lib/test-revision.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cwd = path.join(root, 'server');
const output = path.join(root, 'test-results/workspace-db');
mkdirSync(output, { recursive: true });
const collectedPath = path.join(output, 'collected.json');
const reportPath = path.join(output, 'results.json');
const testsPath = path.join(output, 'collected-tests.json');
const progressPath = path.join(output, 'progress.jsonl');
const evidencePath = path.join(output, 'evidence.json');
const discoveryPath = path.join(output, 'discovery.json');
// A checkout running this lane locally pins its own Postgres with TEST_DB_PORT;
// CI sets the DB_* contract itself.
if (process.env.TEST_DB_PORT) {
  const secret = (name) => readFileSync(path.join(root, 'secrets', name), 'utf8').trim();
  process.env.DB_HOST = '127.0.0.1';
  process.env.DB_PORT = process.env.TEST_DB_PORT;
  process.env.DB_USER_ADMIN = 'postgres';
  process.env.DB_PASSWORD_ADMIN = secret('postgres_password');
  process.env.DB_USER_SERVER = 'app_user';
  process.env.DB_PASSWORD_SERVER = secret('db_password_server');
}
const databaseName = process.env.TEST_DB_NAME || process.env.DB_NAME_SERVER || 'test_database';
// Remove stale evidence even if the next process cannot start.
for (const file of [collectedPath, testsPath, progressPath, reportPath, evidencePath, discoveryPath]) writeFileSync(file, 'null\n');
const env = {
  ...process.env,
  REQUIRE_DB: '1', SKIP_DB_TESTS: '', REAL_REDIS: '1',
  // These opt-in suites use an explicit connection contract rather than the
  // regular DB_* helpers. Point them at the same isolated migrated database.
  TASK_DESCRIPTION_DB_TESTS: '1',
  HOUR_BLOCK_DB_TESTS: '1',
  HOUR_BLOCK_DB_HOST: process.env.DB_HOST || '127.0.0.1',
  HOUR_BLOCK_DB_PORT: process.env.DB_PORT || '5432',
  // Migration up/down creates and drops its marker table, so use the same
  // schema owner as the migration runner. Application credentials intentionally
  // lack CREATE on public in CI; normal action tests still use app_user.
  HOUR_BLOCK_DB_USER: process.env.DB_USER_ADMIN || 'postgres',
  HOUR_BLOCK_DB_PASSWORD: process.env.DB_PASSWORD_ADMIN || '',
  HOUR_BLOCK_DB_NAME: databaseName,
  TEST_DB_NAME: databaseName,
  DB_NAME_SERVER: databaseName,
  // App-credential opt-in suites share one connection contract under their own prefix.
  ...Object.fromEntries([
    'ACCOUNTING_SYNC', 'OUTBOUND_DIAG', 'INVOICE_LIFECYCLE', 'CONTRACT_LINE_SAVE',
    'BILLING_FREQUENCY_CADENCE',
  ].flatMap((prefix) => [
    [`${prefix}_DB_TESTS`, '1'],
    [`${prefix}_DB_HOST`, process.env.DB_HOST || '127.0.0.1'],
    [`${prefix}_DB_PORT`, process.env.DB_PORT || '5432'],
    [`${prefix}_DB_USER`, process.env.DB_USER_SERVER || 'app_user'],
    [`${prefix}_DB_PASSWORD`, process.env.DB_PASSWORD_SERVER || ''],
    [`${prefix}_DB_NAME`, databaseName],
  ])),
};
const run = (args) => spawnSync(process.execPath, [path.join(root, 'node_modules/vitest/vitest.mjs'), ...args], { cwd, env, stdio: 'inherit' });
const requestedFilters = process.argv.slice(2);
const filters = requestedFilters.map((filter) => {
  if (filter.startsWith('-')) return filter;
  const repositoryPath = path.resolve(root, filter);
  return existsSync(repositoryPath) ? path.relative(cwd, repositoryPath) : filter;
});
const args = ['--config', 'vitest.workspace-db.config.ts', ...filters];
let selection = { mode: requestedFilters.length ? 'filtered' : 'full', filters: requestedFilters };
let before;
let evidence;
let phase = 'Revision inspection';
try {
  before = testRevision(root);
  phase = 'File collection';
  const collection = run(['list', ...args, '--filesOnly', `--json=${collectedPath}`]);
  if (collection.status !== 0) throw new Error(`Collection failed (exit ${collection.status})`);
  let collected = JSON.parse(readFileSync(collectedPath, 'utf8'));
  if (!Array.isArray(collected) || !collected.length) throw new Error('Workspace DB suite collected no files');
  // A full invocation checks the repository independently of the runner's
  // globs. A developer's explicit file filter is recorded as partial coverage.
  const candidates = filters.length
    ? collected.map((entry) => typeof entry === 'string' ? entry : entry.file)
    : repositoryTestFiles(root).filter(isWorkspaceDbTest);
  phase = 'Discovery reconciliation';
  const discovery = reconcileDiscovery({ root, candidates, collections: [{ runner: 'workspace-db', status: 'passed', files: collected }] });
  writeFileSync(discoveryPath, JSON.stringify(discovery, null, 2) + '\n');
  if (discovery.status !== 'passed') throw new Error(discovery.failures.join('\n'));
  if (process.env.DB_TEST_SHARD !== undefined) {
    if (requestedFilters.length) throw new Error('Cannot combine a database shard with file filters');
    const plan = planTestPartition(candidates, process.env.DB_TEST_SHARD);
    selection = plan.selection;
    const assigned = new Set(plan.files);
    collected = collected.filter(entry => assigned.has(normalizeTestFile(typeof entry === 'string' ? entry : entry.file, root)));
    writeFileSync(collectedPath, JSON.stringify(collected, null, 2) + '\n');
    args.push(...plan.files.map(file => path.resolve(root, file)));
  }
  // Keep independent file discovery. Capture names as each module registers
  // with Vitest before execution, avoiding a second import of every DB suite.
  console.log(`Workspace DB suite: ${collected.length} required files`);
  phase = 'Execution';
  env.TEST_PROGRESS_PATH = progressPath;
  const result = run(['run', ...args, '--reporter=default', '--reporter=json', `--outputFile.json=${reportPath}`,
    `--reporter=${path.join(root, 'scripts/lib/vitest-progress-reporter.mjs')}`]);
  const collectedTests = collectedTestsFromJournal(readFileSync(progressPath, 'utf8'), { root: cwd });
  writeFileSync(testsPath, JSON.stringify(collectedTests, null, 2) + '\n');
  let report;
  try { report = JSON.parse(readFileSync(reportPath, 'utf8')); } catch { report = null; }
  evidence = reconcileExecution({ collected, collectedTests, report, root, suite: 'workspace-db', revision: before.revision, exitCode: result.status });
} catch (error) {
  evidence = { schemaVersion: 1, suite: 'workspace-db', revision: before?.revision, status: 'failed', failures: [`${phase}: ${error.message}`] };
}
evidence.selection = selection;
try {
  const after = testRevision(root);
  evidence.source = { before, after };
  evidence.workingTreeDirty = Boolean(before?.dirty || after.dirty);
  if (before?.revision !== after.revision) {
    evidence.status = 'failed';
    evidence.failures.push('Repository revision changed during testing');
  }
} catch (error) {
  evidence.status = 'failed';
  evidence.failures.push(error.message);
}
writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
for (const failure of evidence.failures) console.error(failure);
process.exit(evidence.status === 'passed' ? 0 : 1);
