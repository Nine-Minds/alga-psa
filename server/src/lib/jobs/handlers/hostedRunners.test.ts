import { beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createInstance } from 'i18next';
import { runHostedReport } from './hostedRunners';
import { renderReportCsv, renderReportHtml } from '@alga-psa/reporting/lib/schedulable/document';
import { SCHEDULABLE_REPORTS, isHostedDelivery, type HostedReportId } from '@alga-psa/reporting/lib/schedulable/catalog';

async function translation(locale: string, namespace: string) {
  const i18n = createInstance();
  const resource = JSON.parse(readFileSync(new URL(`../../../../public/locales/${locale}/${namespace}.json`, import.meta.url), 'utf8'));
  await i18n.init({ lng: locale, resources: { [locale]: { translation: resource } }, interpolation: { escapeValue: false } });
  return (key: string, options?: Record<string, unknown>) => String(i18n.t(key, options));
}

const action = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/sla/actions/slaReportingActions', () => ({ getSlaOverview: action, getSlaTrend: action, getBreachRateByPriority: action, getRecentBreaches: action, getTicketsAtRisk: action }));
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => ({ getSurveyDashboardData: action }));
vi.mock('@alga-psa/billing/actions/contractReportActions', () => ({ getContractRevenueReport: action, getContractExpirationReport: action, getBucketUsageReport: action, getHourBlockUsageReport: action, getContractReportSummary: action }));
vi.mock('@alga-psa/billing/actions/profitabilityReportActions', () => ({ getProfitabilitySummary: action, getClientProfitability: action, getAgreementProfitability: action, getTicketProfitability: action }));
vi.mock('@alga-psa/billing/actions/billingProfileReportActions', () => ({ getSpendByBillingProfile: action }));
vi.mock('@alga-psa/opportunities/actions/reportActions', () => ({ getOpportunityPipelineReport: action }));
vi.mock('@alga-psa/inventory/actions', () => ({ marginReport: action, writeOffReport: action, getGhostUsageReport: action }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({ getServerTranslation: async (locale: string, namespace: string) => ({ t: await translation(locale, namespace) }) }));

const context = {
  range: { from: '2026-11-01', to: '2026-11-30' }, month: null,
  clientId: '11111111-1111-4111-8111-111111111111', filters: {}, locale: 'en' as const,
  t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
};
const ids = SCHEDULABLE_REPORTS.map(report => report.reportId).filter(isHostedDelivery);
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
] as Array<[HostedReportId, unknown[]]>)('%s renders the same document sections as its live export', async (id, values) => {
  values.forEach((value) => action.mockResolvedValueOnce(value));
  const result = await runHostedReport(id, context);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  expect(result.document.title).toBeTruthy();
  expect(result.document.tables.length).toBeGreaterThan(0);
  expect(renderReportCsv(result.document)).not.toContain('[object Object]');
});

