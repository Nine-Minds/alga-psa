/** Delivery adapters for the reports hosted by feature packages in ReportsHub. */
import type { CsvDocument } from '@alga-psa/ui/lib/csv';
import type { ReportingActionError } from '../../actions/report-actions/reportingActionErrors';
import { inclusiveDayCount } from '../../actions/reportRange';
import type { ReportRunContext, ReportRunResult } from './runtime';
import { reportActionRefusal } from './actionRefusal';
import { reportDocumentHeader } from './header';
import type { ReportId } from '../../catalog/reportCatalog';

// Refusals from any section stop the whole document before rendering or delivery.
function payload<T>(value: T | ReportingActionError): T {
  if (reportActionRefusal(value)) throw value;
  return value as T;
}

async function translator(context: ReportRunContext, namespace: string) {
  const { getServerTranslation } = await import('@alga-psa/ui/lib/i18n/serverOnly');
  return (await getServerTranslation(context.locale, namespace)).t;
}

async function documentFor(id: ReportId, c: ReportRunContext): Promise<CsvDocument> {
  const window = c.range!;
  switch (id) {
    case 'sla': {
      const a = await import('@alga-psa/sla/actions/slaReportingActions');
      const { buildSlaCsv } = await import('@alga-psa/sla/lib/SlaDashboardViewCsv');
      const filters = { dateFrom: window.from, dateTo: window.to };
      const [overview, trend, breachByPriority, recentBreaches, atRisk] = await Promise.all([
        a.getSlaOverview(filters), a.getSlaTrend(filters, inclusiveDayCount(window.from, window.to)),
        a.getBreachRateByPriority(filters), a.getRecentBreaches(filters, 10), a.getTicketsAtRisk(10),
      ]);
      return buildSlaCsv({ overview: payload(overview), trend: payload(trend), breachByPriority: payload(breachByPriority),
        recentBreaches: payload(recentBreaches), atRisk: payload(atRisk) }, `${window.from}-${window.to}`, c.t);
    }
    case 'csat-dashboard':
    case 'csat-analytics': {
      const { getSurveyDashboardData } = await import('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions');
      const result = payload(await getSurveyDashboardData({ ...c.filters, startDate: window.from, endDate: window.to }));
      const t = await translator(c, 'msp/surveys');
      if (id === 'csat-dashboard') {
        const { buildSurveyDashboardCsv } = await import('@alga-psa/surveys/lib/SurveyDashboardViewCsv');
        return buildSurveyDashboardCsv(result, t);
      }
      const { buildSurveyAnalyticsCsv } = await import('@alga-psa/surveys/lib/SurveyAnalyticsViewCsv');
      return buildSurveyAnalyticsCsv(result, t);
    }
    case 'contract-reports': {
      const a = await import('@alga-psa/billing/actions/contractReportActions');
      const { buildContractReportsCsv } = await import('@alga-psa/billing/lib/ContractReportsCsv');
      const [revenue, expiration, bucket, hours, summary] = await Promise.all([
        a.getContractRevenueReport(), a.getContractExpirationReport(), a.getBucketUsageReport(),
        a.getHourBlockUsageReport(), a.getContractReportSummary(),
      ]);
      const billing = await translator(c, 'msp/billing');
      return buildContractReportsCsv({ revenueData: payload(revenue), expirationData: payload(expiration),
        bucketUsageData: payload(bucket), hourBlockUsageData: payload(hours), summary: payload(summary) },
      (key, options) => key.startsWith('reportsPage.') ? c.t(key, options) : billing(key, options));
    }
    case 'profitability': {
      const a = await import('@alga-psa/billing/actions/profitabilityReportActions');
      const { buildProfitabilityCsv } = await import('@alga-psa/billing/lib/ProfitabilityReportCsv');
      const range = { startDate: window.from, endDate: window.to };
      const [summary, clients, agreements, tickets] = await Promise.all([
        a.getProfitabilitySummary(range), a.getClientProfitability(range),
        a.getAgreementProfitability(range), a.getTicketProfitability(range),
      ]);
      return buildProfitabilityCsv({ summary: payload(summary), clients: payload(clients),
        agreements: payload(agreements), tickets: payload(tickets) }, range, c.t);
    }
    case 'spend-by-billing-profile': {
      const { getSpendByBillingProfile } = await import('@alga-psa/billing/actions/billingProfileReportActions');
      const { buildSpendByProfileCsv } = await import('@alga-psa/billing/lib/SpendByBillingProfileReportCsv');
      // This action takes an exclusive upper bound; relative ranges are inclusive.
      const end = new Date(`${window.to}T00:00:00Z`);
      end.setUTCDate(end.getUTCDate() + 1);
      const range = { start: window.from, end: end.toISOString().slice(0, 10) };
      const previousStart = new Date(`${window.from}T00:00:00Z`);
      previousStart.setUTCDate(previousStart.getUTCDate() - inclusiveDayCount(window.from, window.to));
      const result = payload(await getSpendByBillingProfile({ clientId: c.clientId!, periodStart: range.start, periodEnd: range.end,
        ...(c.filters.compare ? { comparisonPeriodStart: previousStart.toISOString().slice(0, 10), comparisonPeriodEnd: range.start } : {}),
      }));
      return buildSpendByProfileCsv(result, range, await translator(c, 'msp/billing'));
    }
    case 'opportunity-pipeline': {
      const { getOpportunityPipelineReport } = await import('@alga-psa/opportunities/actions/reportActions');
      const { buildPipelineCsv } = await import('@alga-psa/opportunities/lib/OpportunityReportsViewCsv');
      return buildPipelineCsv(payload(await getOpportunityPipelineReport()), await translator(c, 'msp/opportunities'));
    }
    case 'inventory-margin': {
      const { marginReport } = await import('@alga-psa/inventory/actions');
      const { buildMarginCsv } = await import('@alga-psa/inventory/lib/MarginReportCsv');
      const t = await translator(c, 'features/inventory');
      return buildMarginCsv(payload(await marginReport(window)), window, (key, fallback) => t(key, { defaultValue: fallback }));
    }
    case 'inventory-write-offs': {
      const { writeOffReport } = await import('@alga-psa/inventory/actions');
      const { buildWriteOffsCsv } = await import('@alga-psa/inventory/lib/WriteOffsReportCsv');
      const t = await translator(c, 'features/inventory');
      return buildWriteOffsCsv(payload(await writeOffReport(window)), (key, fallback) => t(key, { defaultValue: fallback }));
    }
    case 'inventory-ghost-usage': {
      const { getGhostUsageReport } = await import('@alga-psa/inventory/actions');
      const { buildGhostUsageCsv } = await import('@alga-psa/inventory/lib/GhostUsageReportCsv');
      const t = await translator(c, 'features/inventory');
      return buildGhostUsageCsv(payload(await getGhostUsageReport({ ...c.filters, closedFrom: window.from, closedTo: window.to })),
        window, (key, fallback) => t(key, { defaultValue: fallback }),
        (iso) => iso ? new Intl.DateTimeFormat(c.locale, { timeZone: 'UTC' }).format(new Date(iso)) : '');
    }
    default: throw new Error(`No delivery adapter for ${id}`);
  }
}

export async function runHostedReport(id: ReportId, context: ReportRunContext): Promise<ReportRunResult> {
  try {
    const csv = await documentFor(id, context);
    return { ok: true, document: {
      ...reportDocumentHeader(id, context), metrics: [],
      notes: id === 'inventory-margin' || id === 'inventory-write-offs'
        ? [context.t('scheduledReports.amountUnits', { defaultValue: 'Amounts are in currency minor units (for example, cents).' })] : [],
      tables: csv.sections.map((section) => ({
        title: section.title ?? '', columns: [...section.headers ?? []],
        rows: section.rows.map((row) => row.map((cell) => cell ?? '')),
        emptyMessage: context.t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' }),
      })),
    } };
  } catch (error) {
    const refused = reportActionRefusal(error);
    if (refused) return { ok: false, ...refused };
    throw error;
  }
}
