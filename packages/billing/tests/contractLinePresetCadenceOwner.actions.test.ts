import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasPermission } from '@alga-psa/auth/rbac';

const CONTRACT_CADENCE_ROLLOUT_BLOCK_MESSAGE =
  'Contract-owned cadence and mixed-cadence billing are not enabled during the client-cadence rollout.';

const createTenantKnex = vi.fn();
let currentTrx: any;
let ownerCycle: string | undefined;
const permits = vi.fn();
const lockBilling = vi.fn();

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits }),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  withTransaction: async (_knex: unknown, fn: any) => fn(currentTrx),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    // The client-cadence frequency lookup joins contracts -> clients; this mock
    // surface answers it with "no owner client", so no frequency rule applies.
    tenantJoin: () => undefined,
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(() => true),
}));

const analyticsCapture = vi.fn();
vi.mock('../src/lib/billing/billingMutationLock', () => ({ lockTenantBilling: (...args: unknown[]) => lockBilling(...args) }));
vi.mock('../src/lib/authHelpers', () => ({
  getAnalyticsAsync: vi.fn(async () => ({
    analytics: { capture: analyticsCapture },
    AnalyticsEvents: {
      BILLING_RULE_CREATED: 'billing_rule_created',
      BILLING_RULE_UPDATED: 'billing_rule_updated',
    },
  })),
}));

const contractLineCreate = vi.fn();
vi.mock('../src/models/contractLine', () => ({
  default: {
    create: (...args: any[]) => contractLineCreate(...args),
  },
}));

const presetFindById = vi.fn();
const presetCreate = vi.fn();
const presetUpdate = vi.fn();
vi.mock('../src/models/contractLinePreset', () => ({
  default: {
    findById: (...args: any[]) => presetFindById(...args),
    create: (...args: any[]) => presetCreate(...args),
    update: (...args: any[]) => presetUpdate(...args),
  },
}));

const presetServiceGetByPresetId = vi.fn();
vi.mock('../src/models/contractLinePresetService', () => ({
  default: {
    getByPresetId: (...args: any[]) => presetServiceGetByPresetId(...args),
  },
}));

const presetFixedConfigGetByPresetId = vi.fn();
vi.mock('../src/models/contractLinePresetFixedConfig', () => ({
  default: {
    getByPresetId: (...args: any[]) => presetFixedConfigGetByPresetId(...args),
  },
}));

const fixedConfigUpsert = vi.fn();
// The source instantiates these with `new`, so the mocks must be constructable classes.
vi.mock('../src/models/contractLineFixedConfig', () => ({
  default: class MockContractLineFixedConfig {
    upsert(...args: any[]) {
      return fixedConfigUpsert(...args);
    }
  },
}));

const createConfiguration = vi.fn();
vi.mock('../src/services/contractLineServiceConfigurationService', () => ({
  ContractLineServiceConfigurationService: class MockContractLineServiceConfigurationService {
    createConfiguration(...args: any[]) {
      return createConfiguration(...args);
    }
  },
}));

// Post-creation service-period sync is a side effect outside the scope of
// these persistence tests; stub it so the mock trx does not need the full
// contract_lines/contracts join surface.
const syncRecurringServicePeriods = vi.fn(async () => undefined);
vi.mock('../src/actions/recurringServicePeriodSync', () => ({
  syncRecurringServicePeriodsForContractLine: (...args: any[]) => syncRecurringServicePeriods(...args),
}));

// The prepaid block issuance sync reads tables this mock surface does not model;
// it has its own DB tests (prepaidBlockDueWork.db.test.ts).
vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({
  syncPrepaidBlockIssuancesForContractLine: vi.fn(async () => ({ action: 'none' })),
  syncPrepaidBlockIssuancesForContract: vi.fn(async () => undefined),
}));

const makeTrx = () => {
  const contractLinesBuilder: any = {};
  contractLinesBuilder.where = vi.fn(() => contractLinesBuilder);
  contractLinesBuilder.count = vi.fn(() => contractLinesBuilder);
  contractLinesBuilder.first = vi.fn(async () => ({ count: '0' }));
  contractLinesBuilder.update = vi.fn(async () => 1);

  const contractLineServicesInsert = vi.fn(async () => []);

  const trx: any = vi.fn((table: string) => {
    if (table === 'contracts' || table === 'client_contracts') {
      return {
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        first: vi.fn(async () => ({ owner_client_id: 'owner-client' })),
        select: vi.fn(async () => [{ client_id: 'assigned-client' }]),
      };
    }
    if (table === 'contract_lines') {
      return contractLinesBuilder;
    }

    if (table === 'contract_line_services') {
      return {
        insert: contractLineServicesInsert,
      };
    }

    // Billing cycle lookup: no cycle by default, so the client-cadence
    // frequency rule has nothing to normalize against.
    if (table === 'client_billing_profiles') {
      return { where: vi.fn().mockReturnThis(), select: vi.fn(async () => []) };
    }
    if (table === 'clients') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => ownerCycle ? { billing_cycle: ownerCycle } : undefined);
      return builder;
    }

    throw new Error(`Unexpected table access: ${table}`);
  });

  trx.fn = {
    now: vi.fn(() => 'now'),
  };

  return {
    trx,
    contractLineServicesInsert,
  };
};

