// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReportCatalogEntry } from '@alga-psa/reporting/catalog';

// Same stub as the other report render tests: the server suite's shared setup strips DOM ids off UI
// Buttons, and this test locates controls by id.
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (params?: { id?: string }) => ({
    automationIdProps: params?.id ? { id: params.id, 'data-automation-id': params.id } : {},
    updateMetadata: vi.fn(),
  }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ children, ...rest }: any) => <a {...rest}>{children}</a>,
}));

const stubT = (key: string, options?: Record<string, any>) => {
  const template = options?.defaultValue ?? key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};

// Partial: the date picker inside the hub still needs the real useOptionalI18n/usePickerText.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
  useTranslation: () => ({ t: stubT }),
  useFormatters: () => ({ formatCalendarDate: (day: string) => `day(${day})` }),
}));

// The detail pane's modules are lazy and fetch their own data; this test is about the shell, so stand
// one in that simply reports the props the hub handed it.
vi.mock('./reportModules', () => ({
  reportModuleFor: () => (props: { range?: unknown; month?: unknown }) => (
    <div data-testid="mounted-report">{JSON.stringify({ range: props.range ?? null, month: props.month ?? null })}</div>
  ),
}));

import ReportsHub from './ReportsHub';

const workload: ReportCatalogEntry = {
  id: 'ticket-workload',
  titleKey: 'reportsPage.reportCatalog.ticketWorkload.title',
  titleDefault: 'Ticket Workload',
  descriptionKey: 'reportsPage.reportCatalog.ticketWorkload.description',
  descriptionDefault: 'Created, closed and open tickets.',
  category: 'helpdesk',
  icon: 'bar-chart',
  products: ['psa'],
  minimumTier: 'solo',
  requiredPermissions: [{ resource: 'reports', action: 'read' }],
  kind: 'embedded',
  rangeMode: 'days',
  clientScope: 'narrowed',
  employeeScope: 'none',
};

const margin: ReportCatalogEntry = {
  ...workload,
  id: 'inventory-margin',
  titleKey: 'reportsPage.reportCatalog.inventoryMargin.title',
  titleDefault: 'Margin Report',
  descriptionKey: 'reportsPage.reportCatalog.inventoryMargin.description',
  descriptionDefault: 'Per-product revenue, cost and margin.',
  category: 'inventory',
  icon: 'percent',
  requiredPermissions: [{ resource: 'inventory', action: 'read' }],
  kind: 'link',
  href: '/msp/inventory/margin',
  rangeMode: 'none',
};

const deferredRevenue: ReportCatalogEntry = {
  ...workload,
  id: 'deferred-revenue',
  titleKey: 'reportsPage.reportCatalog.deferredRevenue.title',
  titleDefault: 'Deferred Revenue',
  descriptionKey: 'reportsPage.reportCatalog.deferredRevenue.description',
  descriptionDefault: 'Prepaid liability across clients.',
  category: 'billing',
  icon: 'hand-coins',
  rangeMode: 'monthly',
  clientScope: { mode: 'unrestricted-only', reason: 'unnarrowable_report' },
};

function renderHub(props: Partial<React.ComponentProps<typeof ReportsHub>> = {}) {
  return render(
    <ReportsHub
      reports={[workload, margin]}
      selectedReportId="ticket-workload"
      initialRangeDays={30}
      initialRange={null}
      initialMonth={null}
      {...props}
    />,
  );
}

beforeEach(() => {
  window.history.replaceState({}, '', '/msp/reports/ticket-workload');
});

const currentUrl = () => `${window.location.pathname}${window.location.search}`;

afterEach(cleanup);

