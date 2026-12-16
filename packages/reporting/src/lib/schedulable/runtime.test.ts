import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { SCHEDULABLE_REPORTS } from './catalog';
import { renderReportCsv, renderReportHtml } from './document';

/**
 * The runners, with their report actions stubbed.
 *
 * The point of this suite is the refusal branch. The report actions answer with
 * `{ actionError }` / `{ permissionError }`, never with a success flag, and a
 * runner that misreads that uses the refusal payload AS the report: the first
 * field access throws "Cannot read properties of undefined", the schedule
 * records that string as its last error, and it never pauses with
 * `owner_refused_mid_run`. So every refusal shape is asserted here, per report.
 */

const getTicketWorkloadReport = vi.fn();
const getTicketAgingReport = vi.fn();
const getEmailChannelHealthReport = vi.fn();
const getTimeUtilizationReport = vi.fn();
const getTeamPerformanceReport = vi.fn();
const getEmployeeUtilizationReport = vi.fn();
const getProjectHoursReport = vi.fn();
const getDeferredRevenueReport = vi.fn();

vi.mock('../../actions/helpdeskReportActions', () => ({
  getTicketWorkloadReport: (...args: unknown[]) => getTicketWorkloadReport(...args),
  getTicketAgingReport: (...args: unknown[]) => getTicketAgingReport(...args),
  getEmailChannelHealthReport: (...args: unknown[]) => getEmailChannelHealthReport(...args),
  getTimeUtilizationReport: (...args: unknown[]) => getTimeUtilizationReport(...args),
  getTeamPerformanceReport: (...args: unknown[]) => getTeamPerformanceReport(...args),
  getEmployeeUtilizationReport: (...args: unknown[]) => getEmployeeUtilizationReport(...args),
}));
vi.mock('../../actions/projectReportActions', () => ({
  getProjectHoursReport: (...args: unknown[]) => getProjectHoursReport(...args),
}));
vi.mock('../../actions/report-actions/getDeferredRevenueReport', () => ({
  getDeferredRevenueReport: (...args: unknown[]) => getDeferredRevenueReport(...args),
}));

import { findReportRunner, listReportRunnerIds, reportActionRefusal } from './runtime';

/** Interpolating stub, so a subtitle assertion reads the filled-in window. */
const t = (key: string, options?: Record<string, unknown>) => {
  const template = typeof options?.defaultValue === 'string' ? options.defaultValue : key;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options?.[token] === undefined ? match : String(options[token]),
  );
};

const context = {
  range: { from: '2026-11-01', to: '2026-11-30' },
  month: null as string | null,
  clientId: null,
  filters: {},
  t,
  locale: 'en' as const,
};

/** Deferred revenue takes a calendar month instead of a day window. */
const contextFor = (reportId: string) =>
  reportId === 'deferred-revenue' ? { ...context, month: '2026-11' } : context;

function translatedContext(locale: 'de' | 'fr') {
  const messages = JSON.parse(readFileSync(new URL(
    `../../../../../server/public/locales/${locale}/msp/reports.json`, import.meta.url,
  ), 'utf8'));
  return { ...context, locale, t: (key: string, options?: Record<string, unknown>) =>
    key.split('.').reduce((value, part) => value?.[part], messages) ?? t(key, options) };
}

/** The stub each report's runner calls, so the refusal cases can be table-driven. */
const ACTION_BY_REPORT: Record<string, ReturnType<typeof vi.fn>> = {
  'ticket-workload': getTicketWorkloadReport,
  'ticket-aging': getTicketAgingReport,
  'email-channel-health': getEmailChannelHealthReport,
  'time-utilization': getTimeUtilizationReport,
  'team-performance': getTeamPerformanceReport,
  'employee-utilization': getEmployeeUtilizationReport,
  'project-hours': getProjectHoursReport,
  'deferred-revenue': getDeferredRevenueReport,
};

describe('reportActionRefusal', () => {
  it('reads the three shapes an action refuses in', () => {
    expect(reportActionRefusal({ actionError: 'That client is outside your scope.' })).toEqual({
      reason: 'That client is outside your scope.',
    });
    expect(reportActionRefusal({ permissionError: 'Permission denied: Cannot read reports' })).toEqual({
      reason: 'Permission denied: Cannot read reports',
    });
    expect(reportActionRefusal({ success: false, error: 'No ledger for that month' })).toEqual({
      reason: 'No ledger for that month',
    });
  });

  it('carries the catalogue key and the scalar params through', () => {
    expect(
      reportActionRefusal({
        actionError: 'A custom date range can cover at most 366 days.',
        messageKey: 'msp/reports:errors.report.range.tooLong',
        messageParams: { maxDays: 366, nested: { messageKey: 'x', defaultValue: 'y' } },
      }),
    ).toEqual({
      reason: 'A custom date range can cover at most 366 days.',
      messageKey: 'msp/reports:errors.report.range.tooLong',
      messageParams: { maxDays: 366 },
    });
  });

  it('is null for a report payload, including one with its own error field', () => {
    expect(reportActionRefusal({ summary: { created: 3 } })).toBeNull();
    expect(reportActionRefusal({ summary: {}, success: true, error: 'ignored' })).toBeNull();
    expect(reportActionRefusal(null)).toBeNull();
    expect(reportActionRefusal(undefined)).toBeNull();
  });
});

