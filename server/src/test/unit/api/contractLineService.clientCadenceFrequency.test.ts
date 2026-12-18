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

vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
const withTransaction = vi.fn();
const syncLinePeriods = vi.fn(async (..._args: any[]) => undefined);
const syncLineIssuances = vi.fn(async (..._args: any[]) => undefined);
const clientScope = vi.hoisted(() => ({ permits: vi.fn(async () => true) }));
const cycleRead = vi.fn();
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => clientScope),
}));
vi.mock('@alga-psa/billing/actions/recurringServicePeriodSync', () => ({
  syncRecurringServicePeriodsForContract: vi.fn(),
  syncRecurringServicePeriodsForContractLine: (...args: any[]) => syncLinePeriods(...args),
}));
vi.mock('@alga-psa/billing/services/prepaidBlockIssuanceSync', () => ({
  syncPrepaidBlockIssuancesForContract: vi.fn(),
  syncPrepaidBlockIssuancesForContractLine: (...args: any[]) => syncLineIssuances(...args),
}));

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
  ContractTemplateLineNotFoundError: class ContractTemplateLineNotFoundError extends Error {},
  ContractTemplateLineValidationError: class ContractTemplateLineValidationError extends Error {},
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
/**
 * The clone the attach/create-with-lines routes call. It applies the shared copy
 * rule, so the stub does too (with the real resolver) to show whether the
 * caller's answer actually arrives.
 */
const repositoryAddContractLine = vi.fn(async (
  _trx: unknown,
  _tenant: string,
  contractId: string,
  contractLineId: string,
  _customRate: number | undefined,
  resolution?: 'contract-cadence' | 'client-period',
) => {
  const { resolveCopiedClientCadenceFrequency } = await import(
    '@shared/billingClients/clientCadenceFrequencyRule'
  );
  const copied = resolveCopiedClientCadenceFrequency({
    sourceCadenceOwner: 'client',
    sourceBillingFrequency: 'quarterly',
    clientBillingCycle: 'monthly',
    resolution,
  });
  return {
    contract_id: contractId,
    contract_line_id: contractLineId,
    cadence_owner: copied.cadence_owner,
    billing_frequency: copied.billing_frequency,
  };
});
vi.mock('server/src/lib/repositories/contractLineRepository', () => ({
  addContractLine: (...args: any[]) => (repositoryAddContractLine as any)(...args),
  removeContractLine: vi.fn(),
}));
vi.mock('@alga-psa/shared/billingClients', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  resolveClientContractCurrency: vi.fn(async () => 'USD'),
  createClientContractAssignment: vi.fn(async (_trx: unknown, _tenant: string, input: any) => ({
    client_contract_id: 'assignment-1',
    ...input,
    is_active: false,
  })),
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

/**
 * Billed/claimed history of the line under edit. A cadence-owner change is
 * refused on a line that has any, so every update path reads it.
 */
function makeHistoryBuilder(rows: Array<Record<string, unknown>>) {
  const builder: any = {};
  builder.where = vi.fn(() => builder);
  builder.whereNotNull = vi.fn(() => builder);
  builder.whereNotIn = vi.fn(() => builder);
  builder.select = vi.fn(async () => rows);
  return builder;
}

function makeTrx(
  updates: Array<Record<string, unknown>>,
  storedLine = STORED_LINE,
  history: { claims?: Array<Record<string, unknown>>; invoiceDetails?: Array<Record<string, unknown>> } = {},
) {
  return (table: string): any => {
    if (table === 'contracts' || table === 'client_contracts') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => ({ owner_client_id: 'owner-client' }));
      builder.select = vi.fn(async () => [{ client_id: 'assigned-client' }]);
      return builder;
    }
    if (table === 'recurring_service_periods') {
      return makeHistoryBuilder(history.claims ?? []);
    }
    if (table === 'invoice_charge_details as iid') {
      return makeHistoryBuilder(history.invoiceDetails ?? []);
    }
    if (table === 'contract_template_lines') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => undefined);
      return builder;
    }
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
      cycleRead();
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

