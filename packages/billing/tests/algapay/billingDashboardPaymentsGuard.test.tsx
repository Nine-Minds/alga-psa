/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const flagState = vi.hoisted(() => ({ enabled: false }));
const permissionCheckMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams('tab=payments'),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: (key: string) => ({
    enabled: key === 'alga-pay' ? flagState.enabled : false,
    loading: false,
    error: null,
    resolved: true,
  }),
}));

vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: (...args: unknown[]) => permissionCheckMock(...args),
}));

vi.mock('@alga-psa/auth/hooks/useAccountingCapabilities', () => ({
  useAccountingCapabilities: () => ({
    catalogRead: false,
    connectionsManage: false,
    mappingsManage: false,
    exportsExecute: false,
    remoteMutate: false,
    hasAny: false,
    loaded: true,
  }),
}));

vi.mock('../../src/components/billing-dashboard/payments/AlgaPayPaymentsTab', () => ({
  default: () => <button type="button">AlgaPay connection controls</button>,
  AlgaPayAccessDenied: () => (
    <div role="alert">Access denied. You do not have permission to manage AlgaPay payment connections.</div>
  ),
}));

vi.mock('../../src/components/billing-dashboard/accounting/AccountingExportsTab', () => ({
  default: () => null,
  AccountingExportsAccessDenied: () => null,
}));
vi.mock('../../src/components/billing-dashboard/contract-lines/ContractLinesOverview', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/InvoiceTemplates', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/InvoiceTemplateEditor', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/BillingCycles', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/RecurringServicePeriodsTab', () => ({ default: () => null }));
vi.mock('../../src/components/settings/tax/TaxRegionsAndRates', () => ({ TaxRegionsAndRates: () => null }));
vi.mock('../../src/components/billing-dashboard/UsageTracking', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/contracts/TemplatesTab', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/contracts/ClientContractsTab', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/contracts/ContractDetailSwitcher', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/contract-lines/ContractLinePresetTypeRouter', () => ({ ContractLinePresetTypeRouter: () => null }));
vi.mock('../../src/components/billing-dashboard/reports/ContractReports', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/InvoicingHub', () => ({ default: () => null }));
vi.mock('../../src/components/settings/billing/ServiceCatalogManager', () => ({ default: () => null }));
vi.mock('../../src/components/settings/billing/ProductsManager', () => ({ default: () => null }));
vi.mock('../../src/components/settings/billing/ServiceTypeSettings', () => ({ default: () => null }));
vi.mock('../../src/components/settings/billing/ServiceCategoriesSettings', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/quotes/QuotesTab', () => ({
  default: () => <div data-testid="default-quotes-tab">Quotes default view</div>,
}));
vi.mock('../../src/components/billing-dashboard/quotes/QuoteDocumentTemplatesPage', () => ({ default: () => null }));
vi.mock('../../src/components/billing-dashboard/quotes/QuoteTemplatesList', () => ({ default: () => null }));

describe('BillingDashboard Payments direct URL & flag guard (S12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flagState.enabled = false;
    permissionCheckMock.mockResolvedValue([
      { resource: 'algapay', action: 'manage_connection', granted: false },
    ]);
  });

  afterEach(() => cleanup());

  it('falls through to default billing tab and renders no AlgaPay content when alga-pay flag is off', async () => {
    flagState.enabled = false;
    const { default: BillingDashboard } = await import(
      '../../src/components/billing-dashboard/BillingDashboard'
    );

    render(<BillingDashboard initialServices={[]} initialQuery={{ tab: 'payments' }} />);

    expect(screen.getByTestId('default-quotes-tab')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'AlgaPay connection controls' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(permissionCheckMock).not.toHaveBeenCalled();
  });

  it('shows a loading status indicator while permission check is resolving when alga-pay flag is on', async () => {
    flagState.enabled = true;
    permissionCheckMock.mockReturnValue(new Promise(() => {}));
    const { default: BillingDashboard } = await import(
      '../../src/components/billing-dashboard/BillingDashboard'
    );

    render(<BillingDashboard initialServices={[]} initialQuery={{ tab: 'payments' }} />);

    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'AlgaPay connection controls' })).not.toBeInTheDocument();
  });

  it('renders access-denied alert and never mounts connection controls when user lacks algapay:manage_connection', async () => {
    flagState.enabled = true;
    permissionCheckMock.mockResolvedValue([
      { resource: 'algapay', action: 'manage_connection', granted: false },
    ]);
    const { default: BillingDashboard } = await import(
      '../../src/components/billing-dashboard/BillingDashboard'
    );

    render(<BillingDashboard initialServices={[]} initialQuery={{ tab: 'payments' }} />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Access denied');
    });
    expect(screen.queryByRole('button', { name: 'AlgaPay connection controls' })).not.toBeInTheDocument();
  });

  it('mounts AlgaPayPaymentsTab when alga-pay is on and user holds algapay:manage_connection', async () => {
    flagState.enabled = true;
    permissionCheckMock.mockResolvedValue([
      { resource: 'algapay', action: 'manage_connection', granted: true },
    ]);
    const { default: BillingDashboard } = await import(
      '../../src/components/billing-dashboard/BillingDashboard'
    );

    render(<BillingDashboard initialServices={[]} initialQuery={{ tab: 'payments' }} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'AlgaPay connection controls' })).toBeEnabled();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
