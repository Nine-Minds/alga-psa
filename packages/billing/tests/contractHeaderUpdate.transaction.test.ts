vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
import type { IContract } from '@alga-psa/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  trx: { isTransaction: true },
  order: [] as string[],
  update: vi.fn(),
  complete: vi.fn(),
  reactivate: vi.fn(),
  getById: vi.fn(),
  publish: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({
  withTransaction: async (_knex: unknown, work: (trx: unknown) => Promise<unknown>) => {
    state.order.push('begin');
    try {
      const result = await work(state.trx);
      state.order.push('commit');
      return result;
    } catch (error) {
      state.order.push('rollback');
      throw error;
    }
  },
}));
vi.mock('../src/models/contract', () => ({
  default: {
    update: state.update,
    hasInvoices: vi.fn(async () => false),
    checkAndReactivateExpiredContract: state.reactivate,
    getById: state.getById,
  },
}));
vi.mock('../src/services/renewalActivationService', () => ({ completeRenewalActivation: state.complete }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: state.publish }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildContractRecordUpdatedPayload: (payload: unknown) => payload }));

import {
  applyContractHeaderUpdate,
  publishContractHeaderUpdated,
  updateContractHeaderWithEvents,
} from '../src/lib/contractUpdate';

const draft = { contract_id: 'successor', status: 'draft', renewal_of_contract_id: 'source' } as IContract;
const active = { ...draft, status: 'active', updated_at: '2026-11-25T10:00:00.000Z' } as IContract;

beforeEach(() => {
  vi.resetAllMocks();
  state.order = [];
  state.update.mockImplementation(async () => { state.order.push('update'); return active; });
  state.complete.mockImplementation(async () => { state.order.push('complete'); });
  state.publish.mockImplementation(async () => { state.order.push('publish'); });
});

describe('shared contract header transaction after quick-add integration', () => {
  it('completes a renewal in the header transaction and announces it only after commit', async () => {
    const result = await updateContractHeaderWithEvents({} as any, 'tenant', draft, { status: 'active' }, 'operator');
    expect(result).toEqual(active);
    expect(state.update).toHaveBeenCalledWith(state.trx, 'tenant', 'successor', { status: 'active' });
    expect(state.complete).toHaveBeenCalledWith(state.trx, 'tenant', {
      activatedContractId: 'successor', actorUserId: 'operator',
    });
    expect(state.order).toEqual(['begin', 'update', 'complete', 'commit', 'publish']);
    expect(state.publish).toHaveBeenCalledWith(expect.objectContaining({
      ctx: expect.objectContaining({ actor: { actorType: 'USER', actorUserId: 'operator' } }),
    }));
  });

  it('propagates an activation refusal to roll back the header and publishes nothing', async () => {
    const refusal = new Error('Source service is already invoiced');
    state.complete.mockRejectedValueOnce(refusal);
    await expect(updateContractHeaderWithEvents({} as any, 'tenant', draft, { status: 'active' }, 'operator'))
      .rejects.toBe(refusal);
    expect(state.order).toEqual(['begin', 'update', 'rollback']);
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('returns the applied result quick-add needs without publishing inside its caller-owned transaction', async () => {
    const applied = await applyContractHeaderUpdate(state.trx as any, 'tenant', draft, {
      status: 'active', tenant: 'untrusted-tenant', owner_client_id: 'untrusted-client',
    }, 'operator');
    expect(applied).toEqual({
      updated: active, before: draft, patch: { status: 'active' }, occurredAt: active.updated_at,
    });
    expect(state.publish).not.toHaveBeenCalled();
    // Quick-add publishes this same result only after its assignment and line writes commit.
    await publishContractHeaderUpdated('tenant', applied, 'operator');
    expect(state.publish).toHaveBeenCalledTimes(1);
  });

  it('reactivates expired headers within the transaction and publishes the committed state', async () => {
    const expired = { ...active, status: 'expired' } as IContract;
    state.update.mockResolvedValue(expired);
    state.reactivate.mockImplementation(async () => { state.order.push('reactivate'); });
    state.getById.mockResolvedValue(active);
    const result = await updateContractHeaderWithEvents({} as any, 'tenant', expired, { contract_name: 'Extended' }, 'operator');
    expect(result).toEqual(active);
    expect(state.reactivate).toHaveBeenCalledWith(state.trx, 'tenant', 'successor');
    expect(state.complete).not.toHaveBeenCalled();
    expect(state.order).toEqual(['begin', 'reactivate', 'commit', 'publish']);
    expect(state.publish).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ status: 'active', after: active }),
    }));
  });
});
