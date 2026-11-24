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
vi.mock('@alga-psa/shared/billingClients/templateAmounts', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  resolveTemplateAmountsForContract: vi.fn(async () => ({
    source: 'base',
    template_currency: 'USD',
    target_currency: 'USD',
    price_set_currencies: [],
    slots: [],
    amountBySlot: new Map(),
  })),
}));
vi.mock('@alga-psa/billing/lib/billing/utils/templateClone', () => ({
  cloneTemplateContractLine: vi.fn(async () => undefined),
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

function makeTrx(updates: Array<Record<string, unknown>>, storedLine = STORED_LINE) {
  return (table: string): any => {
    if (table === 'contract_lines') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => ({ ...storedLine }));
      builder.update = vi.fn((payload: Record<string, unknown>) => {
        updates.push(payload);
        return builder;
      });
      builder.returning = vi.fn(async () => [{ ...storedLine, ...updates[updates.length - 1] }]);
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

async function updateLine(data: Record<string, unknown>, storedLine = STORED_LINE) {
  const updates: Array<Record<string, unknown>> = [];
  const trx = makeTrx(updates, storedLine);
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

  it('keeps a legacy alias byte-identical when REST echoes its stored values', async () => {
    const { updates } = await updateLine({
      contract_line_name: 'Renamed', cadence_owner: 'client', billing_frequency: 'semi_annually',
    }, { ...STORED_LINE, billing_frequency: 'semi_annually' });
    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty('billing_frequency');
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

/** A template line authored "quarterly, 900.00" that invoices on the client schedule. */
const TEMPLATE_LINE = {
  contract_line_id: 'template-line-1',
  contract_line_name: 'Quarterly managed support',
  description: 'Template description',
  billing_frequency: 'quarterly',
  contract_line_type: 'Fixed',
  service_category: 'managed-services',
  billing_timing: 'arrears',
  cadence_owner: 'client',
  custom_rate: 90000,
  display_order: 0,
  enable_proration: false,
  enable_overtime: false,
  overtime_rate: null,
  overtime_threshold: null,
  enable_after_hours_rate: false,
  after_hours_multiplier: null,
};

/**
 * POST /api/v1/client-contract-lines (and its deprecated company- alias) clones
 * a template line onto the client's contract, so it is the same copy decision as
 * the preset/template dialogs: the template line's own cadence owner decides,
 * and a divergent client-cadence copy needs the caller's explicit resolution.
 */
async function assignTemplateLine(options: {
  templateLine?: Record<string, unknown>;
  clientBillingCycle?: string;
  resolution?: 'contract-cadence' | 'client-period';
} = {}) {
  const inserts: Array<Record<string, unknown>> = [];
  const trx = ((table: string): any => {
    if (table === 'client_contracts') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => ({
        template_contract_id: 'template-contract-1',
        contract_id: 'live-contract-1',
      }));
      return builder;
    }
    if (table === 'contract_lines') {
      const builder: any = {};
      builder.insert = vi.fn((payload: Record<string, unknown>) => {
        inserts.push(payload);
        return builder;
      });
      builder.returning = vi.fn(async () => [
        { ...inserts[inserts.length - 1], contract_line_id: 'new-line-1' },
      ]);
      return builder;
    }
    if (table === 'contracts as ct') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => ({ billing_cycle: options.clientBillingCycle ?? 'monthly' }));
      return builder;
    }
    throw new Error(`Unexpected table access: ${table}`);
  }) as any;
  withTransaction.mockImplementation(async (_knex: unknown, fn: any) => fn(trx));

  const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
  const service = new ContractLineService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
  vi.spyOn(service as any, 'getExistingPlan').mockResolvedValue({ ...TEMPLATE_LINE, ...options.templateLine });
  vi.spyOn(service as any, 'validateClientExists').mockResolvedValue(undefined);
  vi.spyOn(service as any, 'validateNoOverlappingAssignments').mockResolvedValue(undefined);
  vi.spyOn(service as any, 'generateClientPlanLinks').mockReturnValue([]);

  const assign = () =>
    service.assignPlanToClient(
      {
        client_contract_id: 'client-contract-1',
        client_id: 'client-1',
        contract_line_id: 'template-line-1',
        start_date: '2026-03-20',
        end_date: null,
        custom_rate: null,
        divergent_frequency_resolution: options.resolution,
      } as any,
      { tenant: 'tenant-1', userId: 'user-1' } as any,
    );

  return { assign, inserts };
}

describe('ContractLineService.assignPlanToClient: template copy onto a client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a divergent client-cadence copy without a resolution and writes nothing', async () => {
    const { assign, inserts } = await assignTemplateLine();

    await expect(assign()).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
      statusCode: 400,
      choiceRequired: true,
      clientBillingCycle: 'monthly',
      authoredFrequency: 'quarterly',
    });
    expect(inserts).toHaveLength(0);
  });

  it("'contract-cadence' keeps the authored frequency on the contract's own schedule", async () => {
    const { assign, inserts } = await assignTemplateLine({ resolution: 'contract-cadence' });

    await assign();
    expect(inserts).toHaveLength(1);
    expect(inserts[0].billing_frequency).toBe('quarterly');
    expect(inserts[0].cadence_owner).toBe('contract');
  });

  it("'client-period' bills that rate every client period", async () => {
    const { assign, inserts } = await assignTemplateLine({ resolution: 'client-period' });

    await assign();
    expect(inserts[0].billing_frequency).toBe('monthly');
    expect(inserts[0].cadence_owner).toBe('client');
  });

  it('copies a contract-cadence template line through untouched', async () => {
    const { assign, inserts } = await assignTemplateLine({
      templateLine: { cadence_owner: 'contract' },
    });

    await assign();
    expect(inserts[0].billing_frequency).toBe('quarterly');
    expect(inserts[0].cadence_owner).toBe('contract');
  });

  it('refuses a weekly copy the contract cadence cannot schedule either', async () => {
    const { assign, inserts } = await assignTemplateLine({
      templateLine: { billing_frequency: 'weekly' },
    });

    await expect(assign()).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
      contractCadenceSupported: false,
    });
    await expect(assign()).rejects.toThrow(/monthly, quarterly, semi-annually, and annual/);
    expect(inserts).toHaveLength(0);
  });

  it('copies a matching frequency with no resolution needed', async () => {
    const { assign, inserts } = await assignTemplateLine({
      templateLine: { billing_frequency: 'monthly' },
    });

    await assign();
    expect(inserts[0].billing_frequency).toBe('monthly');
    expect(inserts[0].cadence_owner).toBe('client');
  });
});