describe('every runner', () => {
  beforeEach(() => {
    for (const action of Object.values(ACTION_BY_REPORT)) action.mockReset();
  });

  it('requires a registered runner for every enabled schedule and rejects unknown IDs', () => {
    expect(listReportRunnerIds(vi.fn())).toEqual(SCHEDULABLE_REPORTS.map(r => r.reportId));
    expect(findReportRunner('unimplemented')).toBeUndefined();
    expect(findReportRunner('constructor')).toBeUndefined();
  });

  it('has runners for the original action adapters', () => {
    expect(listReportRunnerIds()).toEqual(expect.arrayContaining(Object.keys(ACTION_BY_REPORT)));
  });

  it.each(Object.keys(ACTION_BY_REPORT))('refuses rather than throws when %s is denied', async (reportId) => {
    ACTION_BY_REPORT[reportId].mockResolvedValue({
      permissionError: 'Permission denied: Cannot read reports',
    });
    const result = await findReportRunner(reportId)!.run(contextFor(reportId));
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: 'Permission denied: Cannot read reports' });
  });

  it.each(Object.keys(ACTION_BY_REPORT))('refuses rather than throws when %s errors', async (reportId) => {
    ACTION_BY_REPORT[reportId].mockResolvedValue({
      actionError: 'The custom date range starts after today, so there is nothing to report yet.',
      messageKey: 'msp/reports:errors.report.range.startsInFuture',
    });
    const result = await findReportRunner(reportId)!.run(contextFor(reportId));
    expect(result).toMatchObject({
      ok: false,
      messageKey: 'msp/reports:errors.report.range.startsInFuture',
    });
  });
});

