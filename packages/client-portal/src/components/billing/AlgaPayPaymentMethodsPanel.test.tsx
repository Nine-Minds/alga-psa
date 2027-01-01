// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  algaPayEnabled: false,
  overview: {
    available: true,
    capabilities: { ach_debit: true, card: true, autopay: true },
    defaultCurrency: 'USD',
    profiles: [
      {
        billingProfileId: '11111111-1111-4111-8111-111111111111',
        profileName: 'North Plant',
        isDefault: true,
        hasDirectMandate: false,
        consentStatus: 'active' as const,
        method: 'ach_debit' as const,
        maskedLabel: 'Checking ••••4821',
        maxAmountMinor: 50_000,
        currencyCode: 'USD',
        scheduleTiming: 'due_date' as const,
        advanceNoticeDays: 3,
        nextAttemptAt: '2027-01-15T00:00:00.000Z',
        authorizedAt: '2027-01-01T12:00:00.000Z',
        revokedAt: null,
        revokedReason: null,
        canManage: true,
        canAuthorizeAutopay: true,
      },
      {
        billingProfileId: '22222222-2222-4222-8222-222222222222',
        profileName: 'Legacy Direct Profile',
        isDefault: false,
        hasDirectMandate: true,
        consentStatus: 'none' as const,
        method: null,
        maskedLabel: null,
        maxAmountMinor: null,
        currencyCode: 'USD',
        scheduleTiming: 'due_date' as const,
        advanceNoticeDays: 3,
        nextAttemptAt: null,
        authorizedAt: null,
        revokedAt: null,
        revokedReason: null,
        canManage: false,
        canAuthorizeAutopay: false,
      },
    ],
  },
  getClientPortalAlgaPayOverviewAction: vi.fn(),
  startClientPortalAlgaPaySessionAction: vi.fn(),
  updateClientPortalAlgaPayPolicyAction: vi.fn(),
  revokeClientPortalAlgaPayConsentAction: vi.fn(),
  getPortalBillingProfiles: vi.fn(),
  getPaymentMethods: vi.fn(),
  getClientPortalAutopayProfile: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: mocks.algaPayEnabled, loading: false, error: null }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: Record<string, unknown> | string) => {
      if (typeof opts === 'string') return opts;
      let text = String(opts?.defaultValue ?? _key);
      if (opts && typeof opts === 'object') {
        for (const [k, v] of Object.entries(opts)) {
          if (k !== 'defaultValue') text = text.replace(`{{${k}}}`, String(v));
        }
      }
      return text;
    },
  }),
  useOptionalI18n: () => ({ locale: 'en-US' }),
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({
    currencyCode: 'USD',
    money: (minor: number, code = 'USD') => `${code} ${(minor / 100).toFixed(2)}`,
    symbol: () => '$',
  }),
}));

vi.mock('@alga-psa/ui/lib/currency/useCurrencyFormat', () => ({
  useCurrencyFormat: () => ({
    currencyCode: 'USD',
    money: (minor: number, code = 'USD') => `${code} ${(minor / 100).toFixed(2)}`,
    symbol: () => '$',
  }),
}));

vi.mock('./usePortalDateFormatter', () => ({
  usePortalDateFormatter: () => ({
    formatDate: (d: string) => String(d).slice(0, 10),
  }),
}));

vi.mock('../../actions/client-portal-actions/client-billing-segments', () => ({
  getPortalBillingProfiles: mocks.getPortalBillingProfiles,
}));

vi.mock('../../actions', () => ({
  getClientPortalAlgaPayOverviewAction: mocks.getClientPortalAlgaPayOverviewAction,
  startClientPortalAlgaPaySessionAction: mocks.startClientPortalAlgaPaySessionAction,
  updateClientPortalAlgaPayPolicyAction: mocks.updateClientPortalAlgaPayPolicyAction,
  revokeClientPortalAlgaPayConsentAction: mocks.revokeClientPortalAlgaPayConsentAction,
  getClientPortalAutopayProfile: mocks.getClientPortalAutopayProfile,
  getPaymentMethods: mocks.getPaymentMethods,
  disableClientPortalAutopay: vi.fn(),
  enrollClientPortalAutopay: vi.fn(),
  removePaymentMethod: vi.fn(),
  setDefaultPaymentMethod: vi.fn(),
  startClientPortalCardSetup: vi.fn(),
}));

import PaymentMethodsTab from './PaymentMethodsTab';

