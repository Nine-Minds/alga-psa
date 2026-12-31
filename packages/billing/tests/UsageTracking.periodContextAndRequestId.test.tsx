// @vitest-environment jsdom

/**
 * Behavioral coverage for the Usage Tracking review findings, driven through
 * the real UsageTracking component:
 *
 *  1. The additive create carries a non-empty request_id so server-side replay
 *     protection can collapse double-clicks/network retries: an unchanged
 *     resubmission reuses the SAME id, while editing the form regenerates it so
 *     a changed submission is a genuinely new request.
 *  2. "Record Usage" deep links that carry service-period boundaries
 *     (initialPeriodStart/initialPeriodEnd, end exclusive) scope the records
 *     load to that period, surface a dismissible context note, and default the
 *     Add Usage date into the period when "today" falls outside it.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { todayUsageDate, usageDateToStored } from '../src/lib/usageDate';

const actionMocks = vi.hoisted(() => ({
  createUsageRecord: vi.fn(),
  upsertUsagePeriodTotal: vi.fn(),
  getUsagePeriodEntryContext: vi.fn(),
  push: vi.fn(),
  updateUsageRecord: vi.fn(),
  deleteUsageRecord: vi.fn(),
  getUsageRecords: vi.fn(),
  getEligibleContractLinesForUI: vi.fn(),
  getRemainingBucketUnits: vi.fn(),
}));

// One-shot responses must not leak if an earlier assertion aborts a test.
beforeEach(() => {
  actionMocks.getRemainingBucketUnits.mockReset().mockResolvedValue([]);
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({push: actionMocks.push}),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../src/actions/usagePeriodTotalActions', () => ({
  upsertUsagePeriodTotal: actionMocks.upsertUsagePeriodTotal,
  getUsagePeriodEntryContext: actionMocks.getUsagePeriodEntryContext,
}));
vi.mock('../src/actions/usageActions', () => ({
  createUsageRecord: actionMocks.createUsageRecord,
  updateUsageRecord: actionMocks.updateUsageRecord,
  deleteUsageRecord: actionMocks.deleteUsageRecord,
  getUsageRecords: actionMocks.getUsageRecords,
  getEligibleContractLinesForUI: actionMocks.getEligibleContractLinesForUI,
}));

vi.mock('@alga-psa/billing/actions/billingClientsActions', () => ({
}));

vi.mock('@alga-psa/reporting/actions/report-actions/getRemainingBucketUnits', () => ({
  getRemainingBucketUnits: actionMocks.getRemainingBucketUnits,
}));

const translate = (_key: string, options?: Record<string, unknown>) => {
  let value = String(options?.defaultValue ?? _key);
  for (const [name, replacement] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    value = value.replace(`{{${name}}}`, String(replacement));
  }
  return value;
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10), formatNumber: String, formatCurrency: String }),
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: translate }),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: () => 'action error',
  isActionMessageError: (value: any) => typeof value?.actionError === 'string',
  isActionPermissionError: () => false,
}));

vi.mock('@alga-psa/ui/hooks/use-toast', () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: () => ({ automationIdProps: {} }),
}));

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, asChild: _a, ...props }: any) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ value }: any) => <div data-testid="date-picker">{String(value ?? '')}</div>,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, title, children, footer }: any) =>
    isOpen ? (
      <div role="dialog">
        <h1>{title}</h1>
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options = [] }: any) => (
    <div data-testid={`custom-select-${id}`}>
      <span data-testid={`value-${id}`}>{value ?? ''}</span>
      {options.map((opt: any) => (
        <button
          key={opt.value}
          type="button"
          data-testid={`option-${id}-${opt.value}`}
          onClick={() => onValueChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, onSelect }: any) => (
    // The list filter and the Add Usage dialog each render a picker; only the dialog's is `pick-client`.
    <button type="button" data-testid={id === 'usage-filter-client-id' ? 'pick-client-filter' : 'pick-client'} onClick={() => onSelect('client-1')}>
      pick client
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data }: any) => <div data-testid="usage-table">{data.map((row: any) => <span key={row.usage_id}>{row.comments}</span>)}</div>,
}));

vi.mock('@alga-psa/ui/components/ClientNameCell', () => ({ default: () => null }));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/charts/BucketUsageChart', () => ({ default: ({ bucketData }: any) => <div>{bucketData.display_label}: {bucketData.remaining_minutes}</div> }));

vi.mock('@alga-psa/ui/components/Skeleton', () => ({ Skeleton: () => null }));

vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({
  default: ({ text }: { text?: React.ReactNode }) => <div>{text}</div>,
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, ...props }: any) => <div {...props}>{children}</div>,
  AlertTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const { default: UsageTracking } = await import(
  '../src/components/billing-dashboard/UsageTracking'
);

const initialServices = [
  {
    service_id: 'svc-1',
    service_name: 'Managed Seats',
    item_kind: 'service',
  },
] as any;

const eligibleLines = [
  {
    client_contract_line_id: 'line-a',
    contract_line_name: 'Managed Seats',
    contract_line_type: 'Usage',
    contract_name: 'Good and Natural',
    start_date: '2026-01-01T00:00:00.000Z',
    end_date: null,
    has_bucket_overlay: false,
  },
];

/** Opens the new usage dialog and fills client + service so the form is submittable. */
async function openAndFillAddDialog() {
  fireEvent.click(await screen.findByRole('button', { name: /New usage record/i }));
  await screen.findByRole('dialog');
  fireEvent.click(screen.getByTestId('pick-client'));
  fireEvent.click(screen.getByTestId('option-service-select-svc-1'));
  // Wait for the single eligible line to auto-select so form state settles.
  await waitFor(() =>
    expect(screen.getByTestId('value-contract-line-select').textContent).toBe('line-a'),
  );
}

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('UsageTracking add-usage request_id replay key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getUsageRecords.mockResolvedValue([]);
    actionMocks.getRemainingBucketUnits.mockResolvedValue([]);
    actionMocks.getEligibleContractLinesForUI.mockResolvedValue(eligibleLines);
    actionMocks.createUsageRecord.mockResolvedValue({
      usage_id: 'usage-new',
      client_id: 'client-1',
      service_id: 'svc-1',
      quantity: 5,
      usage_date: usageDateToStored(todayUsageDate()),
      contract_line_id: 'line-a',
    });
  });

  it('reuses the request_id for unchanged retries and regenerates it when content changes', async () => {
    // Keep the dialog open across resubmissions by failing the first two
    // attempts — the real retry scenario the replay key exists for.
    actionMocks.createUsageRecord
      .mockRejectedValueOnce(new Error('network drop'))
      .mockRejectedValueOnce(new Error('network drop'));

    render(<UsageTracking initialServices={initialServices} />);
    await openAndFillAddDialog();

    // First submit: payload carries a non-empty request_id.
    fireEvent.click(document.getElementById('submit-usage-button')!);
    await waitFor(() => expect(actionMocks.createUsageRecord).toHaveBeenCalledTimes(1));
    const firstId = actionMocks.createUsageRecord.mock.calls[0][0].request_id;
    expect(typeof firstId).toBe('string');
    expect(firstId.length).toBeGreaterThan(0);

    // The submit button is disabled for the duration of the in-flight
    // request (isSaving). Reaching call-count 1 only confirms the request
    // started, not that its rejection has been handled yet — clicking again
    // while the button is still disabled is silently swallowed by the DOM
    // and would never produce a second call, regardless of how long the
    // next waitFor is given to time out. Wait for the button to be
    // re-enabled so the second click lands on the real retry path.
    await waitFor(() =>
      expect(document.getElementById('submit-usage-button')).not.toBeDisabled(),
    );

    // Second submit with the form untouched: identical retry, SAME id.
    fireEvent.click(document.getElementById('submit-usage-button')!);
    await waitFor(() => expect(actionMocks.createUsageRecord).toHaveBeenCalledTimes(2));
    expect(actionMocks.createUsageRecord.mock.calls[1][0].request_id).toBe(firstId);

    await waitFor(() =>
      expect(document.getElementById('submit-usage-button')).not.toBeDisabled(),
    );

    // Change the quantity, then submit: a changed submission must be a fresh
    // request, not a replay of the failed one.
    fireEvent.change(document.getElementById('quantity-input')!, { target: { value: '9' } });
    fireEvent.click(document.getElementById('submit-usage-button')!);
    await waitFor(() => expect(actionMocks.createUsageRecord).toHaveBeenCalledTimes(3));
    const thirdCall = actionMocks.createUsageRecord.mock.calls[2][0];
    expect(thirdCall.quantity).toBe(9);
    expect(thirdCall.request_id).not.toBe(firstId);
    expect(thirdCall.request_id.length).toBeGreaterThan(0);
  });
});

