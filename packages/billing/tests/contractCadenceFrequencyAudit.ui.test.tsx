// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
const list = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/billing/actions/contractCadenceFrequencyAudit', () => ({ listContractCadenceFrequencyMismatches: list }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (cents: number, currency: string) => `${currency} ${(cents / 100).toFixed(2)}` }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options: any) => (options?.defaultValue ?? key)
    .replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(options?.[name])) }),
}));
import { ContractCadenceFrequencyAuditPanel } from '../src/components/billing-dashboard/contracts/ContractCadenceFrequencyAuditPanel';
const rows = Array.from({ length: 7 }, (_, index) => ({
  contractLineId: `line-${index}`, contractId: `contract-${index}`, clientName: 'Acme',
  contractName: `Contract ${index}`, contractLineName: 'Support',
  authoredFrequency: 'quarterly', clientBillingCycle: 'monthly', currencyCode: 'GBP',
  periodCents: 90000, billedMonthlyCents: 90000, authoredMonthlyCents: 30000,
  isCurrentlyBilling: true,
}));
beforeEach(() => {
  list.mockReset().mockImplementation(async ({ offset = 0, limit }: any) => ({
    mismatches: rows.slice(offset, offset + limit), totalCount: rows.length,
  }));
});
it('shows the billed amount comparison and lets the operator read every mismatch', async () => {
  render(<ContractCadenceFrequencyAuditPanel />);
  expect(await screen.findAllByText('GBP 900.00 per monthly period; monthly value GBP 900.00 (authored frequency: GBP 300.00/month).')).toHaveLength(5);
  expect(screen.queryByText(/Contract 6/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'and 2 more' }));
  const last = await screen.findByRole('link', { name: /Contract 6/ });
  expect(last.getAttribute('href')).toBe('/msp/billing?tab=contracts&contractId=contract-6');
  expect(list).toHaveBeenLastCalledWith({ offset: 5, limit: 5 });
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getAllByRole('link')).toHaveLength(7);
});
// Dormant configuration is not current billing: a line whose client assignment
// was deactivated keeps its mismatch, but claiming it "bills once per monthly period" at
// 900.00 names a charge nobody is receiving.
it('says what a dormant line would bill, with no amount', async () => {
  list.mockReset().mockResolvedValue({
    mismatches: [{ ...rows[0], isCurrentlyBilling: false, periodCents: null, billedMonthlyCents: null, authoredMonthlyCents: null }],
    totalCount: 1,
  });
  render(<ContractCadenceFrequencyAuditPanel />);
  expect(await screen.findByRole('link', { name: 'Acme — Contract 0 / Support: authored quarterly, would bill once per monthly period' })).toBeTruthy();
  expect(screen.getByText(/Not billing today/)).toBeTruthy();
  // No amount is asserted for a line nobody is being invoiced for: the row says
  // what it WOULD bill, and the currency appears nowhere.
  expect(screen.queryByText(/GBP/)).toBeNull();
  expect(screen.queryByText(/monthly value/)).toBeNull();
});
it('keeps the current page and allows retry when loading the rest fails', async () => {
  render(<ContractCadenceFrequencyAuditPanel />);
  await screen.findByText(/Contract 0/);
  list.mockRejectedValueOnce(new Error('Failed to read'));
  fireEvent.click(screen.getByRole('button'));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load more contract lines');
  expect(screen.getAllByRole('link')).toHaveLength(5);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(7));
});
