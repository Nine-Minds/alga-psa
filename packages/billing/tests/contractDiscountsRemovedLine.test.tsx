/** @vitest-environment jsdom */
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('@alga-psa/billing/actions/discountActions', () => ({
  getContractDiscounts: vi.fn(async () => [{
    discount_id: 'discount-1', discount_name: 'On the removed line', discount_type: 'percentage', value: 10,
    start_date: '2026-01-01', end_date: null, scope: 'line', is_active: true, contract_line_id: 'removed',
  }]),
  getContractLineServiceOptions: vi.fn(async () => []),
}));
vi.mock('@alga-psa/billing/actions/contractActions', () => ({
  getDetailedContractLines: vi.fn(async () => [
    { contract_line_id: 'kept', contract_line_name: 'Kept', is_active: true },
    { contract_line_id: 'removed', contract_line_name: 'Removed', is_active: false },
  ]),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useOptionalI18n: () => undefined, useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children }: any) => <div>{children}</div>, DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ options, id }: any) => <ul data-testid={id}>{options.map((option: any) => <li key={option.value}>{option.label}</li>)}</ul>,
}));

import ContractDiscounts from '../src/components/billing-dashboard/contracts/ContractDiscounts';

afterEach(cleanup);

const offeredLines = () => [...screen.getAllByTestId('contract-discount-line')[0].children].map((option) => option.textContent);

it('does not offer a removed line to a new discount', async () => {
  render(<ContractDiscounts contractId="contract-1" clientContractId="assignment-1" />);
  await screen.findByText('On the removed line');
  fireEvent.click(document.getElementById('add-contract-discount-button')!);
  expect(offeredLines()).toEqual(['Kept']);
});

it('marks the removed line of an existing discount as inactive', async () => {
  render(<ContractDiscounts contractId="contract-1" clientContractId="assignment-1" />);
  await screen.findByText('On the removed line');
  fireEvent.click(document.getElementById('edit-contract-discount-discount-1')!);
  expect(offeredLines()).toEqual(['Kept', 'Removed (Inactive)']);
});
