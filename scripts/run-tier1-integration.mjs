#!/usr/bin/env node
// Runs the Tier-1 integration gate: the explicit manifest at
// server/src/test/integration/tier1.manifest.json, unioned with every
// integration suite whose static import graph reaches a file changed since
// TIER1_BASE_SHA (the PR base, or the previous tip on push). The manifest is
// the fixed floor — money paths, intake, authorization, journeys — and the
// affected set is what stops a change deep in shared/services/email from
// merging green while its only covering suite waits for the nightly.
//
// Every manifest entry must exist on disk — a missing path is a hard error, so
// a moved or deleted suite breaks the gate instead of silently leaving it.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyFlakyPolicy, resetFlakyPublication } from './lib/flaky-policy.mjs';
import { readChangedFiles, selectIntegration } from './lib/integration-selection.mjs';
import { reconcileExecution } from './lib/test-execution-evidence.mjs';
import { integrationTestDirectories, isIntegrationTest, isPostgresIntegrationTest, reconcileDiscovery, repositoryTestFiles } from './lib/test-discovery.mjs';
import { partitionTestFiles } from './lib/test-sharding.mjs';
import { collectedTestsFromJournal } from './lib/vitest-progress-reporter.mjs';
import { readShardDurations } from './lib/server-unit-durations.mjs';
import { testRevision } from './lib/test-revision.mjs';
import { applyIntegrationPolicy, loadJevSelection, DEFAULT_PRUNE_THRESHOLD } from './lib/jev-enforcement.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(repoRoot, 'server');
const manifestPath = path.join(serverDir, 'src/test/integration/tier1.manifest.json');
const integrationDirs = integrationTestDirectories.map(dir => path.posix.relative('server', dir));
const isIntegrationPath = (file) => path.posix.normalize(file) === file && integrationDirs.some(dir => file === dir || file.startsWith(`${dir}/`));

function warn(message) {
  // `::warning::` surfaces in the GitHub checks UI; plain text everywhere else.
  console.warn(process.env.GITHUB_ACTIONS ? `::warning::${message}` : `WARNING: ${message}`);
}

// Read actual runner collection rather than interpreting include/exclude globs.
function collectIntegrationFiles(args) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'alga-affected-'));
  const output = path.join(temporary, 'files.json');
  try {
    const list = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'node_modules/vitest/vitest.mjs'), 'list', '--filesOnly', ...args, `--json=${output}`],
      { cwd: serverDir, encoding: 'utf8' },
    );
    if (list.status !== 0) throw new Error(list.stderr || 'Vitest collection failed');
    const files = JSON.parse(readFileSync(output, 'utf8'));
    if (!Array.isArray(files)) throw new Error('Missing collected file array');
    return files.map((entry) => {
      if (typeof entry.file !== 'string') throw new Error('Missing file identity');
      const file = path.relative(serverDir, path.resolve(serverDir, entry.file)).split(path.sep).join('/');
      if (!isIntegrationPath(file)) throw new Error(`Unexpected affected file: ${file}`);
      return file;
    }).filter(file => isIntegrationTest(path.relative(repoRoot, path.resolve(serverDir, file)).split(path.sep).join('/')));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function affectedSuites(base) {
  try {
    return collectIntegrationFiles(['--changed', base, ...integrationDirs]);
  } catch (error) {
    warn(`Affected collection failed; running the full integration suite. ${error.message}`);
    return null;
  }
}

function coveredByManifest(file, manifestPaths) {
  return manifestPaths.some((entry) => file === entry || file.startsWith(`${entry}/`));
}