/**
 * The other two REST writers of a NEW line: the copy endpoint and bulk create.
 * Both inserted straight into `contract_lines`, so a frequency the engine
 * ignores could still be authored through them.
 */
function makeNewLineTrx(options: {
  inserts: Array<Record<string, unknown>>;
  sourceLine?: Record<string, unknown>;
  clientBillingCycle?: string | null;
  /** False when the requested `contract_id` names no contract in this tenant. */
  contractFound?: boolean;
}) {
  return (table: string): any => {
    if (table === 'contract_lines') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      // The duplicate-name guard in validatePlanCreation, and the copy's source read.
      builder.first = vi.fn(async () =>
        options.sourceLine ? { ...options.sourceLine } : null);
      builder.insert = vi.fn((payload: Record<string, unknown>) => {
        options.inserts.push(payload);
        return builder;
      });
      builder.returning = vi.fn(async () => [
        { ...(options.inserts[options.inserts.length - 1] ?? {}) },
      ]);
      return builder;
    }
    if (table === 'contracts as ct') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () =>
        options.contractFound === false
          ? undefined
          : {
              contract_id: 'contract-1',
              billing_cycle: options.clientBillingCycle ?? 'monthly',
            });
      return builder;
    }
    throw new Error(`Unexpected table access: ${table}`);
  };
}

async function serviceWithTrx(trx: (table: string) => any) {
  withTransaction.mockImplementation(async (_knex: unknown, fn: any) => fn(trx));
  const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
  const service = new ContractLineService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
  return service;
}

describe('ContractLineService.copyPlan: copying authors the frequency again', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const copy = async (resolution?: 'contract-cadence' | 'client-period') => {
    const inserts: Array<Record<string, unknown>> = [];
    const service = await serviceWithTrx(makeNewLineTrx({ inserts, sourceLine: STORED_LINE }));
    const run = () =>
      service.copyPlan(
        {
          source_contract_line_id: 'line-1',
          new_contract_line_name: 'Copy of quarterly line',
          copy_services: false,
          copy_configurations: false,
          divergent_frequency_resolution: resolution,
        } as any,
        { tenant: 'tenant-1', userId: 'user-1' } as any,
      );
    return { run, inserts };
  };

  it('refuses copying a legacy mismatched line without an answer, writing nothing', async () => {
    const { run, inserts } = await copy();

    await expect(run()).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
      choiceRequired: true,
      clientBillingCycle: 'monthly',
      authoredFrequency: 'quarterly',
    });
    expect(inserts).toHaveLength(0);
  });

  it("keeps the authored frequency on the contract's own schedule when asked", async () => {
    const { run, inserts } = await copy('contract-cadence');

    await run();
    expect(inserts[0]).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
  });

  it('stores the client cycle when the rate is confirmed per client period', async () => {
    const { run, inserts } = await copy('client-period');

    await run();
    expect(inserts[0]).toMatchObject({ cadence_owner: 'client', billing_frequency: 'monthly' });
  });
});

