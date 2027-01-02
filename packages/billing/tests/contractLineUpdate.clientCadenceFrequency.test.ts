import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The update helper and the exported `saveContractLineEdit` action.
 *
 * The line editor sends `cadence_owner` on every save, so repeating the stored
 * values of a legacy mismatched line must save and must leave the stored
 * frequency byte-identical. The refusal fires only on a value the request
 * actually changes.
 */

/** A legacy mismatch: a quarterly line on a client that bills monthly. */
const STORED_LINE = {
  contract_line_id: 'line-1',
  contract_id: 'contract-1',
  contract_line_name: 'Quarterly line',
  contract_line_type: 'Fixed',
  cadence_owner: 'client' as const,
  billing_timing: 'arrears' as const,
  billing_frequency: 'quarterly',
  start_date: null,
  end_date: null,
};

let storedLine: Record<string, unknown> = { ...STORED_LINE };
let clientBillingCycle: string | null = 'monthly';
/** Billed/claimed service periods of the line: history that locks its cadence. */
let protectedClaims: Array<Record<string, unknown>> = [];
const contractLineUpdate = vi.fn();

const actionMocks = vi.hoisted(() => ({
  transaction: vi.fn(), lock: vi.fn(), periods: vi.fn(), blocks: vi.fn(), memberUpdate: vi.fn(),
  permits: vi.fn(), cycleRead: vi.fn(),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: actionMocks.permits }),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('../src/lib/billing/billingMutationLock', () => ({ lockTenantBilling: actionMocks.lock }));
vi.mock('../src/actions/recurringServicePeriodSync', () => ({ syncRecurringServicePeriodsForContractLine: actionMocks.periods }));
vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({ syncPrepaidBlockIssuancesForContractLine: actionMocks.blocks }));
vi.mock('../src/lib/billing/bucketOverlayWrites', () => ({ deleteBucketOverlayInTransaction: vi.fn(), upsertBucketOverlayInTransaction: vi.fn() }));
vi.mock('../src/lib/billing/contractLineMembership', () => ({ applyContractLineServiceMembershipChangesInTransaction: vi.fn() }));
vi.mock('../src/services/contractLineServiceConfigurationService', () => ({
  ContractLineServiceConfigurationService: class {
    getConfigurationWithDetails = async () => ({ baseConfig: { quantity: 1 }, typeConfig: { base_rate: 90000 } });
    updateConfiguration = actionMocks.memberUpdate;
  },
}));
vi.mock('../src/lib/authHelpers', () => ({
  getAnalyticsAsync: async () => ({ analytics: { capture: vi.fn() }, AnalyticsEvents: { BILLING_RULE_UPDATED: 'updated' } }),
}));
let actionConfigs: any[] = [];

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: trx }),
  withTransaction: async (_db: any, run: any) => {
    actionMocks.transaction();
    const before = { ...storedLine };
    try { return await run(trx); } catch (error) { storedLine = before; throw error; }
  },
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (q: any) => q,
  }),
}));

vi.mock('../src/models/contractLine', () => ({
  default: {
    findById: vi.fn(async () => ({ ...storedLine })),
    update: (...args: any[]) => contractLineUpdate(...args),
  },
}));

vi.mock('../src/lib/billing/contractLineWindow', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  validateContractLineWindow: vi.fn(async () => null),
}));

