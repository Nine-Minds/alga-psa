// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const marginReport = vi.fn();

vi.mock('../actions', () => ({
  marginReport: (...args: unknown[]) => marginReport(...args),
}));

// This package calls `t(key, 'Default')`; the shared UI components it renders call
// `t(key, { defaultValue })`. One stub has to answer both.
const stubT = (key: string, fallback?: string | { defaultValue?: string }) =>
  typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key;

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
  useTranslation: () => ({ t: stubT, i18n: { language: 'en' } }),
  useFormatters: () => ({
    formatCalendarDate: (day: string) => day,
    formatDate: (day: string) => String(day),
    formatNumber: (value: number) => String(value),
    formatCurrency: (value: number) => String(value),
  }),
}));

const { MarginReport } = await import('./MarginReport');

const report = {
  currency_code: 'USD',
  total_revenue_cents: 15_000,
  total_cogs_cents: 9_000,
  total_margin_cents: 6_000,
  total_margin_pct: 40,
  rows: [],
};

beforeEach(() => {
  marginReport.mockResolvedValue(report);
});

afterEach(() => {
  vi.clearAllMocks();
  cleanup();
});

/**
 * The margin report is mounted in the reports hub now, rather than linked to.
 *
 * Hosted, it is the report and nothing else: no second page heading inside the pane, no second pair of
 * date pickers arguing with the hub's header, and the window it loads is the one the hub handed it.
 * `/msp/inventory/margin` is unchanged, which is the other half of the promise.
 */
describe('MarginReport hosted in the reports hub', () => {
  it('loads the hub\'s window and leaves the chrome to the hub', async () => {
    render(<MarginReport hostedRange={{ from: '2026-02-01', to: '2026-02-28' }} />);

    await waitFor(() => {
      expect(marginReport).toHaveBeenCalledWith({ from: '2026-02-01', to: '2026-02-28' });
      // The action call is observable before its promise resolves and React commits the report.
      expect(document.querySelector('#margin-report-totals')).toBeTruthy();
    });

    expect(document.querySelector('#margin-report-from')).toBeNull();
    expect(document.querySelector('#margin-report-to')).toBeNull();
    expect(document.querySelector('#margin-report-run')).toBeNull();
    // The page header row goes with them — the hub's card already says what this report is.
    expect(document.querySelector('#margin-report-refresh')).toBeNull();
    // The figures, and the print layout behind the hub's Print button, are still there.
    expect(document.querySelector('#margin-report-totals')).toBeTruthy();
    expect(document.querySelector('#margin-report-print')).toBeTruthy();
  });

  it('reloads when the hub moves the window', async () => {
    const { rerender } = render(<MarginReport hostedRange={{ from: '2026-02-01', to: '2026-02-28' }} />);

    await waitFor(() => {
      expect(marginReport).toHaveBeenCalledTimes(1);
    });

    rerender(<MarginReport hostedRange={{ from: '2026-01-01', to: '2026-01-31' }} />);

    await waitFor(() => {
      expect(marginReport).toHaveBeenLastCalledWith({ from: '2026-01-01', to: '2026-01-31' });
    });
  });

  it('reads the catalogued refusal in place of the report, not as a toast over an empty screen', async () => {
    // What a role the report catalog refuses sees. The sentence is the action's own, already localised;
    // a toast would have faded off a page with nothing on it, leaving no reason behind.
    marginReport.mockResolvedValue({ permissionError: 'This report is not included in your current plan.' });

    render(<MarginReport hostedRange={{ from: '2026-02-01', to: '2026-02-28' }} />);

    await waitFor(() => {
      expect(screen.getByText('This report is not included in your current plan.')).toBeTruthy();
    });
    expect(document.querySelector('#margin-report-no-access')).toBeTruthy();
    // No figures and no print region behind the hub's Print button: there is nothing to print.
    expect(document.querySelector('#margin-report-totals')).toBeNull();
    expect(document.querySelector('#margin-report-print')).toBeNull();
  });

  it('keeps its own heading and pickers on its own screen', async () => {
    render(<MarginReport />);

    await waitFor(() => {
      expect(marginReport).toHaveBeenCalledWith({ from: undefined, to: undefined });
    });

    expect(document.querySelector('#margin-report-from')).toBeTruthy();
    expect(document.querySelector('#margin-report-refresh')).toBeTruthy();
    expect(screen.getAllByRole('heading', { name: 'Margin report' }).length).toBeGreaterThan(0);
  });
});
