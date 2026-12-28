// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { parseCSV } from '@alga-psa/core/csvParser';
import type { IStockUnit } from '@alga-psa/types';
import { expect, it, vi } from 'vitest';
import { StockUnitsManager } from './StockUnitsManager';

vi.mock('next/navigation', () => ({
  useRouter: () => ({}),
  usePathname: () => '/inventory',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (minor: number) => `$${(minor / 100).toFixed(2)}` }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string | { defaultValue?: string }) =>
    typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key }),
}));
vi.mock('../actions', () => ({
  getUnitDetail: vi.fn(),
  listInventoryProducts: vi.fn(async () => []),
  listStockLocations: vi.fn(async () => []),
  listStockUnits: vi.fn(async () => []),
  searchUnitsByMac: vi.fn(),
  searchUnitsBySerial: vi.fn(),
}));
vi.mock('./UnitHistoryDialog', () => ({ UnitHistoryDialog: () => null }));

it('downloads formula-inert stock labels and the displayed cost', async () => {
  const labels = ['=', '+', '-', '@', '\t', '\r'].map(prefix => `${prefix}Unit, "North"`);
  const units: IStockUnit[] = labels.map((serial_number, index) => ({
    tenant: 'tenant', unit_id: String(index), service_id: 'product', status: 'in_stock',
    serial_number, product_name: serial_number, unit_cost: 250, cost_currency: 'USD',
  }));
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:stock-units');
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  try {
    const { getByRole } = render(<StockUnitsManager initialUnits={units} />);
    fireEvent.click(getByRole('button', { name: 'Export CSV' }));
    expect(click).toHaveBeenCalledOnce();
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(createObjectURL.mock.calls[0][0]);
    });
    const [, ...rows] = parseCSV(text) as string[][];
    expect(rows.map(row => [row[0], row[1], row[7]])).toEqual(
      labels.map(label => [`'${label}`, `'${label}`, '$2.50']),
    );
  } finally {
    click.mockRestore();
    vi.unstubAllGlobals();
  }
});
