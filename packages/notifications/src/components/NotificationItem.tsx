'use client';


import React from 'react';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { Info, CheckCircle, AlertTriangle, AlertCircle, ExternalLink, ArrowRight } from 'lucide-react';
import type { InternalNotification } from '../types/internalNotification';
import { Badge } from '@alga-psa/ui/components/Badge';

interface NotificationItemProps {
  notification: InternalNotification;
  onClick: () => void;
}

export function NotificationItem({ notification, onClick }: NotificationItemProps) {
  const { t } = useTranslation('common');
  const { formatDate } = useFormatters();
  const isUnread = !notification.is_read;

  // Priority styles the row; the `type` icon logic below is unchanged.
  // Deliberately no tinted row background for high — an attention-red left
  // accent only (attention-worthy, not emergency).
  const priorityRowClass = notification.priority === 'high'
    ? 'border-l-2 border-rose-500'
    : notification.priority === 'low'
      ? 'opacity-60'
      : '';

  // Get icon based on notification type
  const getIcon = () => {
    switch (notification.type) {
      case 'success':
        return <CheckCircle className="w-5 h-5 text-green-500" />;
      case 'warning':
        return <AlertTriangle className="w-5 h-5 text-yellow-500" />;
      case 'error':
        return <AlertCircle className="w-5 h-5 text-red-500" />;
      default:
        return <Info className="w-5 h-5 text-blue-500" />;
    }
  };

  // Get category color
  const getCategoryColor = () => {
    switch (notification.category) {
      case 'tickets':
        return 'bg-blue-500/10 text-blue-600';
      case 'projects':
        return 'bg-purple-500/10 text-purple-600';
      case 'invoices':
        return 'bg-green-500/10 text-green-600';
      case 'system':
        return 'bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-700))]';
      default:
        return 'bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-700))]';
    }
  };

  // Render priority with color indicator
  const renderPriority = (name: string, color?: string) => {
    return (
      <div className="flex items-center gap-toolbar">
        <div
          className="w-3 h-3 rounded-full border border-[rgb(var(--color-border-300))] flex-shrink-0"
          style={{ backgroundColor: color || '#6B7280' }}
        />
        <span className="font-medium">{name}</span>
      </div>
    );
  };

  // Format timestamp
  const formatTimestamp = (timestamp: string | null | undefined): string => {
    if (!timestamp) {
      return t('notifications.item.unknown');
    }

    try {
      const date = new Date(timestamp);

      // Check if date is valid
      if (isNaN(date.getTime())) {
        console.warn('Invalid date for notification:', timestamp);
        return t('notifications.item.unknown');
      }

      const now = new Date();
      const diffMs = now.getTime() - date.getTime();
      const diffMins = Math.floor(diffMs / 60000);
      const diffHours = Math.floor(diffMins / 60);
      const diffDays = Math.floor(diffHours / 24);

      if (diffMins < 1) {
        return t('notifications.item.justNow');
      } else if (diffMins < 60) {
        return t('notifications.item.minutesAgo', { minutes: diffMins });
      } else if (diffHours < 24) {
        return t('notifications.item.hoursAgo', { hours: diffHours });
      } else if (diffDays < 7) {
        return t('notifications.item.daysAgo', { days: diffDays });
      } else {
        return formatDate(date, {
          month: 'short',
          day: 'numeric',
          year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined
        });
      }
    } catch (error) {
      console.error('Error formatting date:', error, timestamp);
      return t('notifications.item.unknown');
    }
  };

  // Check if this is a comment notification with preview (supports both old and new structure)
  const commentText = notification.metadata?.commentPreview || notification.metadata?.comment?.text;
  const hasCommentPreview = !!commentText;
  const isInternalComment = notification.metadata?.comment?.isInternal || false;

  // Parse notification data for change details
  const renderRichContent = () => {
    try {
      // Try to parse the metadata field if it exists
      const data = notification.metadata as any;

      if (!data) {
        return (
          <p className="text-sm text-[rgb(var(--color-text-600))] mb-head line-clamp-2">
            {notification.message}
          </p>
        );
      }

      // Check if this is a change notification with structured data
      const changes = data.changes;

      if (changes) {
        return (
          <div className="space-y-fact mb-head">
            {/* Status change */}
            {changes.status && (
              <div className="flex items-center gap-toolbar text-sm">
                <span className="text-[rgb(var(--color-text-600))]">{t('notifications.detail.status')}</span>
                <span className="font-medium text-[rgb(var(--color-text-900))]">{changes.status.old}</span>
                <ArrowRight className="w-4 h-4 text-[rgb(var(--color-text-400))]" />
                <span className="font-medium text-blue-600">{changes.status.new}</span>
              </div>
            )}

            {/* Priority change */}
            {changes.priority && (
              <div className="flex items-center gap-toolbar text-sm">
                <span className="text-[rgb(var(--color-text-600))]">{t('notifications.detail.priority')}</span>
                {renderPriority(changes.priority.old, changes.priority.oldColor)}
                <ArrowRight className="w-4 h-4 text-[rgb(var(--color-text-400))]" />
                {renderPriority(changes.priority.new, changes.priority.newColor)}
              </div>
            )}

            {/* Assignment change */}
            {changes.assigned_to && (
              <div className="flex items-center gap-toolbar text-sm">
                <span className="text-[rgb(var(--color-text-600))]">{t('notifications.item.assigned')}</span>
                <span className="font-medium text-[rgb(var(--color-text-900))]">{changes.assigned_to.old}</span>
                <ArrowRight className="w-4 h-4 text-[rgb(var(--color-text-400))]" />
                <span className="font-medium text-blue-600">{changes.assigned_to.new}</span>
              </div>
            )}

            {/* Performed by info */}
            {data.performedByName && (
              <p className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                {t('notifications.item.performedBy', { name: data.performedByName })}
              </p>
            )}
          </div>
        );
      }

      // Check for priority in assigned notification
      if (data.priority && notification.title.includes('Assigned')) {
        return (
          <div className="space-y-fact mb-head">
            <p className="text-sm text-[rgb(var(--color-text-600))]">
              {notification.message}
            </p>
            <div className="flex items-center gap-toolbar text-sm">
              <span className="text-[rgb(var(--color-text-600))]">{t('notifications.detail.priority')}</span>
              {renderPriority(data.priority, data.priorityColor)}
            </div>
            {data.performedByName && (
              <p className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                {t('notifications.item.performedBy', { name: data.performedByName })}
              </p>
            )}
          </div>
        );
      }

      // Default: show the message
      return (
        <p className="text-sm text-[rgb(var(--color-text-600))] mb-head line-clamp-2">
          {notification.message}
        </p>
      );
    } catch (error) {
      // Fallback to basic message display
      return (
        <p className="text-sm text-[rgb(var(--color-text-600))] mb-head line-clamp-2">
          {notification.message}
        </p>
      );
    }
  };

  return (
    <button
      onClick={onClick}
      className={`w-full text-left px-tile-x py-list-row hover:bg-[rgb(var(--color-border-50))] transition-colors ${
        isUnread ? 'bg-blue-500/5' : ''
      }${priorityRowClass ? ` ${priorityRowClass}` : ''}`}
    >
      <div className="flex gap-toolbar">
        {/* Icon */}
        <div className="flex-shrink-0 mt-title">
          {getIcon()}
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0">
          {/* Title and timestamp */}
          <div className="flex items-start justify-between gap-toolbar mb-fact">
            <h4 className={`text-sm font-medium text-[rgb(var(--color-text-900))] ${isUnread ? 'font-semibold' : ''}`}>
              {notification.title}
            </h4>
            {isUnread && (
              <span className="flex-shrink-0 w-2 h-2 bg-blue-500 rounded-full mt-fact" />
            )}
          </div>

          {/* Rich content with change details */}
          {renderRichContent()}

          {/* Comment preview (if available) */}
          {hasCommentPreview && (
            <div className={`mt-head pl-inset-x border-l-2 ${
              isInternalComment ? 'border-yellow-400 bg-yellow-500/5' : 'border-blue-300 bg-blue-500/5'
            } py-list-row px-inset-x rounded-r`}>
              <p className="text-xs text-[rgb(var(--color-text-700))] line-clamp-2">
                {commentText}
              </p>
              {isInternalComment && (
                <span className="inline-flex items-center gap-toolbar mt-fact text-xs text-yellow-700">
                  <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M5 9V7a5 5 0 0110 0v2a2 2 0 012 2v5a2 2 0 01-2 2H5a2 2 0 01-2-2v-5a2 2 0 012-2zm8-2v2H7V7a3 3 0 016 0z" clipRule="evenodd" />
                  </svg>
                  {t('notifications.item.internal')}
                </span>
              )}
            </div>
          )}

          {/* Footer */}
          <div className="flex items-center gap-toolbar text-xs text-[rgb(var(--color-text-500))] mt-head">
            {/* Category badge */}
            {notification.category && (
              <Badge className={`border-transparent ${getCategoryColor()}`}>
                {t(`enums.notificationCategory.${notification.category}`, { defaultValue: notification.category })}
              </Badge>
            )}

            {/* Timestamp */}
            <span>{formatTimestamp(notification.created_at)}</span>

            {/* Link indicator */}
            {notification.link && (
              <span className="flex items-center gap-toolbar text-main-600">
                <ExternalLink className="w-3 h-3" />
              </span>
            )}
          </div>
        </div>
      </div>
    </button>
  );
}
