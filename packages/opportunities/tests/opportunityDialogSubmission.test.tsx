// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CreateOpportunityDialog } from '../src/components/dialogs/CreateOpportunityDialog';
import { EditValuesDialog } from '../src/components/dialogs/EditValuesDialog';

vi.mock('../src/actions/opportunityDefaults', () => ({ getClientDefaultCurrency: async () => 'USD' }));
vi.mock('../src/components/ActionSuggestions', () => ({ ActionSuggestions: () => null }));
vi.mock('@alga-psa/ui/context', () => ({ useClientPickerSearch: () => ({}) }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => (
    <div>{children}<footer>{footer}</footer></div>
  ),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, fallback?: string, vars?: { fields?: string }) =>
      typeof fallback === 'string' ? fallback.replace('{{fields}}', vars?.fields ?? '') : key,
  }),
}));

afterEach(cleanup);

it.each(['create', 'edit'])('submits the %s form once while the footer action is pending', async mode => {
  let finish!: () => void;
  const onSubmit = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const onClose = vi.fn();
  const props = { isOpen: true, onSubmit, onClose };
  if (mode === 'create') {
    render(<CreateOpportunityDialog {...props} lockedClient={{ client_id: 'c1', client_name: 'Acme' }} />);
    expect(screen.getByRole('status').textContent).toBe('Complete these fields before saving: Title.');
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: /Title/ }), { target: { value: 'Renewal' } });
    fireEvent.click(screen.getByRole('button', { name: /Add estimated value/ }));
  } else {
    render(<EditValuesDialog {...props} currencyCode="USD" initial={{ mrr_cents: 0, nrr_cents: 0, hardware_cents: 0 }} />);
  }

  expect(screen.getByRole('combobox', { name: 'Currency' })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: /Recurring \(monthly\)/ }), { target: { value: '15' } });
  const save = screen.getByRole('button', { name: mode === 'create' ? 'Save' : 'Save changes' }) as HTMLButtonElement;
  expect(save.closest('footer')).toBeTruthy();
  fireEvent.click(save);
  expect(save.disabled).toBe(true);
  if (!save.form) throw new Error('The footer button must target the dialog form');
  fireEvent.submit(save.form);
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ mrr_cents: 1500, currency_code: 'USD' }));
  await act(async () => finish());
  expect(onClose).toHaveBeenCalledTimes(1);
});
