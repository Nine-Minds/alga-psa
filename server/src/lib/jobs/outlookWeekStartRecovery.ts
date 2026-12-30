import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import { resolveScheduleWeekStarts, unresolvedOutlookWeekStarts } from '@alga-psa/shared/utils/scheduleWeekStart';
import type { IRecurrencePattern } from '@alga-psa/types';
import { getRedisClient, getRedisConfig } from '@/config/redisConfig';
import { acquireMaintenanceJobLock } from '../eventBus/subscribers/maintenanceJobLock';

const JOB = 'outlook-week-start-recovery';
const INTERVAL_MS = 60_000;
const BATCH_SIZE = 8;
const PAGE_SIZE = 256;
const SERIES_TIMEOUT_MS = 5_000;

type RecoveryCursor = { tenant: string; entry_id: string };
type RecoveryEntry = RecoveryCursor & {
  scheduled_start: Date | string;
  is_all_day?: boolean | null;
  recurrence_pattern: IRecurrencePattern;
};

export async function recoverOutlookWeekStartBatch(knex: Knex, cursor?: RecoveryCursor): Promise<RecoveryCursor | undefined> {
  const db = tenantDb(knex, '__outlook_recurrence_discovery__');
  const query = db.unscoped<RecoveryEntry>('schedule_entries as e', 'recover legacy Outlook recurrence masters')
    .select('e.tenant', 'e.entry_id', 'e.scheduled_start', 'e.is_all_day', 'e.recurrence_pattern')
    .where('e.is_recurring', true)
    .whereNull('e.original_entry_id')
    .whereRaw("e.recurrence_pattern->>'frequency' = 'weekly' AND e.recurrence_pattern->>'weekStartsOn' IS NULL")
    .orderBy(['e.tenant', 'e.entry_id'])
    .limit(PAGE_SIZE);
  if (cursor) query.whereRaw('(e.tenant, e.entry_id) > (?, ?)', [cursor.tenant, cursor.entry_id]);
  const entries = await query;
  const mapped = await unresolvedOutlookWeekStarts(db, entries);
  let attempted = 0;
  let last: RecoveryCursor | undefined;
  for (const entry of entries) {
    last = { tenant: entry.tenant, entry_id: entry.entry_id };
    if (!mapped.get(entry.tenant)?.has(entry.entry_id)) continue;
    try {
      await resolveScheduleWeekStarts(knex, entry.tenant, [entry], { signal: AbortSignal.timeout(SERIES_TIMEOUT_MS) });
    } catch (error) {
      logger.warn('[OutlookWeekStartRecovery] Could not recover schedule series', {
        tenant: entry.tenant, entryId: entry.entry_id, error,
      });
    }
    if (++attempted === BATCH_SIZE) break;
  }
  return last;
}

export async function recoverNextBatch(): Promise<void> {
  const lock = await acquireMaintenanceJobLock(JOB);
  if (!lock) return;
  try {
    const redis = await getRedisClient();
    try {
      const key = `${getRedisConfig().prefix}${JOB}:cursor`;
      const saved = await redis.get(key);
      const next = await recoverOutlookWeekStartBatch(await getAdminConnection(), saved ? JSON.parse(saved) : undefined);
      // Advance even when a series fails. A depleted page wraps the sweep so
      // unavailable mappings are retried without starving later series.
      if (next) await redis.set(key, JSON.stringify(next));
      else await redis.del(key);
    } finally {
      // getRedisClient() opens a connection per call; this run owns it.
      await redis.quit().catch(() => redis.disconnect().catch(() => undefined));
    }
  } finally {
    await lock.release();
  }
}

const key = Symbol.for('alga.outlookWeekStartRecovery');
const globals = globalThis as unknown as Record<symbol, { timer?: ReturnType<typeof setInterval>; running?: Promise<void> }>;
const state = globals[key] ??= {};

export function startOutlookWeekStartRecovery(): void {
  if (state.timer) return;
  const tick = () => {
    if (state.running) return;
    state.running = recoverNextBatch()
      .catch((error) => logger.warn('[OutlookWeekStartRecovery] Batch failed', { error }))
      .finally(() => { state.running = undefined; });
  };
  // The event bus awaits subscribers serially, so provider work runs on its
  // own timer outside the maintenance subscriber and reminder dispatch.
  state.timer = setInterval(tick, INTERVAL_MS);
  state.timer.unref?.();
  tick();
}

export function stopOutlookWeekStartRecovery(): void {
  if (state.timer) clearInterval(state.timer);
  state.timer = undefined;
}
