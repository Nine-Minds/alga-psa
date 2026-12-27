// @vitest-environment jsdom

import React from 'react';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import toast from 'react-hot-toast';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetProductCatalogRatesCache, useProductCatalogRates } from '@alga-psa/billing/hooks/useProductCatalogRates';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';

const actions = vi.hoisted(() => ({
  list: vi.fn(),
  preview: vi.fn(),
  activate: vi.fn(),
  discard: vi.fn(),
  withdraw: vi.fn(),
  rates: vi.fn(),
  postMessage: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/priceBookActions', () => ({
  listPriceBooksAction: actions.list,
  previewMakePriceBookActiveAgainAction: actions.preview,
  makePriceBookActiveAgainAction: actions.activate,
  discardPriceBookAction: actions.discard,
  downloadPriceBookCsvAction: vi.fn(),
  withdrawPriceBookAction: actions.withdraw,
}));
vi.mock('react-hot-toast', () => {
  const toast = { success: vi.fn(), error: vi.fn(), custom: vi.fn() };
  return { toast, default: toast };
});
vi.mock('next-auth/react', async () => {
  const { createContext } = await import('react');
  return {
    SessionContext: createContext({
      data: { user: { tenant: 'tenant-a', id: 'user-a' }, session_id: 'session-a' },
      status: 'authenticated',
    }),
  };
});
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getProductCatalogRateRevision: vi.fn(async () => ({
    tenant: 'tenant-a', userId: 'user-a', revision: '1', canViewCost: false,
  })),
  getServiceCatalogRatesForCurrency: actions.rates,
  getServiceCatalogCostInfo: vi.fn(async () => ({
    canViewCost: false,
    items: {
      first: { default_rate: 100, cost: null, cost_currency: null },
      second: { default_rate: 125, cost: null, cost_currency: null },
    },
  })),
}));
const localeState = vi.hoisted(() => ({ resources: null as null | Record<string, unknown> }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: Record<string, unknown>) => {
    const resolved = _key.split('.').reduce<unknown>((node, part) =>
      node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined, localeState.resources);
    let value = typeof resolved === 'string' ? resolved : String(options?.defaultValue ?? _key);
    for (const [key, replacement] of Object.entries(options ?? {})) value = value.replace(`{{${key}}}`, String(replacement));
    return value;
  } }),
  useFormatters: () => ({ formatDate: (value: Date | string) => String(value).slice(0, 10) }),
}));
vi.mock('@alga-psa/ui/lib/currency/useCurrencyFormat', () => ({
  useCurrencyFormat: () => ({
    money: (minor: number, currency: string) => `${currency} ${(minor / 100).toFixed(2)}`,
    moneySigned: (minor: number, currency: string) => `${currency} ${(minor / 100).toFixed(2)}`,
  }),
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => <div>{data.map((row: any, rowIndex: number) => <div key={rowIndex}>
    {columns.map((column: any, columnIndex: number) => <div key={columnIndex}>
      {column.render ? column.render(row[column.dataIndex], row, rowIndex) : String(row[column.dataIndex] ?? '')}
    </div>)}
  </div>)}</div>,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick, ...props }: any) => <button {...props} onClick={onClick}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => isOpen ? <div>{children}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('../../components/settings/billing/PriceBookImportDialog', () => ({ default: () => null }));

import PriceBooksTab from '../../components/settings/billing/PriceBooksTab';

describe('catalog rate refresh after price book removal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetProductCatalogRatesCache();
    localeState.resources = null;
    vi.stubGlobal('BroadcastChannel', class {
      postMessage = actions.postMessage;
      close() {}
    });
    actions.rates.mockResolvedValue({ first: 150, second: 200 });
  });

  afterEach(() => vi.unstubAllGlobals());

  async function confirmRemoval(kind: 'Discard' | 'Withdraw', children?: React.ReactNode) {
    actions.list.mockResolvedValue([{
      price_book_id: 'book-1', name: 'Test book', effective_date: '2026-01-01',
      displayStatus: kind === 'Discard' ? 'draft' : 'scheduled',
      itemCount: 2, currencyCount: 1, appliedByName: null, applied_at: null, importJobIds: [],
    }]);
    render(<><PriceBooksTab />{children}</>);
    await screen.findByText('Test book');
    fireEvent.click(screen.getByRole('button', { name: 'Price book actions' }));
    fireEvent.click(screen.getByRole('button', { name: kind }));
    const confirm = document.getElementById('price-book-confirm-dialog-confirm')!;
    return () => fireEvent.click(confirm);
  }

  function PricingSubscriber() {
    const { rates } = useProductCatalogRates('USD', ['first', 'second']);
    return <output>
      {rates.first?.currency_rate ?? rates.first?.default_rate ?? '—'} / {rates.second?.currency_rate ?? rates.second?.default_rate ?? '—'}
    </output>;
  }

  it('refreshes both warmed prices and sends one tenant-wide hint after discard succeeds', async () => {
    const confirm = await confirmRemoval('Discard', <PricingSubscriber />);
    await screen.findByText('150 / 200');
    let finishDiscard!: (result: { success: true; removedPrices: number }) => void;
    actions.discard.mockReturnValueOnce(new Promise((resolve) => { finishDiscard = resolve; }));
    confirm();
    expect(actions.discard).toHaveBeenCalledExactlyOnceWith('book-1');
    expect(actions.postMessage).not.toHaveBeenCalled();
    expect(screen.getByText('150 / 200')).toBeDefined();

    actions.rates.mockResolvedValue({ first: null, second: null });
    await act(async () => finishDiscard({ success: true, removedPrices: 2 }));
    expect(screen.getByText('100 / 125')).toBeDefined();
    expect(actions.rates).toHaveBeenCalledTimes(2);
    expect(actions.postMessage).toHaveBeenCalledExactlyOnceWith({ tenant: 'tenant-a', serviceId: undefined });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Draft discarded.');
  });

  it.each([
    ['staged-only discard', { success: true, removedPrices: 0 }],
    ['permission failure', permissionError('Permission denied')],
    ['transaction failure', actionError('Discard rolled back')],
    ['rejected book status', actionError('Only a draft price book can be discarded')],
  ])('sends no hint after %s', async (_scenario, result) => {
    actions.discard.mockResolvedValueOnce(result);
    const confirm = await confirmRemoval('Discard');
    confirm();
    await waitFor(() => expect(actions.list).toHaveBeenCalledTimes(2));
    expect(actions.discard).toHaveBeenCalledExactlyOnceWith('book-1');
    expect(actions.postMessage).not.toHaveBeenCalled();
    if ('success' in result) {
      expect(toast.success).toHaveBeenCalledExactlyOnceWith('Draft discarded.');
    } else {
      const errorToast = 'permissionError' in result ? toast.custom : toast.error;
      expect(errorToast).toHaveBeenCalledOnce();
      expect(toast.success).not.toHaveBeenCalled();
    }
  });

  it('still sends one tenant-wide hint after a withdrawal removes prices', async () => {
    actions.withdraw.mockResolvedValueOnce({ removedPrices: 2 });
    const confirm = await confirmRemoval('Withdraw');
    confirm();
    await waitFor(() => expect(actions.list).toHaveBeenCalledTimes(2));
    expect(actions.withdraw).toHaveBeenCalledExactlyOnceWith('book-1');
    expect(actions.postMessage).toHaveBeenCalledExactlyOnceWith({ tenant: 'tenant-a', serviceId: undefined });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Price book withdrawn.');
  });
});

