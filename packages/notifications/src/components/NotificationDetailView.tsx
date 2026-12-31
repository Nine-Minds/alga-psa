'use client';


import React from 'react';
import { NotificationActivity } from "@alga-psa/types";
import { Button } from "@alga-psa/ui/components/Button";
import { Badge } from "@alga-psa/ui/components/Badge";
import {
  Info,
  CheckCircle,
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  Calendar,
  Tag,
  ArrowRight,
  X
} from 'lucide-react';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useRouter } from 'next/navigation';

interface NotificationDetailViewProps {
  notification: NotificationActivity;
  onClose?: () => void;
  onNavigateToDocument?: (documentId: string, documentName: string) => void;
  onNavigateToTicket?: (ticketId: string) => void;
  onNavigateToProjectTask?: (taskId: string, projectId: string) => void;
}

// Get icon and color based on notification type
const getNotificationStyle = (type: string) => {
  switch (type) {
    case 'info':
      return {
        icon: <Info className="h-6 w-6" />,
        iconColor: 'text-blue-500',
        bgColor: 'bg-primary/10',
        borderColor: 'border-primary/30'
      };
    case 'success':
      return {
        icon: <CheckCircle className="h-6 w-6" />,
        iconColor: 'text-green-500',
        bgColor: 'bg-success/10',
        borderColor: 'border-success/30'
      };
    case 'error':
      return {
        icon: <AlertCircle className="h-6 w-6" />,
        iconColor: 'text-red-500',
        bgColor: 'bg-destructive/10',
        borderColor: 'border-destructive/30'
      };
    case 'warning':
      return {
        icon: <AlertTriangle className="h-6 w-6" />,
        iconColor: 'text-yellow-500',
        bgColor: 'bg-warning/10',
        borderColor: 'border-warning/30'
      };
    default:
      return {
        icon: <Info className="h-6 w-6" />,
        iconColor: 'text-[rgb(var(--color-text-500))]',
        bgColor: 'bg-[rgb(var(--color-border-100))]',
        borderColor: 'border-[rgb(var(--color-border-200))]'
      };
  }
};

// Render priority with color indicator
const renderPriority = (name: string, color?: string) => {
  return (
    <div className="flex items-center gap-1.5">
      <div
        className="w-3 h-3 rounded-full border border-gray-300 flex-shrink-0"
        style={{ backgroundColor: color || '#6B7280' }}
      />
      <span className="font-medium text-sm">{name}</span>
    </div>
  );
};

