/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ClientLicensesPage from './ClientLicensesPage';

const featureFlagState = vi.hoisted(() => ({
  enabled: true,
  loading: false,
  error: null as Error | null,
}));

const getClientLicensesMock = vi.hoisted(() => vi.fn());
const getAgreementAcceptanceStateMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => featureFlagState,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | ({ defaultValue?: string } & Record<string, unknown>)) => {
      if (!fallback) return key;
      if (typeof fallback === 'string') return fallback;
      const base = typeof fallback.defaultValue === 'string' ? fallback.defaultValue : key;
      return base.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(fallback[name] ?? ''));
    },
  }),
  useFormatters: () => ({
    formatDate: (date: Date, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en-US', options).format(date),
  }),
}));

vi.mock('../../actions/client-portal-actions/client-licenses', () => ({
  getClientLicenses: (...args: unknown[]) => getClientLicensesMock(...args),
}));

vi.mock('../../actions/client-portal-actions/client-agreement', () => ({
  getAgreementAcceptanceState: (...args: unknown[]) => getAgreementAcceptanceStateMock(...args),
}));

function state(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    agreement: {
      agreementId: 'nine-minds-master-terms',
      version: '2026-04-22',
      effectiveDate: '2026-04-22',
      title: 'NINE MINDS MASTER TERMS',
      shortTitle: 'Master Terms',
    },
    acceptance: null,
    clientId: 'client-1',
    clientHasCurrentAcceptance: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  featureFlagState.enabled = true;
  getClientLicensesMock.mockResolvedValue([]);
  getAgreementAcceptanceStateMock.mockResolvedValue(state());
});

afterEach(() => {
  cleanup();
});

describe('ClientLicensesPage clickwrap gate (client-scoped)', () => {
  it('hides the banner and keeps the normal purchase CTA when the CLIENT accepted even if this user has no personal acceptance', async () => {
    // Colleague A accepted for the company; this user (B) has no acceptance row.
    getAgreementAcceptanceStateMock.mockResolvedValue(
      state({ acceptance: null, clientHasCurrentAcceptance: true })
    );
    render(<ClientLicensesPage />);

    await waitFor(() => expect(getAgreementAcceptanceStateMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(screen.queryByTestId('licenses-agreement-gate-banner')).not.toBeInTheDocument();
    });

    const empty = screen.getByTestId('licenses-empty-state');
    expect(within(empty).getByText('Purchase a license')).toBeInTheDocument();
    expect(within(empty).getByText(/No appliance licenses found/)).toBeInTheDocument();
    expect(within(empty).queryByText('Review and accept the agreement')).not.toBeInTheDocument();
  });

  it('shows the blocked gate when neither the user nor their client has accepted', async () => {
    getAgreementAcceptanceStateMock.mockResolvedValue(
      state({ acceptance: null, clientHasCurrentAcceptance: false })
    );
    render(<ClientLicensesPage />);

    await waitFor(() => {
      expect(screen.getByTestId('licenses-agreement-gate-banner')).toBeInTheDocument();
    });
    const banner = screen.getByTestId('licenses-agreement-gate-banner');
    expect(banner.textContent).toContain('Agreement required to proceed');

    const empty = screen.getByTestId('licenses-empty-state');
    expect(within(empty).getByText('Review and accept the agreement')).toBeInTheDocument();
    expect(within(empty).getByText(/Purchasing is paused until/)).toBeInTheDocument();
    expect(within(empty).queryByText('Purchase a license')).not.toBeInTheDocument();
  });

  it('renders the normal surface when the flag is off (no acceptance fetch, no banner)', async () => {
    featureFlagState.enabled = false;
    render(<ClientLicensesPage />);

    await waitFor(() => {
      expect(screen.getByTestId('licenses-empty-state')).toBeInTheDocument();
    });
    const empty = screen.getByTestId('licenses-empty-state');
    expect(within(empty).getByText('Purchase a license')).toBeInTheDocument();
    expect(screen.queryByTestId('licenses-agreement-gate-banner')).not.toBeInTheDocument();
    expect(getAgreementAcceptanceStateMock).not.toHaveBeenCalled();
  });
});
