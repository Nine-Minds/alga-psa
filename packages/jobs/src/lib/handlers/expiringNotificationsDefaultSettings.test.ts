import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const mockState = vi.hoisted(() => ({
  defaultSettings: undefined as Row | undefined,
  credits: [] as Row[],
  hourBlocks: [] as Row[],
  publishEvent: vi.fn(async (_event?: any) => undefined),
}));

function createMockKnex() {
  const knex = ((tableName: string) => {
    const baseTable = tableName.split(/\s+as\s+/i)[0].trim();
    let rows: Row[] =
      baseTable === 'credit_tracking'
        ? [...mockState.credits]
        : baseTable === 'hour_blocks'
          ? [...mockState.hourBlocks]
          : [];

    const builder: any = {
      select() {
        return builder;
      },
      where(colOrObj: unknown, opOrVal?: unknown, maybeVal?: unknown) {
        if (typeof colOrObj === 'object' && colOrObj !== null) {
          const criteria = colOrObj as Record<string, unknown>;
          rows = rows.filter((row) =>
            Object.entries(criteria).every(([k, v]) => (row[k] === undefined ? true : row[k] === v)),
          );
          return builder;
        }
        if (typeof colOrObj === 'string') {
          if (maybeVal !== undefined) {
            if (opOrVal === '>') {
              rows = rows.filter((row) => Number(row[colOrObj]) > Number(maybeVal));
            }
          } else {
            rows = rows.filter((row) => row[colOrObj] === opOrVal);
          }
        }
        return builder;
      },
      whereNull(column: string) {
        rows = rows.filter((row) => row[column] == null);
        return builder;
      },
      whereNotNull(column: string) {
        rows = rows.filter((row) => row[column] != null);
        return builder;
      },
      whereBetween(column: string, [start, end]: [string, string]) {
        const startMs = new Date(start).getTime();
        const endMs = new Date(end).getTime();
        rows = rows.filter((row) => {
          const ts = new Date(row[column]).getTime();
          return ts >= startMs && ts <= endMs;
        });
        return builder;
      },
      whereIn() {
        return builder;
      },
      async first() {
        if (baseTable === 'default_billing_settings') {
          return mockState.defaultSettings;
        }
        return rows[0];
      },
      then(resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return builder;
  }) as any;

  knex.raw = vi.fn((sql: string) => sql);
  return knex;
}

const mockKnex = createMockKnex();

vi.mock('@alga-psa/db', () => ({
  runWithTenant: vi.fn(async (_tenantId: string, fn: () => Promise<void>) => fn()),
  getConnection: vi.fn(async () => mockKnex),
  resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    tenantJoin: (q: any) => q,
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: mockState.publishEvent,
}));

vi.mock('@alga-psa/shared/billingClients/hourBlockService', () => ({
  blockOwnerAtDate: vi.fn(() => 'null'),
}));

import { expiringCreditsNotificationHandler } from './expiringCreditsNotificationHandler';
import { expiringHourBlocksNotificationHandler } from './expiringHourBlocksNotificationHandler';

describe('expiring notification handlers fallback when default_billing_settings row is absent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));

    mockState.defaultSettings = undefined;
    mockState.credits = [
      {
        credit_id: 'credit-30',
        tenant: 'tenant-1',
        client_id: 'client-1',
        is_expired: false,
        remaining_amount: 5000,
        expiration_date: '2026-07-01T12:00:00.000Z', // +30 days
      },
      {
        credit_id: 'credit-7',
        tenant: 'tenant-1',
        client_id: 'client-1',
        is_expired: false,
        remaining_amount: 3000,
        expiration_date: '2026-06-08T12:00:00.000Z', // +7 days
      },
      {
        credit_id: 'credit-1',
        tenant: 'tenant-1',
        client_id: 'client-1',
        is_expired: false,
        remaining_amount: 1000,
        expiration_date: '2026-06-02T12:00:00.000Z', // +1 day
      },
      {
        credit_id: 'credit-14',
        tenant: 'tenant-1',
        client_id: 'client-1',
        is_expired: false,
        remaining_amount: 2000,
        expiration_date: '2026-06-15T12:00:00.000Z', // +14 days
      },
    ];
    mockState.hourBlocks = [
      {
        block_id: 'block-30',
        tenant: 'tenant-1',
        client_id: 'client-1',
        status: 'active',
        remaining_minutes: 120,
        expiration_date: '2026-07-01', // +30 days
      },
      {
        block_id: 'block-7',
        tenant: 'tenant-1',
        client_id: 'client-1',
        status: 'active',
        remaining_minutes: 60,
        expiration_date: '2026-06-08', // +7 days
      },
      {
        block_id: 'block-1',
        tenant: 'tenant-1',
        client_id: 'client-1',
        status: 'active',
        remaining_minutes: 30,
        expiration_date: '2026-06-02', // +1 day
      },
      {
        block_id: 'block-14',
        tenant: 'tenant-1',
        client_id: 'client-1',
        status: 'active',
        remaining_minutes: 90,
        expiration_date: '2026-06-15', // +14 days
      },
    ];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('expiringCreditsNotificationHandler falls back to [30, 7, 1] when default_billing_settings has no row', async () => {
    await expiringCreditsNotificationHandler({ tenantId: 'tenant-1' });

    expect(mockState.publishEvent).toHaveBeenCalledTimes(3);
    const thresholds = mockState.publishEvent.mock.calls.map(([event]: any[]) => ({
      eventType: event.eventType,
      daysBeforeExpiration: event.payload.daysBeforeExpiration,
      creditIds: event.payload.credits.map((c: any) => c.creditId),
    }));
    expect(thresholds).toEqual([
      { eventType: 'CREDIT_EXPIRING', daysBeforeExpiration: 30, creditIds: ['credit-30'] },
      { eventType: 'CREDIT_EXPIRING', daysBeforeExpiration: 7, creditIds: ['credit-7'] },
      { eventType: 'CREDIT_EXPIRING', daysBeforeExpiration: 1, creditIds: ['credit-1'] },
    ]);
  });

  it('expiringCreditsNotificationHandler skips notifications when default_billing_settings exists with [] or null', async () => {
    mockState.defaultSettings = { credit_expiration_notification_days: [] };
    await expiringCreditsNotificationHandler({ tenantId: 'tenant-1' });
    expect(mockState.publishEvent).not.toHaveBeenCalled();

    mockState.defaultSettings = { credit_expiration_notification_days: null };
    await expiringCreditsNotificationHandler({ tenantId: 'tenant-1' });
    expect(mockState.publishEvent).not.toHaveBeenCalled();
  });

  it('expiringCreditsNotificationHandler respects custom thresholds on default_billing_settings', async () => {
    mockState.defaultSettings = { credit_expiration_notification_days: [14] };
    await expiringCreditsNotificationHandler({ tenantId: 'tenant-1' });

    expect(mockState.publishEvent).toHaveBeenCalledTimes(1);
    expect(mockState.publishEvent.mock.calls[0][0]).toMatchObject({
      eventType: 'CREDIT_EXPIRING',
      payload: {
        daysBeforeExpiration: 14,
        credits: [expect.objectContaining({ creditId: 'credit-14' })],
      },
    });
  });

  it('expiringHourBlocksNotificationHandler falls back to [30, 7, 1] when default_billing_settings has no row', async () => {
    await expiringHourBlocksNotificationHandler({ tenantId: 'tenant-1' });

    expect(mockState.publishEvent).toHaveBeenCalledTimes(3);
    const thresholds = mockState.publishEvent.mock.calls.map(([event]: any[]) => ({
      eventType: event.eventType,
      daysBeforeExpiration: event.payload.daysBeforeExpiration,
      blockIds: event.payload.blocks.map((b: any) => b.blockId),
    }));
    expect(thresholds).toEqual([
      { eventType: 'HOUR_BLOCK_EXPIRING', daysBeforeExpiration: 30, blockIds: ['block-30'] },
      { eventType: 'HOUR_BLOCK_EXPIRING', daysBeforeExpiration: 7, blockIds: ['block-7'] },
      { eventType: 'HOUR_BLOCK_EXPIRING', daysBeforeExpiration: 1, blockIds: ['block-1'] },
    ]);
  });

  it('expiringHourBlocksNotificationHandler skips notifications when default_billing_settings exists with [] or null', async () => {
    mockState.defaultSettings = { credit_expiration_notification_days: [] };
    await expiringHourBlocksNotificationHandler({ tenantId: 'tenant-1' });
    expect(mockState.publishEvent).not.toHaveBeenCalled();

    mockState.defaultSettings = { credit_expiration_notification_days: null };
    await expiringHourBlocksNotificationHandler({ tenantId: 'tenant-1' });
    expect(mockState.publishEvent).not.toHaveBeenCalled();
  });

  it('expiringHourBlocksNotificationHandler respects custom thresholds on default_billing_settings', async () => {
    mockState.defaultSettings = { credit_expiration_notification_days: [14] };
    await expiringHourBlocksNotificationHandler({ tenantId: 'tenant-1' });

    expect(mockState.publishEvent).toHaveBeenCalledTimes(1);
    expect(mockState.publishEvent.mock.calls[0][0]).toMatchObject({
      eventType: 'HOUR_BLOCK_EXPIRING',
      payload: {
        daysBeforeExpiration: 14,
        blocks: [expect.objectContaining({ blockId: 'block-14' })],
      },
    });
  });
});