it('keeps every profitability qualification in both German attachments', async () => {
  action.mockResolvedValueOnce({ ...zero, currencyCode: 'EUR', costRatesConfigured: false,
    uncostedMinutes: 90, unattributedMinutes: 60, unapprovedMinutes: 180,
    zeroDurationEntryCount: 2, uncostedMaterialCount: 3, unconvertedRevenueCount: 4, materialCurrencyMismatchCount: 5,
  }).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  const result = await runHostedReport('profitability', { ...context, locale: 'de', t: await translation('de', 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);
  expect(result.document.notes).toHaveLength(8);
  for (const attachment of [renderReportHtml(result.document), renderReportCsv(result.document)]) {
    expect(attachment).toContain('1,5 Stunden ohne Kostensatz');
    expect(attachment).toContain('4 nicht umgerechnete Umsatzzeilen');
    expect(attachment).toContain('Es sind keine Kostensätze konfiguriert');
    for (const note of result.document.notes!) expect(attachment).toContain(note);
  }
});

it.each(['en', 'de'])('formats profitability money in %s while retaining numeric CSV amounts and currency', async (locale) => {
  const values = { ...zero, revenue: 123456, laborCost: 23456, materialCost: 10000, margin: -12345, marginPct: -10,
    totalMinutes: 90, currencyCode: 'EUR', costRatesConfigured: true };
  action.mockResolvedValueOnce(values).mockResolvedValueOnce([{ ...values, clientName: 'Active <Client>' }])
    .mockResolvedValueOnce([{ ...values, clientName: 'Active <Client>', contractName: 'upcoming' }]).mockResolvedValueOnce([]);
  const result = await runHostedReport('profitability', { ...context, locale: locale as 'en' | 'de', t: await translation(locale, 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);
  const html = renderReportHtml(result.document);
  const csv = renderReportCsv(result.document);
  for (const amount of [1234.56, 234.56, 100, -123.45]) {
    expect(html.split(`<td>${new Intl.NumberFormat(locale, { style: 'currency', currency: 'EUR' }).format(amount)}</td>`)).toHaveLength(4);
  }
  expect(html).toContain('Active &lt;Client&gt;');
  expect(html).toContain('upcoming');
  expect(csv).toContain('Active <Client>,upcoming,1234.56,234.56,100,-123.45,-10,1.5');
  expect(csv).toContain('\nEUR\n');
  expect(html).toContain('EUR');
  expect(result.document.notes).toEqual([]);
});

it('formats spend and comparison money in the document locale and keeps CSV numeric', async () => {
  action.mockResolvedValue({ currencyCode: 'EUR', rows: [{ billingProfileId: 'p1', profileName: 'active', chargeCount: 3,
    netAmount: 123456, taxAmount: 12345, total: 135801, clientDefaultFallbackAmount: 1000 }],
  comparison: { rows: [{ billingProfileId: 'p1', total: 98765 }] } });
  const result = await runHostedReport('spend-by-billing-profile', { ...context, locale: 'de', filters: { compare: true },
    t: await translation('de', 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);
  const html = renderReportHtml(result.document);
  for (const amount of [1234.56, 123.45, 1358.01, 10, 987.65]) {
    expect(html).toContain(new Intl.NumberFormat('de', { style: 'currency', currency: 'EUR' }).format(amount));
  }
  expect(html).toContain('<td>active</td>');
  expect(html).toContain('<td>3</td>');
  expect(renderReportCsv(result.document)).toContain('active,3,1234.56,123.45,1358.01,10.00,987.65');
  expect(renderReportCsv(result.document)).toContain('\nEUR\n');
});

it.each([true, false])('preserves write-off truncation=%s in both attachments, including the full-period totals', async (truncated) => {
  action.mockResolvedValue({ from: '2026-11-01', to: '2026-11-30', total_losses_cents: 987654, total_gains_cents: 100, net_cents: -987554,
    truncated, by_user: [], rows: Array.from({ length: 500 }, () => ({ created_at: '2026-11-02', service_name: 'Widget',
      quantity_delta: -1, value_cents: -200, movement_type: 'adjustment' })) });
  const result = await runHostedReport('inventory-write-offs', { ...context, locale: 'de', t: await translation('de', 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);
  expect(renderReportHtml(result.document)).toContain('987.654');
  expect(renderReportCsv(result.document)).toContain('987654');
  for (const attachment of [renderReportHtml(result.document), renderReportCsv(result.document)]) {
    expect(attachment.includes('Es werden die neuesten 500 Ereignisse angezeigt')).toBe(truncated);
    expect(attachment.includes('die Summen oben decken weiterhin den gesamten Zeitraum ab')).toBe(truncated);
  }
});

it('translates contract statuses in both attachments without translating customer-authored names', async () => {
  action.mockResolvedValueOnce(['active', 'upcoming', 'expired'].map((status) => ({ contract_name: status, client_name: 'active',
    currency_code: 'EUR', monthly_recurring: 100, total_billed_ytd: 200, status })))
    .mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    .mockResolvedValueOnce({ activeContractCount: 1, atRiskDecisionCount: 0, fixedMrrByCurrency: [], ytdRevenueByCurrency: [] });
  const result = await runHostedReport('contract-reports', { ...context, locale: 'de', t: await translation('de', 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);
  const csv = renderReportCsv(result.document);
  const html = renderReportHtml(result.document);
  for (const [status, translated] of [['active', 'Aktiv'], ['upcoming', 'Bevorstehend'], ['expired', 'Abgelaufen']]) {
    expect(csv).toContain(`${status},active,EUR,1,Festpreis,2,${translated}`);
    expect(html).toContain(`<td>${translated}</td>`);
    expect(html).toContain(`<td>${status}</td>`);
  }
  expect(html).toContain('Aktive Verträge');
});

/**
 * A usage-billed contract's fixed recurring is zero; printing the amount alone
 * says the contract earns nothing. The screen labels it, so the attachment does.
 */
it('labels variable usage billing and repeats the MRR caveat in both attachments', async () => {
  action.mockResolvedValueOnce([
    { contract_name: 'usage', client_name: 'active', currency_code: 'EUR', monthly_recurring: 0,
      total_billed_ytd: 200, status: 'active', has_variable_usage: true },
    { contract_name: 'mixed', client_name: 'active', currency_code: 'EUR', monthly_recurring: 100,
      total_billed_ytd: 200, status: 'active', has_variable_usage: true },
  ]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    .mockResolvedValueOnce({ activeContractCount: 2, atRiskDecisionCount: 0, fixedMrrByCurrency: [],
      ytdRevenueByCurrency: [], variableUsageContractCount: 2 });
  const result = await runHostedReport('contract-reports', { ...context, locale: 'de', t: await translation('de', 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);
  for (const attachment of [renderReportCsv(result.document), renderReportHtml(result.document)]) {
    expect(attachment).toContain('Variabler Verbrauch');
    expect(attachment).toContain('Festpreis + variabler Verbrauch');
    expect(attachment).toContain('2 aktive Verträge rechnen zusätzlich variablen Verbrauch ab');
  }
});

/** The ticket section the screen and the print view end on, money scaled like the rest. */
it('exports profitability tickets with their money scaled and attribution translated', async () => {
  const values = { ...zero, revenue: 123456, laborCost: 23456, materialCost: 10000, margin: -12345, marginPct: -10,
    totalMinutes: 90, currencyCode: 'EUR', costRatesConfigured: true };
  action.mockResolvedValueOnce(values).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ ...values, ticketId: 't1', ticketNumber: '1042', title: 'Mail flow',
      clientName: 'Active Client', attribution: 'allocated', billableMinutes: 90, uncosted: true }]);
  const result = await runHostedReport('profitability', { ...context, locale: 'de', t: await translation('de', 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);
  const csv = renderReportCsv(result.document);
  expect(csv).toContain('#1042 Mail flow,Active Client,1234.56,234.56,100,-123.45,-10,1.5');
  expect(renderReportHtml(result.document)).toContain(
    `<td>${new Intl.NumberFormat('de', { style: 'currency', currency: 'EUR' }).format(1234.56)}</td>`,
  );
});

it.each([['JPY', 10000], ['KWD', 10], ['USD', 100]] as const)('scales all pipeline monetary columns for %s in both attachments', async (currency, amount) => {
  action.mockResolvedValue({ quarter_label: 'Q4', by_currency: [{ currency_code: currency,
    open_count: 1, open_mrr_cents: 10000, open_one_time_cents: 10000,
    weighted_mrr_cents: 10000, weighted_one_time_cents: 10000, closing_30d_count: 2,
    won_quarter_count: 3, won_quarter_mrr_cents: 10000,
    by_stage: [{ stage: 'new', opportunity_count: 4, mrr_cents: 10000, one_time_cents: 10000 }],
  }] });
  const result = await runHostedReport('opportunity-pipeline', context);
  if (!result.ok) throw new Error(result.reason);
  expect(result.document.tables[0].rows[0]).toEqual([currency, 1, amount, amount, amount, amount, 2, 3, amount]);
  expect(result.document.tables[1].rows[0].slice(2)).toEqual([4, amount, amount]);
  expect(renderReportCsv(result.document)).toContain(`${currency},1,${amount},${amount},${amount},${amount},2,3,${amount}`);
  expect(renderReportHtml(result.document).split(`<td>${new Intl.NumberFormat('en').format(amount)}</td>`)).toHaveLength(8);
});

it('translates Ghost Usage verdicts and warns about capped results in both attachments', async () => {
  action.mockResolvedValue({ candidates: [
    { ticket_number: '123', ai_classification: 'hardware_missing', ai_confidence: 0.9 },
    { ticket_number: '456', ai_classification: 'no_hardware' },
  ], worklist: [], candidate_cap: 2 });
  const result = await runHostedReport('inventory-ghost-usage', { ...context, locale: 'de', t: await translation('de', 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);
  for (const attachment of [renderReportCsv(result.document), renderReportHtml(result.document)]) {
    expect(attachment).toContain('Hardware fehlt 90%');
    expect(attachment).toContain('Keine Hardware');
    expect(attachment).toContain('erste 2 werden angezeigt');
    expect(attachment).not.toMatch(/hardware_missing|no_hardware/);
  }
});

it('prints withheld profitability cost as Hidden in both attachments, never as zero', async () => {
  const hidden = { ...zero, revenue: 123456, totalMinutes: 90, currencyCode: 'EUR', costRatesConfigured: null,
    laborCost: null, materialCost: null, margin: null, marginPct: null, uncostedMinutes: null,
    unattributedMinutes: 0, unapprovedMinutes: 0, zeroDurationEntryCount: 0, uncostedMaterialCount: null,
    unconvertedRevenueCount: 0, materialCurrencyMismatchCount: null, costHidden: true };
  action.mockResolvedValueOnce(hidden)
    .mockResolvedValueOnce([{ ...hidden, clientName: 'Acme' }])
    .mockResolvedValueOnce([{ ...hidden, clientName: 'Acme', contractName: 'Care', lines: [] }])
    .mockResolvedValueOnce([{ ...hidden, ticketId: 't1', ticketNumber: '7', title: 'Mail', clientName: 'Acme',
      attribution: 'exact', billableMinutes: 90, uncosted: null }]);
  const result = await runHostedReport('profitability', { ...context, t: await translation('en', 'msp/reports') });
  if (!result.ok) throw new Error(result.reason);

  const revenue = { amount: 1234.56, currencyCode: 'EUR' };
  const figures = [revenue, 'Hidden', 'Hidden', 'Hidden', 'Hidden', 1.5];
  expect(result.document.tables.map((table) => table.rows[0].slice(table.rows[0].indexOf('Hidden') - 1,
    table.rows[0].indexOf('Hidden') + 5))).toEqual([figures, figures, figures, figures]);
  expect(result.document.notes).toEqual(['Cost and margin are hidden by your access rules.']);

  const csv = renderReportCsv(result.document);
  expect(csv).toContain('Total,1234.56,Hidden,Hidden,Hidden,Hidden,1.5');
  expect(csv).toContain('#7 Mail,Acme,1234.56,Hidden,Hidden,Hidden,Hidden,1.5,Exact');
  const html = renderReportHtml(result.document);
  expect(html.split('<td>Hidden</td>')).toHaveLength(17);
  for (const attachment of [csv, html]) {
    expect(attachment).not.toMatch(/NaN|€0\.00|uncosted/);
  }
});
