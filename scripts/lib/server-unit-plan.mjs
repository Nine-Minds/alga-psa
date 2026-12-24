import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mandatory } from './impact-ranking.mjs';
import { isDeepStrictEqual } from 'node:util';

// The digest comes from the planning job, never from a shard's report.
export function readServerUnitPlan(root, revision, digest) {
  if (digest === undefined) return null; // Local full-suite invocation.
  const raw = readFileSync(path.join(root, 'test-results/test-impact/prediction.json'));
  if (createHash('sha256').update(raw).digest('hex') !== digest) throw new Error('Server unit plan digest mismatch');
  const plan = JSON.parse(raw);
  if (plan.version !== 2 || plan.revision !== revision || plan.fraction !== 0.2) throw new Error('Wrong server unit plan or revision');
  const inventory = plan.rows.map(row => row.test);
  if (!inventory.length || !isDeepStrictEqual(inventory, [...new Set(inventory)].sort())) throw new Error('Invalid plan inventory');
  let parent = new Set(inventory);
  const required = plan.rows.filter(mandatory);
  for (const key of ['combined', 'budget15', 'budget10', 'budget5']) {
    const tests = plan.plans[key];
    const selected = new Set(tests);
    if (!isDeepStrictEqual(tests, [...selected].sort()) || tests.some(test => !parent.has(test))
      || required.some(row => !selected.has(row.test))) throw new Error('Invalid nested selection: ' + key);
    parent = selected;
  }
  const selected = plan.plans.combined;
  const mode = selected.length === inventory.length ? 'full' : 'impact';
  if (!selected.length || (mode === 'impact' && (plan.fallback || !plan.baseline || !plan.base))) {
    throw new Error('Incomplete server unit plan');
  }
  return { inventory, selected, mode, digest, plan };
}

export function requiredFiles(selection, inventory) {
  if (!selection) return inventory;
  if (!isDeepStrictEqual(selection.inventory, inventory)) throw new Error('Plan differs from server unit inventory');
  return selection.selected;
}
