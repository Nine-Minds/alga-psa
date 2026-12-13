import { beforeEach, describe, expect, it, vi } from 'vitest';

/** No double collection: a non-direct owner never gets a direct auto-pay scheduler (F012). */
const mocks = vi.hoisted(() => ({
  owner: 'direct' as string,
  startInvoiceAutopay: vi.fn(async () => undefined),
  signalInvoiceAutopay: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', () => ({ getConnection: vi.fn(), tenantDb: vi.fn() }));
vi.mock('../../../lib/payments/PaymentService', () => ({ PaymentService: { create: vi.fn() } }));
vi.mock('../../../lib/payments/StripePaymentProvider', () => ({ createStripePaymentProvider: vi.fn() }));
vi.mock('../../../lib/temporal/invoiceAutopay', () => ({
  startInvoiceAutopay: mocks.startInvoiceAutopay,
  signalInvoiceAutopay: mocks.signalInvoiceAutopay,
  signalProfileAutopayChanged: vi.fn(),
}));
vi.mock('../../../lib/payments/stripeWebhookEvents', () => ({ reconcileStripeWebhookEvents: vi.fn() }));
vi.mock('@alga-psa/email', () => ({ getSystemEmailService: vi.fn() }));
vi.mock('@alga-psa/billing/services/invoiceBillingRecipientService', () => ({ resolveInvoiceBillingRecipient: vi.fn() }));
vi.mock('@alga-psa/billing/lib/payments/invoicePaymentUrls', () => ({ buildDurablePaymentUrl: vi.fn(), buildPortalInvoiceUrl: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', () => ({
  resolveInvoiceCollectionOwner: vi.fn(async () => ({ owner: mocks.owner })),
  ownerPermitsDirectAutopay: (o: string) => o === 'direct' || o === 'none',
}));

import { AutopayService } from '../../../lib/payments/AutopayService';

describe('AutopayService collection-owner guard', () => {
  beforeEach(() => {
    mocks.owner = 'direct';
    mocks.startInvoiceAutopay.mockClear();
    mocks.signalInvoiceAutopay.mockClear();
  });

  it('direct owner: kickoff and charge-now start/signal the Temporal workflow as before', async () => {
    await AutopayService.startInvoiceAutopay('t1', 'inv-1');
    expect(mocks.startInvoiceAutopay).toHaveBeenCalledWith('t1', 'inv-1');
    expect(await AutopayService.chargeInvoiceNow('t1', 'inv-1')).toBe(true);
    expect(mocks.signalInvoiceAutopay).toHaveBeenCalledWith('t1', 'inv-1', 'chargeNow');
  });

  it.each(['algapay', 'offline'])('%s owner: no workflow is started and charge-now is refused', async (owner) => {
    mocks.owner = owner;
    await AutopayService.startInvoiceAutopay('t1', 'inv-1');
    expect(await AutopayService.chargeInvoiceNow('t1', 'inv-1')).toBe(false);
    expect(mocks.startInvoiceAutopay).not.toHaveBeenCalled();
    expect(mocks.signalInvoiceAutopay).not.toHaveBeenCalled();
  });
});
