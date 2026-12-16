import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveInvoiceBillingTerms: vi.fn(),
  repointHeaderFollowingCharges: vi.fn(),
}));

vi.mock('../invoiceDueDate', () => ({
  resolveInvoiceBillingTerms: mocks.resolveInvoiceBillingTerms,
}));

vi.mock('../repointHeaderFollowingCharges', () => ({
  repointHeaderFollowingCharges: mocks.repointHeaderFollowingCharges,
}));

import { applyDraftBillingProfileChange } from '../applyDraftBillingProfileChange';

describe('applyDraftBillingProfileChange', () => {
  const trx = {} as any;
  const baseParams = {
    tenant: 'tenant-1',
    invoiceId: 'invoice-1',
    clientId: 'client-1',
    invoiceDate: '2026-04-20',
    previousBillingProfileId: 'profile-a',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveInvoiceBillingTerms.mockResolvedValue({
      billingProfileId: 'profile-b',
      dueDate: '2026-05-05',
      paymentMethod: 'credit_card',
    });
    mocks.repointHeaderFollowingCharges.mockResolvedValue(2);
  });

  it('re-resolves terms and re-points header-following charges with explicit source on profile move', async () => {
    const result = await applyDraftBillingProfileChange(trx, {
      ...baseParams,
      requestedBillingProfileId: 'profile-b',
    });

    expect(mocks.resolveInvoiceBillingTerms).toHaveBeenCalledWith(
      trx,
      'tenant-1',
      'client-1',
      '2026-04-20',
      'profile-b',
    );
    expect(mocks.repointHeaderFollowingCharges).toHaveBeenCalledWith(trx, {
      tenant: 'tenant-1',
      invoiceId: 'invoice-1',
      fromProfileId: 'profile-a',
      toProfileId: 'profile-b',
      source: 'explicit',
    });
    expect(result).toEqual({
      changed: true,
      billingProfileId: 'profile-b',
      dueDate: '2026-05-05',
      paymentMethod: 'credit_card',
      repointedChargesCount: 2,
    });
  });

  it('resolves clearing to null back to the client default profile with client_default source', async () => {
    mocks.resolveInvoiceBillingTerms.mockResolvedValue({
      billingProfileId: 'profile-default',
      dueDate: '2026-05-20',
      paymentMethod: 'check',
    });

    const result = await applyDraftBillingProfileChange(trx, {
      ...baseParams,
      requestedBillingProfileId: null,
    });

    expect(mocks.resolveInvoiceBillingTerms).toHaveBeenCalledWith(
      trx,
      'tenant-1',
      'client-1',
      '2026-04-20',
      null,
    );
    expect(mocks.repointHeaderFollowingCharges).toHaveBeenCalledWith(trx, {
      tenant: 'tenant-1',
      invoiceId: 'invoice-1',
      fromProfileId: 'profile-a',
      toProfileId: 'profile-default',
      source: 'client_default',
    });
    expect(result).toEqual({
      changed: true,
      billingProfileId: 'profile-default',
      dueDate: '2026-05-20',
      paymentMethod: 'check',
      repointedChargesCount: 2,
    });
  });

  it('is a no-op when requestedBillingProfileId is undefined or matches the previous profile', async () => {
    const omitted = await applyDraftBillingProfileChange(trx, {
      ...baseParams,
      requestedBillingProfileId: undefined,
    });
    const unchanged = await applyDraftBillingProfileChange(trx, {
      ...baseParams,
      requestedBillingProfileId: 'profile-a',
    });
    const bothNull = await applyDraftBillingProfileChange(trx, {
      ...baseParams,
      previousBillingProfileId: null,
      requestedBillingProfileId: null,
    });

    expect(omitted).toEqual({ changed: false, billingProfileId: 'profile-a', repointedChargesCount: 0 });
    expect(unchanged).toEqual({ changed: false, billingProfileId: 'profile-a', repointedChargesCount: 0 });
    expect(bothNull).toEqual({ changed: false, billingProfileId: null, repointedChargesCount: 0 });
    expect(mocks.resolveInvoiceBillingTerms).not.toHaveBeenCalled();
    expect(mocks.repointHeaderFollowingCharges).not.toHaveBeenCalled();
  });

  it('omits dueDate and paymentMethod from result when caller explicitly provided them', async () => {
    const result = await applyDraftBillingProfileChange(trx, {
      ...baseParams,
      requestedBillingProfileId: 'profile-b',
      explicitDueDateProvided: true,
      explicitPaymentMethodProvided: true,
    });

    expect(result).toEqual({
      changed: true,
      billingProfileId: 'profile-b',
      dueDate: undefined,
      paymentMethod: undefined,
      repointedChargesCount: 2,
    });
  });

  it('skips repointing charges when repointCharges is false', async () => {
    const result = await applyDraftBillingProfileChange(trx, {
      ...baseParams,
      requestedBillingProfileId: 'profile-b',
      repointCharges: false,
    });

    expect(mocks.resolveInvoiceBillingTerms).toHaveBeenCalledTimes(1);
    expect(mocks.repointHeaderFollowingCharges).not.toHaveBeenCalled();
    expect(result).toEqual({
      changed: true,
      billingProfileId: 'profile-b',
      dueDate: '2026-05-05',
      paymentMethod: 'credit_card',
      repointedChargesCount: 0,
    });
  });
});
