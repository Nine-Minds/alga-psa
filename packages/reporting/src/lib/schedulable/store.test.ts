import { beforeEach, describe, expect, it, vi } from 'vitest';

const tenantDbMock = vi.fn();
vi.mock('@alga-psa/db', () => ({
  tenantDb: (...args: unknown[]) => tenantDbMock(...args),
}));

const { computeNextRunAt } = await import('./nextRun');
const { claimDueSchedules, latestRunWarnings, mapScheduleRow, pruneScheduleRuns, RUN_HISTORY_LIMIT } = await import('./store');

const TENANT = '11111111-1111-1111-1111-111111111111';
const NOW = new Date('2026-03-11T07:01:00Z');
const NEXT = new Date('2026-03-18T07:00:00Z');

interface Row {
  tenant: string;
  schedule_id: string;
  is_paused: boolean;
  next_run_at: Date | null;
  next_run_timezone?: string | null;
  send_time: string;
  recurrence: unknown;
}

/**
 * A tiny `report_schedules` that honours the optimistic guard the claim relies
 * on: the UPDATE matches only while the row still carries the `next_run_at` the
 * reader saw. That is the whole double-send defence, so it is what the fake
 * models.
 */
function fakeStore(initial: Row[]) {
  const rows = initial.map((row) => ({ next_run_timezone: 'UTC', ...row }));
  const db = {
    rows,
    table(name: string) {
      expect(name).toBe('report_schedules');
      let selected = [...rows];
      let guard: { schedule_id?: string; next_run_at?: Date; is_paused?: boolean; next_run_timezone?: string | null } = {};
      const builder: any = {
        where(column: string | Record<string, unknown>, value?: unknown) {
          if (typeof column === 'object') {
            guard = { ...guard, ...(column as typeof guard) };
            selected = selected.filter((row) => (row as never as Record<string, unknown>)[Object.keys(column)[0]] === Object.values(column)[0]);
            return builder;
          }
          if (column === 'next_run_timezone') {
            guard.next_run_timezone = value as string | null;
            return builder;
          }
          if (column === 'is_paused') {
            guard.is_paused = value as boolean;
            selected = selected.filter((row) => row.is_paused === value);
            return builder;
          }
          if (column === 'next_run_at' && value instanceof Date) {
            guard.next_run_at = value;
            selected = selected.filter(
              (row) => row.next_run_at instanceof Date && row.next_run_at.getTime() === value.getTime(),
            );
            return builder;
          }
          return builder;
        },
        whereNull(column: string) {
          expect(column).toBe('next_run_timezone');
          guard.next_run_timezone = null;
          return builder;
        },
        whereNotNull(column: string) {
          selected = selected.filter((row) => (row as never as Record<string, unknown>)[column] !== null);
          return builder;
        },
        select() {
          return Promise.resolve(selected.map((row) => ({ ...row })));
        },
        update(patch: Record<string, unknown>) {
          const live = rows.filter((row) => {
            if (guard.next_run_timezone !== undefined && row.next_run_timezone !== guard.next_run_timezone) return false;
            if (guard.schedule_id && row.schedule_id !== guard.schedule_id) return false;
            if (guard.is_paused !== undefined && row.is_paused !== guard.is_paused) return false;
            if (
              guard.next_run_at &&
              !(row.next_run_at instanceof Date && row.next_run_at.getTime() === guard.next_run_at.getTime())
            ) {
              return false;
            }
            return true;
          });
          for (const row of live) Object.assign(row, patch);
          return Promise.resolve(live.length);
        },
      };
      // The time comparison the claim's read uses (`next_run_at <= now`).
      const originalWhere = builder.where;
      builder.where = (column: unknown, operatorOrValue?: unknown, maybeValue?: unknown) => {
        if (column === 'next_run_at' && operatorOrValue === '<=') {
          selected = selected.filter(
            (row) => row.next_run_at instanceof Date && row.next_run_at.getTime() <= (maybeValue as Date).getTime(),
          );
          return builder;
        }
        return originalWhere(column as never, operatorOrValue);
      };
      return builder;
    },
  };
  return db;
}

