import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnex = vi.fn();
const contractLineCreate = vi.fn();
const presetFindById = vi.fn();
const presetServiceGetByPresetId = vi.fn();
const presetFixedConfigGetByPresetId = vi.fn();
const fixedConfigUpsert = vi.fn();
const createConfiguration = vi.fn();

let mockContractRow: { is_template?: boolean; owner_client_id?: string | null } | undefined;
let mockAssignmentRow: { client_id?: string | null } | undefined;
let mockLocationRow: { location_id?: string | null } | undefined;
let currentTrx: any;
let contractLineUpdates: Array<Record<string, unknown>> = [];

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: vi.fn(async () => true) }),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  withTransaction: async (_knex: unknown, fn: any) => fn(currentTrx),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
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

vi.mock('../src/lib/billing/billingMutationLock', () => ({
  lockTenantBilling: vi.fn(async () => undefined),
}));

vi.mock('../src/lib/authHelpers', () => ({
  getAnalyticsAsync: vi.fn(async () => ({
    analytics: { capture: vi.fn() },
    AnalyticsEvents: {
      BILLING_RULE_CREATED: 'billing_rule_created',
      BILLING_RULE_UPDATED: 'billing_rule_updated',
    },
  })),
}));

vi.mock('../src/models/contractLine', () => ({
  default: {
    create: (...args: any[]) => contractLineCreate(...args),
  },
}));

vi.mock('../src/models/contractLinePreset', () => ({
  default: {
    findById: (...args: any[]) => presetFindById(...args),
  },
}));

vi.mock('../src/models/contractLinePresetService', () => ({
  default: {
    getByPresetId: (...args: any[]) => presetServiceGetByPresetId(...args),
  },
}));

vi.mock('../src/models/contractLinePresetFixedConfig', () => ({
  default: {
    getByPresetId: (...args: any[]) => presetFixedConfigGetByPresetId(...args),
  },
}));

vi.mock('../src/models/contractLineFixedConfig', () => ({
  default: class MockContractLineFixedConfig {
    upsert(...args: any[]) {
      return fixedConfigUpsert(...args);
    }
  },
}));

vi.mock('../src/services/contractLineServiceConfigurationService', () => ({
  ContractLineServiceConfigurationService: class MockConfigService {
    createConfiguration(...args: any[]) {
      return createConfiguration(...args);
    }
  },
}));

vi.mock('../src/actions/recurringServicePeriodSync', () => ({
  syncRecurringServicePeriodsForContractLine: vi.fn(async () => undefined),
}));

vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({
  syncPrepaidBlockIssuancesForContractLine: vi.fn(async () => ({ action: 'none' })),
}));

const makeTrx = () => {
  const contractLinesBuilder: any = {};
  contractLinesBuilder.where = vi.fn(() => contractLinesBuilder);
  contractLinesBuilder.count = vi.fn(() => contractLinesBuilder);
  contractLinesBuilder.first = vi.fn(async () => ({ count: '0' }));
  contractLinesBuilder.update = vi.fn(async (payload: Record<string, unknown>) => {
    contractLineUpdates.push(payload);
    return 1;
  });

  const trx: any = vi.fn((table: string) => {
    if (table === 'contracts') {
      return {
        where: vi.fn().mockReturnThis(),
        first: vi.fn(async () => mockContractRow),
      };
    }
    if (table === 'client_contracts') {
      return {
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        first: vi.fn(async () => mockAssignmentRow),
        select: vi.fn(async () => (mockAssignmentRow?.client_id ? [{ client_id: mockAssignmentRow.client_id }] : [])),
      };
    }
    if (table === 'client_locations') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.orderBy = vi.fn(() => builder);
      builder.select = vi.fn(() => builder);
      builder.first = vi.fn(async () => mockLocationRow);
      return builder;
    }
    if (table === 'contract_lines') {
      return contractLinesBuilder;
    }
    if (table === 'contract_line_services') {
      return { insert: vi.fn(async () => []) };
    }
    if (table === 'client_billing_profiles') {
      return { where: vi.fn().mockReturnThis(), select: vi.fn(async () => []) };
    }
    if (table === 'clients') {
      const builder: any = {};
      builder.where = vi.fn(() => builder);
      builder.first = vi.fn(async () => ({ billing_cycle: 'monthly' }));
      return builder;
    }
    throw new Error(`Unexpected table access: ${table}`);
  });

  trx.fn = { now: vi.fn(() => 'now') };
  return trx;
};