describe('a runner that gets its report', () => {
  beforeEach(() => {
    for (const action of Object.values(ACTION_BY_REPORT)) action.mockReset();
  });

  it('builds a document with the window in its subtitle', async () => {
    getTicketWorkloadReport.mockResolvedValue({
      summary: { created: 12, closed: 9, open: 4, awaitingCustomer: 1, awaitingInternal: 3 },
      byStatus: [{ label: 'Open', count: 4 }],
      byPriority: [],
      byAssignee: [],
    });
    const result = await findReportRunner('ticket-workload')!.run(context);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.title).toBe('Ticket Workload');
    expect(result.document.subtitle).toBe('2026-11-01 to 2026-11-30');
    expect(result.document.metrics.map((metric) => metric.value)).toEqual([12, 9, 4, 1, 3]);
    expect(result.document.tables[0].rows).toEqual([['Open', 4]]);
  });

  it('passes the resolved window to the action unchanged', async () => {
    getTicketAgingReport.mockResolvedValue({
      summary: { open: 1, under2Days: 1, days2To7: 0, days8To30: 0, over30Days: 0 },
      byAge: [],
      byResponseState: [],
      oldestOpenTickets: [],
    });
    const result = await findReportRunner('ticket-aging')!.run(context);
    expect(result.ok && result.document.notes?.[0]).toContain('Counts and age groups show tickets open right now');
    expect(getTicketAgingReport).toHaveBeenCalledWith({ from: '2026-11-01', to: '2026-11-30' });
  });

  it.each(['de', 'fr'] as const)('translates fixed aging rows in %s CSV and PDF source', async (locale) => {
    const labels = ['Under 2 days', '2 to 7 days', '8 to 30 days', 'Over 30 days'];
    const responses = ['Awaiting customer', 'Awaiting internal', 'No response state'];
    getTicketAgingReport.mockResolvedValue({
      summary: { open: 4, under2Days: 1, days2To7: 1, days8To30: 1, over30Days: 1 },
      byAge: labels.map(label => ({ label, count: 1 })),
      byResponseState: responses.map(label => ({ label, count: 1 })),
      oldestOpenTickets: [],
    });
    const localized = translatedContext(locale);
    const result = await findReportRunner('ticket-aging')!.run(localized);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const keys = ['under2Days', 'days2To7', 'days8To30', 'over30Days',
      'awaitingCustomer', 'awaitingInternal', 'noResponseState'];
    for (const output of [renderReportCsv(result.document), renderReportHtml(result.document)]) {
      for (const label of [...labels, ...responses]) expect(output).not.toContain(label);
      for (const key of keys) expect(output).toContain(localized.t(`reportsPage.metrics.${key}`));
    }
  });

  it.each(['de', 'fr'] as const)('formats hours and percentages using %s number and unit rules', async (locale) => {
    getTimeUtilizationReport.mockResolvedValue({
      summary: { totalHours: 1234.5, billableHours: 123.5, nonBillableHours: 1111, billablePercent: 12.5, entries: 2 },
      byUser: [{ name: 'Customer-provided name', totalHours: 1234.5, billableHours: 123.5, entries: 2 }],
      byService: [{ label: 'Consulting', count: 1234.5 }], byWorkType: [],
    });
    const result = await findReportRunner('time-utilization')!.run(translatedContext(locale));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.locale).toBe(locale);
    expect(renderReportHtml(result.document)).toContain(`<td>${new Intl.NumberFormat(locale).format(1234.5)}</td>`);
    expect(renderReportHtml(result.document)).not.toContain('<td>1,234.5</td>');
    expect(renderReportCsv(result.document)).toContain('1234.5');
    const expectedHours = new Intl.NumberFormat(locale, { style: 'unit', unit: 'hour', unitDisplay: 'short' }).format(1234.5);
    const expectedPercent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 }).format(0.125);
    for (const output of [renderReportCsv(result.document), renderReportHtml(result.document)]) {
      expect(output).toContain(expectedHours);
      expect(output).toContain(expectedPercent);
      expect(output).toContain('Customer-provided name');
      expect(output).not.toContain('1234.5h');
      expect(output).not.toContain('12.5%');
    }
  });

  it('formats money in the document language, not with an English decimal point', async () => {
    // The on-screen report runs its amounts through the locale currency
    // formatter; a German document whose figures read "1234.56" would be the
    // only place in the product that does not.
    const movement = {
      opening: 123456,
      issued: 0,
      applied: 0,
      expired: 0,
      adjustments: 0,
      closing: 123456,
    };
    getDeferredRevenueReport.mockResolvedValue({
      sections: [
        {
          currencyCode: 'EUR',
          clients: [{ clientName: 'Acme', total: movement }],
          totals: { total: movement },
        },
      ],
      notes: [],
    });

    const german = await findReportRunner('deferred-revenue')!.run({
      ...context,
      month: '2026-11',
      locale: 'de',
    });
    expect(german.ok).toBe(true);
    if (!german.ok) return;
    const germanAmount = String(german.document.tables[0].rows[0][1]);
    expect(germanAmount).toContain('1.234,56');
    expect(germanAmount).toContain('€');
    expect(String(german.document.metrics[0].value)).toContain('1.234,56');

    const english = await findReportRunner('deferred-revenue')!.run({
      ...context,
      month: '2026-11',
      locale: 'en',
    });
    expect(english.ok).toBe(true);
    if (!english.ok) return;
    expect(String(english.document.tables[0].rows[0][1])).toContain('1,234.56');
  });

  /**
   * The screen divided by a hardcoded hundred while the attachment used the
   * currency's exponent, so the two disagreed by a factor of a hundred on JPY
   * and by ten on KWD. Both read the minor units through the same seam now.
   */
  it.each([['JPY', '10,000'], ['KWD', '10.000'], ['USD', '100.00']] as const)(
    'scales deferred revenue in %s by the currency exponent', async (currencyCode, expected) => {
      const movement = { opening: 0, issued: 0, applied: 0, expired: 0, adjustments: 0, closing: 10000 };
      getDeferredRevenueReport.mockResolvedValue({
        sections: [{ currencyCode, clients: [{ clientName: 'Acme', total: movement }], totals: { total: movement } }],
        notes: [],
      });

      const result = await findReportRunner('deferred-revenue')!.run({ ...context, month: '2026-11', locale: 'en' });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(String(result.document.tables[0].rows[0][6])).toContain(expected);
      expect(String(result.document.metrics[0].value)).toContain(expected);
    });
});

it('translates deferred revenue qualifications with the document locale', async () => {
  getDeferredRevenueReport.mockResolvedValue({ sections: [], notes: [
    'Bucket periods spanning calendar-month boundaries attribute their burn to the month the period ends in.',
    'Credit balances affected by ledger activity that cannot be attributed to a specific credit (missing credit linkage) are reported at their current remaining balance.',
  ] });
  const result = await findReportRunner('deferred-revenue')!.run({ ...context, month: '2026-11', locale: 'fr', t: (key) => `fr:${key}` });
  expect(result.ok && result.document.notes).toEqual([
    'fr:scheduledReports.deferredRevenue.spanningPeriods', 'fr:scheduledReports.deferredRevenue.missingLinkage',
  ]);
});

