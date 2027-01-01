/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ClientCadenceChangePreview } from '@alga-psa/shared/billingClients/clientCadenceScheduleRegeneration';
import type { PreviewClientCadenceChangeInput } from '@alga-psa/shared/billingClients/clientCadencePeriodValue';
import { ClientCrossFeatureProvider, type ClientCrossFeatureCallbacks } from '../../../../../packages/clients/src/context/ClientCrossFeatureContext';
import { toast } from 'react-hot-toast';
import { ClientBillingSchedule } from '../../../../../packages/clients/src/components/clients/ClientBillingSchedule';
import { ClientCadenceFinancialPreview } from '../../../../../packages/clients/src/components/clients/ClientCadenceFinancialPreview';

vi.mock('react-hot-toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    custom: vi.fn(),
  },
}));

// Permission errors go to a custom toast; render its body to read the message.
const renderedToast = () => {
  const renderToast = vi.mocked(toast.custom).mock.calls[0][0] as (t: { visible: boolean }) => React.ReactElement;
  return render(renderToast({ visible: true })).container.textContent;
};

vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, title, children, footer }: any) => (
    isOpen ? (
      <div>
        <div>{title}</div>
        {children}
        {footer}
      </div>
    ) : null
  ),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select
      id={id}
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {options.map((o: any) => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </select>
  ),
}));

const mockGetClientBillingCycleAnchor = vi.fn(async () => ({
  billingCycle: 'monthly',
  anchor: { dayOfMonth: 1, monthOfYear: null, dayOfWeek: null, referenceDate: null },
  cadenceContext: {
    cadenceOwner: 'client',
    changeScopeDescription: 'Client-schedule edits affect future client-cadence windows only.',
    scheduleDescription: 'Recurring charges invoice on this schedule. Contract-anniversary charges bill on their own dates.',
    previewDescription: 'This preview is for client-cadence windows only. Contract cadence is previewed at the recurring line.',
    previewHeading: 'Upcoming client-owned invoice windows (preview)',
  }
}));

const mockPreviewBillingPeriodsForSchedule = vi.fn(async () => ({
  cadenceContext: {
    cadenceOwner: 'client',
    changeScopeDescription: 'Client-schedule edits affect future client-cadence windows only.',
    scheduleDescription: 'Recurring charges invoice on this schedule. Contract-anniversary charges bill on their own dates.',
    previewDescription: 'This preview is for client-cadence windows only. Contract cadence is previewed at the recurring line.',
    previewHeading: 'Upcoming client-owned invoice windows (preview)',
  },
  periods: [
    { periodStartDate: '2026-01-01T00:00:00Z', periodEndDate: '2026-02-01T00:00:00Z' },
    { periodStartDate: '2026-02-01T00:00:00Z', periodEndDate: '2026-03-01T00:00:00Z' },
    { periodStartDate: '2026-03-01T00:00:00Z', periodEndDate: '2026-04-01T00:00:00Z' },
  ],
}));

const mockUpdateClientBillingSchedule = vi.fn(async () => ({ success: true }));
const noImpact: ClientCadenceChangePreview = {
  billingCycle: 'monthly',
  unbilledPeriodsToRegenerate: 2,
  linesAffected: 1,
  regenerationStart: '2026-02-01T00:00:00Z',
  billedPeriodsInRange: false,
  affectedScheduleKeys: [],
  lineValues: [],
  requiresAcknowledgement: false,
};
const mockPreviewClientCadenceChange = vi.fn(async (_input: PreviewClientCadenceChangeInput) => noImpact);

