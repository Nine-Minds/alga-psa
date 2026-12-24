import { csvFilename, type CsvDocument } from '@alga-psa/ui/lib/csv';
import type { ContractRevenue, ContractExpiration, BucketUsage, HourBlockUsage, ContractReportSummary } from '../actions/contractReportActions';

/**
 * How a contract's monthly figure is earned. The amount column alone misstates
 * a usage contract: a purely usage-billed contract has a fixed recurring of
 * zero and a mixed one shows only its fixed part, so the screen and the print
 * view label both cases. The emailed attachment says the same thing in its own
 * column, keeping the amount numeric for spreadsheets.
 */
function billingBasis(
  hasVariableUsage: boolean,
  fixedCents: number,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (!hasVariableUsage) return t('contractReports.table.fixedOnly', { defaultValue: 'Fixed' });
  return fixedCents === 0
    ? t('contractReports.table.variableUsage', { defaultValue: 'Variable usage' })
    : t('contractReports.table.fixedPlusVariableUsage', { defaultValue: 'Fixed + variable usage' });
}

/** Every contract table the screen shows, each as its own block in one file. */
export function buildContractReportsCsv(
  data: {
    revenueData: ContractRevenue[];
    expirationData: ContractExpiration[];
    bucketUsageData: BucketUsage[];
    hourBlockUsageData: HourBlockUsage[];
    summary: ContractReportSummary;
  },
  t: (key: string, options?: Record<string, unknown>) => string,
): CsvDocument {
  return {
    filename: csvFilename(['contract-reports']),
    sections: [
      {
        title: t('reportsPage.reportCatalog.contractReports.title', { defaultValue: 'Contract reports' }),
        headers: [
          t('reportsPage.table.metric', { defaultValue: 'Metric' }),
          t('reportsPage.table.value', { defaultValue: 'Value' }),
        ],
        rows: [
          [
            t('contractReports.summary.activeContracts.title', { defaultValue: 'Active contracts' }),
            data.summary.activeContractCount,
          ],
          [
            t('contractReports.summary.renewalDecisions.title', { defaultValue: 'Renewal decisions due' }),
            data.summary.atRiskDecisionCount,
          ],
          ...data.summary.fixedMrrByCurrency.map((amount) => [
            `${t('contractReports.summary.totalMRR.title', { defaultValue: 'Fixed MRR' })} (${amount.currencyCode})`,
            amount.totalCents / 100,
          ]),
          ...data.summary.ytdRevenueByCurrency.map((amount) => [
            `${t('contractReports.summary.ytdRevenue.title', { defaultValue: 'YTD revenue' })} (${amount.currencyCode})`,
            amount.totalCents / 100,
          ]),
          // The same caveat the summary card carries: fixed MRR excludes usage.
          ...(data.summary.variableUsageContractCount > 0 ? [[
            t('contractReports.summary.totalMRR.variableUsageNote', {
              count: data.summary.variableUsageContractCount,
              defaultValue: '{{count}} active contracts also bill variable usage (not included)',
            }),
            data.summary.variableUsageContractCount,
          ]] : []),
        ],
      },
      {
        title: t('contractReports.tabs.revenue', { defaultValue: 'Contract revenue' }),
        headers: [
          t('reportsPage.table.contract', { defaultValue: 'Contract' }),
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.currency', { defaultValue: 'Currency' }),
          t('reportsPage.table.monthlyRecurring', { defaultValue: 'Monthly recurring' }),
          t('contractReports.table.billingBasis', { defaultValue: 'Billing basis' }),
          t('reportsPage.table.billedYtd', { defaultValue: 'Billed YTD' }),
          t('reportsPage.table.status', { defaultValue: 'Status' }),
        ],
        rows: data.revenueData.map((row) => [
          row.contract_name,
          row.client_name,
          row.currency_code,
          row.monthly_recurring / 100,
          billingBasis(Boolean(row.has_variable_usage), row.monthly_recurring, t),
          row.total_billed_ytd / 100,
          t(`contractReports.statusValues.${row.status}`, {
            defaultValue: row.status.charAt(0).toUpperCase() + row.status.slice(1),
          }),
        ]),
      },
      {
        title: t('contractReports.tabs.expiration', { defaultValue: 'Expiration' }),
        headers: [
          t('reportsPage.table.contract', { defaultValue: 'Contract' }),
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.endDate', { defaultValue: 'End date' }),
          t('reportsPage.table.daysUntil', { defaultValue: 'Days until' }),
          t('reportsPage.table.currency', { defaultValue: 'Currency' }),
          t('reportsPage.table.monthlyValue', { defaultValue: 'Monthly value' }),
          t('contractReports.table.billingBasis', { defaultValue: 'Billing basis' }),
        ],
        rows: data.expirationData.map((row) => [
          row.contract_name,
          row.client_name,
          row.end_date,
          row.days_until_expiration,
          row.currency_code,
          row.monthly_value / 100,
          billingBasis(Boolean(row.has_variable_usage), row.monthly_value, t),
        ]),
      },
      {
        title: t('contractReports.tabs.bucketUsage', { defaultValue: 'Bucket hours' }),
        headers: [
          t('reportsPage.table.contract', { defaultValue: 'Contract' }),
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.totalHours', { defaultValue: 'Total hours' }),
          t('reportsPage.table.usedHours', { defaultValue: 'Used hours' }),
          t('reportsPage.table.remainingHours', { defaultValue: 'Remaining hours' }),
          t('reportsPage.table.utilization', { defaultValue: 'Utilization' }),
          t('reportsPage.table.overageHours', { defaultValue: 'Overage hours' }),
        ],
        rows: data.bucketUsageData.map((row) => [
          row.contract_name,
          row.client_name,
          row.total_hours,
          row.used_hours,
          row.remaining_hours,
          row.utilization_percentage,
          row.overage_hours,
        ]),
      },
      {
        title: t('reportsPage.sections.hourBlockUsage', { defaultValue: 'Hour block usage' }),
        headers: [
          t('reportsPage.table.client', { defaultValue: 'Client' }),
          t('reportsPage.table.totalHours', { defaultValue: 'Total hours' }),
          t('reportsPage.table.usedHours', { defaultValue: 'Used hours' }),
          t('reportsPage.table.remainingHours', { defaultValue: 'Remaining hours' }),
        ],
        rows: data.hourBlockUsageData.map((row) => [
          row.client_name,
          row.total_hours,
          row.used_hours,
          row.remaining_hours,
        ]),
      },
    ],
  };
}
