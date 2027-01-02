// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

/**
 * CSV for the six hub reports whose builders live in the packages that own them.
 *
 * `reportCsv.test.ts` covers the seven modules in this package; together they are every report the hub
 * offers a CSV for, so "CSV everywhere" is asserted rather than assumed. Only the pure builders are
 * exercised — the action modules are stubbed so no server-action import chain is pulled in.
 */

vi.mock('@alga-psa/sla/actions/slaReportingActions', () => ({
  getBreachRateByPriority: vi.fn(),
  getRecentBreaches: vi.fn(),
  getSlaOverview: vi.fn(),
  getSlaTrend: vi.fn(),
  getTicketsAtRisk: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/contractReportActions', () => ({
  getContractRevenueReport: vi.fn(),
  getContractExpirationReport: vi.fn(),
  getBucketUsageReport: vi.fn(),
  getHourBlockUsageReport: vi.fn(),
  getContractReportSummary: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/profitabilityReportActions', () => ({
  getAgreementProfitability: vi.fn(),
  getClientProfitability: vi.fn(),
  getProfitabilitySummary: vi.fn(),
  getTicketProfitability: vi.fn(),
}));
vi.mock('@alga-psa/opportunities/actions/reportActions', () => ({
  getOpportunityPipelineReport: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/billingProfileReportActions', () => ({
  getSpendByBillingProfile: vi.fn(),
  getChargesForBillingProfile: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getClientBillingProfilesForBilling: vi.fn(),
}));
vi.mock('@alga-psa/reporting/actions/report-actions/getDeferredRevenueReport', () => ({
  getDeferredRevenueReport: vi.fn(),
}));
// ContractReports reaches next-auth through the saved-column preference hook; the builder does not need it.
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: () => ({ value: null, setValue: vi.fn() }),
}));

import { toCsv } from '@alga-psa/ui/lib/csv';
import { buildSlaCsv, type SlaDashboardData } from '@alga-psa/sla/components/dashboard/SlaDashboardView';
import { buildContractReportsCsv } from '@alga-psa/billing/components/billing-dashboard/reports/ContractReports';
import { buildProfitabilityCsv } from '@alga-psa/billing/components/billing-dashboard/reports/ProfitabilityReport';
import { buildPipelineCsv } from '@alga-psa/opportunities/components/reports/OpportunityReportsView';
import { buildSpendByProfileCsv } from '@alga-psa/billing/components/billing-dashboard/reports/SpendByBillingProfileReport';
import { buildDeferredRevenueCsv } from '@alga-psa/reporting/components/deferred-revenue/DeferredRevenueReport';

/**
 * The English fallback with its placeholders filled, so assertions read as the shipped UI does. Both
 * i18next call shapes are honoured — `t(key, 'Fallback')` and `t(key, { defaultValue })` — because the
 * builders use both.
 */
