// Also the set of possible retry artifacts for the weekly report.
export const SERVER_UNIT_SHARDS = Object.freeze([1, 2, 3, 4, 5, 6, 7]);

// Four workers per runner. Full runs also need to merge coverage over the
// entire inventory. Give them a shorter target without resizing partial runs.
// Capacity is chosen after selection and never changes the selection floor.
export function serverUnitMatrix(plan) {
  const pending = new Set(plan.plans.combined);
  let ms = 0;
  for (const row of plan.rows) {
    if (!pending.delete(row.test)) continue;
    if (!Number.isFinite(row.ms) || row.ms <= 0) throw new Error('Invalid worker time for ' + row.test);
    ms += row.ms;
  }
  if (pending.size || ms === 0) throw new Error('Invalid server unit workload');
  const count = plan.plans.combined.length;
  const full = count === plan.rows.length;
  const budget = (full ? 26 : 30) * 60_000;
  const total = Math.min(count, full ? SERVER_UNIT_SHARDS.length : 6, Math.max(2, Math.ceil(ms / budget)));
  return SERVER_UNIT_SHARDS.slice(0, total);
}