describe('UsageTracking service-period deep-link context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getUsageRecords.mockResolvedValue([]);
    actionMocks.getRemainingBucketUnits.mockResolvedValue([]);
    actionMocks.getEligibleContractLinesForUI.mockResolvedValue(eligibleLines);
    actionMocks.createUsageRecord.mockResolvedValue({
      usage_id: 'usage-new',
      client_id: 'client-1',
      service_id: 'svc-1',
      quantity: 0,
      usage_date: usageDateToStored('2026-07-01'),
      contract_line_id: 'line-a',
    });
  });

  it('loads records scoped to [periodStart, periodEnd) and renders a clearable note', async () => {
    render(
      <UsageTracking
        initialServices={initialServices}
        initialPeriodStart="2026-07-01"
        initialPeriodEnd="2026-08-01"
      />,
    );

    // The records load carries the period: start at the period-start UTC
    // midnight, end strictly BEFORE the period-end UTC midnight (getUsageRecords
    // compares end_date inclusively, and entries dated on the period end belong
    // to the next period).
    await waitFor(() => expect(actionMocks.getUsageRecords).toHaveBeenCalled());
    const filteredCall = actionMocks.getUsageRecords.mock.calls.at(-1)![0];
    expect(filteredCall.start_date).toBe('2026-07-01T00:00:00.000Z');
    expect(filteredCall.end_date).toBe('2026-07-31T23:59:59.999Z');

    // The context note is visible and dismissible.
    expect(
      await screen.findByText(/Showing usage for the service period/),
    ).toBeTruthy();
    const callsBeforeClear = actionMocks.getUsageRecords.mock.calls.length;
    fireEvent.click(document.getElementById('usage-filter-period-remove')!);

    // Clearing removes the note and reloads without the period bounds.
    await waitFor(() =>
      expect(actionMocks.getUsageRecords.mock.calls.length).toBeGreaterThan(callsBeforeClear),
    );
    const unfilteredCall = actionMocks.getUsageRecords.mock.calls.at(-1)![0];
    expect(unfilteredCall.start_date).toBeUndefined();
    expect(unfilteredCall.end_date).toBeUndefined();
    expect(screen.queryByText(/Showing usage for the service period/)).toBeNull();
  });

  it('defaults the new record date to the period start when today is outside the period', async () => {
    // A period fixed far in the past keeps "today outside the period" true
    // whenever the test runs.
    render(
      <UsageTracking
        initialServices={initialServices}
        initialPeriodStart="2000-01-01"
        initialPeriodEnd="2000-02-01"
      />,
    );

    await openAndFillAddDialog();
    fireEvent.click(document.getElementById('submit-usage-button')!);

    await waitFor(() => expect(actionMocks.createUsageRecord).toHaveBeenCalledTimes(1));
    expect(actionMocks.createUsageRecord.mock.calls[0][0].usage_date).toBe(
      usageDateToStored('2000-01-01'),
    );
  });

  it('keeps today as the default date when it falls inside the period', async () => {
    const today = todayUsageDate();
    render(
      <UsageTracking
        initialServices={initialServices}
        initialPeriodStart={today}
        initialPeriodEnd="2099-01-01"
      />,
    );

    await openAndFillAddDialog();
    fireEvent.click(document.getElementById('submit-usage-button')!);

    await waitFor(() => expect(actionMocks.createUsageRecord).toHaveBeenCalledTimes(1));
    expect(actionMocks.createUsageRecord.mock.calls[0][0].usage_date).toBe(
      usageDateToStored(today),
    );
  });
});

