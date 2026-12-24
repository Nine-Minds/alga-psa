// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DraftInvoiceDetailsCard from '../src/components/billing-dashboard/invoicing/DraftInvoiceDetailsCard';

const updateDraftInvoicePropertiesMock = vi.fn();

vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({
  updateDraftInvoiceProperties: (...args: unknown[]) => updateDraftInvoicePropertiesMock(...args),
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  // The real DatePicker is a Radix popover + calendar, which getByDisplayValue /
  // fireEvent.change cannot drive. Render it as a native date input while
  // preserving the Date-based onChange contract: (date: Date | undefined) => void.
  DatePicker: ({ value, onChange, id, placeholder, label, clearable, displayFormat, minDate, maxDate, collapsible, ...props }: any) => {
    const toDateString = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return (
      <input
        id={id}
        type="date"
        placeholder={placeholder}
        value={value instanceof Date ? toDateString(value) : ''}
        onChange={(e) => onChange?.(e.target.value ? new Date(`${e.target.value}T00:00:00`) : undefined)}
        {...props}
      />
    );
  },
}));

const draftInvoice = {
  invoice_id: 'inv-1',
  invoice_number: 'INV-1001',
  invoice_date: '2026-04-01',
  due_date: '2026-04-15',
  payment_term_id: 'net_14',
  payment_term_name: 'Net 14',
  payment_term_rule: { kind: 'days', days: 14 },
  payment_term_source: 'client',
  due_date_overridden: false,
  status: 'draft',
  total_amount: 10500,
  currencyCode: 'USD',
  client: {
    name: 'Acme Co.',
    logo: '',
    address: '',
  },
};

describe('DraftInvoiceDetailsCard', () => {
  beforeEach(() => {
    cleanup();
    updateDraftInvoicePropertiesMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('omits an untouched due date and displays the recalculated date after saving', async () => {
    const onSaved = vi.fn();
    updateDraftInvoicePropertiesMock.mockResolvedValue({
      invoiceId: 'inv-1',
      invoiceNumber: 'INV-2001',
      invoiceDate: '2026-04-02',
      dueDate: '2026-04-16',
    });

    render(<DraftInvoiceDetailsCard invoice={draftInvoice as any} onSaved={onSaved} />);

    const saveButton = screen.getByRole('button', { name: 'common:actions.saveChanges' }) as HTMLButtonElement;
    const cancelButton = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
    const numberInput = screen.getByDisplayValue('INV-1001') as HTMLInputElement;
    const invoiceDateInput = screen.getByDisplayValue('2026-04-01') as HTMLInputElement;

    expect(saveButton.disabled).toBe(true);
    expect(cancelButton.disabled).toBe(true);

    fireEvent.change(numberInput, { target: { value: 'INV-2001' } });
    fireEvent.change(invoiceDateInput, { target: { value: '2026-04-02' } });

    expect(saveButton.disabled).toBe(false);
    expect(cancelButton.disabled).toBe(false);

    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(updateDraftInvoicePropertiesMock).toHaveBeenCalledWith('inv-1', {
        invoiceNumber: 'INV-2001',
        invoiceDate: '2026-04-02',
      });
    });

    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledWith({
        invoiceId: 'inv-1',
        invoiceNumber: 'INV-2001',
        invoiceDate: '2026-04-02',
        dueDate: '2026-04-16',
      });
    });

    expect(saveButton.disabled).toBe(true);
    expect(cancelButton.disabled).toBe(true);
    expect(numberInput.value).toBe('INV-2001');
    expect(screen.getByDisplayValue('2026-04-16')).toBeTruthy();
  });

  it('surfaces duplicate invoice number errors inline', async () => {
    updateDraftInvoicePropertiesMock.mockResolvedValue({
      actionError: 'Invoice number already exists. Choose a different number.',
    });

    render(<DraftInvoiceDetailsCard invoice={draftInvoice as any} />);

    fireEvent.change(screen.getByDisplayValue('INV-1001'), {
      target: { value: 'INV-0001' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'common:actions.saveChanges' }));

    expect(await screen.findByText('Invoice number already exists. Choose a different number.')).toBeTruthy();
  });
});
