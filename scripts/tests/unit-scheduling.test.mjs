import test from 'node:test';
import assert from 'node:assert/strict';
import { serverUnitMatrix } from '../lib/server-unit-scheduling.mjs';
import { nxPartition } from '../ci/unit-scheduling.mjs';
import { partitionTestFiles } from '../lib/test-sharding.mjs';

test('runner count tracks only the frozen selection and never creates empty or duplicate assignments', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ test: i + '.test.ts', ms: 1_200_000 }));
  const weights = Object.fromEntries(rows.map(({ test, ms }) => [test, ms]));
  for (const [count, total] of [[1, 1], [3, 2], [4, 3], [6, 4], [7, 5], [10, 7]]) {
    const combined = rows.slice(-count).map(row => row.test);
    const shards = serverUnitMatrix({ rows, plans: { combined } });
    assert.equal(shards.length, total);
    assert.deepEqual(shards.flatMap(i => partitionTestFiles(combined, i, total, weights)).sort(), combined);
  }
  assert.throws(() => serverUnitMatrix({ rows, plans: { combined: ['missing'] } }), /workload/);
});

test('full runs can use a seventh runner while partial plans retain their existing capacity', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ test: String(i), ms: 15 * 60_000 }));
  const combined = rows.map(row => row.test);
  const plans = { combined };
  assert.equal(serverUnitMatrix({ rows, plans }).length, 7);
  const partial = [...rows, { test: 'omitted', ms: 1 }];
  assert.equal(serverUnitMatrix({ rows: partial, plans }).length, 6);
  assert.equal(serverUnitMatrix({ rows: partial.map(row => ({ ...row, ms: row.ms * 2 })), plans }).length, 6);
});

const projects = ['@scope/a', '@scope/ab', 'new', 'server', 'sebastian-ee', 'temporal-workflows'];
const durations = { 'a/first.test.ts': 190_000, 'a/second.test.ts': 120_000, 'ab/test.ts': 500 };

// Each test needs the same transitive build chain. Nx can legitimately
// return no tasks, e.g. when all affected projects lack timings.
function graph(filter) {
  const excluded = filter.split(',').map(name => name.replace(/^name:/, ''));
  const tasks = {}, dependencies = {}, continuousDependencies = {};
  function add(project, target, deps) {
    const id = project + ':' + target;
    tasks[id] = { id, target: { project, target }, projectRoot: project.split('/').at(-1) };
    dependencies[id] = deps;
    continuousDependencies[id] = [];
  }
  for (const project of projects) {
    if (excluded.includes(project)) continue;
    add(project, 'test', ['shared:build']);
    add('shared', 'build', ['core:build']);
    add('core', 'build', []);
  }
  return { tasks, dependencies, continuousDependencies };
}

test('each affected suite runs once, with its prerequisites, even for new and similarly named projects', () => {
  const tasks = (lane, times) => Object.keys(graph(nxPartition(lane, times, graph)).tasks).sort();
  assert.deepEqual(tasks('long', durations), ['@scope/a:test', 'core:build', 'shared:build']);
  assert.deepEqual(tasks('standard', durations), ['@scope/ab:test', 'core:build', 'new:test', 'shared:build']);
  assert.deepEqual(tasks('long', {}), []);
  assert.deepEqual(tasks('standard', {}), ['@scope/a:test', '@scope/ab:test', 'core:build', 'new:test', 'shared:build']);
});

test('a filter that drops an assigned suite or prerequisite or admits another suite cannot pass', () => {
  for (const task of ['new:test', 'core:build', '@scope/a:test']) {
    assert.throws(() => nxPartition('standard', durations, filter => {
      const result = graph(filter);
      if (filter.includes('name:')) {
        if (task in result.tasks) delete result.tasks[task];
        else result.tasks[task] = {};
      }
      return result;
    }), /Nx task mismatch/);
  }
});