const financialImpact: ClientCadenceChangePreview = {
  ...noImpact,
  billingCycle: 'quarterly',
  requiresAcknowledgement: true,
  lineValues: [
    {
      contractId: 'contract-1', contractName: 'Managed services', lineId: 'line-1', lineName: 'Fixed fee',
      assignmentId: 'assignment-1', cadenceOwner: 'client', affected: true,
      currencyCode: 'USD',
      current: { frequency: 'monthly', periodCents: 150000, monthlyCents: 150000 },
      proposed: { frequency: 'quarterly', periodCents: 150000, monthlyCents: 50000 },
      requiresAcknowledgement: true,
      prepaidBlock: null,
      transitions: [{ start: '2026-02-01', end: '2026-04-01', periodCents: 100000 }],
    },
    {
      contractId: 'contract-2', contractName: 'Support', lineId: 'line-2', lineName: 'Prepaid support',
      assignmentId: 'assignment-2', cadenceOwner: 'client', affected: true,
      currencyCode: 'EUR',
      current: { frequency: 'monthly', periodCents: 150000, monthlyCents: 150000 },
      proposed: { frequency: 'quarterly', periodCents: 150000, monthlyCents: 50000 },
      requiresAcknowledgement: true,
      prepaidBlock: { blockMinutes: 600, rolloverPeriods: 2 },
      transitions: [],
    },
    {
      contractId: 'contract-2', contractName: 'Support', lineId: 'line-3', lineName: 'Contract license',
      assignmentId: 'assignment-2', cadenceOwner: 'contract', affected: false,
      currencyCode: 'EUR',
      current: { frequency: 'annually', periodCents: 0, monthlyCents: 0 },
      proposed: { frequency: 'annually', periodCents: 0, monthlyCents: 0 },
      requiresAcknowledgement: false,
      prepaidBlock: null,
      transitions: [],
    },
  ],
};

function renderSchedule() {
  render(
    <ClientCrossFeatureProvider value={{ previewClientCadenceChange: mockPreviewClientCadenceChange } as ClientCrossFeatureCallbacks}>
      <ClientBillingSchedule clientId="client-1" />
    </ClientCrossFeatureProvider>,
  );
}

function chooseCycle(cycle: string) {
  fireEvent.change(document.getElementById('client-billing-cycle-type')!, { target: { value: cycle } });
}

const mockPreviewBillingHistoryBootstrap = vi.fn(async () => ({
  requestedHistoryStartDate: '2025-01-15T00:00:00Z',
  normalizedHistoryStartBoundary: '2025-01-01T00:00:00Z',
  earliestInvoicedCycleStartBoundary: null,
  status: 'eligible',
  blockedReason: null,
  affectedUninvoicedCycleCount: 0,
}));

const mockCreateNextBillingCycle = vi.fn(async () => ({ success: true }));

/**
 * German only where a test asks for it: the other cases assert the English
 * copy, which comes from each call's `defaultValue` on the real hook. In German
 * mode `t` resolves against the REAL `msp/clients` resources and numbers are
 * formatted for `de`, so an English cadence name or a dot-decimal amount inside
 * translated copy fails.
 */
let germanMode = false;

const GERMAN_CLIENTS = JSON.parse(
  readFileSync(
    path.resolve(__dirname, '../../../../public/locales/de/msp/clients.json'),
    'utf8',
  ),
) as Record<string, unknown>;

const germanValue = (namespace: string, key: string): string | undefined => {
  if (namespace !== 'msp/clients') return undefined;
  let node: unknown = GERMAN_CLIENTS;
  for (const segment of key.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return typeof node === 'string' ? node : undefined;
};

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    useTranslation: (namespace?: any, options?: any) => {
      const real = actual.useTranslation(namespace, options);
      if (!germanMode) return real;
      return {
        ...real,
        t: (key: string, opts?: any) => {
          const template = germanValue(String(namespace), key)
            ?? (typeof opts?.defaultValue === 'string' ? opts.defaultValue : key);
          return template.replace(
            /\{\{(\w+)\}\}/g,
            (_match: string, name: string) => String(opts?.[name] ?? `{{${name}}}`),
          );
        },
        i18n: { ...(real.i18n ?? {}), language: 'de' },
      };
    },
    useOptionalI18n: () => germanMode ? { locale: 'de' } : null,
    useFormatters: () => {
      const real = actual.useFormatters();
      if (!germanMode) return real;
      return {
        ...real,
        locale: 'de',
        formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
          new Intl.NumberFormat('de-DE', options).format(value),
      };
    },
  };
});

