const scheduleMocks = vi.hoisted(() => ({ capabilities: vi.fn(), listMounted: vi.fn() }));
vi.mock('@alga-psa/reporting/actions/reportScheduleActions', () => ({
  getReportScheduleCapabilities: scheduleMocks.capabilities,
}));
vi.mock('./ScheduledReportsList', () => ({ default: function ScheduledReportsList() {
  React.useEffect(() => { scheduleMocks.listMounted(); }, []);
  return <section aria-label="Scheduled reports" />;
} }));
vi.mock('./ScheduleReportDialog', () => ({ default: ({ reportId, onSaved, onClose }: any) => (
  <div role="dialog" aria-label={`Schedule ${reportId}`}>
    <button id="test-save-schedule" onClick={onSaved}>Save schedule</button>
    <button id="test-close-schedule" onClick={onClose}>Cancel</button>
  </div>
) }));

// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReportCatalogEntry } from '@alga-psa/reporting/catalog';
import { defaultReportMonth } from '@alga-psa/reporting/actions/report-actions/deferred-revenue/month';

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
  reportModuleFor: () => (props: { range?: unknown; month?: unknown; context?: unknown }) => (
    <div data-testid="mounted-report">{JSON.stringify({ range: props.range ?? null, month: props.month ?? null, context: props.context })}</div>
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
  // Mounted in the hub like every other report; the inventory screen that also hosts it stays reachable.
  href: '/msp/inventory/margin',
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
  scheduleMocks.capabilities.mockReset().mockResolvedValue({ canRead: false, canCreate: false });
  scheduleMocks.listMounted.mockClear();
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

  it('picks a month from the app\'s own select, which cannot be emptied', async () => {
    window.history.replaceState({}, '', '/msp/reports/deferred-revenue?month=2026-03');
    renderHub({
      reports: [deferredRevenue],
      selectedReportId: 'deferred-revenue',
      initialMonth: '2026-03',
    });

    // A select, not `<input type="month">`: the browser's own month calendar was the one control on
    // the hub that was not the app's, and a month input can be cleared, which no monthly report
    // has an answer for.
    const control = document.querySelector('#reports-month');
    expect(control).toBeTruthy();
    expect((control as HTMLElement).tagName).not.toBe('INPUT');
    expect(screen.getByTestId('mounted-report').textContent).toContain('2026-03');
    expect(currentUrl()).toBe('/msp/reports/deferred-revenue?month=2026-03');
  });

  it('gives every report its own link, and a pop-out of the selected one', () => {
    renderHub();

    expect(document.querySelector('#reports-select-ticket-workload')?.getAttribute('href')).toBe(
      '/msp/reports/ticket-workload',
    );
    // Every report, including one with a screen of its own, stays inside the hub: the side list
    // never navigates the reader out of it.
    expect(document.querySelector('#reports-select-inventory-margin')?.getAttribute('href')).toBe(
      '/msp/reports/inventory-margin',
    );
    const popOut = document.querySelector('#reports-popout');
    expect(popOut?.getAttribute('href')).toBe('/msp/reports/ticket-workload');
    expect(popOut?.getAttribute('target')).toBe('_blank');
  });

  it('pops out, and lists, the window being read rather than the default', async () => {
    renderHub({ initialRange: { from: '2026-01-01', to: '2026-01-31' } });

    // A report read over a custom span and then popped out has to open on that span: a pop-out that
    // silently reset to the last 30 days would show different numbers in the new window.
    await waitFor(() => {
      expect(document.querySelector('#reports-popout')?.getAttribute('href')).toBe(
        '/msp/reports/ticket-workload?from=2026-01-01&to=2026-01-31',
      );
    });
    // And the side list keeps the window while the reader moves between reports.
    expect(document.querySelector('#reports-select-inventory-margin')?.getAttribute('href')).toBe(
      '/msp/reports/inventory-margin?from=2026-01-01&to=2026-01-31',
    );
  });

  it('carries a rolling preset into the pop-out too', async () => {
    renderHub({ initialRangeDays: 90 });

    await waitFor(() => {
      expect(document.querySelector('#reports-popout')?.getAttribute('href')).toBe(
        '/msp/reports/ticket-workload?days=90',
      );
    });
  });

  it('mounts a report that also has a screen of its own, and links to that screen', async () => {
    window.history.replaceState({}, '', '/msp/reports/inventory-margin');
    renderHub({ selectedReportId: 'inventory-margin' });

    // The report itself, in the pane — not an "Open report" button that navigates away from the hub.
    await waitFor(() => {
      expect(screen.getByTestId('mounted-report')).toBeTruthy();
    });
    expect(document.querySelector('#reports-open-inventory-margin')).toBeNull();
    expect(
      document.querySelector('#reports-owning-screen-inventory-margin')?.getAttribute('href'),
    ).toBe('/msp/inventory/margin');
  });

  it('says which window a report with no range control covers', () => {
    window.history.replaceState({}, '', '/msp/reports/pipeline');
    const pipeline: ReportCatalogEntry = {
      ...workload,
      id: 'opportunity-pipeline',
      titleKey: 'reportsPage.reportCatalog.opportunityPipeline.title',
      titleDefault: 'Opportunity Pipeline',
      category: 'sales',
      icon: 'trending-up',
      rangeMode: 'none',
      fixedWindowKey: 'reportsPage.dateRange.pipelineSnapshot',
      fixedWindowDefault: 'Open pipeline now, won this quarter, closing in the next 30 days',
    };
    renderHub({ reports: [pipeline], selectedReportId: 'opportunity-pipeline' });

    // No picker to show, so the header says what the numbers cover instead of leaving a gap.
    expect(document.querySelector('#reports-range-30')).toBeNull();
    expect(screen.getByText('Open pipeline now, won this quarter, closing in the next 30 days')).toBeTruthy();
  });

  it('opens a monthly report on the last complete month, not a month in progress', async () => {
    window.history.replaceState({}, '', '/msp/reports/deferred-revenue');
    renderHub({
      reports: [deferredRevenue],
      selectedReportId: 'deferred-revenue',
      initialMonth: null,
    });

    // A prepaid-liability rollforward of a month still running is a partial figure; the report's own
    // screen has always opened on the previous month, and the hub now agrees with it.
    const expected = defaultReportMonth();
    const now = new Date();
    const inProgress = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    expect(expected).not.toBe(inProgress);

    await waitFor(() => {
      expect(screen.getByTestId('mounted-report').textContent).toContain(expected);
    });
    expect(currentUrl()).toBe(`/msp/reports/deferred-revenue?month=${expected}`);
  });

  it('keeps Export CSV disabled until a report registers a payload', () => {
    renderHub();

    // The stub module never registers a builder, which is the same state as "still loading".
    expect(document.querySelector('#reports-export-csv')).toHaveProperty('disabled', true);
  });

  it('offers Print only once the mounted report has a print region to print', async () => {
    renderHub();

    // The print stylesheet keeps nothing outside a print region, so Print over a pane without one
    // prints a blank sheet. The stub report renders no region, so the button is not on offer.
    expect(document.querySelector('#reports-print')).toHaveProperty('disabled', true);

    // A report renders its print region when its payload lands, which the hub watches for.
    const pane = document.querySelector('[data-testid="mounted-report"]')?.parentElement as HTMLElement;
    const region = window.document.createElement('div');
    region.className = 'app-print-root app-print-only';
    pane.appendChild(region);

    await waitFor(() => {
      expect(document.querySelector('#reports-print')).toHaveProperty('disabled', false);
    });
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

 it('retains the service-summary client selection in its URL and pop-out', async () => {
   const report = { ...workload, id: 'client-service-summary' as const };
   const { container } = render(<ReportsHub reports={[report]} selectedReportId={report.id}
     initialRangeDays={90} initialRange={null} initialMonth={null} initialClientId="client-a" />);
   await waitFor(() => expect(window.location.search).toContain('clientId=client-a'));
   expect(window.location.search).toContain('days=90');
   const popout = Array.from(container.querySelectorAll('a')).find((link) => link.target === '_blank');
   expect(popout?.getAttribute('href')).toContain('clientId=client-a');
 });

describe('ReportsHub scheduling', () => {
  it('opens scheduling beside the export controls and refreshes the list after saving', async () => {
    scheduleMocks.capabilities.mockResolvedValue({ canRead: true, canCreate: true });
    renderHub();
    const button = await screen.findByRole('button', { name: 'Schedule' });
    expect(button.parentElement?.contains(document.getElementById('reports-print'))).toBe(true);
    expect(screen.getByRole('region', { name: 'Scheduled reports' })).toBeTruthy();
    await userEvent.click(button);
    expect(screen.getByRole('dialog', { name: 'Schedule ticket-workload' })).toBeTruthy();
    const mounts = scheduleMocks.listMounted.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(scheduleMocks.listMounted.mock.calls.length).toBe(mounts + 1));
  });

  it('closes the dialog and checks the new report when the selected URL changes', async () => {
    scheduleMocks.capabilities.mockResolvedValue({ canRead: true, canCreate: true });
    const hub = renderHub({ reports: [workload, deferredRevenue] });
    await userEvent.click(await screen.findByRole('button', { name: 'Schedule' }));
    hub.rerender(<ReportsHub reports={[workload, deferredRevenue]} selectedReportId="deferred-revenue"
      initialRangeDays={30} initialRange={null} initialMonth="2026-02" />);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await userEvent.click(await screen.findByRole('button', { name: 'Schedule' }));
    expect(screen.getByRole('dialog', { name: 'Schedule deferred-revenue' })).toBeTruthy();
    expect(scheduleMocks.capabilities).toHaveBeenLastCalledWith('deferred-revenue');
  });

  it('does not offer scheduling without create access', async () => {
    scheduleMocks.capabilities.mockResolvedValue({ canRead: true, canCreate: false });
    renderHub();
    await screen.findByRole('region', { name: 'Scheduled reports' });
    expect(screen.queryByRole('button', { name: 'Schedule' })).toBeNull();
  });

  it('offers scheduling for inventory reports from the expanded delivery catalog', async () => {
    scheduleMocks.capabilities.mockResolvedValue({ canRead: true, canCreate: true });
    renderHub({ selectedReportId: 'inventory-margin' });
    await screen.findByRole('region', { name: 'Scheduled reports' });
    expect(screen.getByRole('button', { name: 'Schedule' }).id).toBe('reports-schedule-inventory-margin');
    expect(screen.getByTestId('mounted-report')).toBeTruthy();
  });
});

it('passes validated client/filter context to the module and keeps it in the pop-out and address bar', async () => {
  const context = { clientId: '11111111-1111-4111-8111-111111111111', filters: { compare: true } };
  const spend = { ...workload, id: 'spend-by-billing-profile' as const };
  renderHub({ reports: [spend, workload], selectedReportId: spend.id, initialContext: context });
  await waitFor(() => expect(JSON.parse(screen.getByTestId('mounted-report').textContent!).context).toEqual(context));
  expect(JSON.parse(new URL(window.location.href).searchParams.get('context')!)).toEqual(context);
  const popout = screen.getByRole('link', { name: 'Open in a new window' });
  expect(JSON.parse(new URL(popout.getAttribute('href')!, window.location.href).searchParams.get('context')!)).toEqual(context);
  const workloadLink = document.querySelector('a[href="/msp/reports/ticket-workload"]');
  expect(workloadLink).toBeTruthy();
});

it('passes the scheduled calendar to the report and keeps it in the shareable URL', async () => {
  const initialRange = { from: '2026-03-01', to: '2026-03-31', timeZone: 'America/New_York' };
  renderHub({ initialRange });
  await waitFor(() => expect(JSON.parse(screen.getByTestId('mounted-report').textContent!).range).toEqual(initialRange));
  expect(new URLSearchParams(window.location.search).get('timeZone')).toBe(initialRange.timeZone);
});
