import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dormantLineBoundaryFixture } from './helpers/dormantLineBoundaryFixture';

const mocks = vi.hoisted(() => ({
  preset: vi.fn(),
  createLine: vi.fn(),
  upsertFixedConfig: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({ tenantDb: (trx: unknown) => trx }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: async () => true }),
}));
vi.mock('../src/lib/billing/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
vi.mock('../src/models/contractLine', () => ({ default: { create: mocks.createLine } }));
vi.mock('../src/models/contractLinePreset', () => ({ default: { findById: mocks.preset } }));
vi.mock('../src/models/contractLinePresetFixedConfig', () => ({ default: {
  getByPresetId: async () => ({ base_rate: 90000 }),
} }));
vi.mock('../src/models/contractLinePresetService', () => ({ default: { getByPresetId: async () => [] } }));
vi.mock('../src/models/contractLineFixedConfig', () => ({ default: class {
  upsert = mocks.upsertFixedConfig;
} }));
vi.mock('@shared/billingClients/clientCadenceLineFrequency', () => ({
  getContractLineBillingCycle: async () => 'monthly',
}));
vi.mock('../src/lib/billing/contractLineWindow', () => ({
  validateContractLineWindow: async () => null,
  normalizeContractLineDate: () => null,
}));
vi.mock('../src/actions/bucketOverlayActions', () => ({ upsertBucketOverlayInTransaction: vi.fn() }));
vi.mock('../src/actions/recurringServicePeriodSync', () => ({ syncRecurringServicePeriodsForContractLine: vi.fn() }));
vi.mock('../src/services/prepaidBlockConfigService', () => ({ copyPresetPrepaidBlockToLine: vi.fn() }));
vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({ syncPrepaidBlockIssuancesForContractLine: vi.fn() }));
vi.mock('../src/services/contractLineServiceConfigurationService', () => ({ ContractLineServiceConfigurationService: vi.fn() }));
vi.mock('../src/lib/authHelpers', () => ({ getAnalyticsAsync: vi.fn() }));

import { copyPresetToContractLineInTransaction } from '../src/services/contractLinePresetCopyService';
import { resolveNextUnbilledSeatBoundary, validateProspectivePricingBoundary } from '../src/lib/billing/seatRevisions';

describe('semiannual preset copy to prospective pricing boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-06T12:00:00Z'));
    mocks.createLine.mockImplementation(async (_trx, data) => ({ ...data, contract_line_id: 'line-1' }));
  });
  afterEach(() => vi.useRealTimers());

  for (const cadenceOwner of ['contract', 'client'] as const) {
    it.each(['semiannually', 'semi_annually', 'semi-annually', 'semi-annual'])(
      `accepts the next half-year boundary after copying a ${cadenceOwner}-owned %s preset`,
      async (frequency) => {
        mocks.preset.mockResolvedValue({
          preset_id: 'preset-1', preset_name: 'Half-year support',
          contract_line_type: 'Fixed', billing_frequency: frequency,
          cadence_owner: cadenceOwner, billing_timing: 'advance',
        });
        const query = {
          where: vi.fn().mockReturnThis(), count: vi.fn().mockReturnThis(),
          first: vi.fn().mockResolvedValue({ count: 0 }), update: vi.fn().mockResolvedValue(1),
        };
        const copyTrx = {
          table: vi.fn((table) => {
            if (table === 'contracts' || table === 'client_contracts') {
              return {
                where: vi.fn().mockReturnThis(),
                orderBy: vi.fn().mockReturnThis(),
                first: async () => ({ owner_client_id: 'client-1' }),
                select: async () => [{ client_id: 'client-1' }],
              };
            }
            if (table === 'client_locations') {
              return {
                where: vi.fn().mockReturnThis(),
                orderBy: vi.fn().mockReturnThis(),
                select: vi.fn().mockReturnThis(),
                first: async () => undefined,
              };
            }
            return query;
          }),
          fn: { now: () => '2026-10-06' },
        } as unknown as Knex.Transaction;
        const lineId = await copyPresetToContractLineInTransaction(
          copyTrx, { user_id: 'operator', roles: [] } as unknown as IUserWithRoles, 'tenant-1', 'contract-1', 'preset-1',
          cadenceOwner === 'client' ? { divergent_frequency_resolution: 'contract-cadence' } : undefined,
          [],
        );
        const storedLine = mocks.createLine.mock.calls[0][1];
        expect(storedLine).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'semi-annually' });
        expect(mocks.upsertFixedConfig).toHaveBeenCalledWith(expect.objectContaining({ base_rate: 90000 }));

        // Model a copied assignment starting January 1 with no materialized
        // periods. Feed the actual persisted cadence into both edit functions.
        const fixture = dormantLineBoundaryFixture('monthly', {
          storedFrequency: storedLine.billing_frequency,
          cadenceOwner: storedLine.cadence_owner,
          assignmentStart: '2026-01-01',
        });
        const boundary = await resolveNextUnbilledSeatBoundary({
          trx: fixture.trx, tenant: 'tenant-1', contractLineId: lineId,
        });
        expect(boundary).toBe('2027-01-01');
        expect(await validateProspectivePricingBoundary(fixture.trx, 'tenant-1', lineId, boundary!)).toBeNull();
        expect(await validateProspectivePricingBoundary(fixture.trx, 'tenant-1', lineId, '2027-04-01')).toContain('canonical');
        expect(await validateProspectivePricingBoundary(fixture.trx, 'tenant-1', lineId, '2027-01-02')).toContain('canonical');
      },
    );
  }
});
