// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SendStatusUpdateDialog from './SendStatusUpdateDialog';
import { sendProjectStatusUpdate } from '../actions/projectStatusUpdateActions';

vi.mock('../actions/projectStatusUpdateActions', () => ({
  getProjectStatusUpdateRecipient: async () => ({
    recipientEmail: 'client@example.com',
    recentlyCompleted: [],
  }),
  sendProjectStatusUpdate: vi.fn(),
}));
vi.mock('react-i18next', () => {
  const t = (_key: string, fallback: string) => fallback;
  return { useTranslation: () => ({ t }) };
});
vi.mock('react-hot-toast', () => ({ toast: { loading: vi.fn(), success: vi.fn() } }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) => (
    <div>{children}{footer}</div>
  ),
}));

afterEach(cleanup);

it('sends one customer email when the form is submitted again while sending', async () => {
  let finish!: () => void;
  vi.mocked(sendProjectStatusUpdate).mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ recipientEmail: 'client@example.com', recipientName: 'Client' });
  }));
  const onClose = vi.fn();
  render(<SendStatusUpdateDialog isOpen projectId="project-1" onClose={onClose} />);
  await screen.findByText(/client@example.com/);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Milestone reached  ' } });
  const send = screen.getByRole('button', { name: 'Send update' }) as HTMLButtonElement;
  fireEvent.click(send);
  expect(send.disabled).toBe(true);
  if (!send.form) throw new Error('The footer button must target the dialog form');
  fireEvent.submit(send.form);
  expect(sendProjectStatusUpdate).toHaveBeenCalledTimes(1);
  expect(sendProjectStatusUpdate).toHaveBeenCalledWith('project-1', 'Milestone reached');
  await act(async () => finish());
  expect(onClose).toHaveBeenCalledTimes(1);
});