describe('UsageTracking contextual period reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.getUsageRecords.mockResolvedValue([]);
    actionMocks.getRemainingBucketUnits.mockResolvedValue([]);
    actionMocks.getEligibleContractLinesForUI.mockResolvedValue(eligibleLines);
    actionMocks.upsertUsagePeriodTotal.mockResolvedValue({total: {quantity: 12, revision: 3}});
  });
  it.each([null, {quantity: 10, revision: 2, lifecycle_state: 'recorded'}])('creates or corrects the selected August report with current identity: %j', async total => {
    actionMocks.getUsagePeriodEntryContext.mockResolvedValue({measurement_mode: 'period_total', total});
    render(<UsageTracking initialServices={initialServices} initialClientId="client-1" initialServiceId="svc-1"
      initialContractLineId="line-a" initialConfigId="config-a" initialPeriodStart="2026-08-01" initialPeriodEnd="2026-09-01" returnToPreview />);
    const input = await screen.findByRole('textbox', {name: 'Period count for Managed Seats'});
    expect((input as HTMLInputElement).value).toBe(total ? '10' : '');
    // For the null case the expected value is '' both before and after the
    // context load, so the assertion above cannot tell "loaded" from "still
    // loading". Typing into an unsettled component let the load land afterwards,
    // reset the input and swallow the click -- which is why only this parameter
    // failed in CI, with the save action never called. Wait for the load to
    // actually settle before interacting.
    await waitFor(() => expect(actionMocks.getUsagePeriodEntryContext).toHaveBeenCalled());
    await act(async () => {});
    fireEvent.change(input, {target: {value: '12'}});
    fireEvent.click(document.getElementById('period-total-save-usage-tracking-context')!);
    await waitFor(() => expect(actionMocks.upsertUsagePeriodTotal).toHaveBeenCalledWith(expect.objectContaining({
      client_id: 'client-1', client_contract_line_id: 'line-a', service_id: 'svc-1', config_id: 'config-a',
      period_start: '2026-08-01', period_end: '2026-08-31', quantity: 12, request_id: expect.any(String),
      ...(total ? {expected_revision: 2} : {}),
    })));
    if (!total) expect(actionMocks.upsertUsagePeriodTotal.mock.calls[0][0]).not.toHaveProperty('expected_revision');
    expect(actionMocks.push).toHaveBeenCalledWith('/msp/billing?tab=invoicing&subtab=generate&resumeUsagePreview=1');
  });
});


