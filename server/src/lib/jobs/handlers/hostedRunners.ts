/** Delivery adapters for the reports hosted by feature packages in ReportsHub. */
import type { CsvDocument } from '@alga-psa/ui/lib/csv';
import type { ReportingActionError } from '@alga-psa/reporting/actions/report-actions/reportingActionErrors';
import { inclusiveDayCount } from '@alga-psa/reporting/actions/reportRange';
import type { ReportRunContext, ReportRunResult } from '@alga-psa/reporting/lib/schedulable/runtime';
import { reportActionRefusal } from '@alga-psa/reporting/lib/schedulable/actionRefusal';
import { reportDocumentHeader } from '@alga-psa/reporting/lib/schedulable/header';
import type { HostedReportId } from '@alga-psa/reporting/lib/schedulable/catalog';

interface HostedReportDocument extends CsvDocument {
  notes?: string[];
  currencyCode?: string;
  /** Zero-based monetary columns per section; the CSV amounts are major units. */
  monetaryColumns?: number[][];
}

// Refusals from any section stop the whole document before rendering or delivery.
function payload<T>(value: T | ReportingActionError): T {
  if (reportActionRefusal(value)) throw value;
  return value as T;
}

async function translator(context: ReportRunContext, namespace: string) {
  const { getServerTranslation } = await import('@alga-psa/ui/lib/i18n/serverOnly');
  return (await getServerTranslation(context.locale, namespace)).t;
}

async function documentFor(id: HostedReportId, c: ReportRunContext): Promise<HostedReportDocument> {
  const window = c.range!;
  switch (id) {
    case 'sla': {
      const a = await import('@alga-psa/sla/actions/slaReportingActions');
      const { buildSlaCsv } = await import('@alga-psa/sla/lib/SlaDashboardViewCsv');
      const filters = { dateFrom: window.from, dateTo: window.to };
      const asOf = new Date().toISOString();
      const [overview, trend, breachByPriority, recentBreaches, atRisk] = await Promise.all([
        a.getSlaOverview(filters, asOf), a.getSlaTrend(filters, inclusiveDayCount(window.from, window.to)),
        a.getBreachRateByPriority(filters), a.getRecentBreaches(filters, 10), a.getTicketsAtRisk(10, filters, asOf),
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
      return buildContractReportsCsv({ revenueData: payload(revenue), expirationData: payload(expiration),
        bucketUsageData: payload(bucket), hourBlockUsageData: payload(hours), summary: payload(summary) },
      c.t);
    }
    case 'profitability': {
      const a = await import('@alga-psa/billing/actions/profitabilityReportActions');
      const { buildProfitabilityCsv } = await import('@alga-psa/billing/lib/ProfitabilityReportCsv');
      const { profitabilityWarningItems } = await import('@alga-psa/billing/lib/profitabilityWarnings');
      const range = { startDate: window.from, endDate: window.to };
      const [summary, clients, agreements, tickets] = await Promise.all([
        a.getProfitabilitySummary(range), a.getClientProfitability(range),
        a.getAgreementProfitability(range), a.getTicketProfitability(range),
      ]);
      const data = { summary: payload(summary), clients: payload(clients),
        agreements: payload(agreements), tickets: payload(tickets) };
      const notes = profitabilityWarningItems(data.summary, c.t, c.locale);
      const costHidden = data.summary.costHidden === true;
      if (costHidden) {
        notes.push(c.t('contractReports.profitability.hiddenNotice', {
          defaultValue: 'Cost and margin are hidden by your access rules.',
        }));
      }
      if (data.summary.costRatesConfigured === false) {
        notes.push(c.t('contractReports.profitability.empty.costRates', {
          defaultValue: 'Cost rates are not configured. Labor hours are shown as uncosted until a tenant default or user rate exists.',
        }));
      }
      return { ...buildProfitabilityCsv(data, range, c.t), notes,
        currencyCode: data.summary.currencyCode ?? 'USD',
        // Summary, per-client, per-agreement, per-ticket — the metric block
        // starts one column later once a row names both a client and a scope.
        // Hidden cost cells hold a word, so only revenue stays an amount.
        monetaryColumns: costHidden
          ? [[1], [1], [2], [2]]
          : [[1, 2, 3, 4], [1, 2, 3, 4], [2, 3, 4, 5], [2, 3, 4, 5]],
      };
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
      return { ...buildSpendByProfileCsv(result, range, await translator(c, 'msp/billing')),
        currencyCode: result.currencyCode ?? 'USD', monetaryColumns: [[2, 3, 4, 5, 6]],
      };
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
      const data = payload(await writeOffReport(window));
      return { ...buildWriteOffsCsv(data, (key, fallback) => t(key, { defaultValue: fallback })),
        notes: data.truncated ? [t('writeOffs.truncatedNotice', {
          defaultValue: 'Showing the most recent {{count}} events — the totals above still cover the whole period. Narrow the date range to see everything itemized.',
          count: data.rows.length,
        })] : [],
      };
    }
    case 'inventory-ghost-usage': {
      const { getGhostUsageReport } = await import('@alga-psa/inventory/actions');
      const { buildGhostUsageCsv } = await import('@alga-psa/inventory/lib/GhostUsageReportCsv');
      const t = await translator(c, 'features/inventory');
      const data = payload(await getGhostUsageReport({ ...c.filters, closedFrom: window.from, closedTo: window.to }));
      const csv = buildGhostUsageCsv(data,
        window, (key, fallback) => t(key, { defaultValue: fallback }),
        (iso) => iso ? new Intl.DateTimeFormat(c.locale, { timeZone: c.timeZone ?? 'UTC' }).format(new Date(iso)) : '');
      return { ...csv, notes: data.candidates.length >= data.candidate_cap
        ? [t('ghostUsage.candidatesTitle', { defaultValue: 'Ghost candidates' }) +
          t('ghostUsage.candidateCapNote', { defaultValue: ' (showing first {{cap}})', cap: data.candidate_cap })]
        : [] };
    }
  }
}

export async function runHostedReport(id: HostedReportId, context: ReportRunContext): Promise<ReportRunResult> {
  try {
    const csv = await documentFor(id, context);
    return { ok: true, document: {
      ...reportDocumentHeader(id, context), locale: context.locale,
      metrics: csv.currencyCode ? [{ label: context.t('reportsPage.table.currency', { defaultValue: 'Currency' }), value: csv.currencyCode }] : [],
      notes: [...csv.notes ?? [], ...(id === 'inventory-margin' || id === 'inventory-write-offs'
        ? [context.t('scheduledReports.amountUnits', { defaultValue: 'Amounts are in currency minor units (for example, cents).' })] : [])],
      tables: csv.sections.map((section, sectionIndex) => ({
        title: section.title ?? '', columns: [...section.headers ?? []],
        rows: section.rows.map((row) => row.map((cell, columnIndex) =>
          csv.currencyCode && csv.monetaryColumns?.[sectionIndex]?.includes(columnIndex)
            ? { amount: cell ?? 0, currencyCode: csv.currencyCode } : cell ?? '')),
        emptyMessage: context.t('reportsPage.empty.noData', { defaultValue: 'No data for this report.' }),
      })),
    } };
  } catch (error) {
    const refused = reportActionRefusal(error);
    if (refused) return { ok: false, ...refused };
    throw error;
  }
}
