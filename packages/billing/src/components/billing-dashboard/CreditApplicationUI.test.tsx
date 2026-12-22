// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyCreditToInvoice, listClientCredits } from '@alga-psa/billing/actions/creditActions';
import { CurrencyFormatProvider } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import type { ICreditTracking } from '@alga-psa/types';
import CreditApplicationUI from './CreditApplicationUI';

vi.mock('@alga-psa/billing/actions/creditActions', () => ({
  applyCreditToInvoice: vi.fn(),
  listClientCredits: vi.fn(),
  getResolvedCreditDrawdownPolicy: vi.fn().mockResolvedValue({ applicationOrder: 'oldest_first' }),
}));

const listCredits = vi.mocked(listClientCredits);
const applyCredit = vi.mocked(applyCreditToInvoice);

function credit(id: string, amount: string | number) {
  return {
    credit_id: id,
    client_id: 'client-1',
    created_at: '2026-12-20T12:00:00Z',
    currency_code: 'CAD',
    // The action's tracking type declares number, but pg returns NUMERIC as text.
    remaining_amount: amount as number,
  } as ICreditTracking;
}

function listing(credits: ReturnType<typeof credit>[]) {
  return { credits, total: credits.length, page: 1, pageSize: 10, totalPages: 1 };
}

function openDialog(invoiceAmount: number, onApplyCredit = vi.fn().mockResolvedValue(undefined)) {
  return render(
    <CurrencyFormatProvider currencyCode="CAD" locale="en-US">
      <CreditApplicationUI
        clientId="client-1"
        invoiceId="invoice-1"
        invoiceAmount={invoiceAmount}
        currencyCode="CAD"
        onApplyCredit={onApplyCredit}
        onCancel={vi.fn()}
      />
    </CurrencyFormatProvider>,
  );
}

const amountInput = () => screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Amount to Apply' });
const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Apply Credit' });

describe('Apply Credit spendability', () => {
  beforeEach(() => {
    listCredits.mockReset();
    applyCredit.mockReset().mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it.each(['database strings', 'numbers'])('reopens the mixed CAD fixture after applying the default with %s', async (representation) => {
    const amount = (value: string) => representation === 'database strings' ? value : Number(value);
    listCredits.mockResolvedValue(listing([
      credit('protected', amount('5000.00')),
      credit('ordinary', amount('1000.50')),
    ]));
    const onApplied = vi.fn().mockImplementation(async () => {
      listCredits.mockResolvedValue(listing([
        credit('ordinary', amount('0.50')),
        credit('protected', amount('1000.00')),
      ]));
    });
    const initial = openDialog(10000, onApplied);
    await screen.findByText('Total Available Credit:');
    expect(amountInput().valueAsNumber).toBe(5000);
    expect(screen.queryByText('C$60.00')).toBeTruthy();
    fireEvent.click(submit());
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith('protected', 5000));
    expect(applyCredit).toHaveBeenCalledWith('client-1', 'invoice-1', 5000);

    initial.unmount();
    openDialog(5000, onApplied);
    await screen.findByText('Total Available Credit:');
    expect(screen.queryAllByText('C$10.00')).toHaveLength(2);
    expect(screen.queryByText(/NaN|\$0\.01/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
    expect(amountInput().valueAsNumber).toBe(1000);
    fireEvent.click(submit());
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith('protected', 1000));
    expect(applyCredit).toHaveBeenLastCalledWith('client-1', 'invoice-1', 1000);
  });

  it('offers no application when two fractional rows sum to more than one unit', async () => {
    listCredits.mockResolvedValue(listing([credit('one', '0.75'), credit('two', '0.75')]));
    openDialog(5000);
    await screen.findByText('No credits available for this client');
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    expect(applyCredit).not.toHaveBeenCalled();
  });

  it('caps defaults and reselection at invoice headroom and blocks invalid input', async () => {
    listCredits.mockResolvedValue({
      ...listing([credit('first', '1000.50'), credit('second', 900)]),
      remainingInvoiceAmount: 625,
    });
    openDialog(5000);
    await screen.findByText('Total Available Credit:');
    expect(amountInput().valueAsNumber).toBe(625);
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(amountInput().valueAsNumber).toBe(625);

    for (const value of ['0.5', '625.5', '-4', '0', '1e999']) {
      fireEvent.change(amountInput(), { target: { value } });
      expect(submit().disabled, value).toBe(true);
      fireEvent.click(submit());
    }
    expect(applyCredit).not.toHaveBeenCalled();

    fireEvent.change(amountInput(), { target: { value: '800' } });
    expect(amountInput().valueAsNumber).toBe(625);
    fireEvent.click(submit());
    expect(applyCredit).toHaveBeenCalledWith('client-1', 'invoice-1', 625);
  });
});
