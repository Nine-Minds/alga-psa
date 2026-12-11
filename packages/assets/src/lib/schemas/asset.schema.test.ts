import { describe, expect, it } from 'vitest';
import {
  assetSchema,
  createAssetSchema,
  createMaintenanceScheduleSchema,
  updateMaintenanceScheduleSchema,
} from './asset.schema';

const request = {
  asset_id: '11111111-1111-4111-8111-111111111111',
  schedule_name: 'Quarterly deep clean',
  maintenance_type: 'preventive',
  frequency: 'quarterly',
  frequency_interval: 1,
  schedule_config: {},
  next_maintenance: '2026-11-01'
};

// The CHECK constraint on asset_maintenance_schedules was widened to include
// 'corrective' (migration 20260728100000) and both the REST schema and the
// dialog offer it; this schema is the action-layer gate in front of them.
const TYPES = ['preventive', 'corrective', 'inspection', 'calibration', 'replacement'] as const;

describe('maintenance schedule schemas', () => {
  it('accepts every maintenance type the database allows', () => {
    for (const maintenance_type of TYPES) {
      expect(createMaintenanceScheduleSchema.parse({ ...request, maintenance_type }).maintenance_type)
        .toBe(maintenance_type);
      expect(updateMaintenanceScheduleSchema.parse({ maintenance_type }).maintenance_type)
        .toBe(maintenance_type);
    }
  });

  it('still rejects a type the database would refuse', () => {
    expect(createMaintenanceScheduleSchema.safeParse({ ...request, maintenance_type: 'emergency' }).success)
      .toBe(false);
  });
});

describe('createAssetSchema and assetSchema MSP ownership rules (F087)', () => {
  const baseCreate = {
    asset_type: 'workstation',
    name: 'MSP Loaner Laptop',
    status: 'active',
  };

  it('allows omitting client_id when ownership is msp', () => {
    const result = createAssetSchema.safeParse({ ...baseCreate, ownership: 'msp' });
    expect(result.success).toBe(true);
  });

  it('requires client_id when ownership is client or omitted', () => {
    const clientOwned = createAssetSchema.safeParse({ ...baseCreate, ownership: 'client' });
    expect(clientOwned.success).toBe(false);

    const omittedOwnership = createAssetSchema.safeParse(baseCreate);
    expect(omittedOwnership.success).toBe(false);
  });

  it('preserves ownership in assetSchema output validation', () => {
    const parsed = assetSchema.parse({
      asset_id: '11111111-1111-4111-8111-111111111111',
      asset_type: 'workstation',
      client_id: '22222222-2222-4222-8222-222222222222',
      asset_tag: 'AST-001',
      name: 'Loaner 1',
      status: 'active',
      ownership: 'msp',
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-11-01T00:00:00.000Z',
      tenant: '33333333-3333-4333-8333-333333333333',
    });
    expect(parsed.ownership).toBe('msp');
  });
});