describe('ContractLineService.bulkCreateContractLines: same rule as a single create', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const bulkCreate = async (billingFrequency: string) => {
    const inserts: Array<Record<string, unknown>> = [];
    const service = await serviceWithTrx(makeNewLineTrx({ inserts }));
    const run = () =>
      service.bulkCreateContractLines(
        {
          plans: [{
            contract_id: 'contract-1',
            contract_line_name: 'Bulk line',
            contract_line_type: 'Fixed',
            billing_frequency: billingFrequency,
            cadence_owner: 'client',
          }],
        } as any,
        { tenant: 'tenant-1', userId: 'user-1' } as any,
      );
    return { run, inserts };
  };

  it('refuses a divergent frequency, naming the client cycle, and writes nothing', async () => {
    const { run, inserts } = await bulkCreate('quarterly');

    await expect(run()).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
      statusCode: 400,
    });
    expect(inserts).toHaveLength(0);
  });

  it('writes the client cycle for a line that states it', async () => {
    const { run, inserts } = await bulkCreate('monthly');

    await run();
    expect(inserts[0]).toMatchObject({ cadence_owner: 'client', billing_frequency: 'monthly' });
  });
});

describe('POST /contract-lines: the rule reaches the create route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * The service resolves the owning client from the line's `contract_id`, so the
   * refusal is only reachable if the request schema carries that field. It did
   * not, which made the documented create refusal dead: zod stripped the key and
   * every created line looked like it belonged to no client.
   */
  it('keeps contract_id through create validation, and out of update validation', async () => {
    const { createContractLineSchema, updateContractLineSchema } = await import(
      'server/src/lib/api/schemas/contractLineSchemas'
    );
    const parsed = createContractLineSchema.parse({
      contract_id: '11111111-1111-4111-8111-111111111111',
      contract_line_name: 'Managed Support',
      billing_frequency: 'quarterly',
      contract_line_type: 'Fixed',
      cadence_owner: 'client',
    });

    expect(parsed.contract_id).toBe('11111111-1111-4111-8111-111111111111');
    // A PUT does not re-parent a line.
    expect(
      updateContractLineSchema.parse({
        contract_id: '11111111-1111-4111-8111-111111111111',
      }),
    ).not.toHaveProperty('contract_id');
  });

  const createLine = async (billingFrequency: string, options: { contractFound?: boolean } = {}) => {
    const inserts: Array<Record<string, unknown>> = [];
    const service = await serviceWithTrx(makeNewLineTrx({ inserts, contractFound: options.contractFound }));
    // create() re-reads the row through the list query after the transaction;
    // this test is about what the transaction writes.
    vi.spyOn(service as any, 'getById').mockResolvedValue({});
    const { createContractLineSchema } = await import(
      'server/src/lib/api/schemas/contractLineSchemas'
    );
    // Exactly what the controller hands the service.
    const body = createContractLineSchema.parse({
      contract_id: '11111111-1111-4111-8111-111111111111',
      contract_line_name: 'New line',
      billing_frequency: billingFrequency,
      contract_line_type: 'Fixed',
      cadence_owner: 'client',
    });
    return {
      run: () => service.create(body as any, { tenant: 'tenant-1', userId: 'user-1' } as any),
      inserts,
    };
  };

  it('refuses a divergent frequency on a client-owned contract, writing nothing', async () => {
    const { run, inserts } = await createLine('quarterly');

    await expect(run()).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
      statusCode: 400,
    });
    expect(inserts).toHaveLength(0);
  });

  it("stores the client's cycle for a line that states it", async () => {
    const { run, inserts } = await createLine('monthly');

    await run();
    expect(inserts[0]).toMatchObject({ cadence_owner: 'client', billing_frequency: 'monthly' });
  });

  /**
   * `contract_id` now comes from the request, so an id that names nothing has to
   * be answered: unchecked it reached `contract_lines_contract_fk` as a 500, and
   * the frequency rule ran with no cycle at all.
   */
  it('answers 404 for a contract_id that names no contract, writing nothing', async () => {
    const { run, inserts } = await createLine('monthly', { contractFound: false });

    await expect(run()).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    expect(inserts).toHaveLength(0);
  });

  it('answers 404 for an unknown contract_id in a bulk create too', async () => {
    const inserts: Array<Record<string, unknown>> = [];
    const service = await serviceWithTrx(makeNewLineTrx({ inserts, contractFound: false }));

    await expect(
      service.bulkCreateContractLines(
        {
          plans: [{
            contract_id: '11111111-1111-4111-8111-111111111111',
            contract_line_name: 'Bulk line',
            contract_line_type: 'Fixed',
            billing_frequency: 'monthly',
            cadence_owner: 'client',
          }],
        } as any,
        { tenant: 'tenant-1', userId: 'user-1' } as any,
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
    expect(inserts).toHaveLength(0);
  });
});
