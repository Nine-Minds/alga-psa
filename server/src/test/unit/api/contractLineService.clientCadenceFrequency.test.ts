import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * REST behaviour of the client-cadence billing-frequency rule.
 *
 * A client-cadence line bills once per CLIENT billing period and the engine
 * never reads `contract_lines.billing_frequency`, so the API stops accepting a
 * divergent value it would silently ignore. The rule fires on a REQUESTED
 * change only: a PATCH that repeats the stored values of a legacy mismatched
 * line must save, and must leave the stored frequency byte-identical.
 */

const withTransaction = vi.fn();

class MockBaseService<T> {
  constructor(_config: unknown) {}
  async getKnex(): Promise<{ knex: unknown }> {
    throw new Error('getKnex mock not provided');
  }
  async filterAuditFields(_conn: unknown, data: Record<string, unknown>) {
    return data;
  }
  async addUpdateAuditFields(_conn: unknown, data: Record<string, unknown>) {
    return { ...data };
  }
  async addCreateAuditFields(_conn: unknown, data: Record<string, unknown>) {
    return { ...data };
  }
}

vi.mock('@alga-psa/db', () => ({
  BaseService: MockBaseService,
  withTransaction: (...args: any[]) => withTransaction(...args),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any) => q,
  }),
}));

vi.mock('@alga-psa/billing/models/contractLine', () => ({ default: class ContractLine {} }));
vi.mock('@alga-psa/billing/models/contractLineFixedConfig', () => ({ default: class ContractLineFixedConfig {} }));
vi.mock('@alga-psa/billing/services', () => ({
  ContractLineServiceConfigurationService: class ContractLineServiceConfigurationService {},
}));
vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('server/src/lib/repositories/contractLineRepository', () => ({
  addContractLine: vi.fn(),
  removeContractLine: vi.fn(),
}));

/** A legacy mismatch: a quarterly line on a client that bills monthly. */
const STORED_LINE = {
  contract_line_id: 'line-1',
  contract_id: 'contract-1',
  contract_line_name: 'Quarterly line',
  contract_line_type: 'Fixed',
  cadence_owner: 'client',
  billing_timing: 'arrears',
  billing_frequency: 'quarterly',
};

function makeTrx(updates: Array<Record<string, unknown>>) {
  return (table: string): any => {
    if (table === 'contract_lines') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => ({ ...STORED_LINE }));
      builder.update = vi.fn((payload: Record<string, unknown>) => {
        updates.push(payload);
        return builder;
      });
      builder.returning = vi.fn(async () => [{ ...STORED_LINE, ...updates[updates.length - 1] }]);
      return builder;
    }
    if (table === 'contracts as ct') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => ({ billing_cycle: 'monthly' }));
      return builder;
    }
    if (table === 'contract_line_prepaid_blocks') {
      const builder: any = {};
      builder.whereIn = vi.fn(() => builder);
      builder.select = vi.fn(async () => []);
      return builder;
    }
    throw new Error(`Unexpected table access: ${table}`);
  };
}

async function updateLine(data: Record<string, unknown>) {
  const updates: Array<Record<string, unknown>> = [];
  const trx = makeTrx(updates);
  withTransaction.mockImplementation(async (_knex: unknown, fn: any) => fn(trx));
  const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
  const service = new ContractLineService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
  const result = await service.update('line-1', data as any, { tenant: 'tenant-1', userId: 'user-1' } as any);
  return { result, updates };
}

describe('ContractLineService: client-cadence billing frequency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('saves an unrelated PATCH of a legacy mismatched line without touching its frequency', async () => {
    const { updates } = await updateLine({ contract_line_name: 'Renamed line' });

    expect(updates).toHaveLength(1);
    expect(updates[0].contract_line_name).toBe('Renamed line');
    expect(updates[0]).not.toHaveProperty('billing_frequency');
  });

  it('saves a whole-object PATCH that repeats the stored cadence owner and frequency', async () => {
    // API clients send the object back; repeating a value is not changing it.
    const { updates } = await updateLine({
      contract_line_name: 'Renamed line',
      cadence_owner: 'client',
      billing_frequency: 'quarterly',
    });

    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty('billing_frequency');
    expect(updates[0].cadence_owner).toBe('client');
  });

  it('rejects a newly requested divergent frequency, naming the client cycle', async () => {
    await expect(updateLine({ billing_frequency: 'annually' })).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
      statusCode: 400,
    });
    await expect(updateLine({ billing_frequency: 'annually' })).rejects.toThrow(/monthly/);
  });

  it("accepts resolving the line to the client's cycle", async () => {
    const { updates } = await updateLine({ billing_frequency: 'monthly' });

    expect(updates[0].billing_frequency).toBe('monthly');
  });

  it('rejects moving a divergent contract-cadence line onto the client schedule', async () => {
    // Stored is client cadence here, so flip the stored owner for this case by
    // asking for the switch the other way round: contract -> client with a
    // divergent stored frequency is refused until the user resolves it.
    const updates: Array<Record<string, unknown>> = [];
    const trx = (table: string): any => {
      if (table === 'contract_lines') {
        const builder: any = {};
        builder.where = vi.fn(() => builder);
        builder.first = vi.fn(async () => ({ ...STORED_LINE, cadence_owner: 'contract' }));
        builder.update = vi.fn((payload: Record<string, unknown>) => {
          updates.push(payload);
          return builder;
        });
        builder.returning = vi.fn(async () => [{ ...STORED_LINE }]);
        return builder;
      }
      if (table === 'contracts as ct') {
        const builder: any = {};
        builder.where = vi.fn(() => builder);
        builder.first = vi.fn(async () => ({ billing_cycle: 'monthly' }));
        return builder;
      }
      throw new Error(`Unexpected table access: ${table}`);
    };
    withTransaction.mockImplementation(async (_knex: unknown, fn: any) => fn(trx));
    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });

    await expect(
      service.update('line-1', { cadence_owner: 'client' } as any, { tenant: 'tenant-1', userId: 'user-1' } as any),
    ).rejects.toMatchObject({ code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED' });
    expect(updates).toHaveLength(0);
  });
});
