/**
 * @vitest-environment jsdom
 *
 * What the spend-by-profile report shows for a client with nothing to compare.
 *
 * A client billed through a single profile has no segments to compare, and on its own billing view the
 * report must therefore not exist at all (D6/F058) — a one-row table holding 100% of spend is noise
 * dressed as insight, and the whole billing-profile feature is invisible to single-profile clients.
 *
 * Hosted in the reports hub that same rule went too far: the reader had chosen the report by name and
 * named a client, and got a pane that rendered nothing, with Print and Export CSV disabled forever and
 * no word why. Hosted, the pane has to say which case it is; standalone, it still says nothing.
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getSpendByBillingProfileMock = vi.hoisted(() => vi.fn());
const getChargesForBillingProfileMock = vi.hoisted(() => vi.fn());
const profilesMock = vi.hoisted(() => vi.fn());
const refreshProfilesMock = vi.hoisted(() => vi.fn());

const tMock = vi.hoisted(() => (
  (key: string, options?: { defaultValue?: string; [token: string]: unknown }) => {
    let value = options?.defaultValue ?? key;
    for (const [token, replacement] of Object.entries(options ?? {})) {
      if (token !== 'defaultValue') value = value.replace(`{{${token}}}`, String(replacement));
    }
    return value;
  }
));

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

vi.mock('@alga-psa/billing/actions/billingProfileReportActions', () => ({
  getSpendByBillingProfile: (...args: unknown[]) => getSpendByBillingProfileMock(...args),
  getChargesForBillingProfile: (...args: unknown[]) => getChargesForBillingProfileMock(...args),
}));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: vi.fn(async () => []),
}));
// The hook is the one implementation of the invisibility rule, and it is not what is under test here —
// each case states the profiles it stands for and reads `isSegmented` from them exactly as the hook does.
vi.mock('@alga-psa/ui/hooks/useClientBillingProfiles', () => ({
  useClientBillingProfiles: () => profilesMock(),
}));

const profileState = (
  profiles: { billing_profile_id: string; name: string }[],
  overrides: { isLoading?: boolean; error?: unknown } = {},
) => ({
  profiles,
  isSegmented: profiles.length > 1,
  defaultProfile: profiles[0] ?? null,
  isLoading: overrides.isLoading ?? false,
  error: overrides.error ?? null,
  refresh: refreshProfilesMock,
});

const HOSTED_WINDOW = { from: '2026-01-01', to: '2026-01-31' };

describe('spend by billing profile, for a client with nothing to compare', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getChargesForBillingProfileMock.mockResolvedValue([]);
    getSpendByBillingProfileMock.mockResolvedValue({ rows: [], currencyCode: 'USD', comparison: null });
  });

  afterEach(cleanup);

  it('names the single profile in the hub instead of rendering a silent pane', async () => {
    profilesMock.mockReturnValue(profileState([{ billing_profile_id: 'bp-1', name: 'Wonderland' }]));

    const { SpendByBillingProfileReport } = await import('./SpendByBillingProfileReport');
    render(<SpendByBillingProfileReport clientId="client-1" hostedRange={HOSTED_WINDOW} />);

    const notice = await waitFor(() => {
      const found = document.querySelector('#spend-by-profile-single-profile');
      expect(found).toBeTruthy();
      return found!;
    });
    expect(notice.textContent).toContain('Wonderland');
    expect(notice.textContent).toContain('nothing to compare');
    // Nothing was loaded, so there is nothing to print or export either — and now the pane says why.
    expect(getSpendByBillingProfileMock).not.toHaveBeenCalled();
    expect(document.querySelector('#spend-by-billing-profile-table')).toBeNull();
    expect(document.querySelector('#spend-by-billing-profile-print-region')).toBeNull();
  });

  it('says a client with no profile at all has no spend to break down', async () => {
    profilesMock.mockReturnValue(profileState([]));

    const { SpendByBillingProfileReport } = await import('./SpendByBillingProfileReport');
    render(<SpendByBillingProfileReport clientId="client-1" hostedRange={HOSTED_WINDOW} />);

    const notice = await screen.findByText(/no billing profile yet/);
    expect(notice).toBeInTheDocument();
  });

  it('reports a failed profile read as a failure, not as a single-profile client', async () => {
    profilesMock.mockReturnValue(
      profileState([], { error: new Error('Failed to load billing profiles.') }),
    );

    const { SpendByBillingProfileReport } = await import('./SpendByBillingProfileReport');
    render(<SpendByBillingProfileReport clientId="client-1" hostedRange={HOSTED_WINDOW} />);

    expect(await screen.findByText(/billing profiles could not be loaded/)).toBeInTheDocument();
    expect(document.querySelector('#spend-by-profile-single-profile')).toBeNull();
    // The read can be tried again from here, which is the whole difference from the notice above.
    document.querySelector<HTMLButtonElement>('#retry-spend-by-profile-profiles')!.click();
    expect(refreshProfilesMock).toHaveBeenCalled();
  });

  it('still renders nothing at all on a client billing view', async () => {
    profilesMock.mockReturnValue(profileState([{ billing_profile_id: 'bp-1', name: 'Wonderland' }]));

    const { SpendByBillingProfileReport } = await import('./SpendByBillingProfileReport');
    const { container } = render(<SpendByBillingProfileReport clientId="client-1" />);

    expect(container).toBeEmptyDOMElement();
  });

  it('renders the table for a segmented client, hosted on the hub window', async () => {
    profilesMock.mockReturnValue(
      profileState([
        { billing_profile_id: 'bp-1', name: 'Wonderland' },
        { billing_profile_id: 'bp-2', name: 'Looking Glass' },
      ]),
    );
    getSpendByBillingProfileMock.mockResolvedValue({
      currencyCode: 'USD',
      comparison: null,
      rows: [
        {
          billingProfileId: 'bp-1',
          profileName: 'Wonderland',
          isDefaultProfile: true,
          chargeCount: 2,
          netAmount: 1000,
          taxAmount: 0,
          total: 1000,
          clientDefaultFallbackAmount: 0,
        },
      ],
    });

    const { SpendByBillingProfileReport } = await import('./SpendByBillingProfileReport');
    render(<SpendByBillingProfileReport clientId="client-1" hostedRange={HOSTED_WINDOW} />);

    // The payload landed: the table's own rows are on screen and the print region exists to print.
    expect(await screen.findByRole('button', { name: /Wonderland/ })).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector('#spend-by-billing-profile-print-region')).toBeTruthy();
    });
    expect(document.querySelector('#spend-by-profile-single-profile')).toBeNull();
    // The hub owns the window: the inclusive last day goes to the action as its exclusive end bound.
    expect(getSpendByBillingProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: 'client-1', periodStart: '2026-01-01', periodEnd: '2026-02-01' }),
    );
  });
});
