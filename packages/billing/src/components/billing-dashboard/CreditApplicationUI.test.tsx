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

function listing(credits: ReturnType<typeof credit>[], spendableTotal: number) {
  return { credits, spendableTotal, total: credits.length, page: 1, pageSize: 10, totalPages: 1 };
}

function openDialog(invoiceAmount: number | undefined, onApplyCredit = vi.fn().mockResolvedValue(undefined)) {
  return render(
    <CurrencyFormatProvider currencyCode="CAD" locale="en-US">
      <CreditApplicationUI
        title="Apply credit"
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

const amountInput = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount to apply' });
const amountValue = () => Number(amountInput().value);
const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Apply credit' });

describe('Apply Credit spendability', () => {
  beforeEach(() => {
    listCredits.mockReset();
    applyCredit.mockReset().mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it('preserves ordinary-only dialog behavior across two pages of fractional credits', async () => {
    const firstPage = [
      credit('first', 100.75),
      credit('depleted', 0),
      { ...credit('other-currency', 100), currency_code: 'USD' },
      ...Array.from({ length: 7 }, (_, index) => credit(`credit-${index}`, 100)),
    ];
    const secondPage = [credit('fractional', 0.75)];
    listCredits.mockImplementation(async (_client, _expired, page = 1) => ({
      credits: page === 1 ? firstPage : secondPage,
      page,
      pageSize: 10,
      total: 11,
      totalPages: 2,
    }));
    const onApplied = vi.fn().mockResolvedValue(undefined);
    openDialog(8000, onApplied);

    expect(await screen.findByText('C$9.01')).toBeTruthy();
    expect(screen.getByText('C$80.00')).toBeTruthy();
    expect(screen.getByText('C$0.00')).toBeTruthy();
    expect(screen.getByText('$1.00')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Selected' }).id).toBe('select-credit-first');
    expect(amountValue()).toBe(100.75);

    fireEvent.change(amountInput(), { target: { value: '100.9' } });
    fireEvent.blur(amountInput());
    expect(amountValue()).toBe(100.75);
    fireEvent.change(amountInput(), { target: { value: '99.25' } });
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => expect(screen.getAllByText('C$0.01')).toHaveLength(2));
    expect(screen.queryByRole('button', { name: 'Selected' })).toBeNull();
    expect(amountValue()).toBe(99.25);
    expect(applyCredit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(amountValue()).toBe(0.75);
    fireEvent.change(amountInput(), { target: { value: '-0.25' } });
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    expect(screen.getByRole('button', { name: 'Amount to apply' }).hasAttribute('data-field-link')).toBe(true);
    expect(applyCredit).not.toHaveBeenCalled();
    fireEvent.change(amountInput(), { target: { value: '0.25' } });
    fireEvent.click(submit());
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith('fractional', 0.25));
    expect(applyCredit).toHaveBeenCalledWith('client-1', 'invoice-1', 0.25);
  });

  it.each(['database strings', 'numbers'])('reopens the mixed CAD fixture after applying the default with %s', async (representation) => {
    const amount = (value: string) => representation === 'database strings' ? value : Number(value);
    listCredits.mockResolvedValue(listing([
      credit('protected', amount('5000.00')),
      credit('ordinary', amount('1000.50')),
    ], 6000));
    const onApplied = vi.fn().mockImplementation(async () => {
      listCredits.mockResolvedValue(listing([
        credit('ordinary', amount('0.50')),
        credit('protected', amount('1000.00')),
      ], 1000));
    });
    const initial = openDialog(10000, onApplied);
    await screen.findByText('Total available credit:');
    expect(amountValue()).toBe(5000);
    expect(screen.queryByText('C$60.00')).toBeTruthy();
    fireEvent.click(submit());
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith('protected', 5000));
    expect(applyCredit).toHaveBeenCalledWith('client-1', 'invoice-1', 5000);

    initial.unmount();
    openDialog(5000, onApplied);
    await screen.findByText('Total available credit:');
    expect(screen.queryAllByText('C$10.00')).toHaveLength(2);
    expect(screen.queryByText(/NaN|\$0\.01/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
    expect(amountValue()).toBe(1000);
    fireEvent.click(submit());
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith('protected', 1000));
    expect(applyCredit).toHaveBeenLastCalledWith('client-1', 'invoice-1', 1000);
  });

  it('submits once through the pinned footer and keyboard while applying a credit', async () => {
    listCredits.mockResolvedValue(listing([credit('first', 100)], 100));
    applyCredit.mockReturnValueOnce(new Promise(() => {}));
    openDialog(100);
    await screen.findByText('Total available credit:');
    const button = submit();
    expect(button.closest('form')).toBeNull();
    fireEvent.click(button);
    fireEvent.submit(button.form!);
    expect(applyCredit).toHaveBeenCalledExactlyOnceWith('client-1', 'invoice-1', 100);
  });

  it('shows the full spendable total on both pages of fractional tracking balances', async () => {
    const credits = Array.from({ length: 11 }, (_, index) => credit(`credit-${index}`, '100.75'));
    listCredits.mockImplementation(async (_client, _expired, page = 1) => ({
      ...listing(credits.slice((page - 1) * 10, page * 10), 1100),
      page,
      total: 11,
      totalPages: 2,
    }));

    openDialog(10000);
    expect(await screen.findByText('C$11.00')).toBeTruthy();
    expect(screen.getAllByText('C$1.00')).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => expect(screen.getAllByText('C$1.00')).toHaveLength(1));
    expect(screen.getByText('C$11.00')).toBeTruthy();
  });

  it('returns to the last valid page when the eligible pool shrinks from eleven credits to ten', async () => {
    const credits = Array.from({ length: 10 }, (_, index) => credit(`credit-${index}`, '100.75'));
    listCredits
      .mockResolvedValueOnce({ ...listing(credits, 1100), total: 11, totalPages: 2 })
      .mockResolvedValueOnce({ ...listing([], 1000), page: 2, total: 10, remainingInvoiceAmount: 75 })
      .mockResolvedValueOnce({ ...listing(credits, 1000), remainingInvoiceAmount: 75 });

    openDialog(10000);
    expect(await screen.findByText('C$11.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '2' }));

    await waitFor(() => expect(listCredits.mock.calls.map(call => call[2])).toEqual([1, 2, 1]));
    await screen.findByRole('button', { name: 'Selected' });
    expect(screen.getByText('C$10.00')).toBeTruthy();
    expect(screen.getAllByText('C$1.00')).toHaveLength(10);
    expect(screen.getAllByRole('button', { name: 'Select' })).toHaveLength(9);
    expect(amountValue()).toBe(75);
    expect(submit().disabled).toBe(false);
    expect(screen.queryByText('No credits available for this client')).toBeNull();
  });

  it('shows the no-credits message when the eligible pool is empty', async () => {
    listCredits.mockResolvedValue({ ...listing([], 0), totalPages: 0 });
    openDialog(5000);
    await screen.findByText('No credits available for this client');
    expect(submit().disabled).toBe(true);
  });

  it('offers no application when two fractional rows sum to more than one unit', async () => {
    listCredits.mockResolvedValue({
      ...listing([credit('one', '0.75'), credit('two', '0.75')], 0),
      total: 0,
      totalPages: 0,
    });
    openDialog(5000);
    await screen.findByText('No credits available for this client');
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    expect(applyCredit).not.toHaveBeenCalled();
  });

  it('shows the original invoice amount when only some services are eligible', async () => {
    listCredits.mockResolvedValue({
      ...listing([credit('protected', '15000.00')], 15000),
      remainingInvoiceAmount: 4000,
    });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    openDialog(10000, onApplied);
    await screen.findByText('Total available credit:');

    expect(screen.getByText('Invoice amount:').parentElement?.textContent).toBe('Invoice amount:C$100.00');
    expect(amountValue()).toBe(4000);
    fireEvent.change(amountInput(), { target: { value: '4001' } });
    fireEvent.blur(amountInput());
    expect(amountValue()).toBe(4000);
    fireEvent.click(submit());
    await waitFor(() => expect(onApplied).toHaveBeenCalledExactlyOnceWith('protected', 4000));
    expect(applyCredit).toHaveBeenCalledExactlyOnceWith('client-1', 'invoice-1', 4000);
  });

  it('shows the original invoice amount and disables application when no services are eligible', async () => {
    listCredits.mockResolvedValue({
      ...listing([credit('protected', '15000.00')], 15000),
      remainingInvoiceAmount: 0,
    });
    const onApplied = vi.fn().mockResolvedValue(undefined);
    openDialog(10000, onApplied);
    await screen.findByText('Total available credit:');

    expect(screen.getByText('Invoice amount:').parentElement?.textContent).toBe('Invoice amount:C$100.00');
    expect(amountValue()).toBe(0);
    expect(amountInput().disabled).toBe(true);
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    expect(onApplied).not.toHaveBeenCalled();
    expect(applyCredit).not.toHaveBeenCalled();
  });

  it.each([0, undefined])('hides the invoice amount row when invoiceAmount is %s', async (invoiceAmount) => {
    listCredits.mockResolvedValue({
      ...listing([credit('protected', '15000.00')], 15000),
      remainingInvoiceAmount: 4000,
    });
    openDialog(invoiceAmount);
    await screen.findByText('Total available credit:');

    expect(screen.queryByText('Invoice amount:')).toBeNull();
  });

  it('caps defaults and reselection at invoice headroom and blocks invalid input', async () => {
    listCredits.mockResolvedValue({
      ...listing([credit('first', '1000.50'), credit('second', 900)], 1900),
      remainingInvoiceAmount: 625,
    });
    openDialog(5000);
    await screen.findByText('Total available credit:');
    expect(amountValue()).toBe(625);
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(amountValue()).toBe(625);

    for (const value of ['0.5', '-4', '0']) {
      fireEvent.change(amountInput(), { target: { value } });
      expect(submit().disabled, value).toBe(false);
      fireEvent.click(submit());
      expect(screen.getByText('Please select a credit and enter a valid amount')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Amount to apply' }).hasAttribute('data-field-link')).toBe(true);
    }
    expect(applyCredit).not.toHaveBeenCalled();

    fireEvent.change(amountInput(), { target: { value: '800' } });
    fireEvent.blur(amountInput());
    expect(amountValue()).toBe(625);
    fireEvent.click(submit());
    expect(applyCredit).toHaveBeenCalledWith('client-1', 'invoice-1', 625);
  });
});
