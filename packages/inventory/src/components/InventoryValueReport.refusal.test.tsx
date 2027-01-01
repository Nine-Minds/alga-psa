// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const inventoryValueDetailReport = vi.fn();

vi.mock('../actions/inventoryReportingActions', () => ({
  inventoryValueDetailReport: (...args: unknown[]) => inventoryValueDetailReport(...args),
}));

// This package calls `t(key, 'Default')`; the shared UI components it renders call
// `t(key, { defaultValue })`. One stub has to answer both.
const stubT = (key: string, fallback?: string | { defaultValue?: string }) =>
  typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key;

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
  useTranslation: () => ({ t: stubT, i18n: { language: 'en' } }),
  useFormatters: () => ({
    locale: 'de',
    formatCalendarDate: (day: string) => day,
    formatDate: (day: string) => String(day),
    formatNumber: (value: number) => String(value),
    formatCurrency: (value: number) => String(value),
  }),
}));

const { InventoryValueReport } = await import('./InventoryValueReport');

beforeEach(() => {
  inventoryValueDetailReport.mockResolvedValue({ rows: [], totals: [] });
});

afterEach(() => {
  vi.clearAllMocks();
  cleanup();
});

/**
 * What the inventory value screen says when it has nothing to show, which is two different things.
 *
 * "No stock on hand." is a statement about the shelves, and it is false for a viewer the report catalog
 * refused — their shelves may be full; they were simply not allowed to look. So a refusal takes the pane,
 * with the action's own already-localised sentence, exactly as the three sibling inventory reports do.
 */
describe('InventoryValueReport when there is nothing to show', () => {
  it('puts a catalogued refusal in the pane instead of claiming the shelves are empty', async () => {
    inventoryValueDetailReport.mockResolvedValue({
      permissionError: 'Permission denied: inventory reports need inventory:read.',
    });

    render(<InventoryValueReport hostedRange={{ from: '2026-02-01', to: '2026-02-28' }} />);

    await waitFor(() => {
      expect(screen.getByText('Permission denied: inventory reports need inventory:read.')).toBeTruthy();
    });
    expect(document.querySelector('#inventory-value-no-access')).toBeTruthy();
    expect(screen.queryByText('No stock on hand.')).toBeNull();
    // Nothing to total, nothing to print, nothing to export.
    expect(document.querySelector('#inventory-value-totals')).toBeNull();
    expect(document.querySelector('#inventory-value-table')).toBeNull();
  });

  it('treats a client-scope refusal the same way, message error though it is', async () => {
    inventoryValueDetailReport.mockResolvedValue({
      actionError: 'This report covers the whole shop, so it cannot be limited to your clients.',
      messageKey: 'msp/reports:errors.report.clientScopeRefused.not_client_attributable',
    });

    render(<InventoryValueReport />);

    await waitFor(() => {
      expect(document.querySelector('#inventory-value-no-access')).toBeTruthy();
    });
    expect(
      screen.getByText('This report covers the whole shop, so it cannot be limited to your clients.'),
    ).toBeTruthy();
    expect(screen.queryByText('No stock on hand.')).toBeNull();
  });

  it('shows a localized failure without leaking the exception or reporting empty stock', async () => {
    inventoryValueDetailReport.mockRejectedValueOnce(new Error('private database detail'));
    render(<InventoryValueReport />);
    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't run the inventory value report.");
    expect(screen.queryByText('private database detail')).toBeNull();
    expect(screen.queryByText('No stock on hand.')).toBeNull();
  });

  it('says empty stock once, not under a row of empty totals', async () => {
    render(<InventoryValueReport hostedRange={{ from: '2026-02-01', to: '2026-02-28' }} />);

    await waitFor(() => {
      expect(document.querySelector('#inventory-value-empty')).toBeTruthy();
    });
    expect(document.querySelector('#inventory-value-no-access')).toBeNull();
    expect(document.querySelector('#inventory-value-totals')).toBeNull();
  });

  it('uses currency-specific precision in localized totals and print', async () => {
    const totals = [
      { currency_code: 'JPY', quantity: 1, value_cents: 10000 },
      { currency_code: 'KWD', quantity: 1, value_cents: 1500 },
    ];
    const rows = totals.map(total => ({
      ...total, service_id: total.currency_code, service_name: 'Router', sku: null,
      location_id: 'unassigned', location_name: 'unassigned', is_serialized: true, unit_cost: null,
    }));
    inventoryValueDetailReport.mockResolvedValue({ rows, totals });
    render(<InventoryValueReport hostedRange={{ from: '2026-02-01', to: '2026-02-28' }} />);
    await waitFor(() => {
      for (const selector of ['#inventory-value-totals', '.app-print-table']) {
        expect(document.querySelector(selector)?.textContent).toContain('10.000');
        expect(document.querySelector(selector)?.textContent).toContain('1,500');
      }
      expect(screen.getAllByText('No location').length).toBeGreaterThan(0);
      expect(screen.queryByText('unassigned')).toBeNull();
    });
  });

  it('shows the valuation when there is stock', async () => {
    inventoryValueDetailReport.mockResolvedValue({
      rows: [
        {
          service_id: 'svc-1',
          service_name: 'Switch 24-port',
          sku: 'SW-24',
          location_id: 'loc-1',
          location_name: 'Main Warehouse',
          is_serialized: false,
          quantity: 3,
          unit_cost: 12_000,
          value_cents: 36_000,
          currency_code: 'USD',
        },
      ],
      totals: [{ currency_code: 'USD', quantity: 3, value_cents: 36_000 }],
    });

    render(<InventoryValueReport hostedRange={{ from: '2026-02-01', to: '2026-02-28' }} />);

    await waitFor(() => {
      expect(screen.getAllByText('Switch 24-port').length).toBeGreaterThan(0);
    });
    expect(document.querySelector('#inventory-value-totals')).toBeTruthy();
    expect(document.querySelector('#inventory-value-empty')).toBeNull();
    expect(screen.queryByText('No stock on hand.')).toBeNull();
  });
});
