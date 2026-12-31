// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  get: vi.fn(), prefix: vi.fn(), initial: vi.fn(), last: vi.fn(), padding: vi.fn(),
}));
vi.mock('@alga-psa/tickets/actions/ticket-number-actions/ticketNumberActions', () => ({
  getTicketNumberSettings: actions.get,
  updateTicketPrefix: actions.prefix,
  updateInitialValue: actions.initial,
  updateLastNumber: actions.last,
  updatePaddingLength: actions.padding,
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUser: vi.fn(async () => ({ roles: [{ role_name: 'Admin' }] })),
}));
const t = (key: string) => key;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t }),
}));
vi.mock('@alga-psa/ui/components/FormActions', () => ({
  FormActions: ({ saveId, onSave }: any) => <button id={saveId} onClick={onSave}>save</button>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, onConfirm }: any) => (isOpen ? <button onClick={onConfirm}>confirm</button> : null),
}));

import TicketNumberingSettings from '@/components/settings/general/TicketNumberingSettings';

const field = (id: string) => document.getElementById(id) as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  actions.get.mockResolvedValue({ prefix: 'T', last_number: 40, initial_value: null, padding_length: 6 });
  for (const update of [actions.initial, actions.last, actions.padding]) update.mockResolvedValue({ success: true });
});
afterEach(cleanup);

async function edit() {
  render(<TicketNumberingSettings />);
  await waitFor(() => expect(field('edit-ticket-settings-button')).toBeTruthy());
  fireEvent.click(field('edit-ticket-settings-button'));
}
const save = () => {
  fireEvent.click(field('save-ticket-settings-button'));
  fireEvent.click(screen.getByText('confirm'));
};

it('an emptied starting number stays empty and is not saved as 0', async () => {
  await edit();
  const initial = field('ticket-initial-value-input');
  fireEvent.change(initial, { target: { value: '500' } });
  fireEvent.change(initial, { target: { value: '' } });
  fireEvent.blur(initial);
  expect(initial.value).toBe('');
  save();
  await waitFor(() => expect(actions.get).toHaveBeenCalledTimes(2));
  expect(actions.initial).not.toHaveBeenCalled();
});

it('saves the whole number that was typed after emptying', async () => {
  await edit();
  const digits = field('ticket-padding-length-input');
  fireEvent.change(digits, { target: { value: '' } });
  expect(digits.value).toBe('');
  fireEvent.change(digits, { target: { value: '8.7' } });
  fireEvent.blur(digits);
  expect(digits.value).toBe('8');
  save();
  await waitFor(() => expect(actions.padding).toHaveBeenCalledWith(8));
});
