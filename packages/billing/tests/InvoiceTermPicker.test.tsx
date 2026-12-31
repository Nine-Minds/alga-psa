// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DateFormatProvider } from '@alga-psa/ui/lib/dateFormat/useDateFormat';
import { InvoiceTermPicker } from '../src/components/billing-dashboard/invoicing/InvoiceTermPicker';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@alga-psa/billing/actions/billingProfileActions', () => ({
  getInvoiceTermChoices: async () => {
    const term = { id: 'net_30', name: 'Net 30', rule: { kind: 'days', days: 30 }, active: true };
    return { catalog: [term], inherited: term, date: '2028-02-15' };
  },
}));

afterEach(cleanup);

it('displays, edits and clears a manual due date in the tenant date format', async () => {
  const onManualDate = vi.fn();
  render(
    <DateFormatProvider countryCode="DE">
      <InvoiceTermPicker clientId="client-1" profileId={null} selection={null} onChange={vi.fn()}
        manualDate="2028-02-29" onManualDate={onManualDate} onRestore={vi.fn()} />
    </DateFormatProvider>,
  );
  const field = await screen.findByRole('combobox', { name: 'invoice.dueDate' });
  expect((field as HTMLInputElement).value).toBe('29.02.2028');
  fireEvent.change(field, { target: { value: '01.03.2028' } });
  fireEvent.blur(field);
  expect(onManualDate).toHaveBeenLastCalledWith('2028-03-01');
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(onManualDate).toHaveBeenLastCalledWith('');
});
