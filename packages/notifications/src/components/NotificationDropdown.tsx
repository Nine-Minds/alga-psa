'use client';


import React, { useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { CheckCheck, RefreshCw, WifiOff, AlertCircle, Bell as BellIcon, ChevronDown, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import Spinner from '@alga-psa/ui/components/Spinner';
import { NotificationItem } from './NotificationItem';
import type { InternalNotification } from '../types/internalNotification';
import { useTenant } from '@alga-psa/ui/components/providers/TenantProvider';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useSession } from 'next-auth/react';

interface NotificationDropdownProps {
  notifications: InternalNotification[];
  unreadCount: number;
  isLoading: boolean;
  error: string | null;
  isConnected: boolean;
  onMarkAsRead: (notificationId: string) => Promise<void>;
  onMarkAllAsRead: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

export function NotificationDropdown({
  notifications,
  unreadCount,
  isLoading,
  error,
  isConnected,
  onMarkAsRead,
  onMarkAllAsRead,
  onRefresh,
  onClose
}: NotificationDropdownProps) {
  const [isMarkingAllAsRead, setIsMarkingAllAsRead] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lowExpanded, setLowExpanded] = useState(false);
  const { data: session } = useSession();
  const tenant = useTenant();

  const userType = session?.user?.user_type;
  const { t } = useTranslation(userType === 'client' ? 'client-portal' : 'common');

  const handleMarkAllAsRead = async () => {
    try {
      setIsMarkingAllAsRead(true);
      await onMarkAllAsRead();
    } catch (err) {
      console.error('Failed to mark all as read:', err);
    } finally {
      setIsMarkingAllAsRead(false);
    }
  };

  const handleRefresh = async () => {
    try {
      setIsRefreshing(true);
      await onRefresh();
    } catch (err) {
      console.error('Failed to refresh notifications:', err);
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleNotificationClick = async (notification: InternalNotification) => {
    // Mark as read if unread
    if (!notification.is_read) {
      await onMarkAsRead(notification.internal_notification_id);
    }

    // Determine how to handle the notification based on its type and link
    // Note: Most notifications open in a drawer first, then user can click "View Details" to navigate
    // A Service Request replaces the ticket page for its reader, so it opens where they are.
    const isServiceRequestLink = notification.link?.includes('/client-portal/request-services/my-requests/');
    const shouldOpenInNewTab = notification.link && !isServiceRequestLink && (
      // Tickets: category='tickets' or link pattern - open directly in new tab
      notification.category === 'tickets' ||
      notification.link.includes('/msp/tickets/') ||
      notification.link.includes('/client-portal/tickets/') ||
      // Project tasks: link pattern with /tasks/
      (notification.link.includes('/msp/projects/') && notification.link.includes('/tasks/'))
    );

    if (shouldOpenInNewTab && notification.link) {
      // Open tickets and project tasks directly in a new tab
      window.open(notification.link, '_blank', 'noopener,noreferrer');
      onClose();
      return;
    }

    // Close the dropdown and navigate to the link (if present).
    onClose();
    if (notification.link) {
      window.location.href = notification.link;
    }
  };

  return (
    <div className="flex flex-col max-h-[600px]">
      {/* Header */}
      <div className="flex items-center justify-between px-tile-x py-list-row border-b border-[rgb(var(--color-border-200))]">
        <div className="flex items-center gap-toolbar">
          <h3 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">{t('notifications.title', { defaultValue: 'Notifications' })}</h3>
          {!isConnected && (
            <span className="flex items-center gap-toolbar text-xs text-yellow-600" title={t('notifications.reconnectingToServer', { defaultValue: 'Reconnecting to server...' })}>
              <WifiOff className="w-3 h-3" />
            </span>
          )}
        </div>
        <div className="flex items-center gap-toolbar">
          <Button
            id="notifications-refresh"
            onClick={handleRefresh}
            disabled={isRefreshing}
            variant="ghost"
            size="icon-xs"
            title={t('notifications.refresh', { defaultValue: 'Refresh' })}
          >
            <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
          </Button>
          {unreadCount > 0 && (
            <Button
              id="notifications-mark-all-read"
              onClick={handleMarkAllAsRead}
              disabled={isMarkingAllAsRead}
              variant="ghost"
              size="xs"
              title={t('notifications.markAllAsRead', { defaultValue: 'Mark all as read' })}
            >
              {isMarkingAllAsRead ? (
                <Spinner size="button" />
              ) : (
                <CheckCheck className="w-3 h-3" />
              )}
              <span>{t('notifications.markAllRead', { defaultValue: 'Mark all read' })}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Status bar */}
      {(error || unreadCount > 0) && (
        <div className="px-tile-x py-list-row bg-[rgb(var(--color-border-50))] border-b border-[rgb(var(--color-border-200))]">
          {error ? (
            <div className="flex items-center gap-toolbar text-sm text-red-600">
              <AlertCircle className="w-4 h-4" />
              <span>{error}</span>
            </div>
          ) : (
            <div className="text-sm text-[rgb(var(--color-text-600))]">
              {t('notifications.unreadCount', { defaultValue: '{{count}} unread notifications', count: unreadCount })}
            </div>
          )}
        </div>
      )}

      {/* Notifications list */}
      <div className="flex-1 overflow-y-auto">
        {isLoading && notifications.length === 0 ? (
          <div className="flex items-center justify-center py-empty">
            <Spinner size="md" className="text-[rgb(var(--color-text-400))]" />
          </div>
        ) : notifications.length === 0 ? (
          <div className="flex flex-col items-center justify-center p-empty text-center">
            <BellIcon className="w-12 h-12 text-[rgb(var(--color-text-300))] mb-head" />
            <p className="text-sm text-[rgb(var(--color-text-500))] font-medium">{t('notifications.emptyTitle', { defaultValue: 'No notifications' })}</p>
            <p className="text-xs text-[rgb(var(--color-text-400))] mt-fact">{t('notifications.emptyDescription', { defaultValue: "You're all caught up!" })}</p>
          </div>
        ) : (
          (() => {
            // Group by tier, preserving the incoming chronological order.
            const high = notifications.filter((n) => n.priority === 'high');
            const low = notifications.filter((n) => n.priority === 'low');
            const normal = notifications.filter((n) => n.priority !== 'high' && n.priority !== 'low');

            const renderItems = (items: InternalNotification[]) => (
              <div className="divide-y divide-[rgb(var(--color-border-100))]">
                {items.map((notification) => (
                  <NotificationItem
                    key={notification.internal_notification_id}
                    notification={notification}
                    onClick={() => handleNotificationClick(notification)}
                  />
                ))}
              </div>
            );

            return (
              <div>
                {/* "Needs attention" (high) pinned on top */}
                {high.length > 0 && (
                  <div>
                    <div className="px-tile-x py-list-row bg-[rgb(var(--color-border-50))] border-b border-[rgb(var(--color-border-200))]">
                      <span className="text-xs font-semibold uppercase tracking-wide text-rose-700">
                        {t('notifications.needsAttention', { defaultValue: 'Needs attention ({{count}})', count: high.length })}
                      </span>
                    </div>
                    {renderItems(high)}
                  </div>
                )}

                {/* Normal stream in the middle */}
                {normal.length > 0 && renderItems(normal)}

                {/* Low priority collapsed behind an expander */}
                {low.length > 0 && (
                  <div className="border-t border-[rgb(var(--color-border-100))]">
                    <button
                      type="button"
                      onClick={() => setLowExpanded((v) => !v)}
                      className="flex items-center gap-toolbar w-full px-tile-x py-list-row text-xs font-medium text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-700))]"
                    >
                      {lowExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                      <span>{t('notifications.lowPriority', { defaultValue: 'Low priority ({{count}})', count: low.length })}</span>
                    </button>
                    {lowExpanded && renderItems(low)}
                  </div>
                )}
              </div>
            );
          })()
        )}
      </div>

      {/* Footer */}
      {userType && (
        <div className="border-t border-[rgb(var(--color-border-200))]">
          <Link
            href={
              userType === 'client'
                ? '/client-portal/profile?tab=activity'
                : '/msp/user-activities?focus=notifications'
            }
            onClick={onClose}
            className="flex items-center justify-center px-tile-x py-list-row text-sm font-medium text-main-600 hover:text-main-700 hover:bg-[rgb(var(--color-border-50))] transition-colors"
          >
            {t('notifications.viewAll', 'View all notifications')}
          </Link>
        </div>
      )}
    </div>
  );
}
