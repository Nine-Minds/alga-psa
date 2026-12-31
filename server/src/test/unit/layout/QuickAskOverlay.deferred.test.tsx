/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
vi.mock('@enterprise/components/chat/QuickAskOverlay', () => ({
  default: ({ isOpen }: { isOpen: boolean }) => <div data-testid="ee-overlay">{isOpen ? 'open' : 'closed'}</div>,
}));

afterEach(cleanup);

const baseProps = {
  onClose: () => undefined, onOpenInSidebar: () => undefined, clientUrl: '', accountId: '', messages: [],
  userRole: '', userId: null, selectedAccount: '', handleSelectAccount: () => undefined, auth_token: '',
  setChatTitle: () => undefined, isTitleLocked: false, hf: {},
};

it('does not load the overlay until the first open, then keeps it mounted when closed', async () => {
  const { QuickAskOverlay } = await import('@/components/chat/QuickAskOverlay');
  const view = render(<QuickAskOverlay {...baseProps} isOpen={false} />);
  expect(screen.queryByTestId('ee-overlay')).toBeNull();

  view.rerender(<QuickAskOverlay {...baseProps} isOpen />);
  expect(await screen.findByText('open')).toBeTruthy();

  view.rerender(<QuickAskOverlay {...baseProps} isOpen={false} />);
  expect(await screen.findByText('closed')).toBeTruthy();
});
