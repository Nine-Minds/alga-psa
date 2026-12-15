import assert from 'node:assert/strict';
import test from 'node:test';
import { jevClient, runShadow } from '../jev-impact.mjs';

const revision = 'b'.repeat(40);
function prediction(count = 3) {
  const rows = Array.from({ length: count }, (_, i) => ({
    test: 'server/src/test/unit/charge-' + i + '.test.ts', ms: 10, changed: false,
    called: false, loaded: false, previousFailure: false, overlap: 1,
  }));
  rows[0].distance = 1;
  return { version: 1, revision, rows, fraction: 0.5, changed: ['server/src/charge.ts'],
    plans: { combined: rows.slice(0, 2).map(row => row.test) } };
}

function response(state, vote) {
  return { model: 'jev-fixture', usage: { input_tokens: 200, output_tokens: 10 },
    answers: Object.fromEntries(state.candidates.map(({ ref, test }) => [ref, { type: 'noul', noul: vote(test) }])) };
}

test('compares Jev on the same shortlist without exposing outcomes to prediction or changing the original plan', async () => {
  const p = prediction();
  const [direct, weak, missed] = p.rows.map(row => row.test);
  p.changes = [{ file: p.changed[0], functions: ['computeTax'], unrelated: 'ignored' }];
  const original = structuredClone(p);
  let scored = false;
  const client = jevClient('fixture-key', async (url, options) => {
    assert.equal(url, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer fixture-key');
    const { state, model, questions } = JSON.parse(options.body);
    assert.equal(model, 'jev-latest');
    assert.deepEqual(state.changes, [{ file: p.changed[0], functions: ['computeTax'] }]);
    assert.deepEqual(Object.keys(state), ['changes', 'candidates']);
    assert.deepEqual(state.candidates.map(row => row.ref), Object.keys(questions));
    for (const item of state.candidates) assert.deepEqual(Object.keys(item), ['ref', 'test', 'loaded', 'importDistance', 'nearbyInput']);
    scored = true;
    return Response.json(response(state, name => name === missed ? 0.95 : 0.1));
  });
  const report = await runShadow(p, () => {
    assert.ok(scored);
    return { revision, failed: [missed], durations: { [direct]: 50, [weak]: 200, [missed]: 100 } };
  }, client);
  assert.deepEqual(p, original);
  assert.deepEqual(report.retrieval, { failed: 1, shortlisted: 1, outsideCombined: 1, shortlistedOutsideCombined: 1 });
  assert.equal(report.results.combined.detected, false);
  assert.equal(report.results.jevFiltered.detected, true);
  assert.deepEqual(report.plans.jevFiltered, [direct, missed]);
  assert.equal(report.results.shortlistControl.selectedMs, 350);
  assert.equal(report.results.jevFiltered.selectedMs, 150);
  assert.equal(report.timing, 'observed');
  assert.deepEqual(report.models, ['jev-fixture']);
});

test('replay caps model calls and uses estimates only when old observations lack timings', async () => {
  const p = prediction(150);
  p.changed = Array.from({ length: 50 }, (_, i) => 'src/charge-' + i + '.ts');
  let calls = 0;
  const report = await runShadow(p, () => ({ revision, failed: [] }), {
    async systemOne({ state }) {
      assert.equal(state.candidates.length, 10);
      assert.equal(state.changes.length, 30);
      calls++;
      return response(state, () => 0.1);
    },
  });
  assert.equal(calls, 10);
  assert.equal(report.scores.length, 100);
  assert.equal(report.usage.inputTokens, 2000);
  assert.equal(report.timing, 'estimated');
  assert.equal(report.results.jevFiltered.detected, null);
});

test('full selection, absent candidates and invalid data never invoke the client', async () => {
  const skip = p => runShadow(p, assert.fail, { systemOne: assert.fail });
  assert.equal((await skip({ ...prediction(), fallback: 'package-lock.json' })).status, 'full-selection');
  const p = prediction();
  for (const row of p.rows) row.changed = true;
  assert.equal((await skip(p)).status, 'no-candidates');
  p.rows[0].test = '../outside';
  await assert.rejects(skip(p), /Invalid candidate/);
});

test('failed requests, missing votes and stale outcomes do not produce a comparison', async () => {
  const p = prediction();
  await assert.rejects(runShadow(p, assert.fail, jevClient('fixture', async () =>
    new Response('private response', { status: 429 }))), { message: 'TypeSafe returned HTTP 429' });
  await assert.rejects(runShadow(p, assert.fail, { systemOne: async () => ({ answers: {} }) }), /Invalid relevance/);
  const client = { systemOne: async ({ state }) => response(state, () => 0.5) };
  await assert.rejects(runShadow(p, () => ({ revision: 'stale', failed: [] }), client), /Mismatched/);
  await assert.rejects(runShadow(p, () => ({ revision, failed: [], durations: {} }), client), /Incomplete/);
});

test('filesystem dependencies stay in every paired plan without spending a Jev vote', async () => {
  const p = prediction();
  const reader = p.rows[1];
  reader.input = true;
  reader.ms = 1000;
  const report = await runShadow(p, () => ({ revision, failed: [reader.test] }), {
    async systemOne({ state }) {
      assert.ok(!state.candidates.some(row => row.test === reader.test));
      return response(state, () => 0);
    },
  });
  assert.equal(report.status, 'scored');
  for (const plan of Object.values(report.plans)) assert.ok(plan.includes(reader.test));
});

test('retrieval shares a bounded shortlist across competing signals and preserves the runtime minimum', async () => {
  const p = prediction(500);
  for (const row of p.rows) {
    delete row.distance;
    row.overlap = 4;
  }
  const [floor, neighbor, imported, executed, remote] = p.rows.slice(-5);
  Object.assign(floor, { loaded: true, runtimeFloor: true, ms: 50000 });
  Object.assign(neighbor, { overlap: 0, relatedInput: true });
  Object.assign(imported, { distance: 1, overlap: 0 });
  Object.assign(executed, { loaded: true, overlap: 0 });
  Object.assign(remote, { test: 'shared/edge/test.ts', overlap: 1 });
  p.plans.combined = [floor.test];
  const seen = new Map();
  const report = await runShadow(p, () => ({ revision, failed: [neighbor.test, floor.test] }), {
    async systemOne({ state }) {
      for (const item of state.candidates) seen.set(item.test, item);
      return response(state, name => name === neighbor.test ? 1 : 0);
    },
  });
  assert.equal(seen.size, 100);
  assert.ok(!seen.has(floor.test));
  assert.equal(seen.get(neighbor.test).nearbyInput, true);
  assert.equal(seen.get(imported.test).importDistance, 1);
  assert.equal(seen.get(executed.test).loaded, true);
  assert.ok(seen.has(remote.test));
  for (const plan of Object.values(report.plans)) assert.ok(plan.includes(floor.test));
  assert.ok(report.plans.jevFiltered.includes(neighbor.test));
  assert.equal(report.retrieval.shortlistedOutsideCombined, 1);
});
