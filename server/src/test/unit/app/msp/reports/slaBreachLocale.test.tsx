import { readFileSync } from 'node:fs';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@alga-psa/ui/lib/i18n/client';
import ArAgingReport from '@alga-psa/billing/components/reports/ArAgingReport';
import SlaBreachRateReport from '@alga-psa/sla/components/reports/SlaBreachRateReport';

vi.unmock('react-i18next');
vi.unmock('@alga-psa/ui/lib/i18n/client');
vi.mock('i18next-http-backend', () => ({
  default: {
    type: 'backend',
    init: () => {},
    read: (_language: string, _namespace: string, done: (error: null, resources: object) => void) => done(null, {}),
  },
}));

const state = vi.hoisted(() => ({ refused: false }));
vi.mock('@alga-psa/billing/actions/arAgingReportActions', () => ({
  getArAgingReport: async () => {
    if (state.refused) return { permissionError: 'Access denied' };
    const { buildArAgingSections } = await import('@alga-psa/shared/billingClients/arAgingReport');
    const invoices = (['JPY', 'KWD'] as const).map(currencyCode => ({
      invoiceId: currencyCode, invoiceNumber: currencyCode, dueDate: null, currencyCode,
      totalAmount: currencyCode === 'JPY' ? 10000 : 1500, creditApplied: 0, paidAmount: 0,
      clientId: 'client', clientName: 'Client',
    }));
    return { asOf: '2026-12-06', sections: buildArAgingSections(invoices, Date.parse('2026-12-06')) };
  },
}));

vi.mock('@alga-psa/sla/actions/slaBreachReportActions', () => ({
  getSlaBreachRateReport: async () => {
    if (state.refused) return { permissionError: 'Access denied' };
    const outcomes = {
      ticketCount: 3,
      response: { total: 3, breached: 1, met: 2, breachRate: 33.3 },
      resolution: { total: 2, breached: 1, met: 1, breachRate: 50 },
    };
    return {
      range: { from: '2026-10-01', to: '2026-11-30' },
      rows: [{ dimensionId: 'tech', dimensionName: 'Tess', ...outcomes }],
      totals: outcomes,
    };
  },
}));

afterEach(cleanup);

it.each(['de', 'fr'] as const)('uses %s percentages on screen and in print', async locale => {
  const reports = JSON.parse(readFileSync(`public/locales/${locale}/msp/reports.json`, 'utf8'));
  const view = render(
    <I18nProvider initialLocale={locale} namespaces={['msp/reports']}
      preloadedResources={{ 'msp/reports': reports }} renderFromSeed>
      <SlaBreachRateReport />
    </I18nProvider>,
  );
  await waitFor(() => {
    for (const selector of ['#sla-breach-table', '.app-print-table']) {
      const text = view.container.querySelector(selector)?.textContent;
      expect(text).toContain('33,3 %');
      expect(text).toContain('50,0 %');
      expect(view.container.querySelector(`${selector} tbody tr:last-child`)?.textContent)
        .toContain(reports.slaBreach.csv.totalsRow);
    }
    const subtitle = view.container.querySelector('.app-print-detail-subtitle')?.textContent;
    expect(subtitle).toContain(locale === 'de' ? ' bis ' : ' au ');
    expect(subtitle?.match(/2026/g)).toHaveLength(2);
  });
});

it('uses the application locale and currency precision in AR tables and print', async () => {
  const reports = JSON.parse(readFileSync('public/locales/de/msp/reports.json', 'utf8'));
  const view = render(
    <I18nProvider initialLocale="de" namespaces={['msp/reports']}
      preloadedResources={{ 'msp/reports': reports }} renderFromSeed>
      <ArAgingReport />
    </I18nProvider>,
  );
  await waitFor(() => {
    for (const [code, amount] of [['JPY', '10.000'], ['KWD', '1,500']]) {
      expect(view.container.querySelector(`#ar-aging-table-${code}`)?.textContent).toContain(amount);
      expect(view.container.querySelector('.app-print-table')?.textContent).toContain(amount);
    }
  });
});

it('keeps hub print disabled when a report is refused', async () => {
  const reports = JSON.parse(readFileSync('public/locales/en/msp/reports.json', 'utf8'));
  state.refused = true;
  try {
    // Without a provider `t` changes on every render, so the load effects refetch forever.
    const view = render(
      <I18nProvider initialLocale="en" namespaces={['msp/reports']}
        preloadedResources={{ 'msp/reports': reports }} renderFromSeed>
        <SlaBreachRateReport />
        <ArAgingReport />
      </I18nProvider>,
    );
    expect(view.container.querySelector('.app-print-root')).toBeNull();
    await waitFor(() => {
      expect(view.container.querySelector('#sla-breach-no-access')).toBeTruthy();
      expect(view.container.querySelector('#ar-aging-error')).toBeTruthy();
    });
    expect(view.container.querySelector('.app-print-root')).toBeNull();
  } finally {
    state.refused = false;
  }
});