vi.mock('../../../../../packages/clients/src/components/clients/useClientBillingWritePermissions', () => ({
  useClientBillingWritePermissions: () => ({ canUpdateBilling: true, canCreateCycle: true }),
}));

vi.mock('../../../../../packages/clients/src/lib/billingHelpers', () => ({
  getClientBillingCycleAnchorAsync: (...args: any[]) => mockGetClientBillingCycleAnchor(...args),
  previewBillingPeriodsForScheduleAsync: (...args: any[]) => mockPreviewBillingPeriodsForSchedule(...args),
  previewBillingHistoryBootstrapAsync: (...args: any[]) => mockPreviewBillingHistoryBootstrap(...args),
  updateClientBillingScheduleAsync: (...args: any[]) => mockUpdateClientBillingSchedule(...args),
  createNextBillingCycleAsync: (...args: any[]) => mockCreateNextBillingCycle(...args),
}));

const mockGetClientBillingProfileCycles = vi.fn(async (..._args: any[]): Promise<unknown> => []);
vi.mock('../../../../../packages/clients/src/actions/clientBillingProfileActions', () => ({
  getClientBillingProfileCycles: (...args: any[]) => mockGetClientBillingProfileCycles(...args),
}));

const profileCycle = (name: string, isDefault: boolean, billingCycle: string) => ({
  billingProfileId: name, name, isDefault, billingCycle,
}) as any;

const byAutomationId = (id: string) => document.querySelector(`[data-automation-id="${id}"]`);
const scheduleText = () => byAutomationId('client-billing-schedule-description')?.textContent;

const openEditDialog = async () => {
  await waitFor(() => expect(screen.getByText('Edit schedule')).toBeTruthy());
  fireEvent.click(screen.getByText('Edit schedule'));
  await waitFor(() => expect(screen.getByText('Review changes')).toBeTruthy());
};

const CLIENT_SCHEDULE_TEXT =
  'Recurring charges invoice on this schedule. Contract-anniversary charges bill on their own dates.';

