vi.mock('@alga-psa/shared/billingClients/tenantLocalDate', () => ({ getTenantLocalToday: async () => '2026-11-25' }));
vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnex = vi.fn();
const hasPermission = vi.fn();
const randomUUID = vi.fn();

// Records each tenantDb(...).table(name) access with its tenant so the test can
// assert tenant isolation now that scoping lives in the facade rather than in the
// recorded .where() criteria.
const { tenantScopeSpy } = vi.hoisted(() => ({ tenantScopeSpy: vi.fn() }));

vi.mock('node:crypto', () => ({
  randomUUID: (...args: any[]) => randomUUID(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => {
      tenantScopeSpy(t, tenant);
      return conn(t);
    },
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      // The queue is MSP-only, in the principal's own tenant.
      fn({ user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermission(...args),
}));

vi.mock('@shared/models/ticketModel', () => ({
  TicketModel: {},
}));

function buildKnexForDraftCreation(sourceRow: Record<string, unknown>) {
  const insertedContracts: Record<string, unknown>[] = [];
  const insertedClientContracts: Record<string, unknown>[] = [];
  const clientContractUpdates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];

  const sourceBuilder: any = {};
  sourceBuilder.join = vi.fn(() => sourceBuilder);
  sourceBuilder.where = vi.fn(() => sourceBuilder);
  sourceBuilder.select = vi.fn(() => sourceBuilder);
  sourceBuilder.first = vi.fn(async () => sourceRow);

  const contractsBuilder: any = {};
  contractsBuilder.where = vi.fn(() => contractsBuilder);
  contractsBuilder.first = vi.fn(async () => null);
  contractsBuilder.insert = vi.fn(async (data: Record<string, unknown>) => {
    insertedContracts.push(data);
  });

  const clientContractsBuilder: any = {};
  let lastClientContractsWhere: Record<string, unknown> = {};
  clientContractsBuilder.where = vi.fn((criteria: Record<string, unknown>) => {
    lastClientContractsWhere = criteria;
    return clientContractsBuilder;
  });
  clientContractsBuilder.first = vi.fn(async () => null);
  clientContractsBuilder.insert = vi.fn(async (data: Record<string, unknown>) => {
    insertedClientContracts.push(data);
  });
  clientContractsBuilder.update = vi.fn(async (data: Record<string, unknown>) => {
    clientContractUpdates.push({ where: lastClientContractsWhere, data });
  });

  // The draft clones the source's lines and its discounts in force; this source has none.
  const emptyListBuilder: any = {};
  emptyListBuilder.where = vi.fn(() => emptyListBuilder);
  emptyListBuilder.orderBy = vi.fn(() => emptyListBuilder);
  emptyListBuilder.select = vi.fn(async () => []);

  /** Chainable stand-in for the authorization reads: every query comes back empty. */
  const authorizationBuilder = (): any => {
    const builder: any = {};
    for (const method of [
      'join', 'leftJoin', 'innerJoin', 'where', 'andWhere', 'orWhere', 'whereIn', 'whereNotIn',
      'whereNull', 'whereNotNull', 'whereRaw', 'orderBy', 'groupBy', 'limit', 'distinct',
      'forShare', 'forUpdate',
    ]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.select = vi.fn(async () => []);
    builder.pluck = vi.fn(async () => []);
    builder.first = vi.fn(async () => undefined);
    builder.then = (resolve: any, reject: any) => Promise.resolve([]).then(resolve, reject);
    builder.catch = (reject: any) => Promise.resolve([]).catch(reject);
    return builder;
  };

  const trx: any = vi.fn((table: string) => {
    if (table === 'client_contracts as cc') {
      return sourceBuilder;
    }
    if (table === 'contracts') {
      return contractsBuilder;
    }
    if (table === 'client_contracts') {
      return clientContractsBuilder;
    }
    if (
      table === 'contract_lines'
      || table === 'contract_pricing_schedules'
      || table === 'contract_line_discounts as cld'
      || table === 'contract_discount_assignments as a'
    ) {
      return emptyListBuilder;
    }
    // The draft action checks the caller's client scope on the source's client. This tenant
    // has no roles, teams, reports, portfolio rows or published bundle assignments, so
    // nothing narrows the subject and the draft is created.
    if (
      table === 'user_roles'
      || table === 'team_members'
      || table === 'users'
      || table === 'user_client_portfolios'
      || table.startsWith('authorization_')
    ) {
      return authorizationBuilder();
    }
    throw new Error(`Unexpected table ${table}`);
  });

  const knex: any = vi.fn();
  knex.schema = {
    hasTable: vi.fn(async () => true),
    hasColumn: vi.fn(async () => true),
  };
  knex.transaction = async (callback: (trx: any) => Promise<unknown>) => callback(trx);

  return {
    knex,
    insertedContracts,
    insertedClientContracts,
    clientContractUpdates,
  };
}

describe('renewalsQueueActions create draft behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasPermission.mockResolvedValue(true);
    randomUUID
      .mockReturnValueOnce('draft-contract-id')
      .mockReturnValueOnce('draft-client-contract-id');
  });

  it.each(['non_renewing', 'completed'])('returns a localized status refusal without exposing %s', async (status) => {
    const { knex } = buildKnexForDraftCreation({
      client_contract_id: 'source', client_id: 'client-1', contract_id: 'contract-1',
      start_date: '2026-01-01', end_date: '2027-01-01', status,
    });
    createTenantKnex.mockResolvedValue({ knex });
    const { createRenewalDraftForQueueItem } = await import('@alga-psa/billing/actions/renewalsQueueActions');
    const result = await createRenewalDraftForQueueItem('source');
    expect(JSON.stringify(result)).toContain('msp/contracts:errors.renewals.draftStatusNotEligible');
    expect(JSON.stringify(result)).not.toContain(status);
  });

  it('T043: still creates and links a renewal draft contract after owner-client enforcement', async () => {
    const sourceRow = {
      client_contract_id: 'source-client-contract-id',
      client_id: 'client-1',
      contract_id: 'source-contract-id',
      start_date: '2026-01-01',
      end_date: '2027-01-01',
      status: 'pending',
      created_draft_contract_id: null,
      template_contract_id: 'template-1',
      renewal_mode: 'manual',
      notice_period_days: 30,
      renewal_term_months: 12,
      use_tenant_renewal_defaults: true,
      contract_name: 'Managed IT Services',
      contract_description: 'Renewal source',
      billing_frequency: 'monthly',
      currency_code: 'USD',
    };

    const {
      knex,
      insertedContracts,
      insertedClientContracts,
      clientContractUpdates,
    } = buildKnexForDraftCreation(sourceRow);
    createTenantKnex.mockResolvedValue({ knex });

    const { createRenewalDraftForQueueItem } = await import('@alga-psa/billing/actions/renewalsQueueActions');
    const result = await createRenewalDraftForQueueItem('source-client-contract-id', 'Carry forward');

    expect(result).toEqual({
      client_contract_id: 'source-client-contract-id',
      created_draft_contract_id: 'draft-contract-id',
      draft_client_contract_id: 'draft-client-contract-id',
      // The successor term: the day after the expiring one ends, for renewal_term_months.
      start_date: '2027-01-02',
      end_date: '2028-01-01',
      reused_existing_draft: false,
      // The expiring term has not lapsed, so the successor opens the day after it ends.
      starts_after_lapse: false,
    });
    expect(insertedContracts[0]).toMatchObject({
      tenant: 'tenant-1',
      contract_id: 'draft-contract-id',
      owner_client_id: 'client-1',
      contract_name: 'Managed IT Services (Renewal Draft)',
      status: 'draft',
      is_active: false,
      is_template: false,
    });
    expect(insertedClientContracts[0]).toMatchObject({
      tenant: 'tenant-1',
      client_contract_id: 'draft-client-contract-id',
      client_id: 'client-1',
      contract_id: 'draft-contract-id',
      renewal_mode: 'manual',
      notice_period_days: 30,
      renewal_term_months: 12,
      use_tenant_renewal_defaults: true,
      is_active: false,
      start_date: '2027-01-02',
      end_date: '2028-01-01',
      po_required: false,
      po_number: null,
      po_amount: null,
    });
    // A successor is a clone of the LIVE contract, never template-derived: carrying the
    // source's template id would let the wizard's resume re-clone the template over it.
    expect(insertedClientContracts[0]).not.toHaveProperty('template_contract_id');
    // Tenant scoping moved into the tenantDb facade, so the recorded .where()
    // only carries the row predicate now; the tenant scope is asserted separately.
    expect(clientContractUpdates[0]).toMatchObject({
      where: {
        client_contract_id: 'source-client-contract-id',
      },
      data: expect.objectContaining({
        created_draft_contract_id: 'draft-contract-id',
        last_action: 'create_renewal_draft',
        last_action_by: 'user-1',
        last_action_note: 'Carry forward',
      }),
    });
    expect(tenantScopeSpy).toHaveBeenCalledWith('client_contracts', 'tenant-1');
  });
});

 it('dates an evergreen draft on the tenant anniversary even after UTC has rolled over', async () => {
   vi.useFakeTimers();
   vi.setSystemTime(new Date('2026-11-26T01:00:00.000Z'));
   try {
     hasPermission.mockResolvedValue(true);
     randomUUID.mockReturnValue('evergreen-draft');
     const { knex, insertedClientContracts } = buildKnexForDraftCreation({
       client_contract_id: 'source', client_id: 'client-1', contract_id: 'contract-1',
       start_date: '2020-11-25', end_date: null, status: 'pending',
     });
     createTenantKnex.mockResolvedValue({ knex });
     const { createRenewalDraftForQueueItem } = await import('@alga-psa/billing/actions/renewalsQueueActions');
     expect(await createRenewalDraftForQueueItem('source')).toMatchObject({ start_date: '2026-11-25', end_date: null });
     expect(insertedClientContracts[0]).toMatchObject({ start_date: '2026-11-25', end_date: null });
   } finally {
     vi.useRealTimers();
   }
 });


describe('markRenewalQueueItemRenewing transaction outcome', () => {
  it('maps a rejected transaction and preserves a successful result', async () => {
    hasPermission.mockResolvedValue(true);
    const success = {
      client_contract_id: 'source',
      previous_status: 'pending',
      status: 'renewing',
      updated_at: '2026-11-25T00:00:00Z',
    };
    const transaction = vi.fn()
      .mockRejectedValueOnce(new Error('Renewal work item not found'))
      .mockResolvedValueOnce(success);
    createTenantKnex.mockResolvedValue({ knex: { transaction } });

    const { markRenewalQueueItemRenewing } = await import('@alga-psa/billing/actions/renewalsQueueActions');
    await expect(markRenewalQueueItemRenewing('source')).resolves.toEqual({
      actionError: 'Renewal work item not found. It may have been updated or deleted. Please refresh and try again.',
      messageKey: 'msp/contracts:errors.renewals.workItemNotFound',
    });
    await expect(markRenewalQueueItemRenewing('source')).resolves.toEqual(success);
  });
});