const trx: any = (table: string) => {
  if (table === 'contracts' || table === 'client_contracts') {
    const builder: any = {};
    builder.where = builder.orderBy = vi.fn(() => builder);
    builder.forShare = vi.fn(() => builder);
    builder.first = vi.fn(async () => ({ owner_client_id: 'owner-client' }));
    builder.select = vi.fn(async () => [{ client_id: 'assigned-client' }]);
    return builder;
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
    builder.forUpdate = vi.fn(() => builder);
    builder.select = vi.fn(() => builder);
    builder.first = vi.fn(async () => ({ ...storedLine }));
    builder.update = vi.fn(async (patch) => { Object.assign(storedLine, patch); return 1; });
    return builder;
  }
  if (table === 'recurring_service_periods') {
    const builder: any = {};
    builder.where = vi.fn(() => builder);
    builder.select = vi.fn(() => builder);
    builder.forUpdate = vi.fn(() => builder);
    builder.then = (resolve: any) => resolve(protectedClaims);
    return builder;
  }
  if (table === 'contract_lines as cl') {
    // The system-managed-default guard; this fixture is an ordinary contract.
    const builder: any = {};
    builder.andWhere = vi.fn(() => builder);
    builder.first = vi.fn(async () => ({ is_system_managed_default: false }));
    return builder;
  }
  if (table === 'clients') {
    actionMocks.cycleRead();
    const builder: any = {};
    builder.where = vi.fn(() => builder);
    builder.first = vi.fn(async () => (clientBillingCycle ? { billing_cycle: clientBillingCycle } : undefined));
    return builder;
  }
  if (table === 'contract_line_service_configuration' || table === 'contract_line_service_fixed_config') {
    const builder: any = {};
    builder.where = builder.whereIn = () => builder;
    builder.select = async () => actionConfigs;
    return builder;
  }
  // Everything else this path reads (protected-period claims, invoice charge
  // details, assignment windows) is empty for this fixture: a plain, unbilled
  // line whose only interesting property is its frequency.
  const empty: any = new Proxy(
    {
      then: (resolve: any) => resolve([]),
      first: async () => undefined,
      pluck: async () => [],
    },
    {
      get(target, prop) {
        if (prop in target) return (target as any)[prop];
        return () => empty;
      },
    },
  );
  return empty;
};
trx.fn = { now: () => 'now' };
trx.raw = (sql: string) => sql;

async function update(patch: Record<string, unknown>) {
  const { updateContractLineInTransaction } = await import('../src/lib/billing/contractLineUpdate');
  return updateContractLineInTransaction(trx, 'tenant-1', 'line-1', patch as any);
}

describe('updateContractLineInTransaction: client-cadence billing frequency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storedLine = { ...STORED_LINE };
    clientBillingCycle = 'monthly';
    protectedClaims = [];
    contractLineUpdate.mockImplementation(async (_trx: unknown, _id: string, data: Record<string, unknown>) => ({
      ...storedLine,
      ...data,
    }));
  });

  it("the editor's real payload (stored cadence owner repeated) saves a rename unchanged", async () => {
    await update({ contract_line_name: 'Renamed line', cadence_owner: 'client', billing_timing: 'arrears' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.contract_line_name).toBe('Renamed line');
    expect(written).not.toHaveProperty('billing_frequency');
  });

  it('keeps a stored alias byte-identical through the editor payload', async () => {
    storedLine = { ...STORED_LINE, billing_frequency: 'semi_annually' };
    await update({ contract_line_name: 'Renamed', cadence_owner: 'client', billing_timing: 'arrears' });
    expect(contractLineUpdate.mock.calls[0][2]).not.toHaveProperty('billing_frequency');
  });

  it('a re-rate of a legacy mismatched line leaves its frequency alone', async () => {
    await update({ custom_rate: 123400, cadence_owner: 'client' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.custom_rate).toBe(123400);
    expect(written).not.toHaveProperty('billing_frequency');
  });

  it('setting a new divergent frequency is refused and writes nothing', async () => {
    await expect(update({ cadence_owner: 'client', billing_frequency: 'annually' })).rejects.toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED',
    });
    expect(contractLineUpdate).not.toHaveBeenCalled();
  });

  it("resolving the line to the client's cycle is written", async () => {
    await update({ cadence_owner: 'client', billing_frequency: 'monthly' });

    expect(contractLineUpdate.mock.calls[0][2].billing_frequency).toBe('monthly');
  });

  it('a contract-cadence line keeps its authored frequency', async () => {
    storedLine = { ...STORED_LINE, cadence_owner: 'contract' };

    await update({ cadence_owner: 'contract', billing_frequency: 'quarterly' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.cadence_owner).toBe('contract');
    expect(written).not.toHaveProperty('billing_frequency');
  });

  // The notice on the client-cadence line tells the reader to switch the line
  // to the contract's own schedule and choose the frequency there, so that
  // switch plus a frequency has to be writable in one save.
  it("switching a line to the contract's own schedule stores the frequency chosen with it", async () => {
    // Stored is the legacy quarterly-on-monthly mismatch; the reader switches
    // the line to the contract's schedule and picks annually there.
    await update({ cadence_owner: 'contract', billing_frequency: 'annually' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.cadence_owner).toBe('contract');
    expect(written.billing_frequency).toBe('annually');
  });

  it("switching a divergent line onto the client's schedule stores the cycle it bills on", async () => {
    storedLine = { ...STORED_LINE, cadence_owner: 'contract' };

    await update({ cadence_owner: 'client', billing_frequency: 'monthly' });

    const written = contractLineUpdate.mock.calls[0][2];
    expect(written.cadence_owner).toBe('client');
    expect(written.billing_frequency).toBe('monthly');
  });

  /**
   * A billed line bills on the cadence it was invoiced on. Confirming the client
   * period it already bills (the mismatch resolution the editor offers) only
   * re-labels it, so that stays open; moving the cadence owner does not.
   */
  describe('on a line with billed history', () => {
    const billed = () => {
      protectedClaims = [{ lifecycle_state: 'billed', start: '2026-01-01', end: '2026-02-01' }];
    };

    it("writes the confirmed client cycle", async () => {
      billed();

      await update({ billing_frequency: 'monthly' });

      expect(contractLineUpdate.mock.calls[0][2].billing_frequency).toBe('monthly');
    });

    it.each([
      { shape: 'cadence owner alone', patch: { cadence_owner: 'contract' } },
      { shape: 'cadence owner with a frequency', patch: { cadence_owner: 'contract', billing_frequency: 'quarterly' } },
      { shape: 'cadence owner inside an unrelated edit', patch: { contract_line_name: 'Renamed', cadence_owner: 'contract' } },
    ])('refuses a cadence change sent as $shape', async ({ patch }) => {
      billed();

      await expect(update(patch)).rejects.toMatchObject({ code: 'PROTECTED_CONTRACT_LINE_CADENCE_LOCKED' });
      expect(contractLineUpdate).not.toHaveBeenCalled();
    });

    it('still saves an unrelated edit that repeats the stored cadence', async () => {
      billed();

      await update({ contract_line_name: 'Renamed line', cadence_owner: 'client' });

      const written = contractLineUpdate.mock.calls[0][2];
      expect(written.contract_line_name).toBe('Renamed line');
      expect(written).not.toHaveProperty('billing_frequency');
    });
  });

  it('with no owning client there is no rule to apply', async () => {
    clientBillingCycle = null;

    await update({ cadence_owner: 'client', billing_frequency: 'annually' });

    expect(contractLineUpdate.mock.calls[0][2].billing_frequency).toBe('annually');
  });
});