describe('Client Portal PaymentMethodsTab & AlgaPayPaymentMethodsPanel (S13 / F009)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.algaPayEnabled = false;
    mocks.getPortalBillingProfiles.mockResolvedValue([
      {
        billingProfileId: '11111111-1111-4111-8111-111111111111',
        name: 'North Plant',
        isDefault: true,
      },
      {
        billingProfileId: '22222222-2222-4222-8222-222222222222',
        name: 'Legacy Direct Profile',
        isDefault: false,
      },
    ]);
    mocks.getPaymentMethods.mockResolvedValue([]);
    mocks.getClientPortalAutopayProfile.mockImplementation(async (profileId: string) => {
      if (profileId === '22222222-2222-4222-8222-222222222222') {
        return {
          enabled: true,
          consentText: 'Direct mandate consent',
          consentTextVersion: '1',
          enrollment: {
            is_enabled: true,
            payment_method_id: 'pm-direct-1',
            authorized_at: '2026-12-01T00:00:00Z',
          },
          methods: [],
          chargeableMethods: [],
        };
      }
      return null;
    });
    mocks.getClientPortalAlgaPayOverviewAction.mockResolvedValue(mocks.overview);
    mocks.startClientPortalAlgaPaySessionAction.mockResolvedValue({
      sessionId: 'psess_1',
      hostedUrl: 'https://sandbox.pay.algapay.com/p/pstok_1',
      expiresAt: '2027-01-01T12:30:00Z',
      purpose: 'autopay_authorization',
    });
    mocks.revokeClientPortalAlgaPayConsentAction.mockResolvedValue({
      ...mocks.overview.profiles[0],
      consentStatus: 'revoked',
      nextAttemptAt: null,
    });
  });

  it('renders zero AlgaPay UI and fires zero AlgaPay actions when alga-pay flag is off', async () => {
    mocks.algaPayEnabled = false;
    render(<PaymentMethodsTab />);

    await waitFor(() => {
      expect(screen.getByText(/Legacy Direct Profile/)).toBeTruthy();
    });
    expect(mocks.getClientPortalAlgaPayOverviewAction).not.toHaveBeenCalled();
    expect(screen.queryByText(/Checking ••••4821/)).toBeNull();
  });

  it('renders AlgaPay controls for non-direct profiles while preserving direct-mandate profile controls untouched when flag is on', async () => {
    mocks.algaPayEnabled = true;
    render(<PaymentMethodsTab />);

    await waitFor(() => {
      expect(screen.getByText(/Checking ••••4821/)).toBeTruthy();
    });

    // Shows masked method, consent status, formatted cap, schedule + notice, next attempt
    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText('USD 500.00')).toBeTruthy();
    expect(screen.getByText(/On due date \(3d notice\)/)).toBeTruthy();
    expect(screen.getByText('2027-01-15')).toBeTruthy();

    // Direct-mandate profile retains its existing direct controls and does NOT get an AlgaPay card
    expect(screen.getByText(/Legacy Direct Profile/)).toBeTruthy();
    expect(screen.getByText('Auto-pay is enabled.')).toBeTruthy();
    expect(
      document.getElementById('portal-algapay-launch-hosted-22222222-2222-4222-8222-222222222222'),
    ).toBeNull();

    // Revoke consent flow
    const revokeBtn = document.getElementById(
      'portal-algapay-revoke-11111111-1111-4111-8111-111111111111',
    );
    expect(revokeBtn).toBeTruthy();
    fireEvent.click(revokeBtn!);

    const confirmBtn = await waitFor(() => {
      const el = document.getElementById('portal-algapay-revoke-confirm');
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(mocks.revokeClientPortalAlgaPayConsentAction).toHaveBeenCalledWith({
        billingProfileId: '11111111-1111-4111-8111-111111111111',
        reason: 'Payer revoked consent in client portal',
      });
    });
  });

  it('an emptied approval cap stays empty and is saved as no cap', async () => {
    mocks.algaPayEnabled = true;
    mocks.updateClientPortalAlgaPayPolicyAction.mockResolvedValue(mocks.overview.profiles[0]);
    render(<PaymentMethodsTab />);
    const field = (name: string) =>
      document.getElementById(`portal-algapay-${name}-11111111-1111-4111-8111-111111111111`) as HTMLInputElement;
    await waitFor(() => expect(field('cap')?.value).toBe('500.00'));

    fireEvent.change(field('cap'), { target: { value: '' } });
    expect(field('cap').value).toBe('');
    fireEvent.blur(field('cap'));
    expect(field('cap').value).toBe('');
    fireEvent.change(field('notice'), { target: { value: '5' } });
    fireEvent.click(field('save-policy'));

    await waitFor(() => expect(mocks.updateClientPortalAlgaPayPolicyAction).toHaveBeenCalledWith(
      expect.objectContaining({ maxAmountMinor: null, advanceNoticeDays: 5 }),
    ));
  });

  it('renders the unavailable fallback instead of a blank tab when alga-pay is on and neither direct autopay nor AlgaPay is available', async () => {
    mocks.algaPayEnabled = true;
    mocks.getClientPortalAutopayProfile.mockResolvedValue({ enabled: false });
    mocks.getClientPortalAlgaPayOverviewAction.mockResolvedValue({
      available: false,
      capabilities: { ach_debit: false, card: false, autopay: false },
      defaultCurrency: 'USD',
      profiles: [],
    });

    render(<PaymentMethodsTab />);

    await waitFor(() => {
      const fallbacks = screen.getAllByText(
        'Payment method and auto-pay settings are unavailable for this billing profile.',
      );
      expect(fallbacks).toHaveLength(2);
    });
    expect(document.getElementById('portal-algapay-payment-methods')).toBeNull();
  });
});
