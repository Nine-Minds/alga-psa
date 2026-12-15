import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { predict, readBaseline } from '../test-impact.mjs';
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
  return { root, tests, base, revision, commit, changed: [file], prior, fraction: 0.2,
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

test('optional semantic scores affect a budgeted decision, and missing answers are not negative votes', async t => {
  const inputs = { ...fixture(t), prior: null };
  const client = { systemOne: async ({ state }) => {
    assert.deepEqual(state.changes[0].functions, ['tax']);
    return { model: 'fixture', answers: Object.fromEntries(state.candidates.map(({ ref, test }) =>
      [ref, { type: 'noul', noul: test === inputs.tests[0] ? 1 : 0 }])) };
  } };
  const report = await predict({ ...inputs, client });
  assert.deepEqual(report.plans.combined, [inputs.tests[0]]);
  assert.deepEqual(report.plans.jevShortlist, [inputs.tests[0]]);
  client.systemOne = async () => ({ answers: {} });
  await assert.rejects(predict({ ...inputs, client }), /Invalid relevance/);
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

test('sibling reads provide retrieval context without making the reader mandatory', async t => {
  const inputs = fixture(t);
  const reader = inputs.tests.at(-1);
  inputs.prior.inputs = { [reader]: { files: [], directories: [], child: { files: ['server/src/other.ts'], directories: [] } } };
  const { rows, plans } = await predict(inputs);
  assert.ok(rows.find(row => row.test === reader).relatedInput);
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
