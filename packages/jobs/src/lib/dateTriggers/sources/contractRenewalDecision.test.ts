import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock('@alga-psa/db', () => ({ tenantDb: () => ({ table: () => {
  const q: any = { join: () => q, leftJoin: () => q, select: () => q,
    where: () => q, whereNotNull: () => q, whereBetween: () => q,
    orderBy: async () => state.rows };
  return q;
} }) }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildContractRenewalUpcomingPayload: vi.fn() }));
import { contractRenewalDecisionSource } from './contractRenewalDecision';

// Null modes are possible in legacy reads even though the current schema requires a value.
describe('renewal decision effective mode', () => {
  it.each(['none', null])('includes tenant-default auto when the raw mode is %s', async (renewal_mode) => {
    state.rows = [{ client_contract_id: 'assignment', client_id: 'client', contract_id: 'contract',
      decision_due_date: '2027-01-01', renewal_mode, use_tenant_renewal_defaults: true,
      tenant_default_renewal_mode: 'auto' }];
    const rows = await contractRenewalDecisionSource.findOccurrences({ raw: vi.fn() } as any, 'tenant', '2027-01-01', '2027-01-01');
    expect(rows).toHaveLength(1);
    expect(rows[0].payload.renewalMode).toBe('auto');
  });

  it('excludes explicit none and inherited none while preserving manual occurrences', async () => {
    state.rows = [
      { renewal_mode: 'none', use_tenant_renewal_defaults: false, tenant_default_renewal_mode: 'auto' },
      { renewal_mode: 'auto', use_tenant_renewal_defaults: true, tenant_default_renewal_mode: 'none' },
      { renewal_mode: 'manual', use_tenant_renewal_defaults: false, tenant_default_renewal_mode: 'none' },
    ].map((settings, i) => ({ ...settings, client_contract_id: `assignment-${i}`, decision_due_date: '2027-01-01' }));
    const rows = await contractRenewalDecisionSource.findOccurrences({ raw: vi.fn() } as any, 'tenant', '2027-01-01', '2027-01-01');
    expect(rows).toHaveLength(1);
    expect(rows[0].payload.renewalMode).toBe('manual');
  });
});
