import { beforeEach, describe, expect, it, vi } from 'vitest';

const withTransaction = vi.fn();
const syncLinePeriods = vi.fn();
const syncLineIssuances = vi.fn();
vi.mock('@alga-psa/billing/actions/recurringServicePeriodSync', () => ({
  syncRecurringServicePeriodsForContract: vi.fn(),
  syncRecurringServicePeriodsForContractLine: (...args: any[]) => syncLinePeriods(...args),
}));
vi.mock('@alga-psa/billing/services/prepaidBlockIssuanceSync', () => ({
  syncPrepaidBlockIssuancesForContract: vi.fn(),
  syncPrepaidBlockIssuancesForContractLine: (...args: any[]) => syncLineIssuances(...args),
}));
const repositoryAddContractLine = vi.fn();
const cloneTemplateContractLine = vi.fn();

class MockBaseService<T> {
  constructor(_config: unknown) {}

  async getKnex(): Promise<{ knex: unknown }> {
    throw new Error('getKnex mock not provided');
  }

  // Real BaseService drops audit columns the table lacks (contract_lines has no created_by/updated_by).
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
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/billing/models/contractLine', () => ({
  default: class ContractLine {},
}));

vi.mock('@alga-psa/billing/models/contractLineFixedConfig', () => ({
  default: class ContractLineFixedConfig {},
}));

vi.mock('@alga-psa/billing/services', async () => {
  const { ContractTemplateLineNotFoundError, ContractTemplateLineValidationError } = await import(
    '@alga-psa/billing/repositories/contractTemplateLineRepository'
  );
  return {
    ContractLineServiceConfigurationService: class ContractLineServiceConfigurationService {},
    ContractTemplateLineNotFoundError,
    ContractTemplateLineValidationError,
  };
});

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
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
  cloneTemplateContractLine: (...args: any[]) => cloneTemplateContractLine(...args),
}));

vi.mock('server/src/lib/repositories/contractLineRepository', () => ({
  addContractLine: (...args: any[]) => repositoryAddContractLine(...args),
  removeContractLine: vi.fn(),
}));

function attachmentTransaction(liveContractLineId?: string) {
  return Object.assign((table: string) => ({
    where: (column: string, id: string) => ({
      select: async () => [],
      async first() {
        if (table === 'contracts' && column === 'contract_id' && id === 'cloned-contract-1') {
          return { contract_id: id };
        }
        if (table === 'contract_lines' && column === 'contract_line_id' && id === liveContractLineId) {
          return { contract_line_id: id, contract_id: null };
        }
        return undefined;
      },
    }),
  }), { raw: vi.fn() });
}

/** Adds the billing lock and an unrestricted client scope check to an assignment's table fake. */
function assignmentTransaction(tables: (table: string) => any) {
  return Object.assign((table: string) => {
    if (table === 'contracts') return { where: () => ({ first: async () => undefined }) };
    const builder = tables(table);
    return table === 'client_contracts' ? Object.assign(builder, { select: async () => [] }) : builder;
  }, { raw: vi.fn() });
}

