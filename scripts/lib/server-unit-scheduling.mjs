// Also the set of possible retry artifacts for the weekly report.
export const SERVER_UNIT_SHARDS = Object.freeze([1, 2, 3, 4, 5, 6]);

// Budget ~30 worker-minutes per runner, with four workers each. Keep the
// selection floor independent of capacity. Only the frozen combined plan runs.
export function serverUnitMatrix(plan) {
  const pending = new Set(plan.plans.combined);
  let ms = 0;
  for (const row of plan.rows) {
    if (!pending.delete(row.test)) continue;
    if (!Number.isFinite(row.ms) || row.ms <= 0) throw new Error('Invalid worker time for ' + row.test);
    ms += row.ms;
  }
  if (pending.size || ms === 0) throw new Error('Invalid server unit workload');
  const total = Math.min(plan.plans.combined.length, Math.max(2, Math.ceil(ms / 1_800_000)));
  return SERVER_UNIT_SHARDS.slice(0, total);
}
