/**
 * @vitest-environment jsdom
 */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const REFUSAL = { permissionError: 'Unauthorized to access billing data' };

const actions = vi.hoisted(() => ({
  getClientClient: vi.fn(),
  getClientContractLine: vi.fn(),
  getClientInvoices: vi.fn(),
  getClientQuotes: vi.fn(),
  getClientExternalCreditNotice: vi.fn(),
  getCurrentUsage: vi.fn(),
  getClientPortalAutopayProfile: vi.fn(),
  getPortalBillingProfiles: vi.fn(),
  getClientPortalAlgaPayOverviewAction: vi.fn(),
  getClientHoursByService: vi.fn(),
  getClientBucketUsage: vi.fn(),
  getClientBucketUsageHistory: vi.fn(),
  getClientUsageMetrics: vi.fn(),
}));
const url = vi.hoisted(() => ({ params: new URLSearchParams() }));

vi.mock('@alga-psa/client-portal/actions', () => actions);
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({ getInvoiceForRendering: vi.fn() }));
vi.mock('../../actions/client-portal-actions/client-billing-segments', () => ({
  getPortalBillingProfiles: actions.getPortalBillingProfiles,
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
vi.mock('./BucketUsageChart', () => ({ default: () => <div>bucket-chart</div> }));
vi.mock('./BillingSegmentsTab', () => ({ default: () => null }));
vi.mock('./PaymentMethodsTab', () => ({ default: () => null }));
vi.mock('./PlanDetailsDialog', () => ({ default: () => null }));
vi.mock('./CreditsSummaryCard', () => ({ default: () => null }));
vi.mock('./HourBlocksCard', () => ({ default: () => null }));

import BillingOverview from './BillingOverview';

const usageTabs = ['tabs.hoursByService', 'tabs.usageMetrics'];

describe('BillingOverview usage refusals', () => {
  beforeEach(() => {
    url.params = new URLSearchParams();
    actions.getPortalBillingProfiles.mockResolvedValue([]);
    actions.getClientClient.mockResolvedValue({ client_name: 'Acme' });
    actions.getClientContractLine.mockResolvedValue(null);
    actions.getClientInvoices.mockResolvedValue([]);
    actions.getClientQuotes.mockResolvedValue([]);
    actions.getClientExternalCreditNotice.mockResolvedValue({ hasExternalCredit: false, note: null });
    actions.getCurrentUsage.mockResolvedValue({ bucketUsage: null, services: [] });
    actions.getClientHoursByService.mockResolvedValue([]);
    actions.getClientBucketUsage.mockResolvedValue([]);
    actions.getClientBucketUsageHistory.mockResolvedValue([]);
    actions.getClientUsageMetrics.mockResolvedValue([]);
  });
  afterEach(cleanup);

  function refuseAll() {
    for (const action of [
      actions.getCurrentUsage, actions.getClientBucketUsage, actions.getClientBucketUsageHistory,
      actions.getClientHoursByService, actions.getClientUsageMetrics,
    ]) action.mockResolvedValue(REFUSAL);
  }

  async function expectUsageHidden(container: HTMLElement) {
    await waitFor(() => expect(container.querySelector('#bucket-usage-card')).toBeNull());
    for (const name of usageTabs) expect(screen.queryByRole('tab', { name })).toBeNull();
    expect(screen.queryByText(REFUSAL.permissionError)).toBeNull();
    expect(screen.getByRole('tab', { name: 'tabs.invoices' })).toBeInTheDocument();
    expect(container.querySelector('#billing-overview-content')).not.toBeNull();
  }

  it('keeps the page and drops usage, with no banner, when every usage call is refused', async () => {
    refuseAll();
    const { container } = render(<BillingOverview />);
    await waitFor(() => expect(actions.getClientBucketUsageHistory).toHaveBeenCalled());
    await expectUsageHidden(container);
  });

  it.each(['getCurrentUsage', 'getClientBucketUsage', 'getClientBucketUsageHistory'] as const)(
    'treats a refusal from %s alone as not shown',
    async (name) => {
      actions[name].mockResolvedValue(REFUSAL);
      const { container } = render(<BillingOverview />);
      await expectUsageHidden(container);
    },
  );

  it.each([
    ['hours-by-service', 'getClientHoursByService'],
    ['usage-metrics', 'getClientUsageMetrics'],
  ] as const)('returns a %s deep link to the overview when %s is refused', async (tab, name) => {
    url.params = new URLSearchParams({ tab });
    actions[name].mockResolvedValue(REFUSAL);
    const { container } = render(<BillingOverview />);
    await waitFor(() => expect(container.querySelector('#billing-overview-content')).not.toBeNull());
    await expectUsageHidden(container);
    expect(screen.getByRole('tab', { name: 'tabs.overview' })).toHaveAttribute('data-state', 'active');
  });

  it('still shows the usage card and tabs to a viewer with client-wide access', async () => {
    actions.getClientBucketUsage.mockResolvedValue([{ contract_line_id: 'line', service_id: 'service' }]);
    render(<BillingOverview />);
    expect(await screen.findByText('bucket-chart')).toBeInTheDocument();
    for (const name of usageTabs) expect(screen.getByRole('tab', { name })).toBeInTheDocument();
  });

  it.each(['rejected', 'unavailable'])('exposes Payment Methods when the first profile is %s and a later profile is enabled', async (firstResult) => {
    actions.getPortalBillingProfiles.mockResolvedValue([{ billingProfileId: 'first' }, { billingProfileId: 'second' }]);
    actions.getClientPortalAutopayProfile.mockImplementation(async (id: string) => {
      if (id === 'second') return { enabled: true };
      if (firstResult === 'rejected') throw new Error('Unexpected read failure');
      return { enabled: false, status: 'unavailable' };
    });

    render(<BillingOverview />);

    expect(await screen.findByRole('tab', { name: 'tabs.paymentMethods' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'tabs.invoices' })).toBeInTheDocument();
  });

  it('reports a genuine bucket load error instead of crashing', async () => {
    actions.getClientBucketUsage.mockResolvedValue({ actionError: 'Could not load' });
    const { container } = render(<BillingOverview />);
    expect(await screen.findByText('Could not load')).toBeInTheDocument();
    expect(container.querySelector('#billing-overview-content')).not.toBeNull();
  });
});
