// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  algaPayEnabled: false,
  getClientBillingProfiles: vi.fn(),
  getClientAutopaySettings: vi.fn(),
  getMspBillingProfileAlgaPaySettingsAction: vi.fn(),
  startMspBillingProfileAlgaPaySessionAction: vi.fn(),
  updateMspBillingProfileAlgaPayPolicyAction: vi.fn(),
  revokeMspBillingProfileAlgaPayConsentAction: vi.fn(),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: mocks.algaPayEnabled, loading: false, error: null }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: String }),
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
    currencyCode: 'EUR',
    money: (minor: number, code = 'EUR') => `${code} ${(minor / 100).toFixed(2)}`,
    symbol: () => '€',
  }),
}));

vi.mock('@alga-psa/ui/lib/currency/useCurrencyFormat', () => ({
  useCurrencyFormat: () => ({
    currencyCode: 'EUR',
    money: (minor: number, code = 'EUR') => `${code} ${(minor / 100).toFixed(2)}`,
    symbol: () => '€',
  }),
}));

vi.mock('react-hot-toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
  default: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('../../actions/clientBillingProfileActions', () => ({
  getClientBillingProfiles: mocks.getClientBillingProfiles,
  getClientAutopaySettings: mocks.getClientAutopaySettings,
  setClientAutopay: vi.fn(),
  startClientAutopaySetup: vi.fn(),
  createClientBillingProfile: vi.fn(),
  renameClientBillingProfile: vi.fn(),
  setDefaultClientBillingProfile: vi.fn(),
  archiveClientBillingProfile: vi.fn(),
  unarchiveClientBillingProfile: vi.fn(),
  deleteClientBillingProfile: vi.fn(),
}));

vi.mock('../../actions/algapayBillingProfileActions', () => ({
  getMspBillingProfileAlgaPaySettingsAction: mocks.getMspBillingProfileAlgaPaySettingsAction,
  startMspBillingProfileAlgaPaySessionAction: mocks.startMspBillingProfileAlgaPaySessionAction,
  updateMspBillingProfileAlgaPayPolicyAction: mocks.updateMspBillingProfileAlgaPayPolicyAction,
  revokeMspBillingProfileAlgaPayConsentAction: mocks.revokeMspBillingProfileAlgaPayConsentAction,
}));

vi.mock('./ClientBillingProfileSettings', () => ({
  ClientBillingProfileSettings: () => null,
}));

vi.mock('./MergeClientsDialog', () => ({
  default: () => null,
}));

import ClientBillingProfiles from './ClientBillingProfiles';

const CLIENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROFILE_A = '11111111-1111-4111-8111-111111111111';
const PROFILE_DIRECT = '22222222-2222-4222-8222-222222222222';

describe('MSP ClientBillingProfiles & AlgaPayBillingProfileAutopay (S13 / F009)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.algaPayEnabled = false;
    mocks.getClientBillingProfiles.mockResolvedValue([
      {
        billing_profile_id: PROFILE_A,
        client_id: CLIENT_ID,
        name: 'EU Operations',
        is_default: true,
        is_active: true,
        is_system_managed_default: true,
      },
      {
        billing_profile_id: PROFILE_DIRECT,
        client_id: CLIENT_ID,
        name: 'Legacy Stripe Site',
        is_default: false,
        is_active: true,
        is_system_managed_default: false,
      },
    ]);
    mocks.getClientAutopaySettings.mockImplementation(async (_clientId: string, bpId: string) => {
      if (bpId === PROFILE_DIRECT) {
        return {
          enabled: true,
          consentText: 'Direct mandate',
          consentTextVersion: '1',
          enrollment: {
            is_enabled: true,
            payment_method_id: 'pm-1',
            authorized_at: '2026-12-01T00:00:00Z',
            authorization_source: 'msp',
            authorized_by_user_id: 'u-1',
          },
          methods: [
            {
              payment_method_id: 'pm-1',
              brand: 'Visa',
              last4: '4242',
              exp_month: '12',
              exp_year: '2029',
              status: 'active',
            },
          ],
          chargeableMethods: [],
          attempts: [],
        };
      }
      return null;
    });
    mocks.getMspBillingProfileAlgaPaySettingsAction.mockImplementation(
      async ({ billingProfileId }: { billingProfileId: string }) => {
        if (billingProfileId === PROFILE_DIRECT) {
          return {
            available: true,
            hasDirectMandate: true,
            billingProfileId: PROFILE_DIRECT,
            profileName: 'Legacy Stripe Site',
            consentStatus: 'none',
            method: null,
            maskedLabel: null,
            maxAmountMinor: null,
            currencyCode: 'EUR',
            scheduleTiming: 'due_date',
            advanceNoticeDays: 3,
            nextAttemptAt: null,
            authorizedAt: null,
            revokedAt: null,
            revokedReason: null,
            canManage: false,
            canAuthorizeAutopay: false,
          };
        }
        return {
          available: true,
          hasDirectMandate: false,
          billingProfileId: PROFILE_A,
          profileName: 'EU Operations',
          consentStatus: 'active',
          method: 'ach_debit',
          maskedLabel: 'SEPA ••••9012',
          maxAmountMinor: 120_000,
          currencyCode: 'EUR',
          scheduleTiming: 'finalization',
          advanceNoticeDays: 5,
          nextAttemptAt: '2027-02-01T00:00:00.000Z',
          authorizedAt: '2027-01-01T00:00:00.000Z',
          revokedAt: null,
          revokedReason: null,
          canManage: true,
          canAuthorizeAutopay: true,
        };
      },
    );
    mocks.updateMspBillingProfileAlgaPayPolicyAction.mockResolvedValue({
      available: true,
      hasDirectMandate: false,
      billingProfileId: PROFILE_A,
      profileName: 'EU Operations',
      consentStatus: 'active',
      method: 'ach_debit',
      maskedLabel: 'SEPA ••••9012',
      maxAmountMinor: 120_000,
      currencyCode: 'EUR',
      scheduleTiming: 'finalization',
      advanceNoticeDays: 5,
      nextAttemptAt: '2027-02-01T00:00:00.000Z',
      authorizedAt: '2027-01-01T00:00:00.000Z',
      revokedAt: null,
      revokedReason: null,
      canManage: true,
      canAuthorizeAutopay: true,
    });
  });

  it('renders zero AlgaPay UI and makes zero AlgaPay server calls when alga-pay flag is off', async () => {
    mocks.algaPayEnabled = false;
    render(<ClientBillingProfiles clientId={CLIENT_ID} />);

    await waitFor(() => {
      expect(screen.getByText('EU Operations')).toBeTruthy();
    });
    expect(mocks.getMspBillingProfileAlgaPaySettingsAction).not.toHaveBeenCalled();
    expect(screen.queryByText(/SEPA ••••9012/)).toBeNull();
  });

  it('renders AlgaPay controls for EU Operations and keeps Legacy Stripe Site on direct controls when flag is on', async () => {
    mocks.algaPayEnabled = true;
    render(<ClientBillingProfiles clientId={CLIENT_ID} />);

    await waitFor(() => {
      expect(screen.getByText(/SEPA ••••9012/)).toBeTruthy();
    });

    // Respects non-USD currency from profile/tenant (EUR)
    expect(screen.getByText('EUR 1200.00')).toBeTruthy();
    expect(screen.getByText(/On finalization \(5d notice\)/)).toBeTruthy();

    // Direct-mandate profile preserves ClientAutopaySettings and has no AlgaPay buttons
    expect(screen.getByText(/Visa •••• 4242/)).toBeTruthy();
    expect(document.getElementById(`msp-algapay-copy-setup-${PROFILE_DIRECT}`)).toBeNull();

    // Policy save button triggers updateMspBillingProfileAlgaPayPolicyAction
    const saveBtn = document.getElementById(`msp-algapay-save-policy-${PROFILE_A}`);
    expect(saveBtn).toBeTruthy();
    fireEvent.click(saveBtn!);

    await waitFor(() => {
      expect(mocks.updateMspBillingProfileAlgaPayPolicyAction).toHaveBeenCalledWith({
        clientId: CLIENT_ID,
        billingProfileId: PROFILE_A,
        maxAmountMinor: 120_000,
        scheduleTiming: 'finalization',
        advanceNoticeDays: 5,
      });
    });
  });
});
