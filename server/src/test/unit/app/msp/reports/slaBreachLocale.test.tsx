import { readFileSync } from 'node:fs';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@alga-psa/ui/lib/i18n/client';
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

vi.mock('@alga-psa/sla/actions/slaBreachReportActions', () => ({
  getSlaBreachRateReport: async () => {
    const outcomes = {
      ticketCount: 3,
      response: { total: 3, breached: 1, met: 2, breachRate: 33.3 },
      resolution: { total: 2, breached: 1, met: 1, breachRate: 50 },
    };
    return { rows: [{ dimensionId: 'tech', dimensionName: 'Tess', ...outcomes }], totals: outcomes };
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
    }
  });
});
