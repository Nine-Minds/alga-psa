// All inputs to ranking must have been available before the candidate ran.
// The weights are hypotheses. Retain single-signal plans as controls.
const terms = value => new Set(value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
  .filter(word => word.length > 3 && !['server', 'test', 'tests', 'unit', 'packages', 'shared', 'index', 'components', 'actions'].includes(word)));

export function rankTests({ tests, changed, names, distances, prior, durations }) {
  const touched = new Set(changed);
  const vocabulary = terms([...changed, ...[...names.values()].flatMap(set => [...set])].join(' '));
  const previousFailures = new Set((prior?.failures ?? []).filter(row => row.changed.some(file => touched.has(file)))
    .flatMap(row => row.failed));
  const weights = Object.values(durations).sort((a, b) => a - b);
  const median = weights[Math.floor(weights.length / 2)] || 1;
  return tests.map(test => {
    const distance = distances.get(test);
    const hits = prior?.hits[test]?.filter(([file]) => touched.has(file)) ?? [];
    const called = hits.some(([file, ...functions]) => functions.some(fn => names.get(file)?.has(fn)));
    const overlap = [...terms(test)].filter(term => vocabulary.has(term)).length;
    return { test, ms: Math.max(1, durations[test] ?? median), changed: touched.has(test),
      distance, loaded: hits.length > 0, called, previousFailure: previousFailures.has(test), overlap };
  });
}

export async function scoreWithJev(client, changed, names, rows) {
  const candidates = rows.filter(row => !row.changed && (row.overlap || row.loaded || row.distance))
    .sort((a, b) => b.overlap - a.overlap || Number(b.called) - Number(a.called) || a.test.localeCompare(b.test)).slice(0, 100);
  const models = new Set();
  for (let offset = 0; offset < candidates.length; offset += 10) {
    const batch = candidates.slice(offset, offset + 10);
    const state = { changes: changed.slice(0, 30).map(file => ({ file, functions: [...names.get(file) ?? []].slice(0, 15) })),
      candidates: batch.map(({ test }, i) => ({ ref: 'c' + i, test })) };
    const questions = Object.fromEntries(batch.map((_, i) => ['c' + i, {
      type: 'noul', instructions: { question: 'Could the change alter behavior checked by candidates[' + i + '] (c' + i + ')?' },
      criteria: { true: 'Same behavior or a plausible downstream effect.', false: 'Only shared vocabulary or unrelated functionality.' },
    }]));
    const result = await client.systemOne({ state, questions });
    models.add(result.model);
    batch.forEach((row, i) => {
      const answer = result.answers['c' + i];
      if (answer?.type !== 'noul' || !(Number.isFinite(answer.noul) && answer.noul >= 0 && answer.noul <= 1)) {
        throw new Error('Invalid relevance answer for ' + row.test);
      }
      row.jev = answer.noul;
    });
  }
  return [...models];
}

export function strategies(rows, fraction, fallback) {
  if (!(fraction > 0 && fraction <= 1)) throw new Error('Budget must be in (0, 1]');
  const budget = rows.reduce((sum, row) => sum + row.ms, 0) * fraction;
  const select = predicate => rows.filter(row => fallback || row.changed || predicate(row)).map(row => row.test);
  for (const row of rows) {
    row.score = (row.called ? 12 : row.loaded ? 4 : 0) + (row.previousFailure ? 6 : 0)
      + (row.distance ? 6 / row.distance : 0) + Math.min(row.overlap, 3) + 5 * (row.jev ?? 0);
  }
  const combined = new Set(select(row => row.called || row.previousFailure));
  let remaining = budget - rows.reduce((sum, row) => sum + (combined.has(row.test) ? row.ms : 0), 0);
  const priority = row => row.score / Math.sqrt(row.ms);
  for (const row of [...rows].sort((a, b) => priority(b) - priority(a) || a.test.localeCompare(b.test))) {
    if (!combined.has(row.test) && row.score > 0 && row.ms <= remaining) {
      combined.add(row.test);
      remaining -= row.ms;
    }
  }
  const plans = { imports: select(row => row.distance), combined: [...combined].sort() };
  if (rows.some(row => row.jev !== undefined)) plans.jevShortlist = select(row => row.jev >= 0.5);
  return plans;
}
