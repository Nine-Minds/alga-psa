import { describe, expect, it } from 'vitest';
import type { AlgapayConnectionStateJson } from '@alga-psa/db';
import {
  buildConsentedInvoiceSummary,
  deriveAlgaPayCustomerRef,
  deriveAlgaPayInvoiceExternalRef,
  evaluateAlgaPayInvoicePublishPolicy,
  formatIsoCalendarDate,
  isValidAlgaPayHostedUrl,
  normalizeIanaTimeZone,
  resolveAlgaPayPreferences,
} from '../../src/services/algapay/publishPolicy';

const READY_CAPABILITIES: AlgapayConnectionStateJson = {
  enabled: {
    ach_debit: true,
    card: true,
    autopay: false,
    delegated_delivery: false,
    pdf_transfer: false,
    refunds: true,
  },
  merchant: {
    merchant_id: 'mch_1',
    display_name: 'Test MSP',
    country: 'US',
    supported_currencies: ['USD', 'CAD', 'EUR'],
  },
};

const BASE_INVOICE = {
  invoice_id: '11111111-1111-4111-8111-111111111111',
  invoice_number: 'INV-2026-0042',
  status: 'sent',
  finalized_at: '2026-12-14T00:00:00Z',
  invoice_type: 'standard',
  total_amount: 15000,
  credit_applied: 0,
  total_paid: 0,
  currency_code: 'USD',
  payment_method: null as string | null,
};

describe('resolveAlgaPayPreferences — 4-level precedence (MSP -> client -> billing profile -> invoice)', () => {
  it('uses safe minimum-data defaults when all levels are null/omitted', () => {
    const resolved = resolveAlgaPayPreferences({});
    expect(resolved).toEqual({
      enabled: true,
      allowedMethods: ['ach_debit', 'card'],
      shareContact: false,
      shareDescription: false,
      sharePdf: false,
      deliveryMode: 'automatic',
      effectivePaymentMethod: null,
      isOfflineMethod: false,
    });
  });

  it('applies strict MSP -> client -> billing profile -> invoice override precedence while null inherits', () => {
    const resolved = resolveAlgaPayPreferences({
      msp: {
        enabled: false,
        allowed_methods: ['card'],
        share_contact: true,
        share_description: true,
        share_pdf: true,
      },
      client: {
        enabled: true,
        allowed_methods: ['ach_debit', 'card'],
        share_contact: null, // inherits true from MSP
        share_description: false,
      },
      billingProfile: {
        allowed_methods: ['ach_debit'],
        share_pdf: false,
      },
      invoice: {
        share_contact: false, // overrides MSP via invoice
        share_description: true, // overrides client via invoice
      },
    });

    expect(resolved.enabled).toBe(true);
    expect(resolved.allowedMethods).toEqual(['ach_debit']);
    expect(resolved.shareContact).toBe(false);
    expect(resolved.shareDescription).toBe(true);
    expect(resolved.sharePdf).toBe(false);
  });

  it('keeps online ach_debit distinct from offline bank_transfer and honors offline overrides', () => {
    // Client prefers offline bank_transfer -> excluded when un-overridden.
    expect(
      resolveAlgaPayPreferences({
        clientPaymentMethod: 'bank_transfer',
      }).isOfflineMethod,
    ).toBe(true);

    // Billing profile overrides client bank_transfer with online ach_debit -> online allowed.
    const profileOnline = resolveAlgaPayPreferences({
      clientPaymentMethod: 'bank_transfer',
      billingProfilePaymentMethod: 'ach_debit',
    });
    expect(profileOnline.isOfflineMethod).toBe(false);
    expect(profileOnline.effectivePaymentMethod).toBe('ach_debit');

    // Billing profile overrides client bank_transfer via algapay_preferences online ach_debit -> online allowed.
    const profileAlgaPayAch = resolveAlgaPayPreferences({
      clientPaymentMethod: 'bank_transfer',
      billingProfile: { enabled: true, allowed_methods: ['ach_debit'] },
    });
    expect(profileAlgaPayAch.isOfflineMethod).toBe(false);
    expect(profileAlgaPayAch.allowedMethods).toEqual(['ach_debit']);

    // Same-level bank_transfer still blocks even if same level sets enabled: true.
    expect(
      resolveAlgaPayPreferences({
        clientPaymentMethod: 'bank_transfer',
        client: { enabled: true, allowed_methods: ['ach_debit'] },
      }).isOfflineMethod,
    ).toBe(true);

    // Invoice snapshot of check or bank_transfer always wins as offline, even with invoice enabled: true.
    expect(
      resolveAlgaPayPreferences({
        clientPaymentMethod: 'credit_card',
        billingProfilePaymentMethod: 'ach_debit',
        invoicePaymentMethod: 'check',
        invoice: { enabled: true, allowed_methods: ['ach_debit'] },
      }).isOfflineMethod,
    ).toBe(true);
    expect(
      resolveAlgaPayPreferences({
        clientPaymentMethod: 'credit_card',
        invoicePaymentMethod: 'bank_transfer',
      }).isOfflineMethod,
    ).toBe(true);
  });
});

