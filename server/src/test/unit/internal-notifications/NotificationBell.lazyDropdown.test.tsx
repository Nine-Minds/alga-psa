/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { tenant: 't1', id: 'u1', user_type: 'internal' } } }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? _k }) }));
vi.mock('../../../../../packages/notifications/src/hooks/useInternalNotifications', () => ({
  useInternalNotifications: () => ({
    notifications: [], unreadCount: 2, highUnreadCount: 0, isConnected: true, isLoading: false, error: null,
    markAsRead: vi.fn(), markAllAsRead: vi.fn(), refresh: vi.fn(),
  }),
}));
vi.mock('../../../../../packages/notifications/src/components/NotificationDropdown', () => {
  loaded();
  return { NotificationDropdown: () => <div data-testid="dropdown">dropdown loaded</div> };
});

afterEach(cleanup);

it('does not load the dropdown until the bell is opened', async () => {
  const { NotificationBell } = await import('../../../../../packages/notifications/src/components/NotificationBell');
  render(<NotificationBell />);
  expect(loaded).not.toHaveBeenCalled();

  const trigger = screen.getAllByRole('button')[0];
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  expect(await screen.findByTestId('dropdown')).toBeTruthy();
  expect(loaded).toHaveBeenCalledTimes(1);
});