describe('ContractLineService client-owned mutation paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('waits for the tenant billing lock before adding a service through REST', async () => {
    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const trx = Object.assign(vi.fn(() => ({
      where: vi.fn().mockReturnThis(),
      first: vi.fn().mockResolvedValue({ contract_id: null }),
    })), { raw: vi.fn().mockRejectedValue(new Error('billing lock timeout')) });
    withTransaction.mockImplementation(async (_db, callback) => callback(trx));
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });

    await expect(service.addServiceToPlan('line-1', { service_id: 'svc-1' } as any, {
      tenant: 'tenant-1', userId: 'user-1',
    })).rejects.toThrow('billing lock timeout');
    expect(trx.raw).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['tenant-1']);
    expect(trx).not.toHaveBeenCalled();
  });

  it.each(['update', 'updatePlan', 'upsertFixedPlanConfig', 'setPlanActivation'] as const)(
    'waits for the billing lock before %s reads or writes a live line',
    async method => {
      const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
      const service = new ContractLineService();
      const trx = Object.assign(vi.fn(), { raw: vi.fn().mockRejectedValue(new Error('billing lock timeout')) });
      withTransaction.mockImplementation(async (_db, callback) => callback(trx));
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });

      await expect(service[method]('line-1', {} as any, { tenant: 'tenant-1', userId: 'user-1' } as any))
        .rejects.toThrow('billing lock timeout');
      expect(trx.raw).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['tenant-1']);
      expect(trx).not.toHaveBeenCalled();
    },
  );

  it('waits for the billing lock before attaching or detaching a line', async () => {
    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' } as any;
    const trx = Object.assign(vi.fn(), { raw: vi.fn().mockRejectedValue(new Error('billing lock timeout')) });
    withTransaction.mockImplementation(async (_db, callback) => callback(trx));
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });

    await expect(service.addContractLine('contract-1', 'line-1', undefined, context)).rejects.toThrow('billing lock timeout');
    await expect(service.removeContractLine('contract-1', 'line-1', context)).rejects.toThrow('billing lock timeout');
    expect(trx).not.toHaveBeenCalled();
  });

  it('T044: attaches a template-only line to a client-owned contract and returns the cloned line', async () => {
    const knex = { scope: 'root-knex' };
    const trx = attachmentTransaction();
    const mapping = {
      tenant: 'tenant-1',
      contract_id: 'cloned-contract-1',
      contract_line_id: 'cloned-line-1',
      custom_rate: 149.5,
      display_order: 0,
      billing_timing: 'arrears',
      created_at: '2026-03-16T00:00:00.000Z',
    };

    withTransaction.mockImplementation(async (receivedKnex, callback) => {
      expect(receivedKnex).toBe(knex);
      return callback(trx);
    });
    repositoryAddContractLine.mockResolvedValueOnce(mapping);

    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' };

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });

    const result = await service.addContractLine(
      'cloned-contract-1',
      'template-line-1',
      149.5,
      context
    );

    expect(repositoryAddContractLine).toHaveBeenCalledWith(
      trx,
      'tenant-1',
      'cloned-contract-1',
      'template-line-1',
      149.5,
      // No divergent-frequency resolution: this copy does not need one.
      undefined
    );
    expect(result).toEqual({ ...mapping, billing_profile_id: null });
    expect(syncLinePeriods).toHaveBeenCalledExactlyOnceWith(trx, {
      tenant: 'tenant-1', contractLineId: mapping.contract_line_id, sourceRunPrefix: 'api_contract_line_attach',
    });
    expect(syncLineIssuances).toHaveBeenCalledExactlyOnceWith(trx, 'tenant-1', mapping.contract_line_id);
  });

  it.each([
    { source: 'a standalone live line', liveLineId: 'requested-line-1', statusCode: 400, code: 'VALIDATION_ERROR' },
    { source: 'an unknown line', liveLineId: undefined, statusCode: 404, code: 'NOT_FOUND' },
  ])('rejects attachment of $source with $statusCode', async ({ liveLineId, statusCode, code }) => {
    const { ContractTemplateLineNotFoundError } = await import('@alga-psa/billing/repositories/contractLineRepository');
    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' };
    const trx = attachmentTransaction(liveLineId);

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
    withTransaction.mockImplementation(async (_knex, callback) => callback(trx));
    repositoryAddContractLine.mockRejectedValueOnce(new ContractTemplateLineNotFoundError('requested-line-1'));

    await expect(service.addContractLine('cloned-contract-1', 'requested-line-1', undefined, context))
      .rejects.toMatchObject({ statusCode, code });
  });

  it('rejects attachment to a missing contract before writing a line', async () => {
    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' };
    const trx = attachmentTransaction();

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
    withTransaction.mockImplementation(async (_knex, callback) => callback(trx));

    await expect(service.addContractLine('missing-contract-1', 'template-line-1', undefined, context))
      .rejects.toMatchObject({ statusCode: 404, message: 'Contract not found' });
    expect(repositoryAddContractLine).not.toHaveBeenCalled();
  });

  it('deactivates a client-owned cloned line without touching client_contract_lines', async () => {
    const observedTables: string[] = [];
    let updatePayload: Record<string, unknown> | undefined;
    const knex = { scope: 'root-knex' };
    const trx = ((table: string) => {
      observedTables.push(table);

      if (table === 'contract_lines as cl') {
        const builder = {
          join() {
            return builder;
          },
          // knex's .modify(fn) runs fn(builder) then returns the builder; the
          // facade uses it to attach the tenant-scoped contracts join.
          modify(fn: (q: any) => void) {
            fn(builder);
            return builder;
          },
          where() {
            return builder;
          },
          select() {
            return builder;
          },
          async first() {
            return { contract_id: 'contract-1', is_active: true, owner_client_id: 'client-1' };
          },
        };

        return builder;
      }

      // The removal rule: assignments of the contract, then invoiced periods and bucket usage of the line.
      // After it, the line's unbilled periods and scheduled prepaid block are retired.
      if ([
        'client_contracts', 'contract_line_service_configuration', 'invoice_charge_details', 'bucket_usage as bu',
        'recurring_service_periods', 'contract_line_prepaid_blocks', 'contract_line_block_issuances',
      ].includes(table)) {
        const builder: any = { first: async () => undefined, pluck: async () => [], update: async () => 0 };
        for (const method of ['join', 'where', 'whereNot', 'whereIn', 'whereNotIn', 'whereNotNull', 'orderBy', 'count', 'forUpdate', 'clone']) {
          builder[method] = () => builder;
        }
        return builder;
      }

      if (table === 'contract_lines') {
        const builder = {
          where() {
            return builder;
          },
          // The client-scope check: a line without a contract has no client to authorize.
          async first() {
            return undefined;
          },
          async update(payload: Record<string, unknown>) {
            updatePayload = payload;
            return 1;
          },
        };

        return builder;
      }

      throw new Error(`Unexpected table ${table}`);
    }) as any;

    trx.raw = vi.fn().mockResolvedValue(undefined);
    withTransaction.mockImplementation(async (receivedKnex, callback) => {
      expect(receivedKnex).toBe(knex);
      return callback(trx);
    });

    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' } as any;

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });

    await service.unassignPlanFromClient('live-line-1', context);

    expect(observedTables).toEqual(expect.arrayContaining([
      'invoice_charge_details', 'bucket_usage as bu', 'recurring_service_periods', 'contract_line_block_issuances',
    ]));
    expect(observedTables).not.toContain('invoices');
    expect(updatePayload).toMatchObject({ is_active: false });
    expect(observedTables).not.toContain('client_contract_lines');
  });

  it('rejects only duplicate cloned template assignments inside the target client-owned contract', async () => {
    const observedTables: string[] = [];
    const observedWhereClauses: Array<[string, unknown]> = [];
    const trx = ((table: string) => {
      observedTables.push(table);

      if (table !== 'contract_lines') {
        throw new Error(`Unexpected table ${table}`);
      }

      const builder = {
        where(column: string, value: unknown) {
          observedWhereClauses.push([column, value]);
          return builder;
        },
        async first() {
          return { contract_line_id: 'existing-line-1' };
        },
      };

      return builder;
    }) as any;

    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();

    await expect(
      (service as any).validateNoOverlappingAssignments(
        {
          client_id: 'client-1',
          contract_line_id: 'template-line-1',
          start_date: '2026-03-19T00:00:00.000Z',
          service_category: 'managed-services',
        },
        {
          contract_line_name: 'Managed Support',
          description: 'Primary recurring support',
          billing_frequency: 'monthly',
          contract_line_type: 'Fixed',
          service_category: 'managed-services',
          billing_timing: 'arrears',
          cadence_owner: 'client',
          custom_rate: 175,
        },
        'client-contract-1',
        { billing_frequency: 'monthly', billing_timing: 'arrears', cadence_owner: 'client' },
        { tenant: 'tenant-1', userId: 'user-1' },
        trx,
      ),
    ).rejects.toThrow('Client contract already has an active cloned line matching this template assignment');

    expect(observedTables).toEqual(['contract_lines']);
    expect(observedWhereClauses).toContainEqual(['contract_id', 'client-contract-1']);
    expect(observedWhereClauses).toContainEqual(['contract_line_name', 'Managed Support']);
    expect(observedWhereClauses).toContainEqual(['description', 'Primary recurring support']);
    expect(observedWhereClauses).toContainEqual(['billing_timing', 'arrears']);
    expect(observedWhereClauses).toContainEqual(['cadence_owner', 'client']);
    expect(observedWhereClauses).toContainEqual(['custom_rate', 175]);
  });

  it('matches the duplicate guard against the cadence columns a divergent clone actually writes', async () => {
    const observedWhereClauses: Array<[string, unknown]> = [];
    const trx = ((table: string) => {
      if (table !== 'contract_lines') {
        throw new Error(`Unexpected table ${table}`);
      }

      const builder = {
        where(column: string, value: unknown) {
          observedWhereClauses.push([column, value]);
          return builder;
        },
        async first() {
          return undefined;
        },
      };

      return builder;
    }) as any;

    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();

    // A quarterly client-cadence template line resolved to "bill that rate every
    // client period" stores the client's monthly cycle, so the guard has to look
    // for 'monthly'. Looking for the template's 'quarterly' would never match the
    // first clone and a second identical clone would slip through.
    await (service as any).validateNoOverlappingAssignments(
      {
        client_id: 'client-1',
        contract_line_id: 'template-line-1',
        start_date: '2026-03-19T00:00:00.000Z',
        service_category: 'managed-services',
      },
      {
        contract_line_name: 'Managed Support',
        description: 'Primary recurring support',
        billing_frequency: 'quarterly',
        contract_line_type: 'Fixed',
        service_category: 'managed-services',
        billing_timing: 'arrears',
        cadence_owner: 'client',
        custom_rate: 900,
      },
      'client-contract-1',
      { billing_frequency: 'monthly', billing_timing: 'arrears', cadence_owner: 'client' },
      { tenant: 'tenant-1', userId: 'user-1' },
      trx,
    );

    expect(observedWhereClauses).toContainEqual(['billing_frequency', 'monthly']);
    expect(observedWhereClauses).not.toContainEqual(['billing_frequency', 'quarterly']);
  });

  it('T113: assignPlanToClient fails closed when template provenance is missing instead of falling back to contract_id', async () => {
    const knex = { scope: 'root-knex' };
    const observedTables: string[] = [];
    const clientContractsUpdate = vi.fn();

    const trx = ((table: string) => {
      observedTables.push(table);

      if (table === 'client_contracts') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return {
              template_contract_id: null,
              contract_id: 'live-contract-1',
            };
          },
          update: clientContractsUpdate,
        };
        return builder;
      }

      if (table === 'contract_lines') {
        const builder = {
          insert() {
            return builder;
          },
          async returning() {
            return [{ contract_line_id: 'new-line-1', contract_id: 'live-contract-1' }];
          },
        };
        return builder;
      }

      throw new Error(`Unexpected table ${table}`);
    }) as any;

    withTransaction.mockImplementation(async (receivedKnex, callback) => {
      expect(receivedKnex).toBe(knex);
      return callback(assignmentTransaction(trx));
    });

    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' } as any;

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });
    vi.spyOn(service as any, 'getExistingPlan').mockResolvedValue({
      contract_line_id: 'template-line-1',
      contract_line_name: 'Template Line',
      description: 'Template description',
      billing_frequency: 'monthly',
      contract_line_type: 'Fixed',
      service_category: 'managed-services',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      custom_rate: 175,
      display_order: 0,
      enable_proration: false,
      enable_overtime: false,
      overtime_rate: null,
      overtime_threshold: null,
      enable_after_hours_rate: false,
      after_hours_multiplier: null,
    });
    vi.spyOn(service as any, 'validateClientExists').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'validateNoOverlappingAssignments').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'generateClientPlanLinks').mockReturnValue([]);

    await expect(
      service.assignPlanToClient(
        {
          client_contract_id: 'client-contract-1',
          client_id: 'client-1',
          contract_line_id: 'template-line-1',
          start_date: '2026-03-20',
          end_date: null,
          custom_rate: null,
        } as any,
        context,
      ),
    ).rejects.toThrow(
      'Client contract client-contract-1 is missing template provenance (template_contract_id) required for template clone operations',
    );

    expect(observedTables).toContain('client_contracts');
    expect(clientContractsUpdate).not.toHaveBeenCalled();
    expect(cloneTemplateContractLine).not.toHaveBeenCalled();
  });

  it('T011: assignPlanToClient clones successfully when explicit template provenance exists', async () => {
    const knex = { scope: 'root-knex' };

    const trx = ((table: string) => {
      if (table === 'client_contracts') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return {
              template_contract_id: 'template-contract-1',
              contract_id: 'live-contract-1',
            };
          },
        };
        return builder;
      }

      if (table === 'contract_lines') {
        const builder = {
          insert() {
            return builder;
          },
          async returning() {
            return [{ contract_line_id: 'new-line-1', contract_id: 'live-contract-1' }];
          },
        };
        return builder;
      }

      // The copy reads the owning client's billing cycle: a client-cadence line
      // bills once per client period, so the template frequency has to agree
      // with it (monthly here, as the template line states).
      if (table === 'contracts as ct') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return { billing_cycle: 'monthly' };
          },
        };
        return builder;
      }

      throw new Error(`Unexpected table ${table}`);
    }) as any;

    const assignmentTrx = assignmentTransaction(trx);
    withTransaction.mockImplementation(async (receivedKnex, callback) => {
      expect(receivedKnex).toBe(knex);
      return callback(assignmentTrx);
    });

    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' } as any;

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });
    vi.spyOn(service as any, 'getExistingPlan').mockResolvedValue({
      contract_line_id: 'template-line-1',
      contract_line_name: 'Template Line',
      description: 'Template description',
      billing_frequency: 'monthly',
      contract_line_type: 'Fixed',
      service_category: 'managed-services',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      custom_rate: 175,
      display_order: 0,
      enable_proration: false,
      enable_overtime: false,
      overtime_rate: null,
      overtime_threshold: null,
      enable_after_hours_rate: false,
      after_hours_multiplier: null,
    });
    vi.spyOn(service as any, 'validateClientExists').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'validateNoOverlappingAssignments').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'generateClientPlanLinks').mockReturnValue([]);

    const response = await service.assignPlanToClient(
      {
        client_contract_id: 'client-contract-1',
        client_id: 'client-1',
        contract_line_id: 'template-line-1',
        start_date: '2026-03-20',
        end_date: null,
        custom_rate: null,
      } as any,
      context,
    );

    expect(response.client_contract_line_id).toBe('new-line-1');
    expect(cloneTemplateContractLine).toHaveBeenCalledWith(
      assignmentTrx,
      expect.objectContaining({
        templateContractId: 'template-contract-1',
        templateContractLineId: 'template-line-1',
        contractLineId: expect.any(String),
        amounts: expect.objectContaining({ target_currency: 'USD' }),
      }),
    );
  });

  it('T011b: assignPlanToClient carries the source hourly terms so the column default cannot override a 0', async () => {
    const knex = { scope: 'root-knex' };
    const inserted: Array<Record<string, unknown>> = [];

    const trx = ((table: string) => {
      if (table === 'client_contracts') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return {
              template_contract_id: 'template-contract-1',
              contract_id: 'live-contract-1',
            };
          },
        };
        return builder;
      }

      if (table === 'contract_lines') {
        const builder = {
          insert(row: Record<string, unknown>) {
            inserted.push(row);
            return builder;
          },
          async returning() {
            return [{ contract_line_id: 'new-line-1', contract_id: 'live-contract-1' }];
          },
        };
        return builder;
      }

      // The cadence policy reads the destination cycle before copying the
      // hourly terms, just as it does in the fixed-line case above.
      if (table === 'contracts as ct') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return { billing_cycle: 'monthly' };
          },
        };
        return builder;
      }

      throw new Error(`Unexpected table ${table}`);
    }) as any;

    withTransaction.mockImplementation(async (receivedKnex, callback) => {
      expect(receivedKnex).toBe(knex);
      return callback(assignmentTransaction(trx));
    });

    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' } as any;

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });
    // The source line says "no minimum, no rounding"; the clone must say so too.
    vi.spyOn(service as any, 'getExistingPlan').mockResolvedValue({
      contract_line_id: 'template-line-1',
      contract_line_name: 'Template Hourly Line',
      description: null,
      billing_frequency: 'monthly',
      contract_line_type: 'Hourly',
      service_category: null,
      billing_timing: 'arrears',
      cadence_owner: 'client',
      custom_rate: null,
      display_order: 0,
      enable_proration: false,
      enable_overtime: false,
      overtime_rate: null,
      overtime_threshold: null,
      enable_after_hours_rate: false,
      after_hours_multiplier: null,
      minimum_billable_time: 0,
      round_up_to_nearest: 0,
    });
    vi.spyOn(service as any, 'validateClientExists').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'validateNoOverlappingAssignments').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'generateClientPlanLinks').mockReturnValue([]);
    vi.spyOn(service as any, 'addCreateAuditFields').mockImplementation(async (_trx: unknown, row: any) => row);
    vi.spyOn(service as any, 'filterAuditFields').mockImplementation(async (_trx: unknown, row: any) => row);

    await service.assignPlanToClient(
      {
        client_contract_id: 'client-contract-1',
        client_id: 'client-1',
        contract_line_id: 'template-line-1',
        start_date: '2026-03-20',
        end_date: null,
        custom_rate: null,
      } as any,
      context,
    );

    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ minimum_billable_time: 0, round_up_to_nearest: 0 });
  });

  it('T011c: assignPlanToClient resolves template lines without triggering assertNotContractTemplateLine while getById still blocks them', async () => {
    const knex = ((table: string) => {
      if (table === 'contract_template_lines') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return {
              template_id: 'template-contract-1',
              template_line_id: 'template-line-1',
            };
          },
        };
        return builder;
      }

      throw new Error(`Unexpected root knex table ${table}`);
    }) as any;

    const trx = ((table: string) => {
      if (table === 'contract_template_lines') {
        throw new Error('assignPlanToClient must not invoke assertNotContractTemplateLine');
      }

      if (table === 'client_contracts') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return {
              template_contract_id: 'template-contract-1',
              contract_id: 'live-contract-1',
            };
          },
        };
        return builder;
      }

      if (table === 'contract_lines') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return {
              contract_line_id: 'template-line-1',
              contract_line_name: 'Template Line',
              description: 'Template description',
              billing_frequency: 'monthly',
              contract_line_type: 'Fixed',
              service_category: 'managed-services',
              billing_timing: 'arrears',
              cadence_owner: 'client',
              custom_rate: 175,
              display_order: 0,
              enable_proration: false,
              enable_overtime: false,
              overtime_rate: null,
              overtime_threshold: null,
              enable_after_hours_rate: false,
              after_hours_multiplier: null,
            };
          },
          insert() {
            return builder;
          },
          async returning() {
            return [{ contract_line_id: 'new-line-1', contract_id: 'live-contract-1' }];
          },
        };
        return builder;
      }

      if (table === 'contracts as ct') {
        const builder = {
          where() {
            return builder;
          },
          async first() {
            return { billing_cycle: 'monthly' };
          },
        };
        return builder;
      }

      throw new Error(`Unexpected table ${table}`);
    }) as any;

    withTransaction.mockImplementation(async (receivedKnex, callback) => {
      expect(receivedKnex).toBe(knex);
      return callback(assignmentTransaction(trx));
    });

    const { ContractLineService } = await import('server/src/lib/api/services/ContractLineService');
    const service = new ContractLineService();
    const context = { tenant: 'tenant-1', userId: 'user-1' } as any;

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });
    vi.spyOn(service as any, 'validateClientExists').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'validateNoOverlappingAssignments').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'generateClientPlanLinks').mockReturnValue([]);

    const response = await service.assignPlanToClient(
      {
        client_contract_id: 'client-contract-1',
        client_id: 'client-1',
        contract_line_id: 'template-line-1',
        start_date: '2026-03-20',
        end_date: null,
        custom_rate: null,
      } as any,
      context,
    );

    expect(response.client_contract_line_id).toBe('new-line-1');

    await expect(service.getById('template-line-1', context)).rejects.toMatchObject({
      statusCode: 409,
      details: {
        code: 'CONTRACT_TEMPLATE_LINE_USE_TEMPLATE_ENDPOINT',
      },
    });
  });
});