describe('ReportsHub deep links', () => {
  it('restores the report and the custom window a shared link carries', async () => {
    renderHub({ initialRange: { from: '2026-01-01', to: '2026-01-31' } });

    // The mounted report is handed the window from the URL, not the default preset.
    await waitFor(() => {
      expect(screen.getByTestId('mounted-report').textContent).toContain('2026-01-01');
    });
    expect(screen.getByTestId('mounted-report').textContent).toContain('2026-01-31');
    // And the header labels it by its bounds rather than as "last N days".
    expect(screen.getByText('day(2026-01-01) to day(2026-01-31)')).toBeTruthy();
  });

  it('restores a rolling preset from ?days=', async () => {
    renderHub({ initialRangeDays: 7 });

    await waitFor(() => {
      expect(screen.getByTestId('mounted-report').textContent).toContain('"range":7');
    });
    expect(screen.getByText('Last 7 days')).toBeTruthy();
  });

  it('rewrites the query string when the range changes, so the URL stays shareable', async () => {
    renderHub();
    const user = userEvent.setup();

    await user.click(document.querySelector('#reports-range-7') as HTMLElement);

    await waitFor(() => {
      expect(currentUrl()).toBe('/msp/reports/ticket-workload?days=7');
    });
  });

  it('leaves the default window out of the URL rather than spelling it out', async () => {
    // Arrive on the 7-day link, so switching to the default is a real change to the address bar.
    window.history.replaceState({}, '', '/msp/reports/ticket-workload?days=7');
    renderHub({ initialRangeDays: 7 });
    const user = userEvent.setup();

    await user.click(document.querySelector('#reports-range-30') as HTMLElement);

    await waitFor(() => {
      expect(currentUrl()).toBe('/msp/reports/ticket-workload');
    });
  });

  it('keeps the month a monthly report was opened with when the input is cleared', async () => {
    window.history.replaceState({}, '', '/msp/reports/deferred-revenue?month=2026-03');
    renderHub({
      reports: [deferredRevenue],
      selectedReportId: 'deferred-revenue',
      initialMonth: '2026-03',
    });
    const user = userEvent.setup();

    const input = document.querySelector('#reports-month') as HTMLInputElement;
    await user.clear(input);

    // An empty month would hand the report nothing and bring its own picker back alongside the hub's.
    expect(input.value).toBe('2026-03');
    expect(screen.getByTestId('mounted-report').textContent).toContain('2026-03');
    expect(currentUrl()).toBe('/msp/reports/deferred-revenue?month=2026-03');
  });

  it('gives every report its own link, and a pop-out of the selected one', () => {
    renderHub();

    expect(document.querySelector('#reports-select-ticket-workload')?.getAttribute('href')).toBe(
      '/msp/reports/ticket-workload',
    );
    // A link-kind report points at the screen that owns it.
    expect(document.querySelector('#reports-select-inventory-margin')?.getAttribute('href')).toBe(
      '/msp/inventory/margin',
    );
    const popOut = document.querySelector('#reports-popout');
    expect(popOut?.getAttribute('href')).toBe('/msp/reports/ticket-workload');
    expect(popOut?.getAttribute('target')).toBe('_blank');
  });

  it('keeps Export CSV disabled until a report registers a payload', () => {
    renderHub();

    // The stub module never registers a builder, which is the same state as "still loading".
    expect(document.querySelector('#reports-export-csv')).toHaveProperty('disabled', true);
  });

  it('searches only the reports it was given, grouped by category', async () => {
    renderHub();
    const user = userEvent.setup();

    expect(screen.getByText('Help desk')).toBeTruthy();
    expect(screen.getByText('Inventory')).toBeTruthy();

    await user.type(document.querySelector('#reports-search') as HTMLElement, 'margin');

    await waitFor(() => {
      expect(screen.queryByText('Help desk')).toBeNull();
    });
    expect(screen.getByText('Margin Report')).toBeTruthy();
  });

  it('says so, rather than showing a stale list, when nothing matches', async () => {
    renderHub();
    const user = userEvent.setup();

    await user.type(document.querySelector('#reports-search') as HTMLElement, 'zzzz');

    await waitFor(() => {
      expect(screen.getByText('No reports match that search.')).toBeTruthy();
    });
  });
});