describe('contract line cadence_owner action persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ownerCycle = undefined;
    permits.mockReset().mockResolvedValue(true);
    vi.mocked(hasPermission).mockReturnValue(true);
    const { trx } = makeTrx();
    currentTrx = trx;
    createTenantKnex.mockResolvedValue({ knex: {} });
    contractLineCreate.mockResolvedValue({
      contract_line_id: 'line-1',
      contract_line_name: 'Managed Services',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
    });
    presetCreate.mockImplementation(async (_trx: any, _tenant: string, preset: any) => ({
      preset_id: 'preset-created',
      ...preset,
    }));
    presetUpdate.mockImplementation(async (_trx: any, _tenant: string, _presetId: string, preset: any) => ({
      preset_id: 'preset-updated',
      ...preset,
    }));
    presetServiceGetByPresetId.mockResolvedValue([]);
    presetFixedConfigGetByPresetId.mockResolvedValue({
      base_rate: 5000,
      enable_proration: false,
      billing_cycle_alignment: 'start',
    });
  });

  it.each(['custom', 'generic', 'preset'].flatMap((path) =>
    ['owner-client', 'assigned-client'].map((deniedClient) => ({ path, deniedClient })),
  ))('denies $path creation for $deniedClient before reading its cycle or writing', async ({ path, deniedClient }) => {
    ownerCycle = 'monthly';
    permits.mockImplementation(async (_resource, clientId) => clientId !== deniedClient);
    presetFindById.mockResolvedValue({
      preset_id: 'preset-1', preset_name: 'Support', contract_line_type: 'Fixed',
      billing_frequency: 'quarterly', cadence_owner: 'client',
    });
    const input = {
      contract_line_name: 'Support', contract_line_type: 'Fixed' as const,
      billing_frequency: 'quarterly', cadence_owner: 'client' as const,
      services: [{ service_id: 'svc-1', quantity: 1 }],
    };
    let result;
    if (path === 'generic') {
      const { createContractLine } = await import('../src/actions/contractLineAction');
      result = await createContractLine({ ...input, contract_id: 'contract-1', tenant: 'tenant-1' } as any);
    } else {
      const { createCustomContractLine, copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');
      result = path === 'custom'
        ? await createCustomContractLine('contract-1', input)
        : await copyPresetToContractLine('contract-1', 'preset-1');
    }
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      permissionError: 'Permission denied: Contract line is outside your client scope.',
      messageKey: 'msp/contracts:errors.contract.lineClientScopeDenied',
    });
    expect(permits).toHaveBeenCalledWith('client', deniedClient);
    expect(lockBilling.mock.invocationCallOrder[0]).toBeLessThan(permits.mock.invocationCallOrder[0]);
    expect(currentTrx.mock.calls.flat()).not.toContain('clients');
    expect(contractLineCreate).not.toHaveBeenCalled();
    expect(fixedConfigUpsert).not.toHaveBeenCalled();
    expect(syncRecurringServicePeriods).not.toHaveBeenCalled();
    expect(analyticsCapture).not.toHaveBeenCalled();
  });

  it.each([
    ['quarterly', 'choice-required', true],
    ['weekly', 'unsupported', false],
    ['bi-weekly', 'unsupported', false],
  ])('returns a serializable %s preset refusal before any write', async (frequency, status, supported) => {
    ownerCycle = 'monthly';
    presetFindById.mockResolvedValue({
      preset_id: 'preset-1', preset_name: 'Support', contract_line_type: 'Fixed',
      billing_frequency: frequency, cadence_owner: 'client',
    });
    presetFixedConfigGetByPresetId.mockResolvedValue({ base_rate: 90000 });
    const { copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');
    const { isClientCadenceFrequencyActionError } = await import('../src/lib/billing/clientCadenceFrequencyActionError');
    const result = JSON.parse(JSON.stringify(await copyPresetToContractLine('contract-1', 'preset-1')));
    expect(isClientCadenceFrequencyActionError(result)).toBe(true);
    expect(result).toMatchObject({
      code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED', status,
      authoredFrequency: frequency, authoredRate: 90000, clientBillingCycle: 'monthly',
      contractCadenceSupported: supported, choiceRequired: supported,
      resolutions: supported ? ['contract-cadence', 'client-period'] : ['client-period'],
      messageKey: expect.any(String),
    });
    expect(contractLineCreate).not.toHaveBeenCalled();
    expect(fixedConfigUpsert).not.toHaveBeenCalled();
    expect(syncRecurringServicePeriods).not.toHaveBeenCalled();
    expect(permits.mock.calls).toEqual([['client', 'assigned-client'], ['client', 'owner-client']]);
  });

  it('allows scoped generic creation and leaves unattached authoring without a client lookup', async () => {
    const { createContractLine } = await import('../src/actions/contractLineAction');
    ownerCycle = 'monthly';
    const input = {
      contract_line_name: 'Support', contract_line_type: 'Fixed',
      billing_frequency: 'monthly', cadence_owner: 'client', tenant: 'tenant-1',
    } as const;
    await createContractLine({ ...input, contract_id: 'contract-1' } as any);
    expect(permits.mock.calls).toEqual([['client', 'assigned-client'], ['client', 'owner-client']]);
    expect(contractLineCreate).toHaveBeenCalledWith(currentTrx, expect.objectContaining({ billing_frequency: 'monthly' }));

    permits.mockClear();
    currentTrx.mockClear();
    contractLineCreate.mockClear();
    await createContractLine(input as any);
    expect(permits).not.toHaveBeenCalled();
    expect(currentTrx).not.toHaveBeenCalled();
    expect(contractLineCreate).toHaveBeenCalledOnce();
  });

  it('keeps an explicit zero rate in the typed preset choice', async () => {
    ownerCycle = 'monthly';
    presetFindById.mockResolvedValue({
      preset_id: 'preset-1', preset_name: 'Support', contract_line_type: 'Fixed',
      billing_frequency: 'quarterly', cadence_owner: 'client',
    });
    const { copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');
    expect(await copyPresetToContractLine('contract-1', 'preset-1', { base_rate: 0 }))
      .toMatchObject({ status: 'choice-required', authoredRate: 0 });
    expect(contractLineCreate).not.toHaveBeenCalled();
  });

  it.each(['line', 'assignment', undefined] as const)('persists the %s anchor on custom creation before syncing periods', async (anchor) => {
    const { createCustomContractLine } = await import('../src/actions/contractLinePresetActions');
    await createCustomContractLine('contract-1', {
      contract_line_name: 'Annual support',
      contract_line_type: 'Hourly',
      billing_frequency: 'annually',
      cadence_owner: 'contract',
      cadence_anchor: anchor,
      services: [{ service_id: 'svc-1', custom_rate: 10000 }],
    });
    expect(contractLineCreate).toHaveBeenCalledWith(currentTrx, expect.objectContaining({
      cadence_owner: 'contract',
      cadence_anchor: anchor ?? 'assignment',
      billing_frequency: 'annually',
    }));
    expect(syncRecurringServicePeriods).toHaveBeenCalled();
  });

  it('rejects an unknown custom cadence anchor before writing', async () => {
    const { createCustomContractLine } = await import('../src/actions/contractLinePresetActions');
    const input = {
      contract_line_name: 'Invalid anchor',
      contract_line_type: 'Hourly',
      billing_frequency: 'monthly',
      cadence_owner: 'contract',
      cadence_anchor: 'invalid',
      services: [{ service_id: 'svc-1', custom_rate: 10000 }],
    };
    // Exercise an untyped server-action payload.
    await expect(createCustomContractLine('contract-1', input as Parameters<typeof createCustomContractLine>[1]))
      .rejects.toThrow(/cadence_anchor/);
    expect(contractLineCreate).not.toHaveBeenCalled();
    expect(syncRecurringServicePeriods).not.toHaveBeenCalled();
  });

  it.each(['weekly', 'bi-weekly'])('refuses an unsupported %s custom contract-cadence line before writing', async (frequency) => {
    const { createCustomContractLine } = await import('../src/actions/contractLinePresetActions');
    const result = await createCustomContractLine('contract-1', {
      contract_line_name: 'Unsupported', contract_line_type: 'Fixed',
      billing_frequency: frequency, cadence_owner: 'contract', base_rate: 90000,
      services: [{ service_id: 'svc-1', quantity: 1 }],
    });
    expect(result).toMatchObject({ actionError: expect.stringContaining('is not supported yet') });
    expect(contractLineCreate).not.toHaveBeenCalled();
  });

  it('T106 and T233: createCustomContractLine persists explicit client cadence_owner and defaults missing cadence and timing values to the shared recurring authoring policy', async () => {
    const { createCustomContractLine } = await import('../src/actions/contractLinePresetActions');

    await createCustomContractLine('contract-1', {
      contract_line_name: 'Managed Services',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      cadence_owner: 'client',
      billing_timing: 'advance',
      enable_proration: true,
      base_rate: 15000,
      services: [{ service_id: 'svc-1', quantity: 1 }],
    });

    expect(contractLineCreate.mock.calls[0]?.[1]).toMatchObject({
      cadence_owner: 'client',
      billing_timing: 'advance',
      contract_line_name: 'Managed Services',
    });
    expect(fixedConfigUpsert.mock.calls[0]?.[0]).toMatchObject({
      enable_proration: true,
      billing_cycle_alignment: 'prorated',
    });

    await createCustomContractLine('contract-1', {
      contract_line_name: 'Fallback Services',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      services: [{ service_id: 'svc-2', quantity: 1 }],
    });

    expect(contractLineCreate.mock.calls[1]?.[1]).toMatchObject({
      cadence_owner: 'client',
      billing_timing: 'arrears',
      contract_line_name: 'Fallback Services',
    });
    expect(fixedConfigUpsert.mock.calls[1]?.[0]).toMatchObject({
      enable_proration: false,
      billing_cycle_alignment: 'start',
    });
  });

  it('preserves explicit client cadence overrides when copying presets into live contract lines', async () => {
    presetFindById.mockResolvedValue({
      preset_id: 'preset-1',
      preset_name: 'Preset Services',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      cadence_owner: 'contract',
      minimum_billable_time: null,
      round_up_to_nearest: null,
    });

    const { copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');

    await copyPresetToContractLine('contract-1', 'preset-1', {
      cadence_owner: 'client',
    });

    expect(contractLineCreate).toHaveBeenCalledWith(
      currentTrx,
      expect.objectContaining({
        cadence_owner: 'client',
        contract_line_name: 'Preset Services',
      })
    );
  });

  it('T118: preset copies use stored cadence_owner defaults instead of inferring cadence from billing_cycle_alignment', async () => {
    const { copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');

    presetFindById.mockResolvedValueOnce({
      preset_id: 'preset-2',
      preset_name: 'Client Schedule Preset',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      billing_timing: 'advance',
      cadence_owner: 'client',
      minimum_billable_time: null,
      round_up_to_nearest: null,
    });

    await copyPresetToContractLine('contract-1', 'preset-2');

    expect(contractLineCreate).toHaveBeenLastCalledWith(
      currentTrx,
      expect.objectContaining({
        cadence_owner: 'client',
        billing_timing: 'advance',
        contract_line_name: 'Client Schedule Preset',
      })
    );
    expect(presetFixedConfigGetByPresetId).toHaveBeenLastCalledWith(currentTrx, 'preset-2');
  });

  it('T234: preset reuse replays stored recurring timing and partial-period defaults onto the created contract line', async () => {
    const { copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');

    presetFindById.mockResolvedValueOnce({
      preset_id: 'preset-recurring',
      preset_name: 'Advance Managed Services',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      billing_timing: 'advance',
      cadence_owner: 'client',
      minimum_billable_time: null,
      round_up_to_nearest: null,
    });
    presetFixedConfigGetByPresetId.mockResolvedValueOnce({
      base_rate: 12500,
      enable_proration: true,
      billing_cycle_alignment: 'prorated',
    });

    await copyPresetToContractLine('contract-1', 'preset-recurring');

    expect(contractLineCreate).toHaveBeenLastCalledWith(
      currentTrx,
      expect.objectContaining({
        contract_line_name: 'Advance Managed Services',
        cadence_owner: 'client',
        billing_timing: 'advance',
      }),
    );
    expect(fixedConfigUpsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        base_rate: 12500,
        enable_proration: true,
        billing_cycle_alignment: 'prorated',
      }),
    );
  });

  it('T143: action-layer contract line creation paths now allow contract cadence writes for supported frequencies', async () => {
    const { createCustomContractLine, copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');

    await createCustomContractLine('contract-1', {
      contract_line_name: 'Allowed Contract Cadence',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      cadence_owner: 'contract',
      services: [{ service_id: 'svc-1', quantity: 1 }],
    });

    expect(contractLineCreate).toHaveBeenCalled();

    presetFindById.mockResolvedValueOnce({
      preset_id: 'preset-contract',
      preset_name: 'Contract Anniversary Preset',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      cadence_owner: 'contract',
      minimum_billable_time: null,
      round_up_to_nearest: null,
    });

    await copyPresetToContractLine('contract-1', 'preset-contract');

    expect(contractLineCreate).toHaveBeenCalledWith(
      currentTrx,
      expect.objectContaining({
        cadence_owner: 'contract',
      }),
    );
  });
});