const knex = {
  fn: { now: () => 'now()' },
  raw: (sql: string) => ({ sql }),
} as never;

beforeEach(() => {
  tenantDbMock.mockReset();
});

describe('claimDueSchedules', () => {
  it('claims a due schedule and advances its next run in the same statement', async () => {
    const store = fakeStore([
      {
        tenant: TENANT,
        schedule_id: 's-1',
        is_paused: false,
        next_run_at: new Date('2026-03-11T07:00:00Z'),
        send_time: '07:00',
        recurrence: { frequency: 'weekly', weekday: 3 },
      },
    ]);
    tenantDbMock.mockReturnValue(store);

    const claimed = await claimDueSchedules(knex, TENANT, NOW, () => NEXT, 'UTC');
    expect(claimed.map((row) => row.schedule_id)).toEqual(['s-1']);
    expect(store.rows[0].next_run_at).toEqual(NEXT);
    expect(store.rows[0]).toMatchObject({ last_dispatched_at: NOW, dispatch_pending: true });
  });

  it('claims nothing that is paused or not yet due', async () => {
    const store = fakeStore([
      {
        tenant: TENANT,
        schedule_id: 's-paused',
        is_paused: true,
        next_run_at: new Date('2026-03-11T07:00:00Z'),
        send_time: '07:00',
        recurrence: {},
      },
      {
        tenant: TENANT,
        schedule_id: 's-future',
        is_paused: false,
        next_run_at: new Date('2026-03-12T07:00:00Z'),
        send_time: '07:00',
        recurrence: {},
      },
      {
        tenant: TENANT,
        schedule_id: 's-never',
        is_paused: false,
        next_run_at: null,
        send_time: '07:00',
        recurrence: {},
      },
    ]);
    tenantDbMock.mockReturnValue(store);
    expect(await claimDueSchedules(knex, TENANT, NOW, () => NEXT, 'UTC')).toEqual([]);
  });

  it('is idempotent across two overlapping ticks: one claim, one advance', async () => {
    // The double fan-out case. Both ticks read the same due row; only the first
    // UPDATE matches, so exactly one send is enqueued.
    const store = fakeStore([
      {
        tenant: TENANT,
        schedule_id: 's-1',
        is_paused: false,
        next_run_at: new Date('2026-03-11T07:00:00Z'),
        send_time: '07:00',
        recurrence: { frequency: 'weekly', weekday: 3 },
      },
    ]);
    tenantDbMock.mockReturnValue(store);

    const [first, second] = await Promise.all([
      claimDueSchedules(knex, TENANT, NOW, () => NEXT, 'UTC'),
      claimDueSchedules(knex, TENANT, NOW, () => NEXT, 'UTC'),
    ]);

    expect(first.map((row) => row.schedule_id)).toEqual(['s-1']);
    expect(second).toEqual([]);
    expect(store.rows[0].next_run_at).toEqual(NEXT);
  });
});

