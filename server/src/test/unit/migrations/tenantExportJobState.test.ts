import { describe, expect, it } from 'vitest';
import {
  TENANT_EXPORT_TRANSITIONS,
  canTransitionTenantExport,
  tenantExportStatesInto,
  type TenantExportState,
} from '@/lib/migrations/tenantExportJob';

const STATES = Object.keys(TENANT_EXPORT_TRANSITIONS) as TenantExportState[];

describe('tenant export state machine', () => {
  it('admits only the lifecycle moves an export can make', () => {
    expect(canTransitionTenantExport('queued', 'running')).toBe(true);
    expect(canTransitionTenantExport('running', 'completed')).toBe(true);
    expect(canTransitionTenantExport('running', 'cancelled')).toBe(true);
    expect(canTransitionTenantExport('completed', 'expired')).toBe(true);
  });

  it('refuses illegal moves', () => {
    expect(canTransitionTenantExport('completed', 'running')).toBe(false);
    expect(canTransitionTenantExport('expired', 'completed')).toBe(false);
    expect(canTransitionTenantExport('failed', 'running')).toBe(false);
    expect(canTransitionTenantExport('cancelled', 'completed')).toBe(false);
  });

  it('leaves every terminal state terminal', () => {
    for (const state of ['failed', 'cancelled', 'expired'] as TenantExportState[]) {
      expect(TENANT_EXPORT_TRANSITIONS[state]).toEqual([]);
    }
  });

  // The repository derives its WHERE state IN (...) from this, so an illegal
  // move updates no row instead of rewriting a finished export.
  it('derives the source states of each move from the same map', () => {
    expect(tenantExportStatesInto('running')).toEqual(['queued']);
    expect(tenantExportStatesInto('completed')).toEqual(['running']);
    expect(tenantExportStatesInto('failed')).toEqual(['queued', 'running']);
    expect(tenantExportStatesInto('cancelled')).toEqual(['queued', 'running']);
    expect(tenantExportStatesInto('expired')).toEqual(['completed']);
    for (const state of STATES) {
      for (const target of tenantExportStatesInto(state)) {
        expect(canTransitionTenantExport(target, state)).toBe(true);
      }
    }
  });
});