export function NotificationDetailView({ notification, onClose, onNavigateToDocument, onNavigateToTicket, onNavigateToProjectTask }: NotificationDetailViewProps) {
  const { t } = useTranslation('common');
  const { formatDate, formatRelativeTime } = useFormatters();
  const router = useRouter();
  const style = getNotificationStyle(notification.status);

  // Configurable notification priorities (task 29.8.46): priority (the stored,
  // config-resolved value carried on the activity) styles the panel — high gets
  // a muted attention-red left accent, low renders dimmed. The type icon/styling
  // above is unchanged. Distinct from the ticket priority rendered from
  // metadata.changes.priority.
  const priorityContainerClass = notification.priority === 'high'
    ? ' border-l-4 border-rose-500'
    : notification.priority === 'low'
      ? ' opacity-70'
      : '';

  const handleNavigateToEntity = () => {
    if (notification.link) {
      // Check entity type from link
      const isDocumentLink = notification.link.includes('/msp/documents');
      const isMspTicketLink = notification.link.includes('/msp/tickets/');
      const isClientPortalTicketLink = notification.link.includes('/client-portal/tickets/');
      const isProjectTaskLink = notification.link.includes('/msp/projects/') && notification.link.includes('/tasks/');
      const isClientPortalAppointmentLink = notification.link.includes('/client-portal/appointments/');
      const isMspAppointmentLink = notification.link.includes('/msp/schedule') && notification.category === 'appointments';

      if (isDocumentLink) {
        // Extract document ID from URL (format: /msp/documents?doc=<documentId>)
        const url = new URL(notification.link, window.location.origin);
        const documentId = url.searchParams.get('doc');

        if (documentId && onNavigateToDocument) {
          // Get document name from metadata if available
          const documentName = notification.metadata?.documentName || t('notifications.detail.document');
          // Use the callback to open the document
          onNavigateToDocument(documentId, documentName);
        }
      } else if (isClientPortalTicketLink) {
        // For client portal tickets, navigate to the dedicated ticket page
        // Extract ticket ID from URL (format: /client-portal/tickets/<ticketId>)
        const ticketId = notification.metadata?.ticketId || notification.link.split('/client-portal/tickets/')[1]?.split('?')[0]?.split('#')[0];
        if (ticketId) {
          router.push(`/client-portal/tickets/${ticketId}`);
          // Close the drawer after navigation
          if (onClose) {
            onClose();
          }
        }
      } else if (isMspTicketLink && onNavigateToTicket) {
        // For MSP tickets, use the callback to open in drawer
        // Extract ticket ID from URL (format: /msp/tickets/<ticketId>)
        const ticketId = notification.metadata?.ticketId || notification.link.split('/msp/tickets/')[1]?.split('?')[0]?.split('#')[0];
        if (ticketId) {
          onNavigateToTicket(ticketId);
        }
      } else if (isProjectTaskLink && onNavigateToProjectTask) {
        // Extract project ID and task ID from metadata or URL
        let taskId = notification.metadata?.taskId;
        let projectId = notification.metadata?.projectId;

        // If not in metadata, try to extract from URL (format: /msp/projects/<projectId>/tasks/<taskId>)
        if (!taskId || !projectId) {
          const urlParts = notification.link.split('/');
          const projectIndex = urlParts.indexOf('projects');
          const taskIndex = urlParts.indexOf('tasks');

          if (projectIndex !== -1 && projectIndex + 1 < urlParts.length) {
            projectId = urlParts[projectIndex + 1];
          }
          if (taskIndex !== -1 && taskIndex + 1 < urlParts.length) {
            taskId = urlParts[taskIndex + 1];
          }
        }

        if (taskId && projectId) {
          onNavigateToProjectTask(taskId, projectId);
        }
      } else if (isClientPortalAppointmentLink) {
        // For client portal appointments, navigate to the dedicated appointment page
        // Extract appointment ID from URL (format: /client-portal/appointments/<appointmentId>)
        const appointmentId = notification.metadata?.appointment_request_id || notification.link.split('/client-portal/appointments/')[1]?.split('?')[0]?.split('#')[0];
        if (appointmentId) {
          // Open in new tab for consistency with other entity views
          window.open(`/client-portal/appointments/${appointmentId}`, '_blank', 'noopener,noreferrer');
          if (onClose) {
            onClose();
          }
        }
      } else if (isMspAppointmentLink) {
        // For MSP appointment notifications, navigate to schedule with the request highlighted
        const appointmentId = notification.metadata?.appointment_request_id;
        if (appointmentId) {
          // Open in new tab for consistency
          // LEVERAGE: pattern appointment-request-review-link — rebuilds /msp/schedule?requestId= because notifications cannot import @alga-psa/scheduling; the stored notification.link is already canonical
          window.open(`/msp/schedule?requestId=${appointmentId}`, '_blank', 'noopener,noreferrer');
          if (onClose) {
            onClose();
          }
        } else {
          // Fallback to the link directly
          window.open(notification.link, '_blank', 'noopener,noreferrer');
          if (onClose) {
            onClose();
          }
        }
      } else {
        // For other links, navigate normally and close drawer
        router.push(notification.link);
        // Close the drawer after navigation
        if (onClose) {
          onClose();
        }
      }
    }
  };

  // Parse notification data for change details
  const renderRichContent = () => {
    try {
      const data = notification.metadata as any;

      if (!data) {
        return (
          <p className="text-gray-700 whitespace-pre-wrap">
            {notification.message || notification.description}
          </p>
        );
      }

      // Check if this is a change notification with structured data
      const changes = data.changes;

      if (changes) {
        return (
          <div className="space-y-block">
            {/* Message */}
            {notification.message && (
              <p className="text-gray-700">
                {notification.message}
              </p>
            )}

            {/* Change details */}
            <div className="bg-gray-50 border border-gray-200 rounded-md p-tile space-y-block">
              <h4 className="text-sm font-semibold text-gray-900 mb-head">{t('notifications.detail.changes')}</h4>

              {/* Status change */}
              {changes.status && (
                <div className="flex items-center gap-toolbar">
                  <span className="text-sm text-gray-600 min-w-24">{t('notifications.detail.status')}</span>
                  <span className="font-medium text-gray-900">{changes.status.old}</span>
                  <ArrowRight className="w-4 h-4 text-gray-400" />
                  <span className="font-medium text-blue-600">{changes.status.new}</span>
                </div>
              )}

              {/* Priority change */}
              {changes.priority && (
                <div className="flex items-center gap-toolbar">
                  <span className="text-sm text-gray-600 min-w-24">{t('notifications.detail.priority')}</span>
                  {renderPriority(changes.priority.old, changes.priority.oldColor)}
                  <ArrowRight className="w-4 h-4 text-gray-400" />
                  {renderPriority(changes.priority.new, changes.priority.newColor)}
                </div>
              )}

              {/* Assignment change */}
              {changes.assigned_to && (
                <div className="flex items-center gap-toolbar">
                  <span className="text-sm text-gray-600 min-w-24">{t('notifications.detail.assignedTo')}</span>
                  <span className="font-medium text-gray-900">{changes.assigned_to.old}</span>
                  <ArrowRight className="w-4 h-4 text-gray-400" />
                  <span className="font-medium text-blue-600">{changes.assigned_to.new}</span>
                </div>
              )}

              {/* Performed by info */}
              {data.performedByName && (
                <div className="pt-2 mt-head border-t border-gray-300">
                  <p className="text-sm text-gray-600">
                    {t('notifications.detail.changedBy')} <span className="font-medium text-gray-900">{data.performedByName}</span>
                  </p>
                </div>
              )}
            </div>
          </div>
        );
      }

      // Check for priority in assigned notification
      if (data.priority && notification.title.includes('Assigned')) {
        return (
          <div className="space-y-block">
            <p className="text-gray-700">
              {notification.message}
            </p>
            <div className="bg-gray-50 border border-gray-200 rounded-md p-tile">
              <div className="flex items-center gap-toolbar">
                <span className="text-sm text-gray-600">{t('notifications.detail.priority')}</span>
                {renderPriority(data.priority, data.priorityColor)}
              </div>
              {data.performedByName && (
                <p className="text-sm text-gray-600 mt-fact">
                  {t('notifications.detail.assignedBy')} <span className="font-medium text-gray-900">{data.performedByName}</span>
                </p>
              )}
            </div>
          </div>
        );
      }

      // Default: show the message
      return (
        <p className="text-gray-700 whitespace-pre-wrap">
          {notification.message || notification.description}
        </p>
      );
    } catch (error) {
      // Fallback to basic message display
      return (
        <p className="text-gray-700 whitespace-pre-wrap">
          {notification.message || notification.description}
        </p>
      );
    }
  };

  // Check if there's a comment preview (supports both old and new structure)
  const commentText = notification.metadata?.commentText || notification.metadata?.comment?.text;
  const hasCommentPreview = !!commentText;
  const isInternalComment = notification.metadata?.comment?.isInternal || false;

  return (
    <div className={`h-full flex flex-col bg-white${priorityContainerClass}`} id="notification-detail-view">
      {/* Header */}
      <div className="flex-shrink-0 border-b border-gray-200">
        <div className="pb-block">
          <div className="flex items-start justify-between mb-head">
            <div className={`flex items-center gap-toolbar p-tile rounded-lg ${style.bgColor} border ${style.borderColor}`}>
              <div className={style.iconColor}>
                {style.icon}
              </div>
              <div>
                <h2 className="text-xl font-semibold text-gray-900">
                  {notification.title}
                </h2>
                {!notification.isRead && (
                  <Badge variant="default" className="mt-1 bg-blue-500">
                    {t('notifications.detail.unread')}
                  </Badge>
                )}
              </div>
            </div>
            {onClose && (
              <Button
                id="close-notification-detail-button"
                variant="ghost"
                size="sm"
                onClick={onClose}
                aria-label={t('actions.close')}
              >
                <X className="h-5 w-5" />
              </Button>
            )}
          </div>

          {/* Metadata row */}
          <div className="flex flex-wrap items-center gap-toolbar text-sm text-gray-600">
            {notification.category && (
              <div className="flex items-center gap-1.5">
                <Tag className="h-4 w-4" />
                <Badge variant="outline">{notification.category}</Badge>
              </div>
            )}
            {notification.createdAt && (
              <div className="flex items-center gap-1.5">
                <Calendar className="h-4 w-4" />
                <span>
                  {formatDate(notification.createdAt, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                </span>
                <span className="text-gray-400">
                  ({formatRelativeTime(notification.createdAt)})
                </span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto">
        <div className="space-y-block pt-block">
          {/* Main content */}
          <div className="prose max-w-none">
            {renderRichContent()}
          </div>

          {/* Comment preview (if available) */}
          {hasCommentPreview && (
            <div className={`border-l-4 ${
              isInternalComment ? 'border-warning/50 bg-warning/10' : 'border-primary/50 bg-primary/10'
            } p-tile rounded-r-md`}>
              <div className="flex items-start gap-toolbar mb-head">
                {notification.metadata?.commentAuthor && (
                  <span className="text-sm font-medium text-gray-700">
                    {t('notifications.detail.commentBy', { author: notification.metadata.commentAuthor })}
                  </span>
                )}
                {isInternalComment && (
                  <Badge variant="warning">
                    {t('notifications.detail.internalComment')}
                  </Badge>
                )}
              </div>
              <div className="text-sm text-gray-800 whitespace-pre-wrap">
                {commentText}
              </div>
            </div>
          )}

          {/* Additional metadata - Hidden for now as it shows internal UUIDs and technical details */}
          {/* {notification.metadata && Object.keys(notification.metadata).length > 0 && (
            <details className="mt-4">
              <summary className="text-sm font-medium text-gray-700 cursor-pointer hover:text-gray-900">
                Additional Details
              </summary>
              <div className="mt-2 bg-gray-50 p-4 rounded-md">
                <pre className="text-xs text-gray-600 whitespace-pre-wrap overflow-x-auto">
                  {JSON.stringify(notification.metadata, null, 2)}
                </pre>
              </div>
            </details>
          )} */}
        </div>
      </div>

      {/* Footer with action buttons */}
      <div className="flex-shrink-0 border-t border-gray-200 bg-gray-50 px-tile-x py-tile-y">
        <div className="flex items-center justify-between gap-toolbar">
          <div className="text-sm text-gray-600">
            {notification.isRead && notification.readAt && (
              <span>
                {t('notifications.detail.readAt', { time: formatRelativeTime(notification.readAt) })}
              </span>
            )}
          </div>
          <div className="flex items-center gap-toolbar">
            {onClose && (
              <Button
                id="close-notification-button"
                variant="outline"
                onClick={onClose}
              >
                {t('actions.close')}
              </Button>
            )}
            {notification.link && (
              <Button
                id="view-related-entity-button"
                onClick={handleNavigateToEntity}
                className="gap-toolbar bg-primary-600 hover:bg-primary-700 text-white"
                size="lg"
              >
                {notification.link.includes('/msp/documents') ? t('notifications.detail.actions.openDocument') :
                 notification.link.includes('/msp/tickets/') || notification.link.includes('/client-portal/tickets/') ? t('notifications.detail.actions.viewTicket') :
                 notification.link.includes('/msp/projects/') && notification.link.includes('/tasks/') ? t('notifications.detail.actions.viewTask') :
                 t('notifications.detail.actions.viewDetails')}
                <ExternalLink className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