describe('timezone reconciliation before claims', () => {
  function schedule(timeZone: string | null, due: string) {
    return {
      tenant: TENANT, schedule_id: 's-1', is_paused: false,
      next_run_at: new Date(due), next_run_timezone: timeZone,
      send_time: '07:00', recurrence: { frequency: 'weekly' as const, weekday: 1 },
    };
  }

  function tick(at: string, timeZone: string) {
    const now = new Date(at);
    return claimDueSchedules(knex, TENANT, now,
      (row) => computeNextRunAt(row.recurrence, row.send_time, timeZone, now), timeZone);
  }

  it('moves a UTC occurrence to New York before claiming, then delivers only once', async () => {
    const store = fakeStore([schedule('UTC', '2026-12-14T07:00:00Z')]);
    tenantDbMock.mockReturnValue(store);
    const rebases = await Promise.all([
      tick('2026-12-14T07:00:00Z', 'America/New_York'),
      tick('2026-12-14T07:00:00Z', 'America/New_York'),
    ]);
    expect(rebases.flat()).toEqual([]);
    expect(store.rows[0].next_run_at).toEqual(new Date('2026-12-14T12:00:00Z'));
    expect(store.rows[0].next_run_timezone).toBe('America/New_York');
    expect(await tick('2026-12-14T11:59:00Z', 'America/New_York')).toEqual([]);
    const claims = await Promise.all([
      tick('2026-12-14T12:00:00Z', 'America/New_York'),
      tick('2026-12-14T12:00:00Z', 'America/New_York'),
    ]);
    expect(claims.flat().map(row => row.schedule_id)).toEqual(['s-1']);
    expect(await tick('2026-12-14T12:01:00Z', 'America/New_York')).toEqual([]);
    expect(store.rows[0].next_run_at).toEqual(new Date('2026-12-21T12:00:00Z'));
  });

  it('also brings forward future occurrences when moving east across a date boundary', async () => {
    const store = fakeStore([schedule('America/New_York', '2026-12-14T12:00:00Z')]);
    tenantDbMock.mockReturnValue(store);
    expect(await tick('2026-12-13T20:00:00Z', 'Asia/Tokyo')).toEqual([]);
    expect(store.rows[0].next_run_at).toEqual(new Date('2026-12-13T22:00:00Z'));
    expect(await tick('2026-12-13T22:00:00Z', 'Asia/Tokyo')).toHaveLength(1);
  });

  it('rebases unknown timezone provenance without sending an overdue occurrence', async () => {
    const store = fakeStore([schedule(null, '2026-12-14T07:00:00Z')]);
    tenantDbMock.mockReturnValue(store);
    expect(await tick('2026-12-14T13:00:00Z', 'America/New_York')).toEqual([]);
    expect(store.rows[0].next_run_at).toEqual(new Date('2026-12-21T12:00:00Z'));
  });

  it('keeps next week pending when the timezone changes after this week was claimed', async () => {
    const store = fakeStore([schedule('UTC', '2026-12-14T07:00:00Z')]);
    tenantDbMock.mockReturnValue(store);
    expect(await tick('2026-12-14T07:00:00Z', 'UTC')).toHaveLength(1);
    expect(await tick('2026-12-14T08:00:00Z', 'America/New_York')).toEqual([]);
    expect(store.rows[0].next_run_at).toEqual(new Date('2026-12-21T12:00:00Z'));
    expect(await tick('2026-12-14T12:00:00Z', 'America/New_York')).toEqual([]);
  });

  it('does not reinterpret an enqueue retry in an unchanged timezone', async () => {
    const store = fakeStore([schedule('America/New_York', '2026-12-14T12:01:00Z')]);
    tenantDbMock.mockReturnValue(store);
    expect(await tick('2026-12-14T12:01:00Z', 'America/New_York')).toHaveLength(1);
  });

  it('claims a rebased occurrence once if the tick arrives after its new send time', async () => {
    const store = fakeStore([schedule('America/New_York', '2026-12-14T12:00:00Z')]);
    tenantDbMock.mockReturnValue(store);
    const claims = await Promise.all([
      tick('2026-12-14T07:03:00Z', 'UTC'), tick('2026-12-14T07:03:00Z', 'UTC'),
    ]);
    expect(claims.flat().map(row => row.schedule_id)).toEqual(['s-1']);
    expect(store.rows[0].next_run_at).toEqual(new Date('2026-12-21T07:00:00Z'));
  });
});