const extraArgs = process.argv.slice(2);
const output = path.join(repoRoot, 'test-results/integration');
mkdirSync(output, { recursive: true });
const save = (name, value) => writeFileSync(path.join(output, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
for (const name of ['collected', 'collected-tests', 'discovery', 'evidence', 'results', 'flaky-tests']) save(name, null);
// The flaky journal rides along in this shard's diagnostics artifact; the copy
// the weekly report downloads is published only when something retried.
const flakyPath = path.join(output, 'flaky-tests.json');
const flakyUpload = path.join(repoRoot, 'test-results/integration-flaky');
resetFlakyPublication(flakyUpload);
// Preserve the existing metrics/report destination supplied by CI or developers.
const reportArg = extraArgs.findLast(arg => /^--outputFile(?:\.json)?=/.test(arg));
const reportPath = path.resolve(serverDir, reportArg ? reportArg.slice(reportArg.indexOf('=') + 1) : 'test-results-integration.json');
mkdirSync(path.dirname(reportPath), { recursive: true });
writeFileSync(reportPath, 'null\n');

const { paths } = JSON.parse(readFileSync(manifestPath, 'utf8'));
if (!Array.isArray(paths) || !paths.length || paths.some((entry) => typeof entry !== 'string' || !isIntegrationPath(entry))) {
  throw new Error('tier1.manifest.json requires a nonempty floor of paths inside owned integration directories');
}
const missing = paths.filter((p) => !existsSync(path.join(serverDir, p)));
if (missing.length > 0) {
  console.error('tier1.manifest.json entries not found on disk:');
  for (const p of missing) console.error(`  - ${p}`);
  console.error('Update the manifest in the same PR that moves or deletes a suite.');
  process.exit(1);
}

// Existing directories can still be empty or excluded by the actual runner.
// Verify every floor entry collects tests even when an affected/full selection
// would otherwise run unrelated files and conceal that missing coverage.
const floorFiles = collectIntegrationFiles(paths);
for (const entry of paths) {
  if (!floorFiles.some((file) => coveredByManifest(file, [entry]))) {
    throw new Error(`Tier-1 floor entry collects no tests: ${entry}`);
  }
}

const before = testRevision(repoRoot);
const base = process.env.TIER1_BASE_SHA?.trim();
const changed = readChangedFiles({ cwd: repoRoot, base, head: process.env.TIER1_HEAD_SHA || 'HEAD' });
const decision = selectIntegration(changed);
// Paths in this runner are server-relative; Jev judgments are repository-relative.
const toRepo = (file) => path.posix.normalize(path.posix.join('server', file));
const toServer = (file) => path.posix.relative('server', file);
// Direct/manual invocation still runs the manifest on documentation-only
// changes. Only the workflow's explicit selection step may skip the job.
let selection = paths;
let mode = decision.reason;
let jev = { status: 'not-applicable' };
const forceFull = process.env.INTEGRATION_FORCE_FULL === 'true';
if (forceFull) {
  selection = integrationDirs;
  mode = 'full integration suite (forced)';
} else if (decision.full && decision.harness) {
  selection = integrationDirs;
} else if (decision.shouldRun) {
  const affected = affectedSuites(base);
  if (affected === null) {
    selection = integrationDirs;
    mode = 'full integration suite (import graph unavailable)';
  } else {
    const jevPath = process.env.JEV_SELECTION_PATH;
    jev = jevPath ? loadJevSelection({ file: jevPath, revision: before.revision, mode: 'enforce' }) : { status: 'unavailable', reason: 'JEV_SELECTION_PATH is not set' };
    if (jev.missing) warn(`Jev judgment artifact unavailable (${jev.reason}); the integration lane runs without it`);
    if (jev.status === 'applied') {
      // Floor and the import graph's direct answer stay; Jev prunes graph
      // suites it is confidently unrelated to and adds suites the graph missed.
      const judged = jev.selection;
      const policy = applyIntegrationPolicy({
        floor: floorFiles.map(toRepo), affected: affected.map(toRepo), always: judged.always,
        judgments: judged.integration?.judgments ?? [], threshold: judged.threshold,
        pruneThreshold: Number(process.env.JEV_PRUNE_THRESHOLD || DEFAULT_PRUNE_THRESHOLD),
      });
      selection = policy.run.map(toServer);
      jev = { status: 'applied', threshold: policy.threshold, pruneThreshold: policy.pruneThreshold, revision: judged.head,
        graph: policy.graph.length, added: policy.added, pruned: policy.pruned };
      mode = `manifest (${paths.length} entries) + ${policy.graph.length} affected + ${policy.added.length} added by Jev, ${policy.pruned.length} pruned by Jev${decision.full ? ` (${decision.reason})` : ''}`;
      for (const entry of policy.added) console.log(`  added by Jev (p=${entry.probability.toFixed(2)}): ${toServer(entry.file)}`);
      for (const entry of policy.pruned) console.log(`  pruned by Jev (p=${entry.probability.toFixed(2)}): ${toServer(entry.file)}`);
    } else if (decision.full) {
      selection = integrationDirs;
      mode = `${decision.reason}; Jev ${jev.reason}`;
    } else {
      const extra = affected.filter((file) => !coveredByManifest(file, paths));
      selection = [...paths, ...extra];
      mode = `manifest (${paths.length} entries) + ${extra.length} affected suites vs ${base.slice(0, 10)}; Jev ${jev.reason}`;
      for (const file of extra) console.log(`  affected: ${file}`);
    }
  }
}
console.log(`tier1 gate: ${mode}`);

let evidence;
let allFiles = [];
const index = Number(process.env.INTEGRATION_SHARD_INDEX || '1');
const total = Number(process.env.INTEGRATION_SHARD_TOTAL || '1');
try {
  const complete = collectIntegrationFiles(selection).map(file => ({ file: path.join(serverDir, file) }));
  allFiles = complete.map(entry => path.relative(repoRoot, entry.file).split(path.sep).join('/')).sort();
  const candidates = repositoryTestFiles(repoRoot).filter(file => isIntegrationTest(file) && isPostgresIntegrationTest(file)).filter(file =>
    coveredByManifest(path.relative(serverDir, path.join(repoRoot, file)).split(path.sep).join('/'), selection));
  const discovery = reconcileDiscovery({ root: repoRoot, candidates, collections: [{ runner: 'integration', status: 'passed', files: complete }] });
  save('discovery', discovery);
  if (discovery.status !== 'passed') throw new Error(discovery.failures.join('\n'));
  // Balanced by the committed main-run durations; the gate reads the same file.
  const assigned = partitionTestFiles(allFiles, index, total, readShardDurations(repoRoot, 'integration')?.durationsMs ?? null);
  const filters = assigned.map(file => path.join(repoRoot, file));
  const collected = collectIntegrationFiles(filters).map(file => ({ file: path.join(serverDir, file) }));
  const actual = collected.map(entry => path.relative(repoRoot, entry.file).split(path.sep).join('/')).sort();
  if (JSON.stringify(actual) !== JSON.stringify(assigned)) throw new Error('Integration filters did not collect the exact assigned shard');
  save('collected', collected);
  if (assigned.includes('ee/tests/integration/marketplaceSharedPoolCutover.integration.test.ts')) {
    const build = spawnSync('npm', ['run', 'build:assemblyscript'], { cwd: repoRoot, stdio: 'inherit' });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error('Invoice template build failed for the shared-pool cutover rehearsal');
  }
  // Each file reports its registrations through the progress reporter as its
  // fork imports it, so the run is the only import of the shard; the inventory
  // the verifier checks is read back from the journal after the run. The
  // workflow may pass the reporter and journal path itself; one copy of each.
  const progressPath = path.join(output, 'progress.jsonl');
  writeFileSync(progressPath, 'null\n');
  const args = extraArgs.filter(arg => !/^--outputFile(?:\.json)?=/.test(arg) && arg !== '--reporter=json'
    && !/vitest-progress-reporter\.mjs$/.test(arg));
  if (!args.some(arg => arg.startsWith('--reporter'))) args.push('--reporter=default');
  args.push(`--reporter=${path.join(repoRoot, 'scripts/lib/vitest-progress-reporter.mjs')}`);
  // --retry=1 and the flaky reporter live here, never in a shared vitest config:
  // a fail-then-pass stops being an invisible rerun and becomes a recorded
  // flake, judged below by the same policy every other lane uses.
  if (!args.some(arg => arg.startsWith('--retry'))) args.push('--retry=1');
  const result = spawnSync(process.execPath,
    [path.join(repoRoot, 'node_modules/vitest/vitest.mjs'), 'run', ...filters, '--coverage.enabled=false', ...args,
      '--reporter=json', `--outputFile.json=${reportPath}`,
      `--reporter=${path.join(repoRoot, 'scripts/lib/vitest-flaky-reporter.mjs')}`],
    { cwd: serverDir, stdio: 'inherit',
      env: { ...process.env, TEST_PROGRESS_PATH: progressPath, FLAKY_TESTS_PATH: flakyPath, FLAKY_SUITE: 'integration',
        FLAKY_JOB: `integration shard ${index}/${total}`,
        FLAKY_SHARD_INDEX: String(index), FLAKY_SHARD_TOTAL: String(total) } });
  const collectedTests = collectedTestsFromJournal(readFileSync(progressPath, 'utf8'), { root: serverDir });
  save('collected-tests', collectedTests);
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  save('results', report);
  evidence = reconcileExecution({ collected, collectedTests, report, root: repoRoot,
    suite: 'integration', revision: before.revision, exitCode: result.status });
} catch (error) {
  evidence = { schemaVersion: 1, suite: 'integration', revision: before.revision, status: 'failed', failures: [error.message] };
}
const after = testRevision(repoRoot);
evidence.selection = { mode: 'selected', reason: mode, paths: selection, manifest: paths, allFiles, filters: [], shard: { index, total }, jev };
if (before.dirty || after.dirty) {
  evidence.status = 'failed';
  evidence.failures.push('Integration checkout must remain clean');
}
evidence.source = { before, after };
evidence.workingTreeDirty = Boolean(before.dirty || after.dirty);
if (before.revision !== after.revision) {
  evidence.status = 'failed';
  evidence.failures.push('Repository revision changed during integration execution');
}
const flaky = applyFlakyPolicy({ documentPath: flakyPath, directory: flakyUpload,
  eventName: process.env.GITHUB_EVENT_NAME });
if (flaky.failures.length) {
  evidence.status = 'failed';
  evidence.failures.push(...flaky.failures);
}
save('evidence', evidence);
for (const failure of evidence.failures) console.error(failure);
process.exit(evidence.status === 'passed' ? 0 : 1);