async function updateLine(
  data: Record<string, unknown>,
  storedLine = STORED_LINE,
  history: { claims?: Array<Record<string, unknown>>; invoiceDetails?: Array<Record<string, unknown>> } = {},
  method: 'update' | 'updatePlan' = 'update',
) {
  const updates: Array<Record<string, unknown>> = [];
  const trx = makeTrx(updates, storedLine, history);
  withTransaction.mockImplementation(async (_knex: unknown, fn: any) => fn(trx));
  const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
  const service = new ContractLineService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
  const result = await service[method]('line-1', data as any, { tenant: 'tenant-1', userId: 'user-1' } as any);
  return { result, updates, trx };
}

/**
 * Every block below clears mocks but `vi.clearAllMocks()` keeps implementations,
 * so a restrictive `permits` left by a scope-refusal test would leak into the
 * next block under this file's shuffled order. One root hook re-seeds the scope
 * to "allow" before each test; a test that refuses narrows it itself.
 */
beforeEach(() => {
  clientScope.permits.mockResolvedValue(true);
});

describe('ContractLineService: client-cadence billing frequency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clientScope.permits.mockResolvedValue(true);
  });

  it.each([
    ['update', 'owner-client'], ['update', 'assigned-client'],
    ['updatePlan', 'owner-client'], ['updatePlan', 'assigned-client'],
  ] as const)('%s refuses a hidden %s before reading its cycle', async (method, deniedClient) => {
    clientScope.permits.mockImplementation(async (_kind, id) => id !== deniedClient);
    const updates: Array<Record<string, unknown>> = [];
    const trx = makeTrx(updates);
    withTransaction.mockImplementation(async (_knex: unknown, fn: any) => fn(trx));
    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
    try {
      await expect(service[method]('line-1', { billing_frequency: 'annually' }, {
        tenant: 'tenant-1', userId: 'user-1',
      } as any)).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    } finally {
      // Narrowing this scope is local to this case: hand it back allowing.
      clientScope.permits.mockResolvedValue(true);
    }
    expect(cycleRead).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
    expect(syncLinePeriods).not.toHaveBeenCalled();
    expect(syncLineIssuances).not.toHaveBeenCalled();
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
    expect(clientScope.permits).toHaveBeenCalledWith('client', 'owner-client');
    expect(clientScope.permits).toHaveBeenCalledWith('client', 'assigned-client');
  });

  // A line with invoiced history keeps the schedule it was billed on. Confirming
  // the client period it actually bills changes no invoice, so that stays open.
  const BILLED_HISTORY = {
    claims: [{ lifecycle_state: 'billed', start: '2025-01-01', end: '2025-02-01' }],
  };

  it("lets a billed mismatched line confirm the client's cycle", async () => {
    const { updates } = await updateLine({ billing_frequency: 'monthly' }, STORED_LINE, BILLED_HISTORY);

    expect(updates).toHaveLength(1);
    expect(updates[0].billing_frequency).toBe('monthly');
  });

  it('refuses a cadence-owner change on a billed line, however the request is shaped', async () => {
    await expect(
      updateLine({ cadence_owner: 'contract', billing_frequency: 'quarterly' }, STORED_LINE, BILLED_HISTORY),
    ).rejects.toMatchObject({ code: 'PROTECTED_CONTRACT_LINE_CADENCE_LOCKED', statusCode: 409 });
    // Nothing else in the payload buys the cadence change either.
    await expect(
      updateLine({ contract_line_name: 'Renamed', cadence_owner: 'contract' }, STORED_LINE, BILLED_HISTORY),
    ).rejects.toMatchObject({ code: 'PROTECTED_CONTRACT_LINE_CADENCE_LOCKED' });
  });

  it('still saves an unrelated PATCH of a billed mismatched line', async () => {
    const { updates } = await updateLine(
      { contract_line_name: 'Renamed line', cadence_owner: 'client' },
      STORED_LINE,
      BILLED_HISTORY,
    );

    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty('billing_frequency');
  });

  it('rejects moving a divergent contract-cadence line onto the client schedule', async () => {
    // Stored is client cadence here, so flip the stored owner for this case by
    // asking for the switch the other way round: contract -> client with a
    // divergent stored frequency is refused until the user resolves it.
    const updates: Array<Record<string, unknown>> = [];
    const trx = (table: string): any => {
      if (table === 'contract_template_lines') {
        const builder: any = {};
        builder.where = vi.fn(() => builder);
        builder.first = vi.fn(async () => undefined);
        return builder;
      }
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
      // The scope guard authorizes the owning/assigned clients before the
      // cycle read, so the refusal cannot disclose a hidden client's schedule.
      if (table === 'contracts' || table === 'client_contracts') {
        const builder: any = {};
        builder.where = vi.fn(() => builder);
        builder.first = vi.fn(async () => ({ owner_client_id: 'owner-client' }));
        builder.select = vi.fn(async () => [{ client_id: 'assigned-client' }]);
        return builder;
      }
      // No billed history here: the cadence switch is refused by the frequency
      // rule, not by the history protection.
      if (table === 'recurring_service_periods' || table === 'invoice_charge_details as iid') {
        return makeHistoryBuilder([]);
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
      builder.select = vi.fn(async () => []);
      return builder;
    }
    if (table === 'contracts') {
      return { where: () => ({ first: async () => ({ owner_client_id: 'client-1' }) }) };
    }
    if (table === 'contract_template_lines') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => undefined);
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
  const overlapGuard = vi
    .spyOn(service as any, 'validateNoOverlappingAssignments')
    .mockResolvedValue(undefined);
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

  return { assign, inserts, overlapGuard };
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
    expect(syncLinePeriods).toHaveBeenCalledWith(expect.anything(), {
      tenant: 'tenant-1', contractLineId: inserts[0].contract_line_id, sourceRunPrefix: 'api_contract_line_assign',
    });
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

  it('hands the duplicate-clone guard the cadence columns the clone will write', async () => {
    const { assign, inserts, overlapGuard } = await assignTemplateLine({ resolution: 'client-period' });

    await assign();

    // Without this the guard would look for the template's own 'quarterly' row,
    // find nothing, and a second identical clone of the same template line would
    // be accepted instead of the 409 this endpoint has always returned.
    expect(overlapGuard).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'live-contract-1',
      { billing_frequency: 'monthly', billing_timing: 'arrears', cadence_owner: 'client' },
      expect.anything(),
      expect.anything(),
    );
    expect(inserts[0].billing_frequency).toBe('monthly');
  });

  it("hands the guard the contract cadence when the copy takes the contract's schedule", async () => {
    const { overlapGuard, assign } = await assignTemplateLine({ resolution: 'contract-cadence' });

    await assign();

    expect(overlapGuard).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'live-contract-1',
      { billing_frequency: 'quarterly', billing_timing: 'arrears', cadence_owner: 'contract' },
      expect.anything(),
      expect.anything(),
    );
  });
});