describe('mapScheduleRow', () => {
  it('reads jsonb columns whether the driver hands them over parsed or as text', () => {
    const base = {
      tenant: TENANT,
      schedule_id: 's-1',
      report_id: 'ticket-workload',
      name: 'Weekly workload',
      send_time: '07:00',
      include_link: true,
      owner_user_id: 'u-1',
      created_by: 'u-1',
      is_paused: false,
      paused_reason: null,
      next_run_at: new Date('2026-03-18T07:00:00Z'),
      last_run_at: null,
      last_error: null,
      consecutive_failures: 0,
    };
    const parsed = mapScheduleRow(
      {
        ...base,
        parameters: { rangeToken: 'previousWeek', filters: {} },
        recurrence: { frequency: 'weekly', weekday: 3 },
        formats: { pdf: true, csv: true },
        recipients: { userIds: ['u-2'], contactIds: [] },
      } as never,
      { canManage: true },
    );
    const asText = mapScheduleRow(
      {
        ...base,
        parameters: JSON.stringify({ rangeToken: 'previousWeek', filters: {} }),
        recurrence: JSON.stringify({ frequency: 'weekly', weekday: 3 }),
        formats: JSON.stringify({ pdf: true, csv: true }),
        recipients: JSON.stringify({ userIds: ['u-2'], contactIds: [] }),
      } as never,
      { canManage: true },
    );
    expect(asText).toEqual(parsed);
    expect(parsed.nextRunAt).toBe('2026-03-18T07:00:00.000Z');
    expect(parsed.recipients.userIds).toEqual(['u-2']);
    expect(parsed.lastRunWarnings).toEqual([]);
  });

  it('withholds run data from a viewer who cannot manage the schedule', () => {
    // A skipped recipient carries their email address, so the list must not
    // hand the last run's recipients to everyone with reports:read.
    const warning = {
      kind: 'user' as const,
      id: 'u-9',
      email: 'left@b.test',
      status: 'skipped' as const,
      reason: 'no longer permitted',
      reasonCode: 'missing_permission' as const,
    };
    const row = {
      tenant: TENANT,
      schedule_id: 's-1',
      report_id: 'ticket-workload',
      name: 'Weekly workload',
      parameters: { rangeToken: 'previousWeek', filters: {} },
      recurrence: { frequency: 'weekly', weekday: 3 },
      send_time: '07:00',
      formats: { pdf: true, csv: false },
      include_link: true,
      recipients: { userIds: ['u-2'], contactIds: [] },
      owner_user_id: 'u-1',
      created_by: 'u-1',
      is_paused: false,
      paused_reason: null,
      next_run_at: null,
      last_run_at: null,
      last_error: null,
      consecutive_failures: 0,
    } as never;

    expect(mapScheduleRow(row, { canManage: true, lastRunWarnings: [warning] }).lastRunWarnings).toEqual([
      warning,
    ]);
    expect(mapScheduleRow(row, { canManage: false, lastRunWarnings: [warning] }).lastRunWarnings).toEqual([]);
  });
});

describe('latestRunWarnings', () => {
  it('surfaces only the undelivered recipients of the LATEST run per schedule', async () => {
    // One row per schedule comes back: the DISTINCT ON does the picking in the
    // database, so the newest run is the only one read.
    const runs = [
      {
        schedule_id: 's-1',
        recipient_results: [
          { kind: 'user', id: 'u-1', email: 'a@b.test', status: 'sent', reason: null },
          {
            kind: 'user',
            id: 'u-2',
            email: null,
            status: 'skipped',
            reason: 'Missing the reports:read permission',
            reasonCode: 'missing_permission',
          },
        ],
      },
    ];
    const selected: unknown[] = [];
    tenantDbMock.mockReturnValue({
      table() {
        const builder: any = {
          whereIn: () => builder,
          orderBy: () => builder,
          select: (...args: unknown[]) => {
            selected.push(...args);
            return Promise.resolve(runs);
          },
        };
        return builder;
      },
    });

    const warnings = await latestRunWarnings(knex, TENANT, ['s-1']);
    expect(warnings.get('s-1')).toEqual([
      {
        kind: 'user',
        id: 'u-2',
        email: null,
        status: 'skipped',
        reason: 'Missing the reports:read permission',
        reasonCode: 'missing_permission',
      },
    ]);
    expect(selected).toEqual([{ sql: 'DISTINCT ON (schedule_id) schedule_id, recipient_results' }]);
  });

  it('costs no statement when there is nothing to look up', async () => {
    expect((await latestRunWarnings(knex, TENANT, [])).size).toBe(0);
    expect(tenantDbMock).not.toHaveBeenCalled();
  });
});

