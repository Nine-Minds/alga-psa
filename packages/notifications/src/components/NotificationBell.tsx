'use client';


import React, { Suspense, lazy, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { Bell } from 'lucide-react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Button } from '@alga-psa/ui/components/Button';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useSession } from 'next-auth/react';
import { useInternalNotifications, type InternalNotificationsSeed } from '../hooks/useInternalNotifications';
import type { InternalNotification } from '../types/internalNotification';

// The dropdown (and its item rows) load the first time the bell opens; Radix mounts the content only then.
const NotificationDropdown = lazy(() =>
  import('./NotificationDropdown').then((module) => ({ default: module.NotificationDropdown })));

interface NotificationBellProps {
  initialInbox?: InternalNotificationsSeed;
  className?: string;
}

function NotificationBellInner({ tenant, userId, className = '', initialInbox, isClientPortal }: NotificationBellProps & {
  tenant: string;
  userId: string;
  isClientPortal: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation(isClientPortal ? 'client-portal' : 'common');
  const router = useRouter();
  // Always-current handlers for toasts that outlive this render.
  const markAsReadRef = React.useRef<(id: string) => Promise<void>>(undefined);

  // Use the internal notifications hook
  const {
    notifications,
    unreadCount,
    highUnreadCount,
    isConnected,
    isLoading,
    error,
    markAsRead,
    markAllAsRead,
    refresh
  } = useInternalNotifications({
    tenant,
    userId,
    limit: 20,
    initialInbox,
    enablePolling: true,
    // The bell is the single toast emitter: IncomingCallProvider opens a second
    // socket on the same signal and must not report the same arrival again.
    // LEVERAGE: friction dual-notification-sockets — two hook instances each open a socket; toast ownership is by opt-in option rather than a shared connection.
    onArrival: (arrivals) => arrivals.forEach(showArrivalToast)
  });
  markAsReadRef.current = markAsRead;

  function showArrivalToast(notification: InternalNotification) {
    const { internal_notification_id: id, title, message, link } = notification;
    toast.custom(
      (item) => (
        <div
          role="status"
          className={`w-80 rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile shadow-lg ${item.visible ? '' : 'opacity-0'}`}
        >
          <div className="text-sm font-medium text-[rgb(var(--color-text-900))]">{title}</div>
          {message && <div className="mt-0.5 text-sm text-[rgb(var(--color-text-600))]">{message}</div>}
          {link && (
            <div className="mt-head flex justify-end">
              <Button
                id={`notification-toast-open-${id}`}
                size="sm"
                variant="outline"
                onClick={() => {
                  toast.dismiss(item.id);
                  void markAsReadRef.current?.(id);
                  router.push(link);
                }}
              >
                {t('notifications.toastOpen', 'Open')}
              </Button>
            </div>
          )}
        </div>
      ),
      // Keyed by notification so the same arrival can never stack.
      { id: `notification-arrival-${id}`, position: 'bottom-right', duration: 10000 }
    );
  }

  // The badge counts unread *high* only (attention-red); when no high items are
  // unread but normal/low unread exist, a subtle neutral dot renders instead of
  // a number.
  const showHighBadge = highUnreadCount > 0;
  const showNeutralDot = highUnreadCount === 0 && unreadCount > 0;
  const ariaUnread = highUnreadCount;

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <Button
          id="notification-bell"
          variant="ghost"
          size="icon"
          className={`relative h-control w-control ${className}`}
          aria-label={
            ariaUnread > 0
              ? t('notifications.bellUnreadAria', 'Notifications ({{unread}} unread)', { unread: ariaUnread })
              : t('notifications.title', 'Notifications')
          }
        >
          <Bell className="w-5 h-5" />
          {showHighBadge && (
            <span className="absolute -top-0.5 -right-0.5 flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-semibold text-white bg-rose-600 rounded-full border-2 border-[rgb(var(--color-card))]">
              {highUnreadCount > 99 ? '99+' : highUnreadCount}
            </span>
          )}
          {showNeutralDot && (
            <span className="absolute top-0.5 right-0.5 w-2 h-2 bg-[rgb(var(--color-text-400))] rounded-full border border-[rgb(var(--color-card))]" title={t('notifications.unreadDot', 'Unread notifications')} />
          )}
          {!isConnected && (
            <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 bg-yellow-500 rounded-full border border-[rgb(var(--color-card))]" title={t('notifications.reconnecting', 'Reconnecting...')} />
          )}
        </Button>
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="w-[420px] bg-[rgb(var(--color-card))] rounded-lg shadow-lg border border-[rgb(var(--color-border-200))] z-50"
          sideOffset={8}
          align="end"
        >
          <Suspense fallback={<LoadingIndicator className="justify-center p-empty" />}>
          <NotificationDropdown
            notifications={notifications}
            unreadCount={unreadCount}
            isLoading={isLoading}
            error={error}
            isConnected={isConnected}
            onMarkAsRead={markAsRead}
            onMarkAllAsRead={markAllAsRead}
            onRefresh={refresh}
            onClose={() => setOpen(false)}
          />
          </Suspense>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function NotificationBell({ className = '', initialInbox }: NotificationBellProps) {
  const { data: session } = useSession();

  // Get tenant and userId from session
  const tenant = session?.user?.tenant;
  const userId = session?.user?.id; // Changed from user_id to id

  // Don't render if no tenant or user
  if (!tenant || !userId) {
    return null;
  }

  return <NotificationBellInner tenant={tenant} userId={userId} className={className} initialInbox={initialInbox} isClientPortal={session.user.user_type === 'client'} />;
}
