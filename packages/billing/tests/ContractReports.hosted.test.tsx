/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const getContractRevenueReport = vi.hoisted(() => vi.fn());
const getContractExpirationReport = vi.hoisted(() => vi.fn());
const getBucketUsageReport = vi.hoisted(() => vi.fn());
const getHourBlockUsageReport = vi.hoisted(() => vi.fn());
const getContractReportSummary = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/billing/actions/contractReportActions', () => ({
  getContractRevenueReport: (...args: unknown[]) => getContractRevenueReport(...args),
  getContractExpirationReport: (...args: unknown[]) => getContractExpirationReport(...args),
  getBucketUsageReport: (...args: unknown[]) => getBucketUsageReport(...args),
  getHourBlockUsageReport: (...args: unknown[]) => getHourBlockUsageReport(...args),
  getContractReportSummary: (...args: unknown[]) => getContractReportSummary(...args),
}));

// The Profitability tab is imported statically; this suite is about the frame, not that report.
vi.mock('../src/components/billing-dashboard/reports/ProfitabilityReport', () => ({
  default: () => <div data-testid="profitability-tab" />,
}));

// The saved column-visibility preference reaches next-auth; the frame does not need it.
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({ value: null, setValue: vi.fn() }),
}));

const stubT = (key: string, options?: Record<string, unknown>) => {
  const template = (options?.defaultValue as string | undefined) ?? key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
  useTranslation: () => ({ t: stubT }),
  useFormatters: () => ({
    formatCalendarDate: (day: string) => day,
    formatDate: (day: string) => String(day),
    formatNumber: (value: number) => String(value),
    formatCurrency: (value: number) => String(value),
    locale: 'en',
  }),
}));

const ContractReports = (await import('../src/components/billing-dashboard/reports/ContractReports'))
  .default;

beforeEach(() => {
  getContractRevenueReport.mockResolvedValue([]);
  getContractExpirationReport.mockResolvedValue([]);
  getBucketUsageReport.mockResolvedValue([]);
  getHourBlockUsageReport.mockResolvedValue([]);
  getContractReportSummary.mockResolvedValue({
    fixedMrrByCurrency: [],
    ytdRevenueByCurrency: [],
    activeAssignmentCount: 0,
    atRiskDecisionCount: 0,
    variableUsageContractCount: 0,
  });
});

afterEach(() => {
  vi.clearAllMocks();
  cleanup();
});

/**
 * The contract book is mounted in the reports hub, so it has to honour the hosted contract.
 *
 * Hosted, the hub's header already carries the report's title and its Print button; the component
 * repeating both printed "Contract Reports" twice down the pane with two Print buttons under it. The
 * billing Reports tab is unchanged, which is the other half of the promise.
 */
describe('ContractReports hosted in the reports hub', () => {
  it('leaves the heading and the Print button to the hub', async () => {
    render(<ContractReports hostedRange={{ from: '', to: '' }} />);

    await waitFor(() => {
      expect(screen.getByText('Contract Revenue')).toBeTruthy();
    });

    expect(screen.queryByText('Analyze contract performance, revenue, and utilization metrics')).toBeNull();
    expect(document.querySelector('#contract-reports-print')).toBeNull();
  });

  it('keeps both on the billing Reports tab, where nothing else carries them', async () => {
    render(<ContractReports />);

    await waitFor(() => {
      expect(
        screen.getByText('Analyze contract performance, revenue, and utilization metrics'),
      ).toBeTruthy();
    });

    expect(document.querySelector('#contract-reports-print')).toBeTruthy();
  });
});