describe('ClientBillingSchedule', () => {
  // These mocks live at module scope and the lane shuffles test order, so each
  // test starts from no recorded calls (implementations are kept).
  beforeEach(() => {
    vi.clearAllMocks();
    germanMode = false;
  });

  // RTL auto-cleanup only registers for the first test file in the shared fork,
  // so clean up explicitly to avoid this file's render leaking into the next file.
  afterEach(() => {
    cleanup();
    germanMode = false;
  });

  it('saves a monthly day-of-month anchor via updateClientBillingSchedule', async () => {
    renderSchedule();

    await waitFor(() => {
      expect(screen.getByText('Edit schedule')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('Create next cycle'));
    await waitFor(() => {
      expect(mockCreateNextBillingCycle).toHaveBeenCalledWith('client-1');
    });

    fireEvent.click(screen.getByText('Edit schedule'));
    await waitFor(() => {
      expect(screen.getByText('Review changes')).toBeTruthy();
    });

    expect(screen.getByText(
      'Recurring charges invoice on this schedule. Contract-anniversary charges bill on their own dates.'
    )).toBeTruthy();
    expect(screen.getByText(
      'This preview is for client-cadence windows only. Contract cadence is previewed at the recurring line.'
    )).toBeTruthy();
    expect(screen.getByText('Upcoming client-owned invoice windows (preview)')).toBeTruthy();

    await waitFor(() => {
      expect(mockPreviewBillingPeriodsForSchedule).toHaveBeenCalled();
      expect(screen.getByText('2026-01-01 → 2026-02-01')).toBeTruthy();
      expect(screen.getByText('2026-02-01 → 2026-03-01')).toBeTruthy();
      expect(screen.getByText('2026-03-01 → 2026-04-01')).toBeTruthy();
    });

    const daySelect = document.getElementById('client-billing-anchor-day-of-month') as HTMLSelectElement | null;
    expect(daySelect).toBeTruthy();
    fireEvent.change(daySelect as HTMLSelectElement, { target: { value: '10' } });

    await waitFor(() => {
      expect(mockPreviewBillingPeriodsForSchedule).toHaveBeenCalledWith(
        'monthly',
        expect.objectContaining({ dayOfMonth: 10 }),
        expect.objectContaining({ count: 3, referenceDate: expect.any(String) })
      );
    });

    // Saving is now a two-step flow: "Review changes" computes the cadence-change
    // impact, then "Confirm & save" applies it (commit 9b88ef86c7).
    fireEvent.click(screen.getByText('Review changes'));

    await waitFor(() => {
      expect(mockPreviewClientCadenceChange).toHaveBeenCalledWith({
        clientId: 'client-1',
        billingCycle: 'monthly',
        anchor: {
          dayOfMonth: 10,
          monthOfYear: null,
          dayOfWeek: null,
          referenceDate: null
        },
      });
      expect(screen.getByText('Confirm & save')).toBeTruthy();
    });

    expect(screen.getByText('Review before you apply')).toBeTruthy();

    fireEvent.click(screen.getByText('Confirm & save'));

    await waitFor(() => {
      expect(mockUpdateClientBillingSchedule).toHaveBeenCalledWith({
        clientId: 'client-1',
        billingCycle: 'monthly',
        anchor: {
          dayOfMonth: 10,
          monthOfYear: null,
          dayOfWeek: null,
          referenceDate: null
        },
        billingHistoryStartDate: null,
      });
    });
  });

  it('shows the financial comparison, rollover and partial periods before enabling save', async () => {
    mockPreviewClientCadenceChange.mockResolvedValueOnce(financialImpact);
    renderSchedule();
    fireEvent.click(await screen.findByText('Edit schedule'));
    chooseCycle('quarterly');
    fireEvent.click(screen.getByText('Review changes'));

    const fixed = within((await screen.findByText('Fixed fee')).closest('tr')!);
    expect(fixed.getAllByText('$1,500.00 per full period')).toHaveLength(2);
    expect(fixed.getByText('$1,500.00 effective per month')).toBeTruthy();
    expect(fixed.getByText('$500.00 effective per month')).toBeTruthy();
    expect(fixed.getByText('$1,000.00 less per month')).toBeTruthy();
    expect(fixed.getByText(/Partial period.*\$1,000.00/)).toBeTruthy();

    const block = within(screen.getByText('Prepaid support').closest('tr')!);
    expect(block.getByText('10 hours per service period')).toBeTruthy();
    expect(block.getAllByText('€1,500.00 per full period')).toHaveLength(2);
    expect(block.getByText('€500.00 effective per month')).toBeTruthy();
    expect(block.getByText(/2 more service periods.*Monthly to Quarterly/)).toBeTruthy();

    const contract = within(screen.getByRole('table', { name: 'Unaffected contract-cadence lines' }));
    expect(contract.getAllByText('Annually')).toHaveLength(2);
    expect(contract.getAllByText('€0.00 per full period')).toHaveLength(2);
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm & save' });
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(mockUpdateClientBillingSchedule).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox', { name: /schedule change can affect recurring charges/ }));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(mockUpdateClientBillingSchedule).toHaveBeenCalledWith(expect.objectContaining({ billingCycle: 'quarterly' })));
  });

  // A real i18next over the shipped files, so the plural keys themselves resolve.
  it.each([
    ['en', 1, 'Unused hours carry forward for 1 more service period. That period changes from Monthly to Quarterly.'],
    ['en', 2, 'Unused hours carry forward for 2 more service periods. Those periods change from Monthly to Quarterly.'],
    ['pl', 1, /przez jeszcze 1 okres świadczenia/],
    ['pl', 2, /przez jeszcze 2 okresy świadczenia/],
    ['pl', 5, /przez jeszcze 5 okresów świadczenia/],
  ] as const)('words the rollover periods in %s for a count of %i', async (lng, rolloverPeriods, text) => {
    const i18n = createInstance();
    await i18n.init({
      lng,
      ns: ['msp/clients'],
      resources: { [lng]: { 'msp/clients': JSON.parse(readFileSync(
        path.resolve(__dirname, `../../../../public/locales/${lng}/msp/clients.json`), 'utf8',
      )) } },
    });
    const block = financialImpact.lineValues[1];
    render(
      <I18nextProvider i18n={i18n}>
        <ClientCadenceFinancialPreview
          lines={[{ ...block, prepaidBlock: { blockMinutes: 600, rolloverPeriods } }]}
          cycleLabel={cycle => cycle === 'monthly' ? 'Monthly' : 'Quarterly'}
        />
      </I18nextProvider>,
    );

    expect(screen.getByText(text)).toBeTruthy();
  });

  it('localizes cadence, money and unavailable values', async () => {
    germanMode = true;
    const block = financialImpact.lineValues[1];
    mockPreviewClientCadenceChange.mockResolvedValueOnce({
      ...financialImpact,
      lineValues: [{ ...block, current: { ...block.current, periodCents: null, monthlyCents: null } }],
    });
    renderSchedule();
    fireEvent.click(await screen.findByText('Zeitplan bearbeiten'));
    chooseCycle('quarterly');
    fireEvent.click(screen.getByText('Änderungen prüfen'));
    const comparison = within(await screen.findByRole('table', { name: 'Betroffene Positionen im Kundenrhythmus' }));
    expect(comparison.getByText('Vierteljährlich')).toBeTruthy();
    expect(comparison.getByText('Nicht verfügbar pro vollem Zeitraum')).toBeTruthy();
    expect(comparison.getByText(/500,00\s+€ effektiv pro Monat/)).toBeTruthy();
  });

  it('only accepts acknowledgement for the latest proposal, ignoring stale responses', async () => {
    let finishStaleReview!: (preview: ClientCadenceChangePreview) => void;
    const staleReview = new Promise<ClientCadenceChangePreview>(resolve => { finishStaleReview = resolve; });
    mockPreviewClientCadenceChange
      .mockReturnValueOnce(staleReview)
      .mockResolvedValueOnce(financialImpact)
      .mockResolvedValueOnce(financialImpact);
    renderSchedule();
    fireEvent.click(await screen.findByText('Edit schedule'));
    chooseCycle('annually');
    fireEvent.click(screen.getByText('Review changes'));

    chooseCycle('quarterly');
    fireEvent.click(screen.getByText('Review changes'));
    const acknowledgement = await screen.findByRole<HTMLInputElement>('checkbox');
    fireEvent.click(acknowledgement);
    expect(acknowledgement.checked).toBe(true);

    await act(async () => finishStaleReview({ ...noImpact, billingCycle: 'annually' }));
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true);

    chooseCycle('monthly');
    expect(screen.queryByRole('checkbox')).toBeNull();
    chooseCycle('quarterly');
    fireEvent.click(screen.getByText('Review changes'));
    expect((await screen.findByRole<HTMLInputElement>('checkbox')).checked).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm & save' }).disabled).toBe(true);
    expect(mockUpdateClientBillingSchedule).not.toHaveBeenCalled();
  });

  it('keeps the text when no billing profile bills on another cycle', async () => {
    render(
      <ClientBillingSchedule clientId="client-1" initialProfileCycles={[profileCycle('Main', true, 'monthly')]} />,
    );
    await openEditDialog();

    expect(scheduleText()).toBe(CLIENT_SCHEDULE_TEXT);
    expect(byAutomationId('client-billing-preview-profile-cycles')).toBeNull();
    expect(screen.getByText(/This preview is for client-cadence windows only/)).toBeTruthy();
    expect(mockGetClientBillingProfileCycles).not.toHaveBeenCalled();
  });

  it('says that the default profile bills on its own cycle, on the panel and beside the preview', async () => {
    mockGetClientBillingProfileCycles.mockResolvedValueOnce([
      profileCycle('Main', true, 'quarterly'), profileCycle('North', false, 'annually'),
    ]);
    render(<ClientBillingSchedule clientId="client-1" />);
    await openEditDialog();

    const note = 'The default billing profile bills on its own cycle (quarterly). '
      + 'This schedule applies to billing profiles without their own cycle. '
      + 'Charges on the invoice of billing profile "North" follow that profile\'s cycle (annually). '
      + 'Contract-anniversary charges bill on their own dates.';
    expect(scheduleText()).toBe(note);
    expect(byAutomationId('client-billing-preview-profile-cycles')?.textContent).toBe(note);
    // The panel still shows and edits the client's own schedule.
    expect(screen.getByText('Monthly (day 1)')).toBeTruthy();
    expect((document.getElementById('client-billing-cycle-type') as HTMLSelectElement).value).toBe('monthly');
    expect(screen.queryByText(/This preview is for client-cadence windows only/)).toBeNull();
  });

  it('names a separately billing profile on another cycle and keeps the schedule for the rest', async () => {
    render(
      <ClientBillingSchedule clientId="client-1" initialProfileCycles={[profileCycle('North', false, 'quarterly')]} />,
    );
    await openEditDialog();

    const note = 'Charges on the invoice of billing profile "North" follow that profile\'s cycle (quarterly). '
      + 'Other recurring charges invoice on this schedule. '
      + 'Contract-anniversary charges bill on their own dates.';
    expect(scheduleText()).toBe(note);
    expect(byAutomationId('client-billing-preview-profile-cycles')?.textContent).toBe(note);
  });

  it('follows a change of the billing profiles without dropping an unsaved schedule', async () => {
    const { rerender } = render(
      <ClientBillingSchedule clientId="client-1" initialProfileCycles={[]} profilesVersion={0} />,
    );
    await openEditDialog();
    expect(scheduleText()).toBe(CLIENT_SCHEDULE_TEXT);
    const daySelect = () => document.getElementById('client-billing-anchor-day-of-month') as HTMLSelectElement;
    fireEvent.change(daySelect(), { target: { value: '10' } });

    mockGetClientBillingProfileCycles.mockResolvedValueOnce([profileCycle('Main', true, 'quarterly')]);
    rerender(<ClientBillingSchedule clientId="client-1" initialProfileCycles={[]} profilesVersion={1} />);

    await waitFor(() => expect(scheduleText()).toContain('bills on its own cycle (quarterly)'));
    expect(mockGetClientBillingProfileCycles).toHaveBeenCalledTimes(1);
    expect(daySelect().value).toBe('10');
    expect(mockGetClientBillingCycleAnchor).toHaveBeenCalledTimes(1);

    rerender(<ClientBillingSchedule clientId="client-1" initialProfileCycles={[]} profilesVersion={2} />);
    await waitFor(() => expect(scheduleText()).toBe(CLIENT_SCHEDULE_TEXT));
  });

  it('shows a returned permission error from save without reporting success', async () => {
    mockUpdateClientBillingSchedule.mockResolvedValueOnce({
      permissionError: 'Permission denied: billing update required',
    } as never);
    renderSchedule();
    await openEditDialog();

    fireEvent.click(screen.getByText('Review changes'));
    await waitFor(() => expect(screen.getByText('Confirm & save')).toBeTruthy());
    fireEvent.click(screen.getByText('Confirm & save'));

    await waitFor(() => expect(toast.custom).toHaveBeenCalledTimes(1));
    expect(renderedToast()).toContain('Permission denied: billing update required');
    expect(toast.success).not.toHaveBeenCalled();
    // The dialog stays open on the change that was not saved.
    expect(screen.getByText('Confirm & save')).toBeTruthy();
  });

  it('shows a returned permission error from create next cycle', async () => {
    mockCreateNextBillingCycle.mockResolvedValueOnce({
      permissionError: 'Permission denied: billing create required',
    } as never);
    renderSchedule();
    await waitFor(() => expect(screen.getByText('Edit schedule')).toBeTruthy());

    fireEvent.click(screen.getByText('Create next cycle'));

    await waitFor(() => expect(toast.custom).toHaveBeenCalledTimes(1));
    expect(renderedToast()).toContain('Permission denied: billing create required');
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
