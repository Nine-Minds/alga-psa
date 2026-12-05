/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ClientBillingSchedule } from '../../../../../packages/clients/src/components/clients/ClientBillingSchedule';

vi.mock('react-hot-toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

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
const mockPreviewClientCadenceChange = vi.fn(async () => ({
  billingCycle: 'monthly',
  unbilledPeriodsToRegenerate: 2,
  linesAffected: 1,
  regenerationStart: '2026-02-01T00:00:00Z',
  billedPeriodsInRange: false,
  affectedScheduleKeys: [],
  clientCadenceLineCount: 0,
  exampleLinePeriodCents: null as number | null,
}));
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

vi.mock('../../../../../packages/clients/src/lib/billingHelpers', () => ({
  getClientBillingCycleAnchorAsync: (...args: any[]) => mockGetClientBillingCycleAnchor(...args),
  previewBillingPeriodsForScheduleAsync: (...args: any[]) => mockPreviewBillingPeriodsForSchedule(...args),
  previewBillingHistoryBootstrapAsync: (...args: any[]) => mockPreviewBillingHistoryBootstrap(...args),
  previewClientCadenceChangeAsync: (...args: any[]) => mockPreviewClientCadenceChange(...args),
  updateClientBillingScheduleAsync: (...args: any[]) => mockUpdateClientBillingSchedule(...args),
  createNextBillingCycleAsync: (...args: any[]) => mockCreateNextBillingCycle(...args),
}));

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
    render(<ClientBillingSchedule clientId="client-1" />);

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

  // A line that invoices on the client's schedule is priced per CLIENT billing
  // period and that rate does NOT scale with the cycle, so changing the cycle
  // changes what every such line bills per month. The review step has to say so
  // while the change can still be abandoned.
  it('states how many lines bill per client period, and that the rate does not scale', async () => {
    mockPreviewClientCadenceChange.mockResolvedValueOnce({
      billingCycle: 'monthly',
      unbilledPeriodsToRegenerate: 2,
      linesAffected: 4,
      regenerationStart: '2026-02-01T00:00:00Z',
      billedPeriodsInRange: false,
      affectedScheduleKeys: [],
      clientCadenceLineCount: 4,
      exampleLinePeriodCents: 30000,
    });

    render(<ClientBillingSchedule clientId="client-1" />);

    await waitFor(() => {
      expect(screen.getByText('Edit schedule')).toBeTruthy();
    });
    fireEvent.click(screen.getByText('Edit schedule'));
    await waitFor(() => {
      expect(screen.getByText('Review changes')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('Review changes'));

    const impact = await waitFor(() => {
      const node = document.querySelector('[data-automation-id="client-billing-cadence-impact-lines"]');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });

    expect(impact.textContent).toContain('4 contract line');
    expect(impact.textContent).toContain('bill per client billing period');
    expect(impact.textContent).toContain('does not scale');
    // The example names the same amount twice on purpose: a 300.00 line bills
    // 300.00 per period whatever the period is.
    expect(impact.textContent).toContain('300.00');

    // Said before anything is written: the cycle change is still unsaved.
    expect(mockUpdateClientBillingSchedule).not.toHaveBeenCalled();
  });

  // Same sentence in German: the cycle name is translated (not the stored
  // 'monthly' token) and the amount is a German number, not an en-US one.
  it('states that effect in the reader language, with no English cadence name', async () => {
    germanMode = true;
    mockPreviewClientCadenceChange.mockResolvedValueOnce({
      billingCycle: 'monthly',
      unbilledPeriodsToRegenerate: 2,
      linesAffected: 4,
      regenerationStart: '2026-02-01T00:00:00Z',
      billedPeriodsInRange: false,
      affectedScheduleKeys: [],
      clientCadenceLineCount: 4,
      exampleLinePeriodCents: 30000,
    });

    render(<ClientBillingSchedule clientId="client-1" />);

    await waitFor(() => {
      expect(screen.getByText('Zeitplan bearbeiten')).toBeTruthy();
    });
    fireEvent.click(screen.getByText('Zeitplan bearbeiten'));
    await waitFor(() => {
      expect(screen.getByText('Änderungen prüfen')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('Änderungen prüfen'));

    const impact = await waitFor(() => {
      const node = document.querySelector('[data-automation-id="client-billing-cadence-impact-lines"]');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    });

    const text = impact.textContent ?? '';
    expect(text).toContain('pro Kundenabrechnungszeitraum');
    expect(text).toContain('in jedem monatlich Zeitraum');
    expect(text.toLowerCase()).not.toContain('monthly');
    expect(text).toContain('300,00');
    expect(text).not.toContain('300.00');
  });
});
