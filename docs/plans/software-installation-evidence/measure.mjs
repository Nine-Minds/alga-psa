import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const snapshots = JSON.parse(readFileSync(new URL('./raw-fixtures.json', import.meta.url)));
const fields = ['version', 'path', 'architecture', 'vendorId'];
const discriminators = [
  ...fields.map(field => [field]),
  ['version', 'path'], ['version', 'architecture'], ['path', 'architecture'],
  ['version', 'path', 'architecture'], fields,
];
const encode = JSON.stringify;
// Independent ground truth from the construction of the synthetic devices.
const scenario = new Map([
  ['windows-server', 'side-by-side'], ['windows-desktop', 'side-by-side'],
  ['linux-server', 'side-by-side'], ['windows-laptop', 'side-by-side'],
  ['mac-desktop', 'side-by-side'], ['linux-desktop', 'metadata-conflict'],
  ['windows-vm', 'normalization-collision'],
]);
const observation = row => encode(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));

for (const provider of ['ninjaone', 'tactical']) {
  const corpus = snapshots.filter(snapshot => snapshot.provider === provider);
  const primary = corpus.filter(snapshot => snapshot.status === 'complete' && snapshot.sequence === 1);
  const normalize = row => {
    let name = row.name.trim().toLowerCase();
    if (provider === 'tactical') name = name.replace(/\s+/g, ' ').replace(/[^\w\s.+-]/g, '');
    const publisher = provider === 'tactical'
      ? (row.publisher ? row.publisher.trim() : null)
      : row.publisher?.trim() || null;
    return encode([name, publisher]);
  };
  const values = row => ({
    version: row.version ?? null,
    path: provider === 'ninjaone' ? row.location ?? null : row.install_path ?? row.location ?? null,
    architecture: row.architecture ?? null,
    vendorId: row.vendor_install_id ?? null,
  });
  const signature = (row, keys) => encode(keys.map(key => values(row)[key]));
  const keys = discriminators.at(-2);
  const reports = [];
  let adjacentChecked = 0;
  let affected = 0;
  for (const snapshot of primary) {
    const groups = Map.groupBy(snapshot.items, normalize);
    let sideBySide = false;
    for (const [catalog, rows] of groups) {
      if (rows.length < 2) continue;
      const distinct = new Set(rows.map(row => signature(row, keys))).size;
      const classification = scenario.get(snapshot.device);
      assert.ok(classification, `Label fixture duplicate group for ${snapshot.device}`);
      sideBySide ||= classification === 'side-by-side';
      reports.push({
        device: snapshot.device, catalog, rawNames: [...new Set(rows.map(row => row.name))],
        size: rows.length, exactRepeats: rows.length - new Set(rows.map(observation)).size,
        classification, distinct,
        observationsWithField: Object.fromEntries(fields.map(field => [
          field, rows.filter(row => values(row)[field] !== null).length,
        ])),
        separates: discriminators.map(candidate =>
          classification === 'side-by-side' && new Set(rows.map(row => signature(row, candidate))).size === 2),
      });
    }
    affected += Number(sideBySide);
    const signatures = items => items.map(row => encode([normalize(row), signature(row, keys)])).sort();
    assert.deepEqual(signatures(snapshot.items), signatures([...snapshot.items].reverse()));
    const adjacent = corpus.find(other => other.device === snapshot.device && other.sequence === 2);
    if (adjacent) {
      adjacentChecked++;
      assert.deepEqual(signatures(snapshot.items), signatures(adjacent.items));
    }
  }
  const changed = corpus.find(row => row.sequence === 3);
  const prior = corpus.find(row => row.device === changed.device && row.sequence === 2);
  const previousTuples = new Set(prior.items.map(row => signature(row, keys)));
  const unchangedDuringUpgrade = changed.items.filter(row => previousTuples.has(signature(row, keys))).length;
  assert.equal(unchangedDuringUpgrade, 1);
  const rows = primary.flatMap(snapshot => snapshot.items);
  const missing = Object.fromEntries(fields.map(key => [key, rows.filter(row => values(row)[key] === null).length]));
  console.log(JSON.stringify({
    provider, eligible: primary.length, empty: primary.filter(s => !s.items.length).length,
    incomplete: corpus.filter(s => s.status === 'incomplete').length,
    failed: corpus.filter(s => s.status === 'failed').length,
    affected, fixtureIncidence: (affected / primary.length * 100).toFixed(1) + '%',
    rawRows: rows.length, missing, unknownPublisher: rows.filter(row => row.publisher == null).length,
    blankPublisher: rows.filter(row => typeof row.publisher === 'string' && !row.publisher.trim()).length,
    inferredOnlyArchitecture: rows.filter(row => !row.architecture && /\(x86\)/.test(values(row).path ?? '')).length,
    adjacentChecked, unchangedDuringUpgrade, reorderedChecked: primary.length,
    duplicateGroups: reports.length,
    separates: Object.fromEntries(discriminators.map((candidate, i) => [
      candidate.join('+'), reports.filter(report => report.separates[i]).length,
    ])),
    groups: reports.map(({ separates, ...report }) => report),
  }, null, 2));
}
