// All inputs to ranking must have been available before the candidate ran.
// The weights are hypotheses. Retain single-signal plans as controls.
const terms = value => new Set(value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
  .filter(word => word.length > 3 && !['server', 'test', 'tests', 'unit', 'packages', 'shared', 'index', 'components', 'actions'].includes(word)));

export function rankTests({ tests, changed, names, distances, directories = new Set(), prior, durations }) {
  const touched = new Set(changed);
  const vocabulary = terms([...changed, ...[...names.values()].flatMap(set => [...set])].join(' '));
  const matches = trace => trace.files.some(file => touched.has(file))
    || trace.directories.some(dir => directories.has(dir));
  const previousFailures = new Set((prior?.failures ?? []).filter(row => row.changed.some(file => touched.has(file)))
    .flatMap(row => row.failed));
  const weights = Object.values(durations).sort((a, b) => a - b);
  const median = weights[Math.floor(weights.length / 2)] || 1;
  const consumers = new Map();
  const rows = tests.map(test => {
    const distance = distances.get(test);
    const hits = prior?.hits[test]?.filter(([file]) => touched.has(file)) ?? [];
    const reads = prior?.inputs?.[test];
    const childInput = reads?.child && matches(reads.child);
    const directInput = reads && matches(reads);
    const input = reads && (directInput || !!childInput);
    const called = hits.some(([file, ...functions]) => functions.some(fn => names.get(file)?.has(fn)));
    const overlap = [...terms(test)].filter(term => vocabulary.has(term)).length;
    const row = { test, ms: Math.max(1, durations[test] ?? prior?.durations?.[test] ?? median), changed: touched.has(test),
      distance, input, childInput, directInput, loaded: hits.length > 0,
      called, previousFailure: previousFailures.has(test), overlap };
    for (const [file] of hits) {
      if (!consumers.has(file)) consumers.set(file, []);
      consumers.get(file).push(row);
    }
    return row;
  });
  // Top-level data changes have no function name.
  // Cover every observed module, reusing already protected tests first.
  for (const candidates of consumers.values()) {
    if (candidates.some(row => row.changed || row.called || row.previousFailure)) continue;
    const [best] = candidates.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)
      || a.ms - b.ms || a.test.localeCompare(b.test));
    // Recompute the minimum independently for each control. Dropping an
    // input match must not also drop the module's last runtime consumer.
    if (!candidates.some(row => row.input || row.runtimeFloor)) best.runtimeFloor = true;
    if (!candidates.some(row => row.directInput || row.floorWithoutChildren)) best.floorWithoutChildren = true;
    if (!candidates.some(row => row.floorWithoutInputs)) best.floorWithoutInputs = true;
  }
  return rows;
}

export const mandatory = row => row.required || row.changed || row.unobserved || row.input || row.called || row.previousFailure || row.runtimeFloor;

export function strategies(rows, fraction, fallback, minimum = 0) {
  if (!(fraction > 0 && fraction <= 1)) throw new Error('Budget must be in (0, 1]');
  const total = rows.reduce((sum, row) => sum + row.ms, 0);
  const select = predicate => rows.filter(row => fallback || row.changed || predicate(row)).map(row => row.test);
  for (const row of rows) {
    row.score = (row.called ? 12 : row.loaded ? 4 : 0) + (row.previousFailure ? 6 : 0)
      + (row.distance ? 6 / row.distance : 0) + Math.min(row.overlap, 3);
  }
  const priority = row => row.score / Math.sqrt(row.ms);
  const ranked = [...rows].sort((a, b) => priority(b) - priority(a) || a.test.localeCompare(b.test));
  function allocate(mandatory, limit = fraction, eligible) {
    const combined = new Set(select(mandatory));
    let remaining = total * limit - rows.reduce((sum, row) => sum + (combined.has(row.test) ? row.ms : 0), 0);
    for (const row of ranked) {
      if ((!eligible || eligible.has(row.test)) && !combined.has(row.test) && row.score > 0 && row.ms <= remaining) {
        combined.add(row.test);
        remaining -= row.ms;
      }
    }
    // Each real shard needs a nonempty assignment. For tiny changes, fill
    // vacant slots with the highest ranked remaining files from the parent.
    if (combined.size < minimum) {
      for (const row of ranked) {
        if (!eligible || eligible.has(row.test)) combined.add(row.test);
        if (combined.size >= minimum) break;
      }
    }
    return [...combined].sort();
  }
  const protectedByHistory = row => row.called || row.previousFailure;
  const plans = { imports: select(row => row.distance), combined: allocate(mandatory) };
  // Smaller independent greedy packs can backfill with a file outside the
  // live run. Restrict each pack to its parent so every outcome is observable.
  let parent = plans.combined;
  for (const percent of [15, 10, 5]) {
    if (percent / 100 >= fraction) continue;
    parent = allocate(mandatory, percent / 100, new Set(parent));
    plans['budget' + percent] = parent;
  }
  plans.combinedWithoutFloor = allocate(row => row.input || protectedByHistory(row));
  if (rows.some(row => row.input !== undefined)) {
    plans.combinedWithoutInputs = allocate(row => row.floorWithoutInputs || protectedByHistory(row));
    plans.combinedWithoutChildren = allocate(row => row.directInput || row.floorWithoutChildren || protectedByHistory(row));
  }
  return plans;
}
