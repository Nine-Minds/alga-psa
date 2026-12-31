import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { predict, readBaseline } from '../test-impact.mjs';
import { buildImportGraph } from '../lib/impact-graph.mjs';
import { evaluate, nextState, observe } from '../lib/impact-evidence.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'impact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '.');
    git('commit', '-qm', 'Fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  write('server/tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@/*': ['src/*'] } } }));
  const file = 'server/src/amount.ts';
  const source = 'export const tax = () => 1;\nexport const other = () => 0;\n';
  write(file, source);
  write('server/src/barrel.ts', "export * from './amount.js'; export * from './cycle'");
  write('server/src/cycle.ts', "export * from './barrel'");
  const tests = ['one', 'two', 'three', 'four', 'five'].map(name => 'server/' + name + '.test.ts');
  const [one, two, three, four, five] = tests;
  write(one, "import { tax } from '@/barrel'");
  write(two, "const x = import('./src/amount')");
  for (const test of [three, four, five]) write(test, '// unrelated');
  const base = commit();
  write(file, source.replace('=> 1', '=> 2'));
  const revision = commit();
  const prior = { version: 1, revision: base, hits: { [two]: [[file, 'other']], [three]: [[file, 'tax']] },
    failures: [{ changed: [file], failed: [four] }] };
  return { root, write, tests, base, revision, commit, changed: [file], prior, fraction: 0.2,
    durations: Object.fromEntries(tests.map(test => [test, 10])) };
}

test('imports resolve aliases, JS suffixes, cycles and dynamic imports, while prior function hits cross import boundaries', async t => {
  const inputs = fixture(t);
  const [one, two, three, four, five] = inputs.tests;
  const report = await predict(inputs);
  assert.deepEqual(report.plans.imports, [one, two]);
  assert.deepEqual(report.plans.runtime, [two, three]);
  assert.deepEqual(report.plans.union, [one, two, three]);
  assert.equal(report.rows[0].distance, 2);
  assert.equal(report.rows[1].called, false);
  assert.equal(report.rows[2].called, true);
  assert.deepEqual(report.plans.combined, [four, three].sort());
  const cold = await predict({ ...inputs, prior: null });
  assert.equal(cold.plans.runtime, undefined);
  assert.deepEqual(cold.plans.combined, [two]);
  const changed = await predict({ ...inputs, changed: [five], fraction: 0.01 });
  assert.deepEqual(changed.plans.combined, [five]);
  for (const files of [null, ['package-lock.json']]) {
    const full = await predict({ ...inputs, changed: files });
    assert.deepEqual(full.plans.combined, [...inputs.tests].sort());
  }
});

test('module-relative URLs reach indirect consumers without treating comments or remote URLs as files', t => {
  const { root, tests, write, commit } = fixture(t);
  const [, , worker, remote, comment] = tests;
  write('jobs/worker task.ts', "import '../server/src/amount'");
  write(worker, [
    "import { fileURLToPath } from 'node:url';",
    "const source = new URL('../jobs/worker%20task.ts', import.meta.url);",
    'const location = fileURLToPath(source);',
    'await import(location);',
  ].join('\n'));
  write(remote, "const source = new URL('../jobs/worker%20task.ts', 'https://example.org/');");
  write(comment, "// new URL('../jobs/worker%20task.ts', import.meta.url)");
  commit();
  const graph = buildImportGraph(root, tests);
  const direct = graph(['jobs/worker task.ts']);
  assert.equal(direct.get(worker), 1);
  assert.equal(direct.get(remote), undefined);
  assert.equal(direct.get(comment), undefined);
  assert.equal(graph(['server/src/amount.ts']).get(worker), 2);
});

test('baseline must predate the candidate and be on the base history', t => {
  const { root, base, revision, prior } = fixture(t);
  const file = path.join(root, 'state.json');
  writeFileSync(file, JSON.stringify(prior));
  assert.deepEqual(readBaseline(root, file, base, revision), prior);
  writeFileSync(file, JSON.stringify({ ...prior, revision }));
  assert.equal(readBaseline(root, file, base, revision), null);
  assert.equal(readBaseline(root, file, base, '0'.repeat(40)), null);
});

test('one of several final failures detects a change, retry-only passes and clean runs do not count as detections', () => {
  const observed = { durations: { a: 10, b: 20, c: 40 }, failed: ['a', 'b'], retried: ['c'], hits: {} };
  const { results } = evaluate({ some: ['b'], none: ['c'] }, observed);
  assert.deepEqual(results.some, { selectedMs: 20, totalMs: 70, missed: ['a'], detected: true, files: 1 });
  assert.equal(results.none.detected, false);
  assert.equal(evaluate({ all: ['a', 'b', 'c'] }, { ...observed, failed: [] }).results.all.detected, null);
  const baseline = nextState({ revision: 'new', changed: ['source'] }, observed);
  assert.deepEqual(baseline.failures[0].failed, ['a', 'b']);
});

test('incomplete observations do not become clean comparisons', t => {
  const { root, revision } = fixture(t);
  const write = (name, data) => writeFileSync(path.join(root, name + '.json'), JSON.stringify(data));
  write('evidence', { revision, suite: 'server-unit' });
  write('shard', { assigned: ['missing.test.ts'] });
  write('results', { testResults: [] });
  assert.throws(() => observe(root, revision, { tests: ['missing.test.ts'], shards: [root] }), /Incomplete test report/);
});

test('directory readers depend on membership, including new and removed subtrees, not leaf edits', async t => {
  const inputs = fixture(t);
  const { root, tests: [listing, parent, deleted] } = inputs;
  inputs.prior.inputs = {
    [listing]: { files: [], directories: ['server/src'] },
    [parent]: { files: [], directories: ['server'] },
    [deleted]: { files: ['server/src/amount.ts'], directories: [] },
  };
  assert.deepEqual((await predict(inputs)).plans.inputs, [deleted]);
  const nested = 'server/src/child/entry.json';
  mkdirSync(path.join(root, 'server/src/child'));
  writeFileSync(path.join(root, nested), '{}');
  inputs.commit();
  assert.deepEqual((await predict({ ...inputs, changed: [nested] })).plans.inputs, [listing]);
  rmSync(path.join(root, 'server/src/amount.ts'));
  inputs.commit();
  assert.deepEqual((await predict(inputs)).plans.inputs, [listing, deleted]);
  rmSync(path.join(root, 'server/src'), { recursive: true });
  inputs.commit();
  assert.deepEqual((await predict(inputs)).plans.inputs, [listing, parent, deleted]);
});

test('runtime floor covers module-level changes even when the nearest consumer exceeds budget', async t => {
  const inputs = fixture(t);
  const [, direct, indirect] = inputs.tests;
  inputs.prior.failures = [];
  inputs.prior.hits[indirect] = [[inputs.changed[0], 'other']];
  inputs.fraction = 0.01;
  const { plans } = await predict(inputs);
  assert.deepEqual(plans.combinedWithoutFloor, []);
  assert.deepEqual(plans.combined, [direct]);
  assert.deepEqual(plans.runtimeFloor, [direct]);
});

test('worker tracing preserves async reads, drops untracked files and restores built-in methods', async t => {
  const { root } = fixture(t);
  const fs = await import('node:fs');
  const { traceInputs, trackedInputs } = await import('../lib/impact-inputs.mjs');
  const original = fs.readFile;
  const untracked = path.join(root, 'private.json');
  writeFileSync(untracked, '{}');
  const stop = traceInputs(root);
  let raw;
  try {
    assert.equal(await fs.promises.readFile(untracked, 'utf8'), '{}');
    const source = await new Promise((resolve, reject) => fs.readFile(Buffer.from(path.join(root, 'server/src/amount.ts')),
      'utf8', (error, data) => error ? reject(error) : resolve(data)));
    assert.ok(source.length > 0);
    fs.readdirSync(path.join(root, 'server'), { recursive: true });
    assert.throws(() => fs.readFileSync(path.join(root, 'absent')), { code: 'ENOENT' });
  } finally {
    raw = stop();
  }
  assert.equal(fs.readFile, original);
  assert.deepEqual(trackedInputs(root)(raw, 'test.ts'), {
    files: ['server/src/amount.ts'], directories: ['server', 'server/src'],
  });
});

test('uses the previous observation for a reader missing from the committed timing sample', async t => {
  const inputs = fixture(t);
  const [known, reader] = inputs.tests;
  delete inputs.durations[reader];
  inputs.prior = nextState({ revision: inputs.base }, {
    hits: {}, failed: [], durations: { [known]: 7, [reader]: 500 },
    inputs: { [reader]: { files: inputs.changed, directories: [] } },
  });
  const { rows, plans } = await predict(inputs);
  assert.equal(rows[0].ms, 10);
  assert.equal(rows[1].ms, 500);
  assert.deepEqual(plans.combined, [reader]);
});

test('sibling reads alone do not make the reader mandatory', async t => {
  const inputs = fixture(t);
  const reader = inputs.tests.at(-1);
  inputs.prior.inputs = { [reader]: { files: [], directories: [], child: { files: ['server/src/other.ts'], directories: [] } } };
  const { plans } = await predict(inputs);
  assert.ok(!plans.inputs.includes(reader));
  assert.ok(!plans.combined.includes(reader));
});

test('removing child evidence in a control still preserves a runtime consumer', async t => {
  const inputs = fixture(t);
  const [, direct, indirect] = inputs.tests;
  inputs.prior.failures = [];
  inputs.prior.hits[indirect] = [[inputs.changed[0], 'other']];
  inputs.prior.inputs = { [indirect]: { files: [], directories: [], child: { files: inputs.changed, directories: [] } } };
  const { plans } = await predict({ ...inputs, fraction: 0.01 });
  assert.deepEqual(plans.combined, [indirect]);
  assert.deepEqual(plans.combinedWithoutChildren, [direct]);
  assert.deepEqual(plans.combinedWithoutInputs, [direct]);
});

test('failed Node subprocesses preserve exit status, collect reads and restore the inherited environment', async () => {
  const { spawnSync } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const { traceSuite } = await import('../lib/impact-inputs.mjs');
  const before = { ...process.env };
  const stop = traceSuite(process.cwd());
  const dir = process.env.TEST_IMPACT_CHILD_DIR;
  let trace;
  try {
    const result = spawnSync(process.execPath, ['-e',
      "require('node:fs').readFileSync('package.json'); process.stdout.write('checked'); process.exit(7)"],
    { encoding: 'utf8' });
    assert.equal(result.status, 7, result.stderr);
    assert.equal(result.stdout, 'checked');
  } finally {
    trace = stop();
  }
  assert.ok(trace.child.files.includes('package.json'));
  assert.equal(process.env.NODE_OPTIONS, before.NODE_OPTIONS);
  assert.equal(process.env.TEST_IMPACT_CHILD_DIR, before.TEST_IMPACT_CHILD_DIR);
  assert.equal(existsSync(dir), false);
});

test('nested budgets use only observed files, even when greedy backfill would swap a test', async () => {
  const { strategies } = await import('../lib/impact-ranking.mjs');
  const { compareBudgets } = await import('../server-unit-impact.mjs');
  // With 100ms of full cost the 20ms pack fits a and b. An independent
  // 15ms pack could fit a and c, whose result is unknown.
  const rows = [
    { test: 'a', ms: 10, overlap: 3 },
    { test: 'b', ms: 10, overlap: 2 },
    { test: 'c', ms: 5, overlap: 1 },
    { test: 'd', ms: 75, overlap: 0 },
  ];
  const { combined, budget15, budget10, budget5 } = strategies(rows, 0.2);
  const plans = { combined, budget15, budget10, budget5 };
  assert.deepEqual(plans, { combined: ['a', 'b'], budget15: ['a'], budget10: ['a'], budget5: [] });
  const actual = { durations: { a: 20, b: 30 }, failed: ['b'], retried: ['a'] };
  const result = compareBudgets({ rows, plans }, actual);
  assert.equal(result.unknown, 2);
  assert.equal(result.estimatedFullMs, 100);
  assert.equal(result.results.budget15.totalMs, 50);
  assert.equal(result.results.budget15.selectedMs, 20);
  assert.deepEqual(result.results.budget10.missed, ['b']);
  assert.deepEqual(result.results.budget5.missedRetries, ['a']);
  assert.throws(() => compareBudgets({ rows, plans: { ...plans, budget15: ['a', 'c'] } }, actual), /frozen plan/);
  assert.throws(() => compareBudgets({ rows, plans }, { ...actual, durations: { a: 20 } }), /frozen plan/);
});

test('live selection protects changed and unobserved tests and falls back on an unusable baseline', async t => {
  const { planServerUnits } = await import('../server-unit-impact.mjs');
  const { root, write, commit, tests } = fixture(t);
  const files = tests.map(test => test.replace('server/', 'shared/'));
  for (const file of files) write(file, 'export const value = 1;');
  const base = commit();
  write(files[0], 'export const value = 2;');
  const revision = commit();
  const state = path.join(root, 'state.json');
  const args = { root, revision, base, state, minimum: 1 };
  const cold = await planServerUnits(args);
  assert.ok(cold.fallback);
  assert.equal(cold.plans.combined.length, files.length);
  const prior = { version: 1, revision: base, inputs: {}, hits: {}, failures: [], durations: {} };
  for (const file of files.slice(0, -1)) {
    prior.inputs[file] = { files: [], directories: [] };
    prior.hits[file] = [];
    prior.durations[file] = 10;
  }
  writeFileSync(state, JSON.stringify(prior));
  const warm = await planServerUnits(args);
  assert.equal(warm.fallback, null);
  for (const plan of Object.values(warm.plans)) assert.deepEqual(plan, [files[0], files.at(-1)].sort());
  const noDiff = await planServerUnits({ ...args, base: null });
  assert.equal(noDiff.plans.combined.length, files.length);
  writeFileSync(state, '{');
  assert.equal((await planServerUnits(args)).plans.combined.length, files.length);
});

test('runtime updates replace selected edges, retain untouched edges and drop removed tests', () => {
  const prior = { hits: { a: [['old']], b: [['keep']], removed: [['gone']] },
    inputs: { b: { files: ['data'], directories: [] } }, durations: { b: 5 }, failures: [] };
  const update = { hits: { a: [] }, inputs: { a: { files: [], directories: [] } }, durations: { a: 7 }, failed: [] };
  const state = nextState({ revision: 'new', inventory: ['a', 'b'], prior }, update);
  assert.deepEqual(state.hits, { a: [], b: [['keep']] });
  assert.deepEqual(state.inputs.b, prior.inputs.b);
  assert.deepEqual(state.durations, { a: 7, b: 5 });
  assert.throws(() => nextState({ revision: 'new', inventory: ['a', 'b'], prior }, { ...update, inputs: {} }), /Missing runtime/);
});
