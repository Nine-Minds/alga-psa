// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EmailBlocklist } from './EmailBlocklist';

const actions = vi.hoisted(() => ({ list: vi.fn(), change: vi.fn() }));
vi.mock('../../../actions/email-actions/emailBlocklistActions', () => ({
  listBlockedRecipients: actions.list,
  setRecipientBlocked: actions.change,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => isOpen ? <section>{children}</section> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

describe('outbound recipient controls', () => {
  const email = 'no-reply@accounts.google.com';

  it('adds an address without a contact, prevents duplicates and unblocks', async () => {
    actions.list.mockResolvedValueOnce([]);
    render(<EmailBlocklist />);
    const input = await screen.findByLabelText('blocklist.address');
    fireEvent.change(input, { target: { value: email.toUpperCase() } });
    fireEvent.click(screen.getByRole('button', { name: 'blocklist.block' }));
    await screen.findByText(email);
    expect(actions.change).toHaveBeenCalledWith(email, true);
    fireEvent.change(input, { target: { value: email } });
    expect(screen.getByText('blocklist.duplicate')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'blocklist.unblock ' + email }));
    await screen.findByText('blocklist.empty');
    expect(actions.change).toHaveBeenCalledWith(email, false);
  });

  it('shows only contact addresses and retains the current status on a failed save', async () => {
    actions.list.mockResolvedValueOnce([email]);
    actions.change.mockRejectedValueOnce(new Error('save failed'));
    render(<EmailBlocklist addresses={[email, 'other@example.com']} />);
    fireEvent.click(await screen.findByText('blocklist.manage (1)'));
    expect(screen.queryByLabelText('blocklist.address')).toBeNull();
    const block = screen.getByRole('button', { name: 'blocklist.block other@example.com' });
    fireEvent.click(block);
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'blocklist.block other@example.com' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'blocklist.unblock ' + email })).toBeTruthy();
  });

  it('hides the controls for a non-admin', async () => {
    actions.list.mockResolvedValueOnce(null);
    const { container } = render(<EmailBlocklist addresses={[email]} />);
    await waitFor(() => expect(actions.list).toHaveBeenCalledWith([email]));
    expect(container.childElementCount).toBe(0);
  });
});
