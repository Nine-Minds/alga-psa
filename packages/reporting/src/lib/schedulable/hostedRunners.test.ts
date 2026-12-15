import { beforeEach, expect, it, vi } from 'vitest';
import { runHostedReport } from './hostedRunners';
import { renderReportCsv } from './document';
import type { ReportId } from '../../catalog/reportCatalog';

const action = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/sla/actions/slaReportingActions', () => ({ getSlaOverview: action, getSlaTrend: action, getBreachRateByPriority: action, getRecentBreaches: action, getTicketsAtRisk: action }));
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => ({ getSurveyDashboardData: action }));
vi.mock('@alga-psa/billing/actions/contractReportActions', () => ({ getContractRevenueReport: action, getContractExpirationReport: action, getBucketUsageReport: action, getHourBlockUsageReport: action, getContractReportSummary: action }));
vi.mock('@alga-psa/billing/actions/profitabilityReportActions', () => ({ getProfitabilitySummary: action, getClientProfitability: action, getAgreementProfitability: action, getTicketProfitability: action }));
vi.mock('@alga-psa/billing/actions/billingProfileReportActions', () => ({ getSpendByBillingProfile: action }));
vi.mock('@alga-psa/opportunities/actions/reportActions', () => ({ getOpportunityPipelineReport: action }));
vi.mock('@alga-psa/inventory/actions', () => ({ marginReport: action, writeOffReport: action, getGhostUsageReport: action }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({ getServerTranslation: async () => ({ t: (_key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? _key) }) }));

const context = {
  range: { from: '2026-11-01', to: '2026-11-30' }, month: null,
  clientId: '11111111-1111-4111-8111-111111111111', filters: {}, locale: 'en' as const,
  t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
};
const ids: ReportId[] = ['sla', 'csat-dashboard', 'csat-analytics', 'contract-reports', 'profitability',
  'spend-by-billing-profile', 'opportunity-pipeline', 'inventory-margin', 'inventory-write-offs', 'inventory-ghost-usage'];
beforeEach(() => action.mockReset());
it.each(ids)('%s stops the whole document when any underlying action refuses', async (id) => {
  action.mockResolvedValue({ permissionError: 'Permission revoked' });
  expect(await runHostedReport(id, context)).toMatchObject({ ok: false, reason: 'Permission revoked' });
});
it('renders the live inventory columns with spreadsheet-safe customer data', async () => {
  action.mockResolvedValue({ total_revenue_cents: 2000, total_cogs_cents: 1000, total_margin_cents: 1000,
    total_margin_pct: 50, rows: [{ service_name: '=1+1', qty_sold: 2, revenue_cents: 2000, cogs_cents: 1000, margin_cents: 1000, margin_pct: 50 }] });
  const result = await runHostedReport('inventory-margin', context);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(renderReportCsv(result.document)).toContain("'=1+1,2,2000,1000,1000,50");
  expect(action).toHaveBeenCalledWith(context.range);
});
it('passes the selected client and comparison filter with exclusive date boundaries', async () => {
  action.mockResolvedValue({ rows: [{ billingProfileId: 'profile-1', profileName: 'Site A', chargeCount: 2,
    netAmount: 1000, taxAmount: 100, total: 1100, clientDefaultFallbackAmount: 0 }], comparison: { rows: [] } });
  const result = await runHostedReport('spend-by-billing-profile', { ...context, filters: { compare: true } });
  expect(action).toHaveBeenCalledWith({ clientId: context.clientId, periodStart: '2026-11-01', periodEnd: '2026-12-01',
    comparisonPeriodStart: '2026-10-02', comparisonPeriodEnd: '2026-11-01' });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(renderReportCsv(result.document)).toContain('Site A,2,10.00,1.00,11.00,0.00,0.00');
});

const survey = { metrics: { totalInvitations: 3, totalResponses: 2, responseRate: 66.7, averageRating: 4,
  outstandingInvitations: 1, recentNegativeResponses: 0 }, trend: [], distribution: [], recentResponses: [] };
const zero = { revenue: 0, laborCost: 0, materialCost: 0, margin: 0, marginPct: null, totalMinutes: 0 };
it.each([
  ['sla', [{ compliance: { overallRate: 100, responseRate: 100, resolutionRate: 100, totalTickets: 1 } }, [], [], [], []]],
  ['csat-dashboard', [survey]], ['csat-analytics', [survey]],
  ['contract-reports', [[], [], [], [], { activeContractCount: 1, atRiskDecisionCount: 0, fixedMrrByCurrency: [], ytdRevenueByCurrency: [] }]],
  ['profitability', [zero, [], [], []]],
  ['opportunity-pipeline', [{ quarter_label: 'Q4', by_currency: [] }]],
  ['inventory-write-offs', [{ from: '2026-11-01', to: '2026-11-30', total_losses_cents: 0, total_gains_cents: 0, net_cents: 0, rows: [], by_user: [] }]],
  ['inventory-ghost-usage', [{ candidates: [], worklist: [], funnel: {} }]],
] as Array<[ReportId, unknown[]]>)('%s renders the same document sections as its live export', async (id, values) => {
  values.forEach((value) => action.mockResolvedValueOnce(value));
  const result = await runHostedReport(id, context);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(result.document.title).toBeTruthy();
  expect(result.document.tables.length).toBeGreaterThan(0);
  expect(renderReportCsv(result.document)).not.toContain('[object Object]');
});
