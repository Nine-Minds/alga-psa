/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationDetailView } from '../../../../../packages/notifications/src/components/NotificationDetailView';
import { NotificationDropdown } from '../../../../../packages/notifications/src/components/NotificationDropdown';

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { tenant: 't1', id: 'u1', user_type: 'client' } } }) }));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 't1' }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
  useFormatters: () => ({ formatDate: () => 'date', formatRelativeTime: () => 'now' }),
}));
vi.mock('@alga-psa/ui/components/Drawer', () => ({
  DrawerHeader: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DrawerFooter: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../../../../../packages/notifications/src/components/NotificationItem', () => ({
  NotificationItem: ({ onClick }: { onClick: () => void }) => <button onClick={onClick}>open notice</button>,
}));

const REQUEST = 'https://portal.acme.test/client-portal/request-services/my-requests/sub-1?tenant=acme';
const TICKET = 'https://portal.acme.test/client-portal/tickets/ticket-1?tenant=acme';

let opened: ReturnType<typeof vi.spyOn>;
const location = window.location;
beforeEach(() => {
  push.mockClear();
  opened = vi.spyOn(window, 'open').mockImplementation(() => null);
  Object.defineProperty(window, 'location', { configurable: true, value: { href: '', origin: 'https://portal.acme.test' } });
});
afterEach(() => {
  cleanup();
  opened.mockRestore();
  Object.defineProperty(window, 'location', { configurable: true, value: location });
});

const clickInDropdown = (link: string) => {
  render(<NotificationDropdown
    notifications={[{ internal_notification_id: 'n1', category: 'tickets', link, is_read: true } as any]}
    unreadCount={0} isLoading={false} error={null} isConnected
    onMarkAsRead={vi.fn()} onMarkAllAsRead={vi.fn()} onRefresh={vi.fn()} onClose={vi.fn()}
  />);
  fireEvent.click(screen.getByText('open notice'));
};

describe('ticket notices that link to a Service Request', () => {
  it('open in the same tab from the dropdown', async () => {
    clickInDropdown(REQUEST);
    await waitFor(() => expect(window.location.href).toBe(REQUEST));
    expect(opened).not.toHaveBeenCalled();
  });

  it('leave ticket notices opening in a new tab', async () => {
    clickInDropdown(TICKET);
    await waitFor(() => expect(opened).toHaveBeenCalledWith(TICKET, '_blank', 'noopener,noreferrer'));
    expect(window.location.href).toBe('');
  });

  it('push the request path from the detail view, by the id in the link', () => {
    const onClose = vi.fn();
    render(<NotificationDetailView onClose={onClose} notification={{
      id: 'n1', title: 'New comment', status: 'info', link: REQUEST, category: 'tickets',
      metadata: { ticketId: 'ticket-1' }, createdAt: new Date().toISOString(),
    } as any} />);
    fireEvent.click(document.getElementById('view-related-entity-button')!);
    expect(push).toHaveBeenCalledExactlyOnceWith('/client-portal/request-services/my-requests/sub-1');
    expect(opened).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});