// Exercise the public action, retaining the real draft filtering, authoring
// policy, version computation/check and returned-error mapping. Only storage
// and side effects are mocked; the action must use one transaction.
import { getContractLineEditVersion, saveContractLineEdit, type ContractLineEditDraft } from '../src/actions/contractLineSaveAction';

describe('saveContractLineEdit: legacy mismatched frequency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.permits.mockResolvedValue(true);
    actionConfigs = [];
    storedLine = { ...STORED_LINE, updated_at: '2026-11-01T00:00:00.000Z' };
    clientBillingCycle = 'monthly';
    protectedClaims = [];
    contractLineUpdate.mockImplementation(async (_trx: unknown, _id: string, data: Record<string, unknown>) => {
      Object.assign(storedLine, data);
      return { ...storedLine };
    });
  });

  async function draft(line: ContractLineEditDraft['line'] = {}): Promise<ContractLineEditDraft> {
    return {
      line: { cadence_owner: 'client', billing_timing: 'arrears', ...line },
      members: [], removed_config_ids: [], added_service_ids: [], removed_service_ids: [], bucket_overlays: [],
      expected_version: await getContractLineEditVersion('line-1') as string,
    };
  }

  it.each(['owner-client', 'assigned-client'])('refuses hidden %s before reading its cycle or writing', async (deniedClient) => {
    actionMocks.permits.mockImplementation(async (_kind, id) => id !== deniedClient);
    const input = await draft({ billing_frequency: 'annually' });
    const result = await saveContractLineEdit('line-1', input);
    expect(result).toMatchObject({
      permissionError: expect.stringContaining('client scope'),
      messageKey: 'msp/contracts:errors.contract.lineClientScopeDenied',
    });
    expect(result).not.toHaveProperty('clientBillingCycle');
    expect(actionMocks.cycleRead).not.toHaveBeenCalled();
    expect(contractLineUpdate).not.toHaveBeenCalled();
    expect(actionMocks.memberUpdate).not.toHaveBeenCalled();
    expect(actionMocks.periods).not.toHaveBeenCalled();
    expect(actionMocks.blocks).not.toHaveBeenCalled();
  });

  it.each(['quarterly', 'semi_annually'])('saves the editor payload without rewriting stored %s', async (frequency) => {
    storedLine.billing_frequency = frequency;
    const input = await draft({ invoice_line_description: 'Renamed invoice line' });
    const result = await saveContractLineEdit('line-1', input);
    expect(result).toMatchObject({ status: 'saved', rematerialized: false, line: { billing_frequency: frequency, invoice_line_description: 'Renamed invoice line' } });
    expect(storedLine.billing_frequency).toBe(frequency);
    expect(actionMocks.permits).toHaveBeenCalledWith('client', 'owner-client');
    expect(actionMocks.permits).toHaveBeenCalledWith('client', 'assigned-client');
    expect(contractLineUpdate.mock.calls[0][2]).not.toHaveProperty('billing_frequency');
    expect(actionMocks.transaction).toHaveBeenCalledTimes(1);
    expect(actionMocks.lock).toHaveBeenCalledWith(trx, 'tenant-1');
    expect(actionMocks.periods).not.toHaveBeenCalled();
    expect(actionMocks.blocks).not.toHaveBeenCalled();
    expect((result as any).version).not.toBe(input.expected_version);
  });

  it('re-rates a member while repeating the stored cadence and frequency', async () => {
    actionConfigs = [{ config_id: 'config-1', service_id: 'service-1', configuration_type: 'Fixed', pricing_basis: 'bundle', base_rate_basis: 'share' }];
    const input = await draft({ billing_frequency: 'quarterly' });
    input.effective_boundary = '2026-12-01';
    input.members = [{ config_id: 'config-1', service_id: 'service-1', base_rate: 95000 }];
    const result = await saveContractLineEdit('line-1', input);
    expect(result).toMatchObject({ status: 'saved', rematerialized: false, line: { billing_frequency: 'quarterly' } });
    expect(actionMocks.memberUpdate).toHaveBeenCalledWith('config-1', {}, { base_rate: 95000, base_rate_basis: 'share' }, undefined, null);
    expect(storedLine.billing_frequency).toBe('quarterly');
    expect(actionMocks.periods).not.toHaveBeenCalled();
  });

  it('returns a conflict before writing when the editor version is stale', async () => {
    const input = await draft({ invoice_line_description: 'Changed' });
    storedLine.updated_at = '2026-11-02T00:00:00.000Z';
    expect(await saveContractLineEdit('line-1', input)).toMatchObject({ status: 'contract-line-conflict' });
    expect(contractLineUpdate).not.toHaveBeenCalled();
    expect(actionMocks.memberUpdate).not.toHaveBeenCalled();
  });

  // The editor of a billed line sends only the narrow invoice fields plus the
  // confirmed frequency. Under client cadence the engine never reads that
  // frequency, so the save must not rebuild the line's service periods.
  it('confirms the client cycle on a billed line without rematerializing', async () => {
    protectedClaims = [{ lifecycle_state: 'billed', start: '2026-01-01', end: '2026-02-01' }];
    const input: ContractLineEditDraft = {
      line: { invoice_line_description: null, invoice_line_subtitle: null, start_date: null, end_date: null, billing_frequency: 'monthly' },
      members: [], removed_config_ids: [], added_service_ids: [], removed_service_ids: [], bucket_overlays: [],
      expected_version: await getContractLineEditVersion('line-1') as string,
    };

    expect(await saveContractLineEdit('line-1', input)).toMatchObject({
      status: 'saved',
      rematerialized: false,
      line: { billing_frequency: 'monthly' },
    });
    expect(actionMocks.periods).not.toHaveBeenCalled();
    expect(actionMocks.blocks).not.toHaveBeenCalled();
  });

  it.each(['frequency', 'cadence owner'])('returns the typed refusal for a changed %s without writing', async (change) => {
    if (change === 'cadence owner') storedLine.cadence_owner = 'contract';
    const input = await draft(change === 'frequency' ? { billing_frequency: 'annually' } : {});
    const before = { ...storedLine };
    expect(await saveContractLineEdit('line-1', input)).toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED', clientBillingCycle: 'monthly',
    });
    expect(storedLine).toEqual(before);
    expect(contractLineUpdate).not.toHaveBeenCalled();
    expect(actionMocks.memberUpdate).not.toHaveBeenCalled();
    expect(actionMocks.periods).not.toHaveBeenCalled();
  });
});
