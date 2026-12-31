// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const updateStatus = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/reference-data/actions', () => ({
  createStatus: vi.fn(),
  updateStatus,
  isStatusActionError: () => false,
  statusActionErrorMessage: () => '',
}));
const t = (key: string, fallback?: string | { defaultValue?: string }) =>
  typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key;
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t }),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

import { StatusDialog } from './StatusDialog';

const status = { status_id: 's1', name: 'Open', status_type: 'ticket', order_number: 3, is_closed: false } as any;
const NONE: any[] = [];
const order = () => document.getElementById('status-order') as HTMLInputElement;

beforeEach(() => {
  updateStatus.mockReset().mockResolvedValue(status);
  render(
    <StatusDialog
      open
      onOpenChange={vi.fn()}
      editingStatus={status}
      selectedStatusType="ticket"
      userId="u1"
      onSuccess={vi.fn()}
      existingStatuses={NONE}
    />,
  );
});
afterEach(cleanup);

it('an emptied order stays empty and the form asks for it', () => {
  expect(order().value).toBe('3');
  fireEvent.change(order(), { target: { value: '' } });
  fireEvent.blur(order());
  expect(order().value).toBe('');
  expect((document.getElementById('status-dialog-form') as HTMLFormElement).checkValidity()).toBe(false);
  fireEvent.click(document.getElementById('save-status-button')!);
  expect(document.querySelector('[data-field-link]')?.textContent).toContain('Order number');
  expect(updateStatus).not.toHaveBeenCalled();
});

it('saves the order that was typed after emptying, within 1 and 100', async () => {
  fireEvent.change(order(), { target: { value: '' } });
  fireEvent.change(order(), { target: { value: '250' } });
  fireEvent.blur(order());
  expect(order().value).toBe('100');
  fireEvent.click(document.getElementById('save-status-button')!);
  await waitFor(() => expect(updateStatus).toHaveBeenCalledWith('s1', expect.objectContaining({ order_number: 100 })));
});
