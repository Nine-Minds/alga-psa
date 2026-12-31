/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BillingSegmentsTab } from './BillingSegmentsTab';
import type {
  PortalSegmentChargeRow,
  PortalSegmentSpend,
} from '../../actions/client-portal-actions/client-billing-segments';

const mocks = vi.hoisted(() => ({
  getPortalSpendByBillingProfile: vi.fn(),
  getPortalChargesForBillingProfile: vi.fn(),
}));

vi.mock('../../actions/client-portal-actions/client-billing-segments', () => ({
  getPortalSpendByBillingProfile: mocks.getPortalSpendByBillingProfile,
  getPortalChargesForBillingProfile: mocks.getPortalChargesForBillingProfile,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string } & Record<string, string>) => {
      const text = options?.defaultValue ?? key;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
    },
  }),
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ value, onValueChange, options }: any) => (
    <select value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children }: any) => <label>{children}</label>,
}));
vi.mock('@alga-psa/ui/components/Skeleton', () => ({ Skeleton: () => <div>Loading</div> }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  PrintButton: ({ disabled }: any) => (
    <button type="button" disabled={disabled}>
      Print
    </button>
  ),
}));

const spend: PortalSegmentSpend = {
  organizationTotal: 30000,
  currencyCode: 'USD',
  periodStart: '2026-01-01',
  periodEnd: '2027-01-01',
  rows: [
    { billingProfileId: 'p-a', name: 'Alpha Division', netAmount: 10000, taxAmount: 0, total: 10000, chargeCount: 1 },
    { billingProfileId: 'p-b', name: 'Beta Division', netAmount: 20000, taxAmount: 0, total: 20000, chargeCount: 1 },
  ],
};

const alphaCharges: PortalSegmentChargeRow[] = [
  {
    itemId: 'i-a',
    invoiceId: 'inv-a',
    invoiceNumber: 'INV-ALPHA',
    invoiceDate: '2026-02-01',
    description: 'Alpha retainer',
    netAmount: 10000,
    taxAmount: 0,
    billingProfileSource: null,
  },
];

const betaCharges: PortalSegmentChargeRow[] = [
  {
    itemId: 'i-b',
    invoiceId: 'inv-b',
    invoiceNumber: 'INV-BETA',
    invoiceDate: '2026-03-01',
    description: 'Beta retainer',
    netAmount: 20000,
    taxAmount: 0,
    billingProfileSource: null,
  },
];

interface ChargeFetch {
  billingProfileId: string;
  resolve: (rows: PortalSegmentChargeRow[]) => void;
}

let chargeFetches: ChargeFetch[] = [];
let downloads: Array<{ filename: string; body: string }> = [];
let blobBodies: string[] = [];

function renderTab(props: { portalCurrencyCode?: string } = {}) {
  return render(
    <BillingSegmentsTab
      // The portal's own formatter takes minor units — see BillingOverview —
      // so the double here converts the same way, and the screen figures can
      // be held against the CSV ones.
      formatCurrency={(minorUnits, code) => `${(minorUnits / 100).toFixed(2)} ${code ?? ''}`.trim()}
      formatDate={(value) => value}
      portalCurrencyCode={props.portalCurrencyCode ?? 'USD'}
      clientName="Wonderland Widgets"
    />,
  );
}

function exportButton(): HTMLButtonElement {
  return screen.getByText('Export CSV') as HTMLButtonElement;
}

function selectSegment(container: HTMLElement, billingProfileId: string) {
  const select = container.querySelector('select') as HTMLSelectElement;
  fireEvent.change(select, { target: { value: billingProfileId } });
}

