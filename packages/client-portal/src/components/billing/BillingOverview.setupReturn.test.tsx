/**
 * @vitest-environment jsdom
 */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  getClientClient: vi.fn().mockResolvedValue({ client_name: 'Acme' }),
  getClientContractLine: vi.fn().mockResolvedValue(null),
  getClientInvoices: vi.fn().mockResolvedValue([]),
  getClientQuotes: vi.fn().mockResolvedValue([]),
  getClientExternalCreditNotice: vi.fn().mockResolvedValue({ hasExternalCredit: false, note: null }),
  getCurrentUsage: vi.fn().mockResolvedValue({ bucketUsage: null, services: [] }),
  getClientPortalAutopayProfile: vi.fn().mockResolvedValue({ enabled: true }),
  getClientPortalAlgaPayOverviewAction: vi.fn(),
  getClientHoursByService: vi.fn().mockResolvedValue([]),
  getClientBucketUsage: vi.fn().mockResolvedValue([]),
  getClientBucketUsageHistory: vi.fn().mockResolvedValue([]),
  getClientUsageMetrics: vi.fn().mockResolvedValue([]),
}));
const url = vi.hoisted(() => ({ params: new URLSearchParams() }));

vi.mock('@alga-psa/client-portal/actions', () => actions);
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({ getInvoiceForRendering: vi.fn() }));
vi.mock('../../actions/client-portal-actions/client-billing-segments', () => ({
  getPortalBillingProfiles: vi.fn().mockResolvedValue([{ billingProfileId: 'profile', name: 'Default', isDefault: true }]),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => url.params }));
vi.mock('next/dynamic', () => ({ default: () => () => <div>lazy tab</div> }));
vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => ({ enabled: false }) }));
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (value: number) => String(value), currencyCode: 'USD' }),
}));
vi.mock('./usePortalDateFormatter', () => ({ usePortalDateFormatter: () => ({ formatDate: String }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }), useFormatters: () => ({ locale: 'en' }) };
});
vi.mock('./BucketUsageChart', () => ({ default: () => null }));
vi.mock('./BillingSegmentsTab', () => ({ default: () => null }));
vi.mock('./PaymentMethodsTab', () => ({ default: () => <div>payment methods tab</div> }));
vi.mock('./PlanDetailsDialog', () => ({ default: () => null }));
vi.mock('./CreditsSummaryCard', () => ({ default: () => null }));
vi.mock('./HourBlocksCard', () => ({ default: () => null }));

import BillingOverview from './BillingOverview';

describe('BillingOverview return from Stripe setup', () => {
  beforeEach(() => { url.params = new URLSearchParams(); });
  afterEach(cleanup);

  // The setup result message only renders inside the payment methods tab.
  it.each([
    ['cardSetup', 'success'],
    ['bankSetup', 'verified'],
    ['bankSetup', 'pending'],
    ['bankSetup', 'requires_update'],
  ])('opens payment methods for %s=%s', async (param, result) => {
    url.params = new URLSearchParams({ [param]: result });
    render(<BillingOverview />);
    expect(await screen.findByText('payment methods tab')).toBeInTheDocument();
    await waitFor(() => expect(actions.getClientPortalAutopayProfile).toHaveBeenCalled());
    expect(await screen.findByText('payment methods tab')).toBeInTheDocument();
  });

  it('opens the overview without a setup result', async () => {
    render(<BillingOverview />);
    await waitFor(() => expect(actions.getClientPortalAutopayProfile).toHaveBeenCalled());
    expect(screen.queryByText('payment methods tab')).toBeNull();
  });
});
