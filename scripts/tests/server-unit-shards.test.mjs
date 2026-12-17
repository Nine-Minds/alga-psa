import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { coverageProviderArgs } from '../run-server-unit-shard.mjs';

const repository = fileURLToPath(new URL('../../', import.meta.url));

// Drives the real shard runner, merge script, `vitest --merge-reports` and both
// verifiers over an isolated fixture repository, the same sequence the
// server-unit and server-unit-complete CI jobs execute.
test('server unit shards partition, reunite and verify for full and selected runs', { timeout: 180000 }, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'alga-server-unit-shards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ['scripts/lib', 'server/src/test/unit']) mkdirSync(path.join(root, directory), { recursive: true });
  for (const file of [
    'scripts/run-server-unit-shard.mjs', 'scripts/merge-server-unit-shards.mjs',
    'scripts/verify-server-unit-execution.mjs', 'scripts/verify-server-unit-aggregate.mjs',
    'scripts/lib/impact-ranking.mjs', 'scripts/lib/server-unit-plan.mjs', 'scripts/lib/test-execution-evidence.mjs', 'scripts/lib/test-sharding.mjs', 'scripts/lib/test-revision.mjs',
    'scripts/lib/vitest-progress-reporter.mjs', 'scripts/lib/vitest-flaky-reporter.mjs',
    'scripts/lib/flaky-policy.mjs', 'scripts/lib/flaky-error.mjs', 'scripts/lib/test-discovery.mjs',
    'scripts/lib/candidate-execution-artifacts.mjs', 'scripts/lib/candidate-execution-gate.mjs',
    'scripts/lib/node-test-execution.mjs', 'scripts/lib/playwright-execution-evidence.mjs',
    'scripts/lib/jsdom-test-globs.mjs', 'scripts/lib/vitest-coverage-provider.mjs',
    'scripts/lib/impact-inputs.mjs', 'scripts/lib/impact-child.mjs', 'scripts/lib/server-unit-durations.mjs',
    'server/vitest.server-unit-shard.config.ts',
  ]) cpSync(path.join(repository, file), path.join(root, file));
  symlinkSync(path.join(repository, 'server/node_modules'), path.join(root, 'server/node_modules'), 'dir');
  // The shard config splits its partition into a jsdom and a node project; the
  // config below resolves tinyglobby from the repository root to do it.
  symlinkSync(path.join(repository, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  writeFileSync(path.join(root, '.gitignore'), 'node_modules/\ntest-results/\ncoverage/\nserver/test-results.json\n');
  // Mirrors the real server config's shape: the jsdom/node projects have to be
  // here too, because `vitest --merge-reports` replays a blob against the
  // project names the producing run used and silently reports zero tests when
  // the replaying config has none of them.
  writeFileSync(path.join(root, 'server/vitest.config.ts'), [
    "import path from 'node:path';",
    "import { globSync } from 'tinyglobby';",
    "import { environmentProjects, partitionByEnvironment } from '../scripts/lib/jsdom-test-globs.mjs';",
    "const include = ['src/test/unit/**/*.test.ts'];",
    "const exclude = ['**/node_modules/**'];",
    "const files = globSync(include, { dot: true, cwd: __dirname, ignore: exclude, expandDirectories: false });",
    // Like the server config, allow jsdom to load the provider outside server/.
    `export default { server: { fs: { allow: [path.resolve(__dirname, '..')] } }, test: { ...${JSON.stringify({
      globals: true, environment: 'node', pool: 'forks',
      fileParallelism: false, isolate: true,
      coverage: { provider: 'v8', enabled: false, reporter: ['text-summary'], include: ['src/**/*.ts'] },
    })}, ...(process.env.VITEST_RECYCLE_FORKS === '1' ? {} : { maxWorkers: 1 }), include, exclude,`,
    '  projects: environmentProjects(partitionByEnvironment(files, __dirname)) } };',
  ].join('\n'));
  writeFileSync(path.join(root, 'server/src/lib.ts'), 'export const double = (value: number) => value * 2;\n');
  // Loaded by no test: only the merge job's crawl can put it in the report.
  writeFileSync(path.join(root, 'server/src/untested.ts'), 'export const triple = (value: number) => value * 3;\n');
  writeFileSync(path.join(root, 'server/policy.json'), '{"allowed":true}');
  writeFileSync(path.join(root, 'server/audit.cjs'), [
    "const { execFileSync } = require('node:child_process');",
    "process.stdout.write(execFileSync(process.execPath, ['read.cjs'], { cwd: 'src' }));",
  ].join('\n'));
  writeFileSync(path.join(root, 'server/src/read.cjs'), [
    "const fs = require('node:fs');",
    "fs.readdirSync('.');",
    "process.stdout.write(fs.readFileSync('../policy.json'));",
    "if (!JSON.parse(fs.readFileSync('../policy.json')).allowed) process.exitCode = 2;",
  ].join('\n'));
  for (const [index, behavior] of ['creates', 'updates', 'deletes'].entries()) {
    writeFileSync(path.join(root, `server/src/test/unit/${behavior}.test.ts`),
      (index === 0 ? [
        '// @vitest-environment jsdom',
        "import { execSync } from 'node:child_process';",
        "import { readdir } from 'node:fs/promises';",
        "test('reads policy in a DOM worker', async () => {",
        "  expect(document.body).toBeDefined();",
        "  expect(JSON.parse(execSync('node audit.cjs', { encoding: 'utf8' })).allowed).toBe(true);",
        "  expect(await readdir('src')).toContain('lib.ts');",
        '});',
        '',
      ].join('\n') : '') +
      `import { double } from '../../lib';\ntest('${behavior} an item', () => expect(double(${index})).toBe(${index * 2}));\n`);
  }
  // Committed main-run durations balance the shards; these weigh the four files
  // so that the balanced split is creates+recovers / deletes+updates, the same
  // sets the modulo split gives, which the assertions below rely on.
  writeFileSync(path.join(root, 'scripts/server-unit-durations.json'), JSON.stringify({ schemaVersion: 1,
    generatedAt: '2026-11-05T07:41:40.000Z', source: { runId: 41983121491 }, files: 4,
    durationsMs: { 'server/src/test/unit/creates.test.ts': 40, 'server/src/test/unit/deletes.test.ts': 30,
      'server/src/test/unit/updates.test.ts': 20, 'server/src/test/unit/recovers.test.ts': 10 } }));
  // Fails its first attempt only. The marker lives in gitignored test-results/
  // so the deliberate flake cannot dirty the fixture checkout. Sorted, this
  // file falls to shard 1.
  const marker = JSON.stringify(path.join(root, 'test-results/flaky-marker'));
  writeFileSync(path.join(root, 'server/src/test/unit/recovers.test.ts'), [
    "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "import { double } from '../../lib';",
    "test('recovers on retry', () => {",
    `  if (!existsSync(${marker})) {`,
    `    mkdirSync(path.dirname(${marker}), { recursive: true });`,
    `    writeFileSync(${marker}, 'attempted');`,
    "    throw new Error('deliberate first-attempt failure');",
    '  }',
    '  expect(double(2)).toBe(4);',
    '});',
  ].join('\n') + '\n');
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init'); git('add', '.');
  git('-c', 'user.name=Test fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Create isolated shard fixture');
  const revision = git('rev-parse', 'HEAD');
  // The flaky policy reads the event, so it is pinned rather than inherited from
  // whatever run is executing this test.
  const env = { ...process.env, CI: '1', GITHUB_SHA: revision, GITHUB_RUN_ID: '', GITHUB_RUN_ATTEMPT: '',
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_HEAD_REF: 'feature/flakes', GITHUB_REF_NAME: '',
    SKIP_DB_TESTS: '1', DB_USER_ADMIN: '', DB_PASSWORD_ADMIN: '',
    SERVER_UNIT_SHARD_TOTAL: '2', SERVER_UNIT_WORKERS: '2',
    TEST_IMPACT_JOURNAL: '../test-results/server-coverage/impact.jsonl' };
  delete env.SERVER_UNIT_PLAN_SHA;
  const node = (args, extra = {}, timeout = 60000) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout, env: { ...env, ...extra } });
  const shards = path.join(root, 'test-results/server-unit-shards');
  const readJson = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'));

  for (const index of [1, 2]) {
    const result = node(['scripts/run-server-unit-shard.mjs'], { SERVER_UNIT_SHARD_INDEX: String(index) });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const evidence = readJson('test-results/server-coverage/evidence.json');
    assert.equal(evidence.status, 'passed');
    assert.deepEqual(evidence.selection.shard, { index, total: 2 });
    assert.equal(evidence.selection.allFiles.length, 4);
    assert.equal(evidence.expectedFiles.length, 2);
    const shard = readJson('test-results/server-coverage/shard.json');
    assert.deepEqual(shard.weights, { generatedAt: '2026-11-05T07:41:40.000Z', source: { runId: 41983121491 } });
    assert.deepEqual(shard.assigned, index === 1
      ? ['server/src/test/unit/creates.test.ts', 'server/src/test/unit/recovers.test.ts']
      : ['server/src/test/unit/deletes.test.ts', 'server/src/test/unit/updates.test.ts']);
    const trace = readFileSync(path.join(root, 'test-results/server-coverage/impact.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(trace.map(row => row.test).sort(), shard.assigned);
    for (const { test, hits, inputs } of trace) {
      assert.ok(!inputs.files.includes('server/policy.json'));
      assert.equal(!!inputs.child?.files.includes('server/policy.json'), test.endsWith('creates.test.ts'));
      if (test.endsWith('creates.test.ts')) {
        assert.ok(inputs.child.files.includes('server/audit.cjs'));
        assert.ok(inputs.child.files.includes('server/src/read.cjs'));
        assert.ok(inputs.child.directories.includes('server/src'));
      }
      if (test.endsWith('creates.test.ts')) assert.ok(inputs.directories.includes('server/src'));
      assert.equal(hits.some(([file]) => file === 'server/src/untested.ts'), false);
      if (!test.endsWith('recovers.test.ts')) {
        assert.ok(hits.some(([file, ...names]) => file === 'server/src/lib.ts' && names.includes('double')));
      }
    }
    assert.ok(existsSync(path.join(root, 'test-results/server-coverage/blob.json')));
    // The shard's map holds what it loaded; the untested crawl and the report
    // belong to the merge below.
    assert.doesNotMatch(readFileSync(path.join(root, 'test-results/server-coverage/blob.json'), 'utf8'), /untested\.ts/);
    assert.doesNotMatch(result.stdout, /Coverage report from/);
    assert.equal(existsSync(path.join(root, 'server/coverage')), false);
    // On a pull request the retried file leaves the shard green with a warning
    // naming it; flaky-tests.json is the only record its first attempt failed.
    const flaky = readJson('test-results/server-coverage/flaky-tests.json');
    assert.deepEqual({ ...flaky, tests: undefined }, { schemaVersion: 1, suite: 'server-unit',
      job: `server-unit shard ${index}/2`, shard: { index, total: 2 }, revision, runId: null, runAttempt: null,
      eventName: 'pull_request', branch: 'feature/flakes', tests: undefined });
    assert.equal(/::warning::Flaky test passed only on retry: src\/test\/unit\/recovers\.test\.ts > recovers on retry — deliberate first-attempt failure/
      .test(result.stderr), index === 1, result.stderr);
    assert.deepEqual(flaky.tests, index === 1
      ? [{ testId: 'src/test/unit/recovers.test.ts > recovers on retry', file: 'src/test/unit/recovers.test.ts',
        name: 'recovers on retry', retryCount: 1, error: 'deliberate first-attempt failure' }]
      : []);
    // Only the shard that retried publishes the upload copy the weekly report
    // downloads, and shard 2 must not inherit shard 1's.
    const uploaded = path.join(root, 'test-results/server-unit-flaky/flaky-tests.json');
    assert.equal(existsSync(uploaded), index === 1);
    if (index === 1) assert.deepEqual(JSON.parse(readFileSync(uploaded, 'utf8')), flaky);
    cpSync(path.join(root, 'test-results/server-coverage'), path.join(shards, `server-unit-shard-${index}`), { recursive: true });
  }
  // The CLI must predict before ingesting these results. A first run can
  // produce a baseline but cannot score itself with its own coverage.
  const shadow = node([path.join(repository, 'scripts/test-impact.mjs'), '--shards', shards], { GITHUB_STEP_SUMMARY: '' });
  assert.equal(shadow.status, 0, shadow.stdout + shadow.stderr);
  const prediction = readJson('test-results/test-impact/prediction.json');
  assert.equal(prediction.baseline, null);
  assert.equal(prediction.plans.combined.length, 4);
  const observation = readJson('test-results/test-impact/observation.json');
  assert.deepEqual(observation.retried, ['server/src/test/unit/recovers.test.ts']);
  assert.deepEqual(observation.failed, []);
  assert.equal(observation.results.combined.detected, null);
  assert.ok(observation.results.combined.totalMs > 0);
  const state = readJson('test-results/test-impact/state.json');
  assert.equal(state.revision, revision);
  assert.equal(Object.keys(state.hits).length, 4);
  assert.ok(state.inputs['server/src/test/unit/creates.test.ts'].child.files.includes('server/policy.json'));
  // The same retry-only pass on a push to main fails the shard's own execution
  // verification instead of warning (PRD.md:99, flaky-retry-policy.md).
  rmSync(path.join(root, 'test-results/flaky-marker'));
  const onPush = node(['scripts/run-server-unit-shard.mjs'],
    { SERVER_UNIT_SHARD_INDEX: '1', GITHUB_EVENT_NAME: 'push', GITHUB_HEAD_REF: '', GITHUB_REF_NAME: 'main' });
  assert.equal(onPush.status, 1, onPush.stdout + onPush.stderr);
  const pushed = readJson('test-results/server-coverage/evidence.json');
  assert.equal(pushed.status, 'failed');
  assert.deepEqual(pushed.failures, ['retry-only pass on push run: src/test/unit/recovers.test.ts > recovers on retry — deliberate first-attempt failure']);
  const pushedFlaky = readJson('test-results/server-coverage/flaky-tests.json');
  assert.deepEqual([pushedFlaky.eventName, pushedFlaky.branch], ['push', 'main']);
  assert.equal(existsSync(path.join(root, 'test-results/server-unit-flaky/flaky-tests.json')), true);

  // A dirty checkout must be refused before any file is collected.
  writeFileSync(path.join(root, 'stray.txt'), 'stray');
  const dirty = node(['scripts/run-server-unit-shard.mjs'], { SERVER_UNIT_SHARD_INDEX: '1' });
  assert.equal(dirty.status, 1);
  assert.ok(readJson('test-results/server-coverage/evidence.json').failures.some(message => message.includes('dirty before collection')));
  rmSync(path.join(root, 'stray.txt'));

  const merge = (extra = {}) => node(['scripts/merge-server-unit-shards.mjs'], { SERVER_UNIT_JOB_RESULT: 'success', ...extra });
  let merged = merge();
  assert.equal(merged.status, 0, merged.stdout + merged.stderr);
  const aggregate = readJson('test-results/server-coverage/shard-aggregate.json');
  assert.equal(aggregate.status, 'passed');
  assert.equal(aggregate.counts.passed, 5);
  assert.deepEqual(readdirSync(path.join(root, 'test-results/server-unit-blobs')).sort(), ['blob-1.json', 'blob-2.json']);
  assert.equal(readJson('test-results/server-coverage/collected.json').length, 4);
  assert.equal(readJson('test-results/server-coverage/collected-tests.json').length, 5);
  assert.equal(readJson('test-results/server-coverage/source-before.json').revision, revision);

  const vitest = path.join(root, 'node_modules/vitest/vitest.mjs');
  const mergeReports = environment => spawnSync(process.execPath, [vitest, 'run', '--merge-reports', '../test-results/server-unit-blobs',
    '--coverage.enabled=true', ...coverageProviderArgs(root),
    '--coverage.reporter=json-summary', '--reporter=json', '--outputFile.json=./test-results.json'],
  { cwd: path.join(root, 'server'), encoding: 'utf8', timeout: 60000, env: environment });
  const replay = mergeReports(env);
  assert.equal(replay.status, 0, replay.stdout + replay.stderr);
  const report = readJson('server/test-results.json');
  assert.equal(report.numTotalTests, 5);
  const summary = readJson('server/coverage/coverage-summary.json');
  assert.equal(summary.total.lines.covered > 0, true);
  // The merged report is what the stock provider rendered: the loaded module
  // with its hits, and the file no shard loaded at zero.
  // Keyed by the resolved absolute path, which on macOS is /private/var for a /var tmpdir.
  const linesOf = file => Object.entries(summary).find(([key]) => key.endsWith(`/${file}`))?.[1].lines;
  assert.equal(linesOf('server/src/lib.ts').covered > 0, true, JSON.stringify(Object.keys(summary)));
  assert.deepEqual(linesOf('server/src/untested.ts'), { total: 1, covered: 0, skipped: 0, pct: 0 }, JSON.stringify(Object.keys(summary)));

  const verified = node(['scripts/verify-server-unit-execution.mjs'], { SERVER_UNIT_RUN_OUTCOME: 'success' });
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  const evidence = readJson('test-results/server-coverage/evidence.json');
  assert.equal(evidence.status, 'passed');
  assert.equal(evidence.counts.passed, 5);
  assert.deepEqual(evidence.selection, { mode: 'full', filters: [] });

  const gate = node(['scripts/verify-server-unit-aggregate.mjs'], { SERVER_UNIT_JOB_RESULT: 'success', SERVER_UNIT_INPUT_DIR: '.' });
  assert.equal(gate.status, 0, gate.stdout + gate.stderr);
  assert.equal(readJson('test-results/server-unit-gate/aggregate.json').status, 'passed');

  // The reunion refuses missing, duplicated, failed and tampered partitions.
  const backup = path.join(root, 'test-results/shard-backup');
  cpSync(shards, backup, { recursive: true });
  const restore = () => { rmSync(shards, { recursive: true }); cpSync(backup, shards, { recursive: true }); };
  const change = (index, file, mutate) => {
    const target = path.join(shards, `server-unit-shard-${index}/${file}.json`);
    const data = JSON.parse(readFileSync(target, 'utf8'));
    mutate(data);
    writeFileSync(target, JSON.stringify(data));
  };
  const failures = (extra = {}) => {
    merged = merge(extra);
    assert.equal(merged.status, 1);
    return readJson('test-results/server-coverage/shard-aggregate.json').failures;
  };
  for (const jobResult of ['failure', 'cancelled', 'skipped']) assert.ok(failures({ SERVER_UNIT_JOB_RESULT: jobResult }).some(message => message.includes(jobResult)));
  rmSync(path.join(shards, 'server-unit-shard-2'), { recursive: true });
  assert.ok(failures().some(message => message.includes('Missing shard 2')));
  restore();
  change(2, 'evidence', data => { data.selection.shard.index = 1; });
  assert.ok(failures().some(message => message.includes('Duplicate shard 1')));
  restore();
  change(1, 'results', data => { data.testResults[0].assertionResults[0].status = 'pending'; });
  assert.ok(failures().some(message => message.includes('pending:')));
  restore();
  change(1, 'evidence', data => { data.counts.passed = 100; });
  assert.ok(failures().some(message => message.includes('count disagrees')));
  restore();
  // Even internally consistent passing raw reports cannot impersonate another partition.
  for (const file of ['collected', 'collected-tests', 'results']) {
    cpSync(path.join(shards, `server-unit-shard-2/${file}.json`), path.join(shards, `server-unit-shard-1/${file}.json`));
  }
  assert.ok(failures().some(message => message.includes('disagrees with its raw report')));
  restore();
  rmSync(path.join(shards, 'server-unit-shard-1/blob.json'));
  assert.ok(failures().some(message => message.includes('no blob report')));

  // A second revision only touches the policy. Plan before running the two
  // partitions, prove the aggregate and retain the other tests' runtime edges.
  writeFileSync(path.join(root, 'server/policy.json'), '{"allowed":true,"version":2}');
  git('-c', 'user.name=Test fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-am', 'Change a subprocess input');
  const next = git('rev-parse', 'HEAD');
  const planner = path.join(repository, 'scripts/server-unit-impact.mjs');
  const runEnv = { GITHUB_SHA: next, IMPACT_BASE: revision, GITHUB_STEP_SUMMARY: '',
    GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };
  const ok = result => assert.equal(result.status, 0, result.stdout + result.stderr);
  const planPath = 'test-results/test-impact/prediction.json';
  // A full plan uses recent measurements. Make updates the longest file so
  // the first shard must differ from its committed assignment above.
  const longest = 'server/src/test/unit/updates.test.ts';
  const durations = Object.fromEntries(Object.keys(state.durations).map(file => [file, file === longest ? 100 : 1]));
  const statePath = path.join(root, 'test-results/test-impact/state.json');
  writeFileSync(statePath, JSON.stringify({ ...state, durations }));
  ok(node([planner, 'plan'], { ...runEnv, SERVER_UNIT_SHARD_TOTAL: '4' }));
  const full = readJson(planPath);
  assert.deepEqual(full.shardDurations, durations);
  const fullEnv = { ...runEnv, SERVER_UNIT_PLAN_SHA: createHash('sha256').update(readFileSync(path.join(root, planPath))).digest('hex') };
  writeFileSync(statePath, JSON.stringify(state));
  for (const index of [1, 2]) {
    ok(node(['scripts/run-server-unit-shard.mjs'], { ...fullEnv, SERVER_UNIT_SHARD_INDEX: String(index) }));
    const partition = readJson('test-results/server-coverage/shard.json');
    assert.equal(partition.weights.source.revision, revision);
    if (index === 1) assert.deepEqual(partition.assigned, [longest]);
    cpSync(path.join(root, 'test-results/server-coverage'), path.join(shards, 'server-unit-shard-' + index), { recursive: true });
  }
  ok(merge(fullEnv));
  assert.equal(readJson('test-results/server-coverage/shard-aggregate.json').counts.passed, 5);
  full.shardDurations[longest] = 1;
  writeFileSync(path.join(root, planPath), JSON.stringify(full));
  assert.notEqual(merge(fullEnv).status, 0);

  ok(node([planner, 'plan'], runEnv));
  const plan = readJson(planPath);
  assert.equal(plan.rows.length, 4);
  assert.equal(plan.shardDurations, undefined);
  assert.equal(plan.plans.combined.length, 2);
  assert.ok(plan.plans.budget5.includes('server/src/test/unit/creates.test.ts'));
  runEnv.SERVER_UNIT_PLAN_SHA = createHash('sha256').update(readFileSync(path.join(root, planPath))).digest('hex');
  for (const index of [1, 2]) {
    ok(node(['scripts/run-server-unit-shard.mjs'], { ...runEnv, SERVER_UNIT_SHARD_INDEX: String(index) }));
    const ev = readJson('test-results/server-coverage/evidence.json');
    assert.equal(ev.selection.mode, 'impact');
    assert.equal(ev.executedFiles.length, 1);
    cpSync(path.join(root, 'test-results/server-coverage'), path.join(shards, 'server-unit-shard-' + index), { recursive: true });
  }
  ok(merge(runEnv));
  ok(mergeReports({ ...env, ...runEnv, SERVER_UNIT_COVERAGE_SCOPE: 'impact' }));
  assert.equal(readJson('test-results/server-coverage/collected-all.json').length, 4);
  assert.equal(readJson('test-results/server-coverage/collected.json').length, 2);
  assert.ok(!Object.keys(readJson('server/coverage/coverage-summary.json')).some(k => k.endsWith('/src/untested.ts')));
  ok(node(['scripts/verify-server-unit-execution.mjs'], { ...runEnv, SERVER_UNIT_RUN_OUTCOME: 'success' }));
  const gateEnv = { ...runEnv, SERVER_UNIT_JOB_RESULT: 'success', SERVER_UNIT_INPUT_DIR: '.' };
  ok(node(['scripts/verify-server-unit-aggregate.mjs'], gateEnv));
  const verdict = readJson('test-results/server-unit-gate/aggregate.json');
  assert.equal(verdict.selection.selected, 2);
  assert.equal(verdict.selection.inventory, 4);
  assert.equal(node(['scripts/verify-server-unit-aggregate.mjs'], { ...gateEnv, SERVER_UNIT_PLAN_SHA: 'bad' }).status, 1);
  ok(node([planner, 'observe'], runEnv));
  const sample = readJson('test-results/test-impact/observation.json');
  assert.equal(sample.unknown, 2);
  assert.equal(sample.reference, 'combined');
  assert.equal(sample.results.budget5.files, 2);
  const refreshed = readJson('test-results/test-impact/state.json');
  assert.equal(refreshed.revision, next);
  assert.equal(Object.keys(refreshed.hits).length, 4);
  for (const { test } of plan.rows.filter(row => !plan.plans.combined.includes(row.test))) {
    assert.deepEqual(refreshed.hits[test], state.hits[test]);
    assert.deepEqual(refreshed.inputs[test], state.inputs[test]);
    assert.equal(refreshed.durations[test], state.durations[test]);
  }
  change(1, 'collected-all', items => items.pop());
  assert.ok(failures(runEnv).some(message => message.includes('inventory')));
  writeFileSync(path.join(root, 'test-results/test-impact/state.json'), JSON.stringify(state));

  // Break only the JSON input. No test imports it or executes it as code.
  writeFileSync(path.join(root, 'server/policy.json'), '{"allowed":false}');
  git('-c', 'user.name=Test fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-am', 'Introduce policy regression');
  const policy = git('rev-parse', 'HEAD');
  for (const index of [1, 2]) {
    const result = node(['scripts/run-server-unit-shard.mjs'], { SERVER_UNIT_SHARD_INDEX: String(index), GITHUB_SHA: policy });
    assert.equal(result.status, index === 1 ? 1 : 0, result.stdout + result.stderr);
    cpSync(path.join(root, 'test-results/server-coverage'), path.join(shards, `server-unit-shard-${index}`), { recursive: true });
  }
  const replayPolicy = node([path.join(repository, 'scripts/test-impact.mjs'), '--shards', shards,
    '--state', 'test-results/test-impact/state.json', '--base', revision, '--output', 'test-results/policy-impact'],
  { GITHUB_SHA: policy, GITHUB_STEP_SUMMARY: '' });
  assert.equal(replayPolicy.status, 0, replayPolicy.stdout + replayPolicy.stderr);
  const { results } = readJson('test-results/policy-impact/observation.json');
  assert.equal(results.combinedWithoutInputs.detected, false);
  assert.equal(results.combinedWithoutChildren.detected, false);
  assert.equal(results.inputs.detected, true);
  assert.equal(results.combined.detected, true);
  assert.equal(results.combined.files, 1);
  writeFileSync(path.join(root, 'server/policy.json'), '{"allowed":true}');

  // Break the function in another commit. Both shards go red and their
  // final failures must still be compared with the first commit's map.
  writeFileSync(path.join(root, 'server/src/lib.ts'), 'export const double = (value: number) => value * 3;\n');
  git('-c', 'user.name=Test fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '-am', 'Introduce arithmetic regression');
  const candidate = git('rev-parse', 'HEAD');
  for (const index of [1, 2]) {
    const result = node(['scripts/run-server-unit-shard.mjs'], { SERVER_UNIT_SHARD_INDEX: String(index), GITHUB_SHA: candidate });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    cpSync(path.join(root, 'test-results/server-coverage'), path.join(shards, `server-unit-shard-${index}`), { recursive: true });
  }
  const comparison = node([path.join(repository, 'scripts/test-impact.mjs'), '--shards', shards,
    '--state', 'test-results/test-impact/state.json', '--base', revision], { GITHUB_SHA: candidate, GITHUB_STEP_SUMMARY: '' });
  assert.equal(comparison.status, 0, comparison.stdout + comparison.stderr);
  const outcome = readJson('test-results/test-impact/observation.json');
  assert.equal(outcome.baseline, revision);
  assert.equal(outcome.revision, candidate);
  assert.equal(outcome.failed.length, 3);
  assert.equal(outcome.results.combined.detected, true);
  assert.deepEqual(outcome.results.runtime.missed, []);
});
