// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const data = vi.hoisted(() => ({
  rates: [] as any[],
  // One function for every render: the screen reloads when `t` changes.
  t: (key: string, values?: any) => values?.defaultValue ?? key,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: data.t }),
  useFormatters: () => ({ formatDate: (value: string) => value }),
}));
vi.mock('@alga-psa/ui', () => ({ DeleteEntityDialog: () => null }));
vi.mock('@alga-psa/ui/components/ListFilterToolbar', () => ({ ListFilterToolbar: () => null }));
vi.mock('@alga-psa/ui/hooks/useListController', () => ({
  useListController: ({ rows }: any) => ({ rows, query: { search: '' }, paging: {} }),
}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('../../src/actions/taxRateActions', () => ({
  getTaxRatePermissions: vi.fn(async () => ({ canCreate: true, canUpdate: true, canDelete: true })),
  getTaxRates: vi.fn(async () => data.rates),
  deleteTaxRate: vi.fn(),
}));
vi.mock('../../src/actions/taxSettingsActions', () => ({
  getTaxRegions: vi.fn(async () => [{ region_code: 'AU', region_name: 'Australia', is_active: true }]),
  updateTaxRegion: vi.fn(),
}));
vi.mock('../../src/components/billing-dashboard/TaxRateDetailPanel', () => ({ TaxRateDetailPanel: () => null }));
vi.mock('../../src/components/billing-dashboard/TaxCapFields', () => ({ TaxCapReadout: () => null }));
vi.mock('../../src/components/settings/tax/TaxRegionDialog', () => ({ TaxRegionDialog: () => null }));
vi.mock('../../src/components/settings/tax/TaxRateDialog', () => ({ TaxRateDialog: () => null }));

import { TaxRegionsAndRates } from '../../src/components/settings/tax/TaxRegionsAndRates';

// The percentage is text on purpose: that is how Postgres hands over a decimal.
const rate = (n: number, percentage = '5.0000') => ({
  tax_rate_id: `r${n}`,
  region_code: 'AU',
  tax_percentage: percentage,
  description: `Rate ${n}`,
  start_date: `${2000 + n}-01-01`,
  end_date: null,
  is_active: true,
});
const drawnRates = () => Array.from(document.querySelectorAll('[id^="tax-rate-row-"]')).map((row) => row.id);

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

it('lists every rate of a region, newest first, also past the default page size of the table', async () => {
  data.rates = Array.from({ length: 12 }, (_, index) => rate(index + 1));
  render(<TaxRegionsAndRates />);
  fireEvent.click(await screen.findByText('Australia'));

  await waitFor(() => expect(drawnRates()).toHaveLength(12));
  expect(drawnRates()).toEqual(Array.from({ length: 12 }, (_, index) => `tax-rate-row-r${12 - index}`));
});

it('keeps its order when the rate heading is clicked, because the percentage is text', async () => {
  data.rates = [rate(1, '5.0000'), rate(2, '10.0000'), rate(3, '8.8750')];
  render(<TaxRegionsAndRates />);
  fireEvent.click(await screen.findByText('Australia'));
  await waitFor(() => expect(drawnRates()).toHaveLength(3));

  fireEvent.click(document.querySelector('#tax-region-rates-AU th')!);
  expect(drawnRates()).toEqual(['tax-rate-row-r3', 'tax-rate-row-r2', 'tax-rate-row-r1']);
});
