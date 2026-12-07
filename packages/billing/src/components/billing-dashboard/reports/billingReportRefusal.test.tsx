/**
 * @vitest-environment jsdom
 *
 * How the two billing report screens answer the report catalog refusing them.
 *
 * A refusal — a plan floor, a missing permission, a client outside the viewer's scope — is a boundary,
 * not a fault. Both screens used to classify any returned action error as a load failure and show it
 * under a red "Error Loading Reports" banner, which reads as something broken rather than something
 * closed. A genuine failure keeps the banner, because that one a reader can act on.
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const contractActionMocks = vi.hoisted(() => ({
  getContractRevenueReport: vi.fn(),
  getContractExpirationReport: vi.fn(),
  getBucketUsageReport: vi.fn(),
  getHourBlockUsageReport: vi.fn(),
  getContractReportSummary: vi.fn(),
}));
const getSpendByBillingProfileMock = vi.hoisted(() => vi.fn());
const getChargesForBillingProfileMock = vi.hoisted(() => vi.fn());

const tMock = vi.hoisted(() => (
  (key: string, options?: { defaultValue?: string; [token: string]: unknown }) => {
    let value = options?.defaultValue ?? key;
    for (const [token, replacement] of Object.entries(options ?? {})) {
      if (token !== 'defaultValue') value = value.replace(`{{${token}}}`, String(replacement));
    }
    return value;
  }
));

// Partial: the shared controls these screens mount read other exports of this module (the pickers ask
// for the optional i18n context), so only the two hooks the assertions depend on are replaced.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
  useTranslation: () => ({ t: tMock }),
  useFormatters: () => ({
    formatCurrency: (value: number, currency = 'USD') => `${currency} ${value.toFixed(2)}`,
    formatDate: (value: string) => value,
    formatCalendarDate: (value: string) => value,
    locale: 'en-US',
  }),
}));

vi.mock('@alga-psa/billing/actions/contractReportActions', () => contractActionMocks);
vi.mock('@alga-psa/billing/actions/billingProfileReportActions', () => ({
  getSpendByBillingProfile: (...args: unknown[]) => getSpendByBillingProfileMock(...args),
  getChargesForBillingProfile: (...args: unknown[]) => getChargesForBillingProfileMock(...args),
}));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: vi.fn(async () => []),
}));
// The client's profiles decide whether the spend report renders at all; a segmented client is the only
// case with a table to refuse.
vi.mock('@alga-psa/ui/hooks/useClientBillingProfiles', () => ({
  useClientBillingProfiles: () => ({ isSegmented: true, isLoading: false, profiles: [] }),
}));
// The profitability sub-tab has its own refusal state and its own suite; it is not what is under test.
vi.mock('./ProfitabilityReport', () => ({ default: () => <div data-testid="profitability" /> }));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({ value: undefined, setValue: vi.fn(), isLoading: false }),
}));

const PLAN_REFUSAL = { permissionError: 'This report is not included in your current plan.' };

describe('contract reports', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const action of Object.values(contractActionMocks)) action.mockResolvedValue(PLAN_REFUSAL);
  });

  afterEach(cleanup);

  it('reads a catalogued refusal as a boundary, not as a load failure', async () => {
    const { default: ContractReports } = await import('./ContractReports');
    render(<ContractReports />);

    await waitFor(() => {
      expect(document.querySelector('#contract-reports-no-access')).toBeTruthy();
    });
    expect(screen.getByText('This report is not included in your current plan.')).toBeInTheDocument();
    expect(screen.queryByText('Error Loading Reports')).not.toBeInTheDocument();
  });

  it('keeps the alert for a failure the reader can act on', async () => {
    for (const action of Object.values(contractActionMocks)) {
      action.mockResolvedValue({
        actionError: 'One of the selected report records no longer exists. Please refresh and try again.',
        messageKey: 'msp/reports:errors.report.referenceMissing',
      });
    }

    const { default: ContractReports } = await import('./ContractReports');
    render(<ContractReports />);

    expect(await screen.findByText('Error Loading Reports')).toBeInTheDocument();
    expect(document.querySelector('#contract-reports-no-access')).toBeNull();
  });
});

describe('spend by billing profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getChargesForBillingProfileMock.mockResolvedValue([]);
  });

  afterEach(cleanup);

  it('reads a client outside the viewer\'s scope as a boundary, not as a load failure', async () => {
    getSpendByBillingProfileMock.mockResolvedValue({
      permissionError: 'You do not have access to this client.',
      messageKey: 'msp/reports:errors.report.clientOutOfScope',
    });

    const { SpendByBillingProfileReport } = await import('./SpendByBillingProfileReport');
    render(<SpendByBillingProfileReport clientId="client-1" />);

    await waitFor(() => {
      expect(document.querySelector('#spend-by-profile-no-access')).toBeTruthy();
    });
    expect(screen.getByText('You do not have access to this client.')).toBeInTheDocument();
    // No table and no window pickers: no date they offer would change the answer.
    expect(document.querySelector('#spend-by-billing-profile-table')).toBeNull();
    expect(document.querySelector('#spend-by-profile-start')).toBeNull();
  });

  it('keeps the alert for a failure the reader can act on', async () => {
    getSpendByBillingProfileMock.mockResolvedValue({
      actionError: 'One of the selected report records is invalid. Please refresh and try again.',
      messageKey: 'msp/reports:errors.report.invalidValue',
    });

    const { SpendByBillingProfileReport } = await import('./SpendByBillingProfileReport');
    render(<SpendByBillingProfileReport clientId="client-1" />);

    expect(
      await screen.findByText('One of the selected report records is invalid. Please refresh and try again.'),
    ).toBeInTheDocument();
    expect(document.querySelector('#spend-by-profile-no-access')).toBeNull();
    // The pickers the reader needs are still there.
    expect(document.querySelector('#spend-by-profile-start')).toBeTruthy();
  });
});