describe('evaluateAlgaPayInvoicePublishPolicy', () => {
  it('excludes draft, unfinalized, void, cancelled, paid, credit_note, zero/negative balance, offline, and direct-pinned invoices', () => {
    const cases: Array<[string, Parameters<typeof evaluateAlgaPayInvoicePublishPolicy>[0], string]> = [
      ['unfinalized', { invoice: { ...BASE_INVOICE, finalized_at: null }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'not_finalized'],
      ['draft', { invoice: { ...BASE_INVOICE, status: 'draft' }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'ineligible_status'],
      ['cancelled', { invoice: { ...BASE_INVOICE, status: 'cancelled' }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'ineligible_status'],
      ['void', { invoice: { ...BASE_INVOICE, status: 'void' }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'ineligible_status'],
      ['paid', { invoice: { ...BASE_INVOICE, status: 'paid' }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'ineligible_status'],
      ['credit_note', { invoice: { ...BASE_INVOICE, invoice_type: 'credit_note' }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'credit_note'],
      ['zero total', { invoice: { ...BASE_INVOICE, total_amount: 0 }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'non_positive_balance'],
      ['fully credited', { invoice: { ...BASE_INVOICE, credit_applied: 15000 }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'non_positive_balance'],
      ['fully paid', { invoice: { ...BASE_INVOICE, total_paid: 15000 }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'non_positive_balance'],
      ['offline check', { invoice: { ...BASE_INVOICE, payment_method: 'check' }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'offline_payment_method'],
      ['offline bank_transfer', { invoice: { ...BASE_INVOICE, payment_method: 'bank_transfer' }, preferences: {}, connectionCapabilities: READY_CAPABILITIES }, 'offline_payment_method'],
      ['direct session pinned', { invoice: BASE_INVOICE, preferences: {}, directPinned: { hasOutstandingDirect: true, hasDirectMandate: false }, connectionCapabilities: READY_CAPABILITIES }, 'pinned_direct'],
      ['direct autopay mandate pinned', { invoice: BASE_INVOICE, preferences: {}, directPinned: { hasOutstandingDirect: false, hasDirectMandate: true }, connectionCapabilities: READY_CAPABILITIES }, 'pinned_direct'],
      ['disabled by preference', { invoice: BASE_INVOICE, preferences: { invoice: { enabled: false } }, connectionCapabilities: READY_CAPABILITIES }, 'disabled_by_preference'],
      ['empty allowed_methods', { invoice: BASE_INVOICE, preferences: { billingProfile: { allowed_methods: [] } }, connectionCapabilities: READY_CAPABILITIES }, 'no_allowed_methods'],
    ];

    for (const [_label, input, expectedReason] of cases) {
      const result = evaluateAlgaPayInvoicePublishPolicy(input);
      expect(result).toMatchObject({ eligible: false, reason: expectedReason });
    }
  });

  it('evaluates non-USD currencies generically against merchant supported_currencies', () => {
    const eurResult = evaluateAlgaPayInvoicePublishPolicy({
      invoice: { ...BASE_INVOICE, currency_code: 'eur', total_amount: 25000, credit_applied: 5000 },
      preferences: {},
      connectionCapabilities: READY_CAPABILITIES,
    });
    expect(eurResult).toMatchObject({
      eligible: true,
      amountMinor: 20000,
      currency: 'EUR',
      allowedMethods: ['ach_debit', 'card'],
    });

    const gbpResult = evaluateAlgaPayInvoicePublishPolicy({
      invoice: { ...BASE_INVOICE, currency_code: 'GBP' },
      preferences: {},
      connectionCapabilities: READY_CAPABILITIES,
    });
    expect(gbpResult).toMatchObject({ eligible: false, reason: 'unsupported_currency' });
  });

  it('intersects preferred online methods with enabled capabilities and gates share_pdf on pdf_transfer capability', () => {
    const capsAchOnly: AlgapayConnectionStateJson = {
      ...READY_CAPABILITIES,
      enabled: { ...READY_CAPABILITIES.enabled!, ach_debit: true, card: false, pdf_transfer: false },
    };

    const achOnly = evaluateAlgaPayInvoicePublishPolicy({
      invoice: BASE_INVOICE,
      preferences: {
        invoice: {
          share_contact: true,
          share_description: false,
          share_pdf: true,
        },
      },
      connectionCapabilities: capsAchOnly,
    });
    expect(achOnly).toMatchObject({
      eligible: true,
      allowedMethods: ['ach_debit'],
      sharingConsent: {
        shareContact: true,
        shareDescription: false,
        sharePdf: false,
        pdfRequestedButUnsupported: true,
      },
    });

    // Requesting card only when connection has card: false -> no_capable_methods
    const cardOnlyBlocked = evaluateAlgaPayInvoicePublishPolicy({
      invoice: BASE_INVOICE,
      preferences: { client: { allowed_methods: ['card'] } },
      connectionCapabilities: capsAchOnly,
    });
    expect(cardOnlyBlocked).toMatchObject({ eligible: false, reason: 'no_capable_methods' });

    // Enabling pdf_transfer capability unlocks consented share_pdf
    const pdfEnabled = evaluateAlgaPayInvoicePublishPolicy({
      invoice: BASE_INVOICE,
      preferences: { invoice: { share_pdf: true } },
      connectionCapabilities: {
        ...READY_CAPABILITIES,
        enabled: { ...READY_CAPABILITIES.enabled!, pdf_transfer: true },
      },
    });
    expect(pdfEnabled).toMatchObject({
      eligible: true,
      sharingConsent: {
        shareContact: false,
        shareDescription: false,
        sharePdf: true,
        pdfRequestedButUnsupported: false,
      },
    });
  });
});

describe('hosted URL validation, summary builder, and opaque references', () => {
  it('validates hosted_url against HostedUrlSchema and safe redirect rules', () => {
    expect(isValidAlgaPayHostedUrl('https://sandbox.pay.algapay.com/r/prtok_123')).toBe(true);
    expect(isValidAlgaPayHostedUrl('https://user:pass@pay.algapay.com/r/tok')).toBe(false);
    expect(isValidAlgaPayHostedUrl('https://pay.algapay.com/r/tok?email=a@b.com')).toBe(false);
    expect(isValidAlgaPayHostedUrl('https://pay.algapay.com/r/tok?api_key=secret')).toBe(false);
    expect(isValidAlgaPayHostedUrl('javascript:alert(1)')).toBe(false);
    expect(isValidAlgaPayHostedUrl('')).toBe(false);
  });

  it('builds deterministic opaque references that never expose raw tenant/invoice/profile IDs', () => {
    const config = { installationId: 'install-secret-key', environment: 'sandbox' as const };
    const tenant = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const invoiceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const clientId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const profileId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

    const invRef = deriveAlgaPayInvoiceExternalRef(config, tenant, invoiceId);
    const invRefAgain = deriveAlgaPayInvoiceExternalRef(config, tenant, invoiceId);
    const cusProfileRef = deriveAlgaPayCustomerRef(config, tenant, { clientId, billingProfileId: profileId });
    const cusClientRef = deriveAlgaPayCustomerRef(config, tenant, { clientId, billingProfileId: null });

    expect(invRef).toBe(invRefAgain);
    expect(invRef).toMatch(/^inv_[a-f0-9]{40}$/);
    expect(invRef).not.toContain(invoiceId);
    expect(invRef).not.toContain(tenant);
    expect(cusProfileRef).toMatch(/^cus_[a-f0-9]{40}$/);
    expect(cusProfileRef).not.toBe(cusClientRef);
    expect(cusProfileRef).not.toContain(profileId);
    expect(cusClientRef).not.toContain(clientId);
  });

  it('normalizes dates, timezones, and non-line-item invoice summaries', () => {
    expect(formatIsoCalendarDate('2027-01-15T12:00:00Z')).toBe('2027-01-15');
    expect(normalizeIanaTimeZone('America/New_York')).toBe('America/New_York');
    expect(normalizeIanaTimeZone('Not/A_Zone')).toBe('UTC');

    const summary = buildConsentedInvoiceSummary({
      invoice_number: 'INV-100',
      prepayment_description: 'Monthly managed services',
      po_number: 'PO-77',
    });
    expect(summary).toEqual({
      title: 'Invoice INV-100',
      description: 'Monthly managed services',
      memo: 'PO PO-77',
    });
  });
});
