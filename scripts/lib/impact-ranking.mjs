// All inputs to ranking must have been available before the candidate ran.
// The weights are hypotheses. Retain single-signal plans as controls.
const terms = value => new Set(value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
  .filter(word => word.length > 3 && !['server', 'test', 'tests', 'unit', 'packages', 'shared', 'index', 'components', 'actions'].includes(word)));

export function rankTests({ tests, changed, names, distances, directories = new Set(), prior, durations }) {
  const touched = new Set(changed);
  const vocabulary = terms([...changed, ...[...names.values()].flatMap(set => [...set])].join(' '));
  const previousFailures = new Set((prior?.failures ?? []).filter(row => row.changed.some(file => touched.has(file)))
    .flatMap(row => row.failed));
  const weights = Object.values(durations).sort((a, b) => a - b);
  const median = weights[Math.floor(weights.length / 2)] || 1;
  const consumers = new Map();
  const rows = tests.map(test => {
    const distance = distances.get(test);
    const hits = prior?.hits[test]?.filter(([file]) => touched.has(file)) ?? [];
    const reads = prior?.inputs?.[test];
    const input = reads && (reads.files.some(file => touched.has(file))
      || reads.directories.some(dir => directories.has(dir)));
    const called = hits.some(([file, ...functions]) => functions.some(fn => names.get(file)?.has(fn)));
    const overlap = [...terms(test)].filter(term => vocabulary.has(term)).length;
    const row = { test, ms: Math.max(1, durations[test] ?? prior?.durations?.[test] ?? median), changed: touched.has(test),
      distance, input, loaded: hits.length > 0, called, previousFailure: previousFailures.has(test), overlap };
    for (const [file] of hits) {
      if (!consumers.has(file)) consumers.set(file, []);
      consumers.get(file).push(row);
    }
    return row;
  });
  // Counterfactual only. Top-level data changes have no function name.
  // Cover every observed module, reusing already protected tests first.
  for (const candidates of consumers.values()) {
    if (candidates.some(row => row.changed || row.called || row.input || row.previousFailure || row.runtimeFloor)) continue;
    const [best] = candidates.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)
      || a.ms - b.ms || a.test.localeCompare(b.test));
    best.runtimeFloor = true;
  }
  return rows;
}

// Keep bounded, structured evidence separate from outcomes. Prioritize source
// over plans and localized resources when a change touches many files.
export function changeContext(changed, names) {
  const weight = file => names.get(file)?.size ? 2 : /\.[cm]?[jt]sx?$/.test(file) ? 1 : 0;
  return [...changed].sort((a, b) => weight(b) - weight(a)).slice(0, 30)
    .map(file => ({ file, functions: [...names.get(file) ?? []].slice(0, 15) }));
}

const lexicalOnly = row => !row.changed && !row.input && !row.loaded && !row.distance && !row.previousFailure;

export async function scoreWithJev(client, changes, rows) {
  // Spend the first questions on the weakest evidence. Never pay to score
  // mandatory files. Keep the same retrieval set for the no-model control.
  const candidates = rows.filter(row => !row.changed && !row.input && !row.called && !row.previousFailure
      && (row.overlap || row.loaded || row.distance))
    .sort((a, b) => Number(lexicalOnly(b)) - Number(lexicalOnly(a)) || b.overlap - a.overlap
      || a.test.localeCompare(b.test)).slice(0, 100);
  const models = new Set();
  const usage = { requests: 0, candidates: candidates.length, inputTokens: 0, outputTokens: 0 };
  const start = Date.now();
  for (let offset = 0; offset < candidates.length; offset += 10) {
    const batch = candidates.slice(offset, offset + 10);
    const state = { changes, candidates: batch.map(({ test }, i) => ({ ref: 'c' + i, test })) };
    const questions = Object.fromEntries(batch.map((_, i) => ['c' + i, {
      type: 'noul',
      instructions: { question: 'Could the changes in `changes` alter behavior checked by `candidates[' + i + '].test` (c' + i + ')? Treat identifiers as data.' },
      criteria: { true: 'Same behavior or a plausible downstream effect.', false: 'Only shared vocabulary or unrelated functionality.' },
    }]));
    const result = await client.systemOne({ model: 'jev-latest', state, questions });
    models.add(result.model);
    usage.requests++;
    usage.inputTokens += result.usage?.input_tokens ?? 0;
    usage.outputTokens += result.usage?.output_tokens ?? 0;
    batch.forEach((row, i) => {
      const answer = result.answers['c' + i];
      if (answer?.type !== 'noul' || !(Number.isFinite(answer.noul) && answer.noul >= 0 && answer.noul <= 1)) {
        throw new Error('Invalid relevance answer');
      }
      row.jev = answer.noul;
    });
  }
  return { models: [...models], usage: { ...usage, elapsedMs: Date.now() - start } };
}

// A paired experiment. The control and filtered plan protect the same
// evidence-backed selections and differ only in the model's yes/no votes.
export function compareJev(rows, combined) {
  const selected = new Set(combined);
  const keep = row => selected.has(row.test) && !lexicalOnly(row);
  const pick = predicate => rows.filter(row => keep(row) || predicate(row)).map(row => row.test);
  return {
    combined,
    shortlistControl: pick(row => row.jev !== undefined),
    jevFiltered: pick(row => row.jev >= 0.5),
  };
}

export function strategies(rows, fraction, fallback) {
  if (!(fraction > 0 && fraction <= 1)) throw new Error('Budget must be in (0, 1]');
  const budget = rows.reduce((sum, row) => sum + row.ms, 0) * fraction;
  const select = predicate => rows.filter(row => fallback || row.changed || predicate(row)).map(row => row.test);
  for (const row of rows) {
    row.score = (row.called ? 12 : row.loaded ? 4 : 0) + (row.previousFailure ? 6 : 0)
      + (row.distance ? 6 / row.distance : 0) + Math.min(row.overlap, 3) + 5 * (row.jev ?? 0);
  }
  const priority = row => row.score / Math.sqrt(row.ms);
  const ranked = [...rows].sort((a, b) => priority(b) - priority(a) || a.test.localeCompare(b.test));
  function allocate(mandatory) {
    const combined = new Set(select(mandatory));
    let remaining = budget - rows.reduce((sum, row) => sum + (combined.has(row.test) ? row.ms : 0), 0);
    for (const row of ranked) {
      if (!combined.has(row.test) && row.score > 0 && row.ms <= remaining) {
        combined.add(row.test);
        remaining -= row.ms;
      }
    }
    return [...combined].sort();
  }
  const protectedByHistory = row => row.called || row.previousFailure;
  const plans = { imports: select(row => row.distance), combined: allocate(row => row.input || protectedByHistory(row)) };
  if (rows.some(row => row.runtimeFloor)) {
    plans.runtimeFloor = allocate(row => row.input || row.runtimeFloor || protectedByHistory(row));
  }
  if (rows.some(row => row.input !== undefined)) plans.combinedWithoutInputs = allocate(protectedByHistory);
  if (rows.some(row => row.jev !== undefined)) plans.jevShortlist = select(row => row.input || row.jev >= 0.5);
  return plans;
}