describe('price-book reactivation impact details', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localeState.resources = null;
    actions.list.mockResolvedValue([{
      price_book_id: 'book-1', name: 'Historical book', effective_date: '2025-01-01', displayStatus: 'superseded',
      itemCount: 1, currencyCount: 1, appliedByName: 'Admin', applied_at: null, importJobIds: [],
    }]);
    actions.preview.mockResolvedValue({
      previewToken: 'review-token',
      impact: {
        willChange: [{
          serviceId: 'hourly-1', clientName: 'North Valley', contractName: 'Managed Support',
          contractLineName: 'Engineering hours', servicePeriodStart: '2026-12-01', servicePeriodEnd: '2027-01-01',
          currency: 'USD', currentRateCents: 5400, newRateCents: 5000,
          rateImpacts: [{
            serviceId: 'hourly-1', rateUnit: 'hour', rateSource: 'catalog rate', currentRateCents: 5400, newRateCents: 5000,
            userTypeRates: [{ userType: 'Engineer', rateCents: 8000 }], tierRates: [],
          }, {
            serviceId: 'usage-1', rateUnit: 'unit', rateSource: 'contract override', currentRateCents: 275, newRateCents: 275,
            userTypeRates: [], tierRates: [{ minQuantity: 1, maxQuantity: 100, rateCents: 275 }],
          }],
        }],
        custom: [], unreviewed: [], excluded: [], totalMonthlyDeltaByCurrency: { USD: -400 },
      },
    });
    actions.activate.mockResolvedValue({ priceBookId: 'new-book' });
  });

  it('shows hourly catalog and usage override rates with currency and units before confirmation', async () => {
    render(<PriceBooksTab />);
    await screen.findByText('Historical book');
    fireEvent.click(screen.getByRole('button', { name: 'Price book actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make active again' }));

    await waitFor(() => expect(actions.preview).toHaveBeenCalledWith('book-1', expect.any(String)));
    expect(await screen.findByText(/USD 54\.00 → USD 50\.00 \/ hour · catalog rate/)).not.toBeNull();
    expect(screen.getByText(/Engineer: USD 80\.00 \/ hour/)).not.toBeNull();
    expect(screen.getByText(/USD 2\.75 → USD 2\.75 \/ unit · contract override/)).not.toBeNull();
    expect(screen.getByText(/1–100: USD 2\.75 \/ unit/)).not.toBeNull();
    expect(screen.getByText(/Monthly impact \(USD\): USD -4\.00/)).not.toBeNull();
    expect(actions.activate).not.toHaveBeenCalled();
  });

  const localesDir = path.resolve(__dirname, '../../../public/locales');
  const locales = readdirSync(localesDir).filter((locale) => existsSync(path.join(localesDir, locale, 'msp/billing-settings.json')));

  it.each(locales)('names the governing hourly and usage rate sources in %s', async (locale) => {
    const resources = JSON.parse(readFileSync(path.join(localesDir, locale, 'msp/billing-settings.json'), 'utf8'));
    localeState.resources = resources;
    const reactivate = resources.priceBooks.reactivate;
    for (const key of ['client', 'contract', 'line', 'period', 'currency', 'rate', 'rateDetails']) {
      expect(typeof reactivate.columns[key]).toBe('string');
    }
    render(<PriceBooksTab />);
    await screen.findByText('Historical book');
    fireEvent.click(screen.getByRole('button', { name: resources.priceBooks.actions.menu }));
    fireEvent.click(screen.getByRole('button', { name: resources.priceBooks.actions.makeActiveAgain }));
    await waitFor(() => expect(actions.preview).toHaveBeenCalled());
    const line = (current: string, next: string, unit: string, source: string) => reactivate.rateLine
      .replace('{{current}}', current).replace('{{next}}', next).replace('{{unit}}', unit).replace('{{source}}', source);
    await waitFor(() => expect(document.body.textContent).toContain(
      line('USD 54.00', 'USD 50.00', reactivate.rateUnit.hour, reactivate.rateSource.catalog)));
    const text = document.body.textContent ?? '';
    expect(text).toContain(line('USD 2.75', 'USD 2.75', reactivate.rateUnit.unit, reactivate.rateSource.contractOverride));
    expect(text).toContain(reactivate.userTypeRate.replace('{{userType}}', 'Engineer').replace('{{rate}}', 'USD 80.00'));
    expect(text).toContain(reactivate.tierRate.replace('{{min}}', '1').replace('{{max}}', '100').replace('{{rate}}', 'USD 2.75'));
    expect(text).toContain(reactivate.monthlyImpact.replace('{{currency}}', 'USD').replace('{{amount}}', 'USD -4.00'));
    expect(actions.activate).not.toHaveBeenCalled();
  });
});