/**
 * The REST writer of a NEW line that can land on a client-owned contract: the
 * copy endpoint. It inserts straight into `contract_lines`, so a frequency the
 * engine ignores could still be authored through it.
 */
function makeNewLineTrx(options: {
  inserts: Array<Record<string, unknown>>;
  sourceLine?: Record<string, unknown>;
  clientBillingCycle?: string | null;
}) {
  return (table: string): any => {
    if (table === 'contracts' || table === 'client_contracts') {
      return makeContractScopeBuilder();
    }
    if (table === 'contract_template_lines') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => undefined);
      return builder;
    }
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
      builder.first = vi.fn(async () => ({
        contract_id: 'contract-1',
        billing_cycle: options.clientBillingCycle ?? 'monthly',
      }));
      return builder;
    }
    throw new Error(`Unexpected table access: ${table}`);
  };
}

/** Exercise the real scope guard with both an owner and an assigned client. */
function makeContractScopeBuilder() {
  const builder: any = {};
  builder.where = vi.fn(() => builder);
  builder.first = vi.fn(async () => ({ owner_client_id: 'client-1' }));
  builder.select = vi.fn(async () => [{ client_id: 'assigned-client-1' }]);
  return builder;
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
    const trx = makeNewLineTrx({ inserts, sourceLine: STORED_LINE });
    const service = await serviceWithTrx(trx);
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
    return { run, inserts, trx };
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
    expect(syncLinePeriods).not.toHaveBeenCalled();
    expect(clientScope.permits.mock.calls).toEqual([
      ['client', 'assigned-client-1'], ['client', 'client-1'],
    ]);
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

  it.each(['contract-cadence', 'client-period'] as const)('synchronizes the new identity in the copy transaction for %s', async (resolution) => {
    const { run, inserts, trx } = await copy(resolution);
    await run();
    expect(inserts[0].contract_line_id).not.toBe(STORED_LINE.contract_line_id);
    expect(syncLinePeriods).toHaveBeenCalledExactlyOnceWith(trx, {
      tenant: 'tenant-1',
      contractLineId: inserts[0].contract_line_id,
      sourceRunPrefix: 'api_contract_line_copy',
    });
  });

  it('refuses an out-of-scope copy before inserting or synchronizing', async () => {
    const { run, inserts } = await copy('client-period');
    clientScope.permits.mockResolvedValueOnce(false);

    await expect(run()).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    expect(inserts).toHaveLength(0);
    expect(syncLinePeriods).not.toHaveBeenCalled();
    expect(syncLineIssuances).not.toHaveBeenCalled();
  });
});

