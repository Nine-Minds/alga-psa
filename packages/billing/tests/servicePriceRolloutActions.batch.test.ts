import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  rows: [] as Array<Record<string, unknown>>,
  whereInIds: [] as string[],
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => any) => (...args: any[]) =>
    fn({ user_id: 'user-1' }, { tenant: 'tenant-a' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: unknown[]) => mocks.hasPermission(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: vi.fn(async (_knex: unknown, cb: (trx: unknown) => Promise<unknown>) => cb({})),
  tenantDb: () => ({
    table: () => {
      const builder: any = {
        whereIn: (_col: string, ids: string[]) => {
          mocks.whereInIds = ids;
          return builder;
        },
        select: () => Promise.resolve(mocks.rows),
      };
      return builder;
    },
    tenantJoin: vi.fn(),
  }),
}));

import { getServiceContractUsageBatch } from '../src/actions/servicePriceRolloutActions';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasPermission.mockResolvedValue(true);
  mocks.rows = [];
  mocks.whereInIds = [];
});

describe('getServiceContractUsageBatch', () => {
  it('batches usage counts across multiple services, deduplicating repeated lines and preserving zeroes', async () => {
    mocks.rows = [
      { service_id: 'svc-1', contract_line_id: 'line-1', contract_id: 'c-1', custom_rate: null, rate_provenance: 'inherited' },
      { service_id: 'svc-1', contract_line_id: 'line-1', contract_id: 'c-1', custom_rate: null, rate_provenance: 'inherited' },
      { service_id: 'svc-1', contract_line_id: 'line-2', contract_id: 'c-1', custom_rate: 15000, rate_provenance: 'custom' },
      { service_id: 'svc-1', contract_line_id: 'line-3', contract_id: 'c-2', custom_rate: null, rate_provenance: 'unreviewed' },
    ];

    const result = await getServiceContractUsageBatch(['svc-1', 'svc-2', 'svc-1']);

    expect(mocks.whereInIds).toEqual(['svc-1', 'svc-2']);
    expect(result).toEqual({
      'svc-1': {
        contractCount: 2,
        lineCount: 3,
        byProvenance: { inherited: 1, custom: 1, unreviewed: 1 },
      },
      'svc-2': {
        contractCount: 0,
        lineCount: 0,
        byProvenance: { inherited: 0, custom: 0, unreviewed: 0 },
      },
    });
  });

  it('returns empty map without hitting the database for empty input', async () => {
    const result = await getServiceContractUsageBatch([]);
    expect(result).toEqual({});
    expect(mocks.whereInIds).toEqual([]);
  });

  it('enforces billing:read permission', async () => {
    mocks.hasPermission.mockResolvedValueOnce(false);
    const result = await getServiceContractUsageBatch(['svc-1']);
    expect(result).toHaveProperty('permissionError');
  });
});