describe('UsageTracking bucket failure recovery', () => {
  it.each(['thrown', 'returned'])('clears a previous balance on %s failure and retries without losing usage or filters', async (failureKind) => {
    vi.clearAllMocks();
    actionMocks.getUsageRecords.mockResolvedValue([{ usage_id: 'retained-usage', comments: 'Retained usage row' }]);
    actionMocks.getRemainingBucketUnits
      .mockResolvedValueOnce([{ contract_line_id: 'line-a', service_id: 'svc-1', display_label: 'Old balance', remaining_minutes: 120 }])
      .mockImplementationOnce(async () => {
        if (failureKind === 'returned') return { actionError: 'private database failure' };
        throw new Error('private database failure');
      })
      .mockResolvedValueOnce([{ contract_line_id: 'line-b', service_id: 'svc-1', display_label: 'Recovered balance', remaining_minutes: 60 }]);
    const props = { initialServices, initialServiceId: 'svc-1' };
    const { rerender } = render(<UsageTracking {...props} initialClientId="client-1" />);
    expect(await screen.findByText('Old balance: 120')).toBeTruthy();
    rerender(<UsageTracking {...props} initialClientId="client-2" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Bucket balances could not be loaded');
    expect(screen.queryByText('Old balance: 120')).toBeNull();
    expect(screen.getByText('Retained usage row')).toBeTruthy();
    expect(screen.queryByText('private database failure')).toBeNull();
    const usageLoads = actionMocks.getUsageRecords.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Retry bucket balances' }));
    expect(await screen.findByText('Recovered balance: 60')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Retained usage row')).toBeTruthy();
    expect(actionMocks.getUsageRecords).toHaveBeenCalledTimes(usageLoads);
    expect(actionMocks.getRemainingBucketUnits).toHaveBeenLastCalledWith(expect.objectContaining({ clientId: 'client-2' }));
    expect(actionMocks.getUsageRecords).toHaveBeenLastCalledWith(expect.objectContaining({ client_id: 'client-2', service_id: 'svc-1' }));
  });
});


it('ignores a late bucket response from the previously selected client', async () => {
  vi.clearAllMocks();
  actionMocks.getUsageRecords.mockResolvedValue([]);
  let finishOld!: (value: any) => void;
  let finishCurrent!: (value: any) => void;
  actionMocks.getRemainingBucketUnits.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishCurrent = resolve; }));
  const { rerender } = render(<UsageTracking initialServices={initialServices} initialClientId="client-1" />);
  await waitFor(() => expect(actionMocks.getRemainingBucketUnits).toHaveBeenCalledTimes(1));
  rerender(<UsageTracking initialServices={initialServices} initialClientId="client-2" />);
  await waitFor(() => expect(actionMocks.getRemainingBucketUnits).toHaveBeenCalledTimes(2));
  await act(async () => finishOld([{ contract_line_id: 'old-line', service_id: 'svc-1', display_label: 'Wrong client balance', remaining_minutes: 900 }]));
  expect(screen.queryByText('Wrong client balance: 900')).toBeNull();
  await act(async () => finishCurrent([{ contract_line_id: 'current-line', service_id: 'svc-1', display_label: 'Current client balance', remaining_minutes: 60 }]));
  expect(await screen.findByText('Current client balance: 60')).toBeTruthy();
});