beforeEach(() => {
  chargeFetches = [];
  downloads = [];
  blobBodies = [];
  mocks.getPortalSpendByBillingProfile.mockResolvedValue(spend);
  mocks.getPortalChargesForBillingProfile.mockImplementation(
    ({ billingProfileId }: { billingProfileId: string }) =>
      new Promise<PortalSegmentChargeRow[]>((resolve) => {
        chargeFetches.push({ billingProfileId, resolve });
      }),
  );

  // A click on a real anchor would make jsdom complain about navigation, and
  // the blob URL is where the file contents actually live, so capture both.
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob) => {
    const index = blobBodies.length;
    blobBodies.push((blob as any).__body ?? '');
    return `blob:segments-${index}`;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const RealBlob = globalThis.Blob;
  vi.stubGlobal(
    'Blob',
    class extends RealBlob {
      __body: string;
      constructor(parts: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        this.__body = parts.map(String).join('');
      }
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    const index = Number(this.href.replace('blob:segments-', ''));
    downloads.push({ filename: this.getAttribute('download') ?? '', body: blobBodies[index] });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('BillingSegmentsTab export', () => {
  it('never carries the previous segment charges while the next ones load', async () => {
    const { container } = renderTab();
    await waitFor(() => expect(screen.queryAllByText('Alpha Division').length).toBeGreaterThan(0));

    selectSegment(container, 'p-a');
    await waitFor(() => expect(chargeFetches).toHaveLength(1));
    await act(async () => chargeFetches[0].resolve(alphaCharges));
    await waitFor(() => expect(screen.queryAllByText('Alpha retainer').length).toBeGreaterThan(0));

    // Switch to the other segment: the charge card goes back to a skeleton, so
    // the export must neither publish Alpha's invoice lines under Beta nor run
    // while the screen is refusing to show them.
    selectSegment(container, 'p-b');
    await waitFor(() => expect(chargeFetches).toHaveLength(2));
    expect(screen.queryAllByText('Alpha retainer')).toHaveLength(0);
    expect(container.querySelector('.app-print-root')!.textContent).not.toContain('Alpha retainer');
    expect(exportButton()).toBeDisabled();
    expect(screen.getByText('Print')).toBeDisabled();

    fireEvent.click(exportButton());
    expect(downloads).toHaveLength(0);

    await act(async () => chargeFetches[1].resolve(betaCharges));
    await waitFor(() => expect(screen.queryAllByText('Beta retainer').length).toBeGreaterThan(0));

    fireEvent.click(exportButton());
    expect(downloads).toHaveLength(1);
    expect(downloads[0].body.split('\n')[1]).toBe('Beta Division,200.00,67,USD');
    expect(downloads[0].body).toContain('Beta retainer,INV-BETA,2026-03-01,200.00');
    expect(downloads[0].body).not.toContain('Alpha retainer');
  });

  it('ignores a charge reply the next selection has already overtaken', async () => {
    const { container } = renderTab();
    await waitFor(() => expect(screen.queryAllByText('Alpha Division').length).toBeGreaterThan(0));

    selectSegment(container, 'p-a');
    await waitFor(() => expect(chargeFetches).toHaveLength(1));
    selectSegment(container, 'p-b');
    await waitFor(() => expect(chargeFetches).toHaveLength(2));

    // Beta answers first; Alpha's slower reply lands afterwards and must not
    // overwrite the segment the reader is actually looking at.
    await act(async () => chargeFetches[1].resolve(betaCharges));
    await waitFor(() => expect(screen.queryAllByText('Beta retainer').length).toBeGreaterThan(0));
    await act(async () => chargeFetches[0].resolve(alphaCharges));

    expect(screen.queryAllByText('Alpha retainer')).toHaveLength(0);
    expect(container.querySelector('.app-print-root')!.textContent).toContain('Beta retainer');

    fireEvent.click(exportButton());
    expect(downloads[0].body).toContain('Beta retainer');
    expect(downloads[0].body).not.toContain('Alpha retainer');
  });

  it('re-enables the exports when the drill-down is collapsed mid-fetch', async () => {
    const { container } = renderTab();
    await waitFor(() => expect(screen.queryAllByText('Alpha Division').length).toBeGreaterThan(0));

    // Open a segment, then go back to the whole organisation before the charge
    // lines arrive. The reply is stale by the time it lands, so nothing but the
    // collapse itself can end the wait — and if it does not, both buttons are
    // dead with no charge card on screen to explain why.
    selectSegment(container, 'p-a');
    await waitFor(() => expect(chargeFetches).toHaveLength(1));
    selectSegment(container, '__all__');
    await act(async () => chargeFetches[0].resolve(alphaCharges));

    expect(exportButton()).not.toBeDisabled();
    expect(screen.getByText('Print')).not.toBeDisabled();

    fireEvent.click(exportButton());
    expect(downloads).toHaveLength(1);
    expect(downloads[0].body).toContain('Alpha Division,100.00,33,USD');
    expect(downloads[0].body).toContain('Beta Division,200.00,67,USD');
    expect(downloads[0].body).not.toContain('Alpha retainer');
  });

  it('reports one figure per segment on screen, in print and in the file', async () => {
    // The amounts are minor units all the way from `invoice_charges`. A reader
    // who prints the page and opens the file next to it must not find two
    // different numbers for the same segment, off by a factor of a hundred.
    const { container } = renderTab();
    await waitFor(() => expect(screen.queryAllByText('Alpha Division').length).toBeGreaterThan(0));

    expect(screen.queryAllByText('300.00 USD').length).toBeGreaterThan(0);
    const printRegion = container.querySelector('.app-print-root')!;
    expect(printRegion.textContent).toContain('200.00 USD');

    fireEvent.click(exportButton());
    expect(downloads[0].body).toContain('Beta Division,200.00,67,USD');
    expect(downloads[0].body).not.toContain('Beta Division,2.00');
  });

  it('labels the export with the portal currency when the client has none', async () => {
    // `clients.default_currency_code` is optional; the rest of the portal then
    // formats in the tenant's currency, so the file must say the same thing
    // rather than claim dollars.
    mocks.getPortalSpendByBillingProfile.mockResolvedValue({ ...spend, currencyCode: null });
    renderTab({ portalCurrencyCode: 'EUR' });
    await waitFor(() => expect(screen.queryAllByText('Alpha Division').length).toBeGreaterThan(0));

    expect(screen.queryAllByText('300.00 EUR').length).toBeGreaterThan(0);
    fireEvent.click(exportButton());
    expect(downloads[0].body).toContain('Beta Division,200.00,67,EUR');
  });

  it('names the file for the period it reports and heads it with the client', async () => {
    const { container } = renderTab();
    await waitFor(() => expect(screen.queryAllByText('Alpha Division').length).toBeGreaterThan(0));

    const { periodStart, periodEnd } = mocks.getPortalSpendByBillingProfile.mock.calls[0][0] as {
      periodStart: string;
      periodEnd: string;
    };

    fireEvent.click(exportButton());
    expect(downloads[0].filename).toBe(`billing-by-segment-${periodStart}-to-${periodEnd}.csv`);
    expect(downloads[0].body.split('\n')[0]).toBe('\uFEFFSegment,Total,Share %,Currency');

    const printRegion = container.querySelector('.app-print-root')!;
    expect(printRegion.textContent).toContain('Wonderland Widgets');
    expect(printRegion.textContent).toContain(`${periodStart} to ${periodEnd}`);
  });
});