/**
 * POST /contracts with `lines`. `addContractLineSchema` accepts a
 * `divergent_frequency_resolution` per line, so it has to reach the clone: a
 * quarterly client-cadence template line on a monthly client was answered "choice
 * required" through this writer even when the request stated a choice.
 */
describe('ContractLineService.createContract: lines carry the caller resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const createWithLine = async (resolution?: 'contract-cadence' | 'client-period') => {
    const trx = ((table: string): any => {
      if (table === 'contracts') {
        const builder = makeContractScopeBuilder();
        builder.insert = vi.fn(() => builder);
        builder.returning = vi.fn(async () => [{ contract_id: 'contract-1', is_active: true }]);
        return builder;
      }
      if (table === 'client_contracts') return makeContractScopeBuilder();
      throw new Error(`Unexpected table access: ${table}`);
    }) as any;
    const service = await serviceWithTrx(trx);
    vi.spyOn(service as any, 'validateClientExists').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'validateContractExists').mockResolvedValue(undefined);

    const run = () =>
      service.createContract(
        {
          client_id: 'client-1',
          contract_name: 'Managed support',
          billing_frequency: 'monthly',
          start_date: '2026-03-20',
          status: 'draft',
          lines: [
            {
              contract_line_id: 'template-line-1',
              ...(resolution ? { divergent_frequency_resolution: resolution } : {}),
            },
          ],
        } as any,
        { tenant: 'tenant-1', userId: 'user-1' } as any,
      );
    return { run };
  };

  it('refuses a divergent line with no resolution', async () => {
    const { run } = await createWithLine();

    await expect(run()).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
      choiceRequired: true,
    });
  });

  it.each([
    { resolution: 'contract-cadence' as const, cadence_owner: 'contract', billing_frequency: 'quarterly' },
    { resolution: 'client-period' as const, cadence_owner: 'client', billing_frequency: 'monthly' },
  ])('forwards $resolution to the clone', async ({ resolution, cadence_owner, billing_frequency }) => {
    const { run } = await createWithLine(resolution);

    const response = await run();
    expect(repositoryAddContractLine).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      'contract-1',
      'template-line-1',
      undefined,
      resolution,
    );
    expect(response.contract_lines?.[0]).toMatchObject({ cadence_owner, billing_frequency });
    expect(clientScope.permits.mock.calls).toEqual([
      ['client', 'assigned-client-1'], ['client', 'client-1'],
    ]);
  });

  it('refuses an out-of-scope attachment before cloning the line', async () => {
    const { run } = await createWithLine('client-period');
    clientScope.permits.mockResolvedValueOnce(false);

    await expect(run()).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    expect(repositoryAddContractLine).not.toHaveBeenCalled();
  });
});