const t = (key: string, options?: Record<string, unknown> | string) => {
  if (typeof options === 'string') return options;
  const template = (options?.defaultValue as string | undefined) ?? key;
  if (!options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};

describe('SLA attainment CSV', () => {
  const data = {
    overview: {
      compliance: {
        overallRate: 92.5,
        responseRate: 95,
        resolutionRate: 90,
        totalTickets: 40,
      },
    },
    trend: [{ date: '2026-12-01', complianceRate: 91.2 }],
    breachByPriority: [
      { dimensionId: 'p1', dimensionName: 'High', totalTickets: 10, breachedCount: 3, breachRate: 30 },
    ],
    recentBreaches: [
      { ticketNumber: 'T-1001', ticketTitle: 'Mail down', companyName: 'Acme', breachedAt: '2026-12-02' },
    ],
    atRisk: [
      { ticketNumber: 'T-1002', ticketTitle: 'Printer jam', companyName: 'Globex', dueAt: '2026-12-03' },
    ],
  } as unknown as SlaDashboardData;

  it('exports the compliance headline, the breach split, the trend and both tables', () => {
    const csv = toCsv(buildSlaCsv(data, '30d', t));

    expect(csv).toContain('Overall compliance %,92.5');
    expect(csv).toContain('Resolution compliance %,90');
    expect(csv).toContain('Tracked tickets,40');
    expect(csv).toContain('High,10,3,30');
    expect(csv).toContain('2026-12-01,91.2');
    expect(csv).toContain('T-1002,Printer jam,Globex,2026-12-03');
    expect(csv).toContain('T-1001,Mail down,Acme,2026-12-02');
  });

  it('names the file after the window that was on screen', () => {
    expect(buildSlaCsv(data, '7d', t).filename).toBe('sla-attainment-7d');
  });

  it('exports zeroes rather than blanks when the overview never loaded', () => {
    expect(toCsv(buildSlaCsv({ ...data, overview: null }, '30d', t))).toContain('Overall compliance %,0');
  });
});

describe('contract reports CSV', () => {
  const data = {
    summary: {
      activeContractCount: 7,
      atRiskDecisionCount: 2,
      fixedMrrByCurrency: [{ currencyCode: 'USD', totalCents: 450000 }],
      ytdRevenueByCurrency: [{ currencyCode: 'USD', totalCents: 1200000 }],
      variableUsageContractCount: 1,
    },
    revenueData: [
      {
        contract_name: 'Managed Care',
        client_id: 'c1',
        client_name: 'Acme',
        currency_code: 'USD',
        monthly_recurring: 250000,
        total_billed_ytd: 900000,
        status: 'active',
        has_variable_usage: false,
      },
    ],
    expirationData: [
      {
        contract_name: 'Backup Plus',
        client_id: 'c2',
        client_name: 'Globex',
        end_date: '2027-01-31',
        days_until_expiration: 57,
        currency_code: 'USD',
        monthly_value: 80000,
        has_variable_usage: false,
      },
    ],
    bucketUsageData: [
      {
        contract_name: 'Block 20',
        client_id: 'c1',
        client_name: 'Acme',
        total_hours: 20,
        used_hours: 13,
        remaining_hours: 7,
        utilization_percentage: 65,
        overage_hours: 0,
      },
    ],
    hourBlockUsageData: [
      {
        block_id: 'b1',
        client_id: 'c2',
        client_name: 'Globex',
        total_hours: 10,
        used_hours: 4,
        remaining_hours: 6,
      },
    ],
  } as unknown as Parameters<typeof buildContractReportsCsv>[0];

  it('exports the summary in major units plus all four tables', () => {
    const csv = toCsv(buildContractReportsCsv(data, t));

    expect(csv).toContain('Active contracts,7');
    expect(csv).toContain('Renewal decisions due,2');
    // Minor units are converted once, in the builder, so the file matches the screen.
    expect(csv).toContain('Fixed MRR (USD),4500');
    expect(csv).toContain('YTD revenue (USD),12000');
    expect(csv).toContain('Managed Care,Acme,USD,2500,Fixed,9000,Active');
    expect(csv).toContain('Backup Plus,Globex,2027-01-31,57,USD,800,Fixed');
    expect(csv).toContain('Block 20,Acme,20,13,7,65,0');
    expect(csv).toContain('Globex,10,4,6');
    expect(buildContractReportsCsv(data, t).filename).toBe('contract-reports');
  });

  /**
   * The amount column alone lies about usage billing: a purely usage-billed
   * contract has a fixed recurring of zero. The screen and the print view both
   * label it, so the emailed file must too.
   */
  it('names the billing basis of usage-billed contracts and repeats the MRR caveat', () => {
    const usage = {
      ...data,
      revenueData: [
        { ...data.revenueData[0], contract_name: 'Usage Only', monthly_recurring: 0, has_variable_usage: true },
        { ...data.revenueData[0], contract_name: 'Mixed', has_variable_usage: true },
      ],
      expirationData: [{ ...data.expirationData[0], monthly_value: 0, has_variable_usage: true }],
    } as unknown as Parameters<typeof buildContractReportsCsv>[0];

    const csv = toCsv(buildContractReportsCsv(usage, t));

    expect(csv).toContain('Usage Only,Acme,USD,0,Variable usage,9000,Active');
    expect(csv).toContain('Mixed,Acme,USD,2500,Fixed + variable usage,9000,Active');
    expect(csv).toContain('Backup Plus,Globex,2027-01-31,57,USD,0,Variable usage');
    expect(csv).toContain('1 active contracts also bill variable usage (not included),1');
  });

  it('leaves the usage caveat out when no contract bills usage', () => {
    const noUsage = {
      ...data,
      summary: { ...data.summary, variableUsageContractCount: 0 },
    } as unknown as Parameters<typeof buildContractReportsCsv>[0];

    expect(toCsv(buildContractReportsCsv(noUsage, t))).not.toContain('also bill variable usage');
  });
});

describe('profitability CSV', () => {
  const metrics = {
    revenue: 500000,
    write_downs: 0,
    laborCost: 200000,
    materialCost: 50000,
    margin: 250000,
    marginPct: 50,
    totalMinutes: 390,
    effectiveHourlyRate: null,
    uncostedMinutes: 0,
    unattributedMinutes: 0,
  };
  const range = { startDate: '2026-11-01', endDate: '2026-11-30' };
  const data = {
    summary: { ...metrics, costRatesConfigured: true, currencyCode: 'USD' },
    clients: [{ ...metrics, clientId: 'c1', clientName: 'Acme' }],
    agreements: [
      { ...metrics, clientId: 'c1', clientName: 'Acme', contractName: 'Managed Care', lines: [] },
    ],
    tickets: [],
  } as unknown as Parameters<typeof buildProfitabilityCsv>[0];

  it('exports the total, the per-client and the per-agreement rows with hours rounded', () => {
    const csv = toCsv(buildProfitabilityCsv(data, range, t));

    // revenue/labour/material/margin in major units, margin %, then hours (390 min -> 6.5 h).
    expect(csv).toContain('Total,5000,2000,500,2500,50,6.5');
    expect(csv).toContain('Acme,5000,2000,500,2500,50,6.5');
    expect(csv).toContain('Acme,Managed Care,5000,2000,500,2500,50,6.5');
    expect(csv).toContain('Profitability by client');
  });

  it('writes Hidden in the cost columns when the server withheld them', () => {
    const withheld = {
      ...metrics, laborCost: null, materialCost: null, margin: null, marginPct: null, costHidden: true,
    };
    const csv = toCsv(buildProfitabilityCsv({
      summary: { ...withheld, costRatesConfigured: null, currencyCode: 'USD' },
      clients: [{ ...withheld, clientId: 'c1', clientName: 'Acme' }],
      agreements: [],
      tickets: [],
    } as unknown as Parameters<typeof buildProfitabilityCsv>[0], range, t));

    expect(csv).toContain('Total,5000,Hidden,Hidden,Hidden,Hidden,6.5');
    expect(csv).toContain('Acme,5000,Hidden,Hidden,Hidden,Hidden,6.5');
  });

  it('leaves the margin percentage blank when there is no revenue to divide by', () => {
    const noRevenue = {
      ...data,
      clients: [{ ...metrics, marginPct: null, clientId: 'c2', clientName: 'Globex' }],
    } as unknown as Parameters<typeof buildProfitabilityCsv>[0];

    expect(toCsv(buildProfitabilityCsv(noRevenue, range, t))).toContain('Globex,5000,2000,500,2500,,6.5');
  });

  it('names the file after the range it was read with', () => {
    expect(buildProfitabilityCsv(data, range, t).filename).toBe('profitability-2026-11-01-2026-11-30');
  });

  /** The screen and the print view both end on tickets; the attachment used to drop them. */
  it('exports the ticket rows with their attribution', () => {
    const withTickets = {
      ...data,
      tickets: [{
        ...metrics,
        ticketId: 't1',
        ticketNumber: '1042',
        title: 'Mail flow',
        clientId: 'c1',
        clientName: 'Acme',
        attribution: 'allocated',
        billableMinutes: 390,
        uncosted: true,
      }],
    } as unknown as Parameters<typeof buildProfitabilityCsv>[0];

    const csv = toCsv(buildProfitabilityCsv(withTickets, range, t));

    expect(csv).toContain('Tickets');
    expect(csv).toContain('#1042 Mail flow,Acme,5000,2000,500,2500,50,6.5,Allocated (uncosted)');
  });

  /**
   * Names the product invented are translated through their key; a name the
   * customer chose is printed as it stands, even when it reads like ours.
   */
  it('translates invented client and agreement names but never customer names', () => {
    const translate = (key: string, options?: Record<string, unknown> | string) =>
      typeof options === 'string' ? options : `de:${key}`;
    const invented = {
      ...data,
      clients: [
        { ...metrics, clientId: null, clientName: 'No client', clientNameKey: 'contractReports.profitability.fallbacks.noClient' },
        { ...metrics, clientId: 'c9', clientName: 'No client' },
      ],
      agreements: [{
        ...metrics,
        clientId: 'c1',
        clientName: 'Acme',
        contractName: 'Ad-hoc / manual',
        contractNameKey: 'contractReports.profitability.fallbacks.adHocAgreement',
        rowType: 'ad_hoc',
        lines: [],
      }],
      tickets: [],
    } as unknown as Parameters<typeof buildProfitabilityCsv>[0];

    const csv = toCsv(buildProfitabilityCsv(invented, range, translate));

    expect(csv).toContain('de:contractReports.profitability.fallbacks.noClient,5000');
    expect(csv).toContain('No client,5000');
    expect(csv).toContain('de:contractReports.profitability.fallbacks.adHocAgreement,5000');
  });
});

describe('opportunity pipeline CSV', () => {
  const report = {
    quarter_label: 'Q4-2026',
    by_currency: [
      {
        currency_code: 'USD',
        open_count: 5,
        open_mrr_cents: 300000,
        open_one_time_cents: 150000,
        weighted_mrr_cents: 120000,
        weighted_one_time_cents: 60000,
        closing_30d_count: 2,
        won_quarter_count: 1,
        won_quarter_mrr_cents: 50000,
        by_stage: [
          { stage: 'qualified', opportunity_count: 3, mrr_cents: 180000, one_time_cents: 90000, rate: 0.2, weighted_mrr_cents: 36000, weighted_one_time_cents: 18000 },
        ],
      },
    ],
  } as unknown as Parameters<typeof buildPipelineCsv>[0];

  it('exports the per-currency totals and the stage rows behind them', () => {
    const csv = toCsv(buildPipelineCsv(report, t));

    expect(csv).toContain('USD,5,3000,1500,1200,600,2,1,500');
    expect(csv).toContain('By stage');
    // Stage labels are translated in the file, so it reads the way the screen does.
    expect(csv).toContain('USD,Qualified,3,1800,900');
    expect(buildPipelineCsv(report, t).filename).toBe('opportunity-pipeline-q4-2026');
  });
});

describe('deferred revenue CSV', () => {
  const movement = (closing: number) => ({
    opening: 0,
    issued: closing,
    applied: 0,
    expired: 0,
    adjustments: 0,
    closing,
  });
  const report = {
    month: '2026-11',
    notes: [],
    sections: [
      {
        currencyCode: 'USD',
        clients: [
          {
            clientId: 'c1',
            clientName: 'Acme',
            currencyCode: 'USD',
            credits: movement(120000),
            hours: movement(600),
            total: movement(120600),
          },
        ],
      },
      {
        currencyCode: 'EUR',
        clients: [
          {
            clientId: 'c2',
            clientName: 'Globex',
            currencyCode: 'EUR',
            credits: movement(5000),
            hours: movement(0),
            total: movement(5000),
          },
        ],
      },
    ],
  } as unknown as Parameters<typeof buildDeferredRevenueCsv>[0];

  it('exports one row per client and currency, across every currency section', () => {
    const csv = toCsv(buildDeferredRevenueCsv(report, '2026-11', t));

    expect(csv).toContain('Acme,USD,0,120000,0,0,0,120000,0,600,0,0,600,120600');
    expect(csv).toContain('Globex,EUR,0,5000,0,0,0,5000,0,0,0,0,0,5000');
    expect(csv).toContain('Client,Currency,credits.opening');
    expect(buildDeferredRevenueCsv(report, '2026-11', t).filename).toBe('deferred-revenue-2026-11');
  });
});

describe('spend by billing profile CSV', () => {
  const profile = (name: string, total: number, fallback = 0) => ({
    billingProfileId: name.toLowerCase(),
    profileName: name,
    isDefaultProfile: false,
    netAmount: total,
    taxAmount: 0,
    total,
    chargeCount: 2,
    clientDefaultFallbackAmount: fallback,
  });
  const range = { start: '2026-10-01', end: '2026-11-01' };
  const result = {
    rows: [profile('Head office', 150000), profile('Warehouse', 40000, 40000)],
    currencyCode: 'USD',
    periodStart: range.start,
    periodEnd: range.end,
  } as unknown as Parameters<typeof buildSpendByProfileCsv>[0];

  it('exports a row per profile, in major units, with the unattributed share', () => {
    const csv = toCsv(buildSpendByProfileCsv(result, range, t));

    expect(csv).toContain('Billing profile,Charges,Net,Tax,Total');
    expect(csv).toContain('Head office,2,1500.00,0.00,1500.00,0.00');
    // The part that landed on the default profile only because nothing claimed it is its own column.
    expect(csv).toContain('Warehouse,2,400.00,0.00,400.00,400.00');
    expect(buildSpendByProfileCsv(result, range, t).filename).toBe(
      'spend-by-billing-profile-2026-10-01-to-2026-11-01',
    );
  });

  it('adds the prior-period column only when a comparison was loaded', () => {
    const withComparison = {
      ...result,
      comparison: { periodStart: '2026-09-01', periodEnd: '2026-10-01', rows: [profile('Head office', 90000)] },
    } as unknown as Parameters<typeof buildSpendByProfileCsv>[0];

    const csv = toCsv(buildSpendByProfileCsv(withComparison, range, t));

    expect(csv).toContain('Prior period total');
    expect(csv).toContain('Head office,2,1500.00,0.00,1500.00,0.00,900.00');
    // A profile the prior period had nothing for reads as zero, not as a blank cell.
    expect(csv).toContain('Warehouse,2,400.00,0.00,400.00,400.00,0.00');
    expect(toCsv(buildSpendByProfileCsv(result, range, t))).not.toContain('Prior period total');
  });
});