describe('pruneScheduleRuns', () => {
  /** A runs table that answers the cutoff probe and records the delete. */
  function fakeRuns(cutoff: Date | null) {
    const calls: Array<{ offset?: number; deletedBelow?: Date }> = [];
    const db = {
      calls,
      table() {
        const state: { offset?: number; cutoff?: Date } = {};
        const builder: any = {
          where(column: unknown, operator?: unknown, value?: unknown) {
            if (column === 'started_at' && operator === '<=') state.cutoff = value as Date;
            return builder;
          },
          orderBy: () => builder,
          offset(value: number) {
            state.offset = value;
            return builder;
          },
          limit: () => builder,
          first() {
            calls.push({ offset: state.offset });
            return Promise.resolve(cutoff ? { started_at: cutoff } : undefined);
          },
          del() {
            calls.push({ deletedBelow: state.cutoff });
            return Promise.resolve(3);
          },
        };
        return builder;
      },
    };
    return db;
  }

  it('deletes everything at or before the oldest kept run', async () => {
    const cutoff = new Date('2025-01-01T07:00:00Z');
    const runs = fakeRuns(cutoff);
    tenantDbMock.mockReturnValue(runs);
    expect(await pruneScheduleRuns(knex, TENANT, 's-1')).toBe(3);
    expect(runs.calls).toEqual([{ offset: RUN_HISTORY_LIMIT }, { deletedBelow: cutoff }]);
  });

  it('deletes nothing while the history is under the limit', async () => {
    const runs = fakeRuns(null);
    tenantDbMock.mockReturnValue(runs);
    expect(await pruneScheduleRuns(knex, TENANT, 's-1')).toBe(0);
    expect(runs.calls).toEqual([{ offset: RUN_HISTORY_LIMIT }]);
  });
});

it('records a failed manual attempt on the schedule and in history without moving the cadence', async () => {
  const { recoverFailedScheduleEnqueue } = await import('./store');
  const update = vi.fn().mockResolvedValue(1);
  const insert = vi.fn();
  const query = { where: () => query, orderBy: () => query, offset: () => query, limit: () => query,
    first: async () => undefined, update, insert };
  tenantDbMock.mockReturnValue({ table: () => query });
  const db = { raw: vi.fn(), fn: { now: () => NOW } };
  await recoverFailedScheduleEnqueue(db as never, TENANT,
    { schedule_id: 'manual', formats: { pdf: true, csv: false } } as never, null, NOW, 'failed');
  expect(update.mock.calls[0][0]).toMatchObject({ last_run_at: NOW, last_error: 'failed' });
  expect(update.mock.calls[0][0]).not.toHaveProperty('next_run_at');
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({
    tenant: TENANT, schedule_id: 'manual', status: 'failed', started_at: NOW, error: 'failed',
  }));
});

it('skips history when an in-flight claim has been deleted or replaced', async () => {
  const { recoverFailedScheduleEnqueue } = await import('./store');
  const query = { where: () => query, update: async () => 0 };
  const table = vi.fn(() => query);
  tenantDbMock.mockReturnValue({ table });
  await recoverFailedScheduleEnqueue({ raw: vi.fn(), fn: { now: () => NOW } } as never, TENANT,
    { schedule_id: 'gone' } as never, NEXT, NOW, 'failed');
  expect(table.mock.calls).toEqual([['report_schedules']]);
});
