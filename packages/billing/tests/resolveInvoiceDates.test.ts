import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';
import { resolveInvoiceDates } from '../src/lib/billing/invoiceDueDate';

const SYDNEY_BOUNDARY = Temporal.Instant.from('2026-10-18T22:00:00Z');

interface FakeState {
  settings?: Record<string, unknown>;
  clientPaymentTerms?: string | null;
  profilePaymentTerms?: string | null;
  queriedTables: string[];
}

function makeTrx(state: FakeState) {
  return ((table: string) => {
    const qb: any = {
      where: () => qb,
      select: () => qb,
      first: async () => {
        state.queriedTables.push(table);
        if (table === 'tenant_settings') {
          return state.settings ? { settings: state.settings } : undefined;
        }
        if (table === 'clients') {
          return {
            client_id: 'client-1',
            client_name: 'Acme',
            payment_terms: state.clientPaymentTerms ?? 'net_30',
            preferred_payment_method: 'credit_card',
          };
        }
        if (table === 'client_billing_profiles') {
          return {
            billing_profile_id: 'profile-default',
            name: 'Default',
            is_default: true,
            payment_terms: state.profilePaymentTerms ?? null,
            preferred_payment_method: null,
          };
        }
        return undefined;
      },
    };
    return qb;
  }) as any;
}

describe('resolveInvoiceDates', () => {
  let state: FakeState;

  beforeEach(() => {
    state = { queriedTables: [] };
    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(SYDNEY_BOUNDARY);
  });

  afterEach(() => vi.restoreAllMocks());

  it('defaults invoiceDate to tenant-local today (Australia/Sydney) and computes dueDate from client payment terms', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_30';

    const resolved = await resolveInvoiceDates(makeTrx(state), 'tenant-1', { clientId: 'client-1' });

    expect(resolved.invoiceDate).toBe('2026-10-19');
    expect(resolved.dueDate).toBe('2026-11-18');
    expect(resolved.billingTerms).toMatchObject({
      billingProfileId: 'profile-default',
      dueDate: '2026-11-18',
      paymentMethod: 'credit_card',
      source: 'client',
      term: expect.objectContaining({ id: 'net_30' }),
    });
  });

  it('falls back to UTC date when the tenant has no saved timezone', async () => {
    state.clientPaymentTerms = 'net_15';

    const resolved = await resolveInvoiceDates(makeTrx(state), 'tenant-1', { clientId: 'client-1' });

    expect(resolved.invoiceDate).toBe('2026-10-18');
    expect(resolved.dueDate).toBe('2026-11-02');
  });

  it('respects explicit invoiceDate and normalizes timestamps to plain YYYY-MM-DD without reading tenant_settings', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_15';

    const resolved = await resolveInvoiceDates(makeTrx(state), 'tenant-1', {
      invoiceDate: '2026-10-25T23:45:00.000Z',
      clientId: 'client-1',
    });

    expect(resolved.invoiceDate).toBe('2026-10-25');
    expect(resolved.dueDate).toBe('2026-11-09');
    expect(state.queriedTables).not.toContain('tenant_settings');
  });

  it('respects explicit dueDate (plain or timestamp) while preserving resolved billingTerms', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_30';

    const resolved = await resolveInvoiceDates(makeTrx(state), 'tenant-1', {
      dueDate: '2026-12-05T12:00:00Z',
      clientId: 'client-1',
    });

    expect(resolved.invoiceDate).toBe('2026-10-19');
    expect(resolved.dueDate).toBe('2026-12-05');
    expect(resolved.billingTerms?.dueDate).toBe('2026-11-18');
  });

  it('reuses pre-resolved billingTerms without extra client/profile queries', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    const preResolvedTerms = {
      billingProfileId: 'profile-pre',
      dueDate: '2026-11-02',
      paymentMethod: 'check' as const,
      source: 'profile' as const,
      term: { id: 'net_14', name: 'Net 14', rule: { kind: 'days' as const, days: 14 }, active: true },
    };

    const resolved = await resolveInvoiceDates(makeTrx(state), 'tenant-1', {
      billingTerms: preResolvedTerms,
    });

    expect(resolved).toEqual({
      invoiceDate: '2026-10-19',
      dueDate: '2026-11-02',
      billingTerms: preResolvedTerms,
    });
    expect(state.queriedTables).toEqual(['tenant_settings']);
  });

  it('derives billingTerms from a pre-resolved billingIdentity without extra client/profile queries', async () => {
    state.settings = { timezone: 'Australia/Sydney' };

    const resolved = await resolveInvoiceDates(makeTrx(state), 'tenant-1', {
      billingIdentity: {
        billingProfileId: 'profile-id',
        billToName: 'Acme',
        billToLocationId: null,
        billingContactId: null,
        billingEmail: null,
        isTaxExempt: false,
        taxExemptionCertificate: null,
        taxIdNumber: null,
        poNumber: null,
        poRequired: false,
        invoiceDeliveryMethod: null,
        invoiceTemplateId: null,
        billingCycle: null,
        paymentTerms: 'net_15',
        paymentTermsSource: 'profile',
        preferredPaymentMethod: 'bank_transfer',
        billsSeparately: false,
        overriddenFields: [],
      },
    });

    expect(resolved.invoiceDate).toBe('2026-10-19');
    expect(resolved.dueDate).toBe('2026-11-03');
    expect(resolved.billingTerms?.billingProfileId).toBe('profile-id');
    expect(state.queriedTables).toEqual(['tenant_settings']);
  });

  it('accepts explicit dueDate without clientId or billingTerms', async () => {
    state.settings = { timezone: 'Australia/Sydney' };

    const resolved = await resolveInvoiceDates(makeTrx(state), 'tenant-1', {
      dueDate: '2026-11-30',
    });

    expect(resolved).toEqual({
      invoiceDate: '2026-10-19',
      dueDate: '2026-11-30',
    });
  });

  it('throws instead of falling back to due-on-receipt when neither dueDate, billingTerms, billingIdentity, nor clientId is supplied', async () => {
    state.settings = { timezone: 'Australia/Sydney' };

    await expect(resolveInvoiceDates(makeTrx(state), 'tenant-1', {})).rejects.toThrow(/dueDate/i);
    await expect(
      resolveInvoiceDates(makeTrx(state), 'tenant-1', { invoiceDate: '2026-10-19' }),
    ).rejects.toThrow(/dueDate/i);
  });
});