describe('contract line creation default location actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    contractLineUpdates = [];
    mockContractRow = { is_template: false, owner_client_id: 'client-1' };
    mockAssignmentRow = { client_id: 'client-1' };
    mockLocationRow = { location_id: 'loc-default' };
    currentTrx = makeTrx();
    createTenantKnex.mockResolvedValue({ knex: {} });
    contractLineCreate.mockImplementation(async (_trx: any, data: any) => ({
      contract_line_id: 'line-1',
      ...data,
    }));
    presetFindById.mockResolvedValue({
      preset_id: 'preset-1',
      preset_name: 'Managed Support',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      minimum_billable_time: null,
      round_up_to_nearest: null,
    });
    presetServiceGetByPresetId.mockResolvedValue([]);
    presetFixedConfigGetByPresetId.mockResolvedValue({
      base_rate: 10000,
      enable_proration: false,
      billing_cycle_alignment: 'start',
    });
  });

  describe('copyPresetToContractLine', () => {
    it('defaults location_id to the client default active location', async () => {
      const { copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');
      const lineId = await copyPresetToContractLine('contract-1', 'preset-1');

      expect(lineId).toBe('line-1');
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: 'loc-default' }),
      );
      expect(contractLineUpdates[0]).toMatchObject({ location_id: 'loc-default' });
    });

    it('saves location_id = null when the client has no active locations', async () => {
      mockLocationRow = undefined;
      const { copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');
      const lineId = await copyPresetToContractLine('contract-1', 'preset-1');

      expect(lineId).toBe('line-1');
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: null }),
      );
      expect(contractLineUpdates[0]).toMatchObject({ location_id: null });
    });

    it('preserves an explicit non-null overrides.location_id over the default', async () => {
      const { copyPresetToContractLine } = await import('../src/actions/contractLinePresetActions');
      const lineId = await copyPresetToContractLine('contract-1', 'preset-1', {
        location_id: 'loc-explicit',
      });

      expect(lineId).toBe('line-1');
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: 'loc-explicit' }),
      );
      expect(contractLineUpdates[0]).toMatchObject({ location_id: 'loc-explicit' });
      expect(currentTrx.mock.calls.flat()).not.toContain('client_locations');
    });
  });

  describe('createCustomContractLine', () => {
    const baseInput = {
      contract_line_name: 'Custom Managed Services',
      contract_line_type: 'Fixed' as const,
      billing_frequency: 'monthly',
      base_rate: 15000,
      services: [{ service_id: 'svc-1', quantity: 1 }],
    };

    it('defaults location_id to the client default active location', async () => {
      const { createCustomContractLine } = await import('../src/actions/contractLinePresetActions');
      const lineId = await createCustomContractLine('contract-1', baseInput);

      expect(lineId).toBe('line-1');
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: 'loc-default' }),
      );
      expect(contractLineUpdates[0]).toMatchObject({ location_id: 'loc-default' });
    });

    it('saves location_id = null when the client has no active locations', async () => {
      mockLocationRow = undefined;
      const { createCustomContractLine } = await import('../src/actions/contractLinePresetActions');
      const lineId = await createCustomContractLine('contract-1', baseInput);

      expect(lineId).toBe('line-1');
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: null }),
      );
      expect(contractLineUpdates[0]).toMatchObject({ location_id: null });
    });

    it('preserves an explicit non-null input.location_id over the default', async () => {
      const { createCustomContractLine } = await import('../src/actions/contractLinePresetActions');
      const lineId = await createCustomContractLine('contract-1', {
        ...baseInput,
        location_id: 'loc-explicit',
      });

      expect(lineId).toBe('line-1');
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: 'loc-explicit' }),
      );
      expect(contractLineUpdates[0]).toMatchObject({ location_id: 'loc-explicit' });
      expect(currentTrx.mock.calls.flat()).not.toContain('client_locations');
    });
  });

  describe('createContractLine', () => {
    const baseLine = {
      contract_line_name: 'Direct Line',
      contract_line_type: 'Fixed' as const,
      billing_frequency: 'monthly',
      cadence_owner: 'client' as const,
      tenant: 'tenant-1',
    };

    it('defaults location_id when contract_id is set and is_template is falsy', async () => {
      const { createContractLine } = await import('../src/actions/contractLineAction');
      const created = await createContractLine({
        ...baseLine,
        contract_id: 'contract-1',
      });

      expect(created).toMatchObject({ location_id: 'loc-default' });
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: 'loc-default' }),
      );
    });

    it('saves location_id = null when client has no active locations', async () => {
      mockLocationRow = undefined;
      const { createContractLine } = await import('../src/actions/contractLineAction');
      const created = await createContractLine({
        ...baseLine,
        contract_id: 'contract-1',
      });

      expect(created).toMatchObject({ location_id: null });
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: null }),
      );
    });

    it('preserves an explicit non-null location_id without overriding', async () => {
      const { createContractLine } = await import('../src/actions/contractLineAction');
      const created = await createContractLine({
        ...baseLine,
        contract_id: 'contract-1',
        location_id: 'loc-explicit',
      });

      expect(created).toMatchObject({ location_id: 'loc-explicit' });
      expect(contractLineCreate).toHaveBeenCalledWith(
        currentTrx,
        expect.objectContaining({ location_id: 'loc-explicit' }),
      );
      expect(currentTrx.mock.calls.flat()).not.toContain('client_locations');
    });

    it('leaves location_id untouched when contract_id is absent or is_template is true', async () => {
      const { createContractLine } = await import('../src/actions/contractLineAction');

      await createContractLine(baseLine);
      expect(contractLineCreate).toHaveBeenLastCalledWith(
        currentTrx,
        expect.not.objectContaining({ location_id: 'loc-default' }),
      );
      expect(currentTrx.mock.calls.flat()).not.toContain('client_locations');

      currentTrx.mockClear();
      await createContractLine({
        ...baseLine,
        contract_id: 'contract-1',
        is_template: true,
      } as any);
      expect(contractLineCreate).toHaveBeenLastCalledWith(
        currentTrx,
        expect.not.objectContaining({ location_id: 'loc-default' }),
      );
      expect(currentTrx.mock.calls.flat()).not.toContain('client_locations');
    });
  });
});