it('translates email processing and channel status values in both attachment formats', async () => {
  getEmailChannelHealthReport.mockResolvedValue({
    summary: {}, byStatus: [{ label: 'failed', count: 2 }, { label: 'skipped', count: 1 }],
    channels: [{ mailbox: 'ops@example.test', status: 'connected' }],
  });
  const result = await findReportRunner('email-channel-health')!.run({ ...context,
    t: translatedContext('fr').t,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const { renderReportCsv, renderReportHtml } = await import('./document');
  for (const rendered of [renderReportCsv(result.document), renderReportHtml(result.document)]) {
    expect(rendered).toContain('Échec');
    expect(rendered).toContain('Connecté');
    expect(rendered).toContain('Ignoré');
    expect(rendered).not.toContain('connected');
  }
});

it('translates only marked missing-value labels, preserving identical customer names', async () => {
  getTicketWorkloadReport.mockResolvedValue({ summary: {}, byStatus: [],
    byPriority: [{ label: 'No priority', labelKey: 'scheduledReports.labels.noPriority', count: 1 }, { label: 'No priority', count: 2 }],
    byAssignee: [{ label: 'Unassigned', labelKey: 'scheduledReports.labels.unassigned', count: 3 }],
  });
  getTimeUtilizationReport.mockResolvedValue({ summary: {}, byUser: [
    { name: 'Unknown user', nameKey: 'scheduledReports.labels.unknownUser', totalHours: 2, billableHours: 1, entries: 1 },
  ],
    byService: [{ label: 'No service', labelKey: 'scheduledReports.labels.noService', count: 4.25 }, { label: 'No service', count: 1 }],
    byWorkType: [{ label: 'project_task', labelKey: 'scheduledReports.workTypes.project_task', count: 2 },
      { label: 'No work type', labelKey: 'scheduledReports.labels.noWorkType', count: 5 }],
  });
  for (const [id, expected] of [['ticket-workload', ['Keine Priorität', 'Nicht zugewiesen', 'No priority']],
    ['time-utilization', ['Kein Service', 'Kein Arbeitstyp', 'No service', 'Projektaufgabe', 'Unbekannter Benutzer']]] as const) {
    const result = await findReportRunner(id)!.run(translatedContext('de'));
    if (!result.ok) throw new Error(result.reason);
    for (const output of [renderReportCsv(result.document), renderReportHtml(result.document)]) {
      for (const label of expected) expect(output).toContain(label);
    }
  }
});

it('preserves budgets, task counts and overrun phase in Project Hours attachments', async () => {
  const project = { projectName: 'Move', clientName: 'East', budgetedHours: 32, estimatedHours: 40,
    actualHours: 44, varianceHours: 4, percentUsed: 110, openTasks: 12, closedTasks: 15 };
  getProjectHoursReport.mockResolvedValue({ summary: { ...project, projects: 1, projectsOverEstimate: 1, projectsOverBudget: 1 },
    projects: [project], topOverruns: [{ ...project, taskName: 'Install', phaseName: 'Rollout' }] });
  const result = await findReportRunner('project-hours')!.run(context);
  if (!result.ok) throw new Error(result.reason);
  expect(result.document.metrics).toContainEqual({ label: 'Over budget', value: 1 });
  expect(result.document.tables[0].rows[0].slice(-2)).toEqual([12, 15]);
  expect(result.document.tables[0].rows[0][2]).toMatch(/^32/);
  for (const attachment of [renderReportCsv(result.document), renderReportHtml(result.document)]) {
    for (const text of ['Over budget', 'Budgeted', 'Open tasks', 'Closed tasks', 'Phase', 'Rollout']) {
      expect(attachment).toContain(text);
    }
  }
});

it('qualifies weekly capacity estimates in Employee Utilization attachments', async () => {
  getEmployeeUtilizationReport.mockResolvedValue({ summary: { activeUsers: 1, totalWorkedHours: 20, totalCapacityHours: 40,
    overallUtilizationPercent: 50, usersWithoutCapacity: 0 }, byUser: [{ userName: 'Alex', workedHours: 20,
    billableHours: 12, capacityHours: 40, capacitySource: 'weekly', utilizationPercent: 50 }] });
  const result = await findReportRunner('employee-utilization')!.run(context);
  if (!result.ok) throw new Error(result.reason);
  for (const attachment of [renderReportCsv(result.document), renderReportHtml(result.document)]) {
    expect(attachment).toMatch(/40[^<,]* \*/);
    expect(attachment).toContain('* Estimated from weekly capacity');
  }
});
