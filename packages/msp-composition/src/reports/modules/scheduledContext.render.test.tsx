import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/billing/components/billing-dashboard/reports/SpendByBillingProfileReport', () => ({ SpendByBillingProfileReport: (props: unknown) => <pre data-testid="report-query">{JSON.stringify(props)}</pre> }));
vi.mock('@alga-psa/surveys/components/dashboard/SurveyDashboardView', () => ({ default: (props: unknown) => <pre data-testid="report-query">{JSON.stringify(props)}</pre> }));
vi.mock('@alga-psa/surveys/components/analytics/SurveyAnalyticsView', () => ({ default: (props: unknown) => <pre data-testid="report-query">{JSON.stringify(props)}</pre> }));
vi.mock('@alga-psa/inventory/components/GhostUsageReport', () => ({ GhostUsageReport: (props: unknown) => <pre data-testid="report-query">{JSON.stringify(props)}</pre> }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: ({ selectedClientId }: any) => <div data-testid="selected-client">{selectedClientId}</div> }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (key: string, options: any) => options?.defaultValue ?? key }) }));
import Spend from './SpendByBillingProfileReport';
import Dashboard from './CsatDashboardReport';
import Analytics from './CsatAnalyticsReport';
import Ghost from './InventoryGhostUsageReport';
import { parseReportLinkContext, serializeReportLinkContext } from '@alga-psa/reporting/lib/schedulable/reportLinkContext';
const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const range = { from: '2026-11-01', to: '2026-11-30' };
afterEach(cleanup);

it('opens spend for the scheduled client with comparison already selected', () => {
  const context = parseReportLinkContext('spend-by-billing-profile', serializeReportLinkContext({ clientId: id, filters: { compare: true } }));
  render(<Spend range={range} context={context} />);
  expect(screen.getByTestId('selected-client').textContent).toBe(id);
  expect(JSON.parse(screen.getByTestId('report-query').textContent!)).toMatchObject({ clientId: id, initialCompare: true, hostedRange: range });
});

it.each([['csat-dashboard', Dashboard], ['csat-analytics', Analytics]] as const)('restores technician and template for %s', (reportId, Component) => {
  const filters = { technicianId: id, templateId: other };
  render(<Component range={range} context={parseReportLinkContext(reportId, serializeReportLinkContext({ filters }))} />);
  expect(JSON.parse(screen.getByTestId('report-query').textContent!)).toMatchObject({ filters, hostedRange: range });
});

it('preserves all selected boards and categories for ghost usage', () => {
  const filters = { boardIds: [id, other], categoryIds: [other, id] };
  render(<Ghost range={range} context={parseReportLinkContext('inventory-ghost-usage', serializeReportLinkContext({ filters }))} />);
  expect(JSON.parse(screen.getByTestId('report-query').textContent!)).toMatchObject({ initialFilters: filters, hostedRange: range });
});
