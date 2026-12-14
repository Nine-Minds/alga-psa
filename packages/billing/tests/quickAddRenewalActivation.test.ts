vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  trx: { isTransaction: true },
  order: [] as string[],
  current: {} as Record<string, unknown>,
  complete: vi.fn(),
  assignment: vi.fn(),
  publish: vi.fn(),
}));

vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...await importOriginal<any>(),
  withAuth: (fn: any) => (...args: any[]) => fn(
    { user_id: 'operator', user_type: 'internal', tenant: 'tenant' }, { tenant: 'tenant' }, ...args,
  ),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: vi.fn(async () => ({ permits: async () => true })),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<any>(),
  createTenantKnex: async () => ({ knex: {}, tenant: 'tenant' }),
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
vi.mock('@alga-psa/shared/billingClients', async (importOriginal) => ({
  ...await importOriginal<any>(), createClientContractAssignment: state.assignment,
}));
vi.mock('../src/models/contract', () => ({ default: {
  getById: vi.fn(async () => state.current),
  update: vi.fn(async (_trx, _tenant, _id, patch) => {
    state.order.push('header');
    return { ...state.current, ...patch, updated_at: '2026-11-25T10:00:00.000Z' };
  }),
} }));
vi.mock('../src/services/renewalActivationService', () => ({ completeRenewalActivation: state.complete }));
vi.mock('../src/services/contractLinePresetCopyService', () => ({
  copyPresetLinesInTransaction: vi.fn(async () => []),
  captureCopiedLineAnalytics: vi.fn(),
  ContractLinePresetCopyFailure: class extends Error {},
}));
vi.mock('../src/actions/recurringServicePeriodSync', () => ({ syncRecurringServicePeriodsForContract: vi.fn() }));
vi.mock('../src/services/prepaidBlockIssuanceSync', () => ({ syncPrepaidBlockIssuancesForContract: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: state.publish }));

import { RenewalAssignmentActivationRequiredError } from '@alga-psa/shared/billingClients/clientContracts';
import { RenewalActivationError } from '../src/services/renewalActivationRefusal';
import { saveQuickAddContract } from '../src/actions/contractWizardActions';

const submission = {
  contract_id: 'successor', client_id: 'client', contract_name: 'Renewed support',
  billing_frequency: 'monthly', start_date: '2027-01-01', save_as_active: true,
} as any;

beforeEach(() => {
  vi.clearAllMocks();
  state.order = [];
  state.current = { contract_id: 'successor', status: 'draft', currency_code: 'USD', owner_client_id: 'client', renewal_of_contract_id: 'source' };
  state.complete.mockImplementation(async () => { state.order.push('completion'); });
  state.assignment.mockImplementation(async () => {
    state.order.push('assignment');
    throw new RenewalAssignmentActivationRequiredError();
  });
  state.publish.mockImplementation(async () => { state.order.push('publish'); });
});

describe('quick-add and renewal activation integration', () => {
  it('rolls back a renewal header when a new active assignment is refused and returns the translated handoff instruction', async () => {
    const result = await saveQuickAddContract(submission);
    expect(result).toMatchObject({ messageKey: 'msp/contracts:errors.renewals.activation.assignmentActivationRequired' });
    expect(state.complete).toHaveBeenCalledWith(state.trx, 'tenant', { activatedContractId: 'successor', actorUserId: 'operator' });
    expect(state.order).toEqual(['begin', 'header', 'completion', 'assignment', 'rollback']);
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('returns a translated source-invoice refusal without creating an assignment or publishing', async () => {
    state.complete.mockRejectedValueOnce(new RenewalActivationError(
      'source_invoiced_past_boundary', 'Adjust the draft start date.',
      'msp/contracts:errors.renewals.activation.sourceInvoicedPastBoundary',
      { successorStart: '2027-01-01', invoice: 'INV-1' },
    ));
    const result = await saveQuickAddContract(submission);
    expect(result).toMatchObject({ messageKey: 'msp/contracts:errors.renewals.activation.sourceInvoicedPastBoundary' });
    expect(state.order).toEqual(['begin', 'header', 'rollback']);
    expect(state.assignment).not.toHaveBeenCalled();
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('still commits an ordinary quick-add edit before publishing its header event', async () => {
    state.current.renewal_of_contract_id = null;
    state.assignment.mockImplementationOnce(async () => {
      state.order.push('assignment');
      return { client_contract_id: 'assignment', is_active: true };
    });
    const result = await saveQuickAddContract(submission);
    expect(result).toMatchObject({ contract_id: 'successor' });
    expect(state.order).toEqual(['begin', 'header', 'completion', 'assignment', 'commit', 'publish']);
  });
});
