import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  sources: [] as any[], successor: {} as any, invoice: false,
  commits: [] as Array<() => Promise<void>>, updates: [] as any[],
  sync: vi.fn(), reown: vi.fn(async () => ({ reowned: [] })), publish: vi.fn(), publishAssignment: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: (table: string) => {
    table = table.split(' as ')[0];
    let filter: any = {};
    const q: any = {
      where: (data: any) => { Object.assign(filter, data); return q; },
      orderBy: () => q, forUpdate: () => q, whereIn: () => q, whereNotNull: () => q,
      andWhere: () => q, andWhereRaw: () => q,
      join: () => q,
      select: async () => state.sources,
      pluck: async () => ['line'],
      first: async () => table === 'contracts' ? { status: 'active', renewal_of_contract_id: 'source' }
        : table === 'client_contracts' ? state.successor
        : table === 'recurring_service_periods' ? (state.invoice ? { invoice_id: 'invoice' } : undefined)
        : table === 'invoices' ? { invoice_id: 'invoice', invoice_number: 'INV-1' } : undefined,
      update: async (data: any) => {
        state.updates.push({ table, filter, data });
        const row = state.sources.find(r => r.client_contract_id === filter.client_contract_id);
        if (table === 'client_contracts' && row) Object.assign(row, data);
      },
    };
    return q;
  }, tenantJoin: (query: any, table: string) => query.join(table) }),
  registerAfterCommit: (_trx: unknown, callback: () => Promise<void>) => state.commits.push(callback),
}));
vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
vi.mock('../src/services/prepaidBlockRenewalService', () => ({ reownBlocksForRenewalActivation: state.reown }));
vi.mock('../src/services/renewalServicePeriodRemainder', () => ({ truncateRenewalServicePeriodRemainders: vi.fn() }));
vi.mock('../src/actions/recurringServicePeriodSync', () => ({ syncRecurringServicePeriodsForContract: state.sync }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: state.publish, publishNonCatalogWorkflowEvent: state.publishAssignment }));
import { completeRenewalActivation } from '../src/services/renewalActivationService';
const params = { activatedContractId: 'successor', actorUserId: 'operator' };
const trx = {} as any;
beforeEach(() => {
  vi.clearAllMocks();
  state.sources = [{ client_contract_id: 'linked', status: 'pending', start_date: '2026-01-01', end_date: '2027-12-31', created_draft_contract_id: 'successor' }];
  state.successor = { client_contract_id: 'successor-assignment', client_id: 'client', start_date: '2027-01-10' };
  state.invoice = false; state.commits = []; state.updates = [];
});
describe('renewal activation source identity and notification', () => {
  it('completes the linked assignment even if a later active row exists, and publishes only after commit', async () => {
    state.sources.push({ client_contract_id: 'later', status: 'pending', start_date: '2027-01-01', end_date: '2028-12-31' });
    const result = await completeRenewalActivation(trx, 'tenant', params);
    expect(result).toMatchObject({ completed: true, source_client_contract_id: 'linked', truncated_source_end_date: '2027-01-09' });
    expect(state.sources[1].end_date).toBe('2028-12-31');
    expect(state.reown).toHaveBeenCalledWith(trx, 'tenant', expect.objectContaining({ sourceClientContractId: 'linked' }));
    expect(state.sync).toHaveBeenCalledWith(trx, expect.objectContaining({ contractId: 'source' }));
    expect(state.publish).not.toHaveBeenCalled();
    expect(state.publishAssignment).not.toHaveBeenCalled();
    for (const commit of state.commits) await commit();
    expect(state.publish).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'CONTRACT_UPDATED' }));
    expect(state.publishAssignment).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'CLIENT_CONTRACT_UPDATED', payload: expect.objectContaining({
        clientContractId: 'linked', changes: { end_date: { previous: '2027-12-31', new: '2027-01-09' } },
      }),
    }));
    state.commits = [];
    expect(await completeRenewalActivation(trx, 'tenant', params)).toMatchObject({ reason: 'already_completed' });
    expect(state.commits).toHaveLength(0);
  });
  it('refuses ambiguous legacy assignments before re-owning blocks or changing dates', async () => {
    state.sources[0].created_draft_contract_id = null;
    state.sources.push({ ...state.sources[0], client_contract_id: 'other' });
    await expect(completeRenewalActivation(trx, 'tenant', params)).rejects.toMatchObject({ code: 'ambiguous_source_assignment' });
    expect(state.updates).toHaveLength(0);
    expect(state.reown).not.toHaveBeenCalled();
  });
  it('refuses any invoice past the handoff and queues no source notification', async () => {
    state.invoice = true;
    await expect(completeRenewalActivation(trx, 'tenant', params)).rejects.toMatchObject({ code: 'source_invoiced_past_boundary' });
    expect(state.updates).toHaveLength(0);
    expect(state.commits).toHaveLength(0);
  });
});

 it.each(['pending', 'completed'])('refuses a different successor for a %s source before any billing changes', async (status) => {
   state.sources[0].status = status;
   state.sources[0].created_draft_contract_id = 'other-successor';
   await expect(completeRenewalActivation(trx, 'tenant', params)).rejects.toMatchObject({
     code: 'conflicting_successor', translationKey: 'msp/contracts:errors.renewals.activation.conflictingSuccessor',
   });
   expect(state.reown).not.toHaveBeenCalled();
   expect(state.updates).toHaveLength(0);
 });
 it('records the successor identity for a legacy unlinked handoff and makes its retry idempotent', async () => {
   state.sources[0].created_draft_contract_id = null;
   expect(await completeRenewalActivation(trx, 'tenant', params)).toMatchObject({ completed: true });
   expect(state.sources[0].created_draft_contract_id).toBe('successor');
   expect(await completeRenewalActivation(trx, 'tenant', params)).toMatchObject({ reason: 'already_completed' });
 });
 it('refuses an already completed legacy source without a successor identity', async () => {
   state.sources[0].status = 'completed';
   state.sources[0].created_draft_contract_id = null;
   await expect(completeRenewalActivation(trx, 'tenant', params)).rejects.toMatchObject({ code: 'conflicting_successor' });
   expect(state.reown).not.toHaveBeenCalled();
 });