describe('POST /contract-lines authors no contract, so it has no cycle to diverge from', () => {
  /**
   * This route creates a line that belongs to no contract, which is what main
   * does. An earlier round let the request name a `contract_id`, which turned
   * the generic create into a writer onto any live contract in the tenant —
   * without the billing-permission and client-scope checks the /contracts
   * routes make, and without materializing the new line's service periods. The
   * destination is chosen by the copy, template and assignment routes instead,
   * and those apply the client-cadence frequency rule.
   */
  it('strips contract_id from the create body, and from bulk create', async () => {
    const { createContractLineSchema, bulkCreateContractLinesSchema } = await import(
      'server/src/lib/api/schemas/contractLineSchemas'
    );
    const line = {
      contract_id: '11111111-1111-4111-8111-111111111111',
      contract_line_name: 'Managed Support',
      billing_frequency: 'quarterly',
      contract_line_type: 'Fixed' as const,
      cadence_owner: 'client' as const,
    };

    expect(createContractLineSchema.parse(line)).not.toHaveProperty('contract_id');
    expect(bulkCreateContractLinesSchema.parse({ plans: [line] }).plans[0]).not.toHaveProperty(
      'contract_id',
    );
  });

  it('writes no contract_id even when the body carries one', async () => {
    vi.clearAllMocks();
    const inserts: Array<Record<string, unknown>> = [];
    const service = await serviceWithTrx(makeNewLineTrx({ inserts }));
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
      billing_frequency: 'quarterly',
      contract_line_type: 'Fixed',
      cadence_owner: 'client',
    });

    await service.create(body as any, { tenant: 'tenant-1', userId: 'user-1' } as any);

    expect(inserts).toHaveLength(1);
    expect(inserts[0].contract_id).toBeUndefined();
    // No owning client, so the quarterly frequency is kept as authored rather
    // than refused or normalized.
    expect(inserts[0]).toMatchObject({ cadence_owner: 'client', billing_frequency: 'quarterly' });
  });
});


describe.each(['update', 'updatePlan'] as const)('ContractLineService.%s period synchronization', (method) => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    { cadence_owner: 'contract' },
    { billing_timing: 'advance' },
    { start_date: '2026-12-01' },
    { end_date: '2027-12-01' },
  ])('synchronizes a period-shaping change in the write transaction: %j', async (patch) => {
    const { trx } = await updateLine(patch, STORED_LINE, {}, method);
    expect(syncLinePeriods).toHaveBeenCalledExactlyOnceWith(trx, {
      tenant: 'tenant-1', contractLineId: 'line-1', sourceRunPrefix: 'api_contract_line_update',
    });
    expect(syncLineIssuances).toHaveBeenCalledExactlyOnceWith(trx, 'tenant-1', 'line-1');
  });

  it('synchronizes frequency changes on the contract schedule', async () => {
    await updateLine({ billing_frequency: 'annually' }, { ...STORED_LINE, cadence_owner: 'contract' }, {}, method);
    expect(syncLinePeriods).toHaveBeenCalledTimes(1);
  });

  it.each([
    { custom_rate: 95000, cadence_owner: 'client', billing_frequency: 'quarterly' },
    { billing_frequency: 'monthly' },
  ])('leaves periods untouched for a rate edit or client-period confirmation: %j', async (patch) => {
    await updateLine(patch, STORED_LINE, {}, method);
    expect(syncLinePeriods).not.toHaveBeenCalled();
    expect(syncLineIssuances).not.toHaveBeenCalled();
  });
});
