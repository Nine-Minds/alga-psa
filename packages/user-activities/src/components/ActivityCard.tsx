import React from 'react';

import {
  Activity,
  ScheduleActivity,
  ActivityType
} from "@alga-psa/types";
import { useActivityDrawer } from "./ActivityDrawerProvider";
import { useRouter } from 'next/navigation';
import { Card } from "@alga-psa/ui/components/Card";
import { Badge } from "@alga-psa/ui/components/Badge";
import { ActivityActionMenu } from "./ActivityActionMenu";
import { Tooltip } from "@alga-psa/ui/components/Tooltip";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Repeat } from 'lucide-react';
import { descriptionPreviewText } from '../lib/descriptionPreviewText';

// Format date to a readable format
const formatDate = (dateString?: string) => {
  if (!dateString) return '';
  const date = new Date(dateString);
  return date.toLocaleDateString('en-US', { 
    month: 'short', 
    day: 'numeric', 
    year: 'numeric' 
  });
};

interface ActivityCardProps {
  activity: Activity;
  onViewDetails: (activity: Activity) => void;
  onActionComplete?: () => void;
  renderExtra?: () => React.ReactNode;
  /** Viewing another user's activities: hides the action menu (the drawer still opens). */
  readOnly?: boolean;
}


export function ActivityCard({ activity, onViewDetails, onActionComplete, renderExtra, readOnly = false }: ActivityCardProps) {
  const { t } = useTranslation('msp/user-activities');
  const { openActivityDrawer } = useActivityDrawer();
  // Color mapping based on activity type
  const typeColorMap: Record<ActivityType, string> = {
    [ActivityType.SCHEDULE]: 'border-success',
    [ActivityType.PROJECT_TASK]: '', // uses inline style
    [ActivityType.TICKET]: 'border-primary-500',
    [ActivityType.TIME_ENTRY]: 'border-orange-500',
    [ActivityType.WORKFLOW_TASK]: '', // uses inline style (pink var), matches the list accent
    [ActivityType.NOTIFICATION]: 'border-warning',
    [ActivityType.DOCUMENT]: 'border-teal-500',
  };

  // Secondary color needs inline style since Tailwind doesn't resolve the CSS variable
  const borderStyle = activity.type === ActivityType.PROJECT_TASK
    ? { borderLeftColor: 'rgb(var(--color-secondary-500))' }
    : activity.type === ActivityType.WORKFLOW_TASK
    ? { borderLeftColor: 'rgb(var(--color-accent-500))' }
    : undefined;

  // Priority indicator - only show when a real priority is set (has color from DB)
  const getPriorityDot = () => {
    if (!activity.priorityColor) return null;

    const dot = (
      <div
        className="w-2 h-2 rounded-full flex-shrink-0"
        style={{ backgroundColor: activity.priorityColor }}
      />
    );

    if (activity.priorityName) {
      return <Tooltip content={activity.priorityName}>{dot}</Tooltip>;
    }
    return dot;
  };

  const router = useRouter();

  // Synced calendar entries store the provider's HTML body verbatim; show its text only.
  const descriptionText = descriptionPreviewText(activity.description);

  return (
    <div
      className={`p-card border-l-4 ${typeColorMap[activity.type]} bg-[rgb(var(--color-card))] rounded-md card-elevated card-elevated-hover transition-shadow cursor-pointer`}
      style={borderStyle}
      onClick={() => openActivityDrawer(activity)}
      id={`activity-card-${activity.id}`}
    >
      <div className="flex items-center justify-between mb-head">
        <div className="flex items-center gap-toolbar truncate">
          <h3 className="font-medium text-gray-900 truncate">{activity.title}</h3>
          {activity.type === ActivityType.SCHEDULE && (activity as ScheduleActivity).isRecurring && (
            <span title={t('card.recurringEvent', { defaultValue: 'Recurring event' })}>
              <Repeat className="h-4 w-4 text-gray-500 flex-shrink-0" />
            </span>
          )}
        </div>
        <div className="flex items-center gap-toolbar">
          {getPriorityDot()}
          {!readOnly && (
            <div onClick={(e) => e.stopPropagation()}>
              <ActivityActionMenu 
                activity={activity}
                onActionComplete={onActionComplete}
                onViewDetails={onViewDetails}
              />
            </div>
          )}
        </div>
      </div>
      
      <div className="mb-block text-sm text-gray-500 line-clamp-2">
        {descriptionText || t('card.noDescription', { defaultValue: 'No description provided' })}
      </div>

      <div className="flex items-center justify-between text-xs">
        <div className="flex items-center gap-toolbar">
          <Badge variant="default">{activity.status}</Badge>
          {activity.dueDate && (
            <span className="text-gray-500">
              {t('card.due', { defaultValue: 'Due: {{date}}', date: formatDate(activity.dueDate) })}
            </span>
          )}
        </div>
        
        {activity.assignedToNames && activity.assignedToNames.length > 0 && (
          <div className="flex -space-x-toolbar">
            {activity.assignedToNames.map((name, i) => (
              <div
                key={i}
                className="w-6 h-6 rounded-full bg-gray-300 flex items-center justify-center text-xs font-medium"
                title={name}
              >
                {name.charAt(0)}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Render extra content if provided */}
      {renderExtra && renderExtra()}
    </div>
  );
}

// Specialized activity card components

export function ScheduleCard({ activity, onViewDetails, onActionComplete, readOnly }: { activity: Activity; onViewDetails: (activity: Activity) => void; onActionComplete?: () => void; readOnly?: boolean }) {
  const { openActivityDrawer } = useActivityDrawer();
  
  return (
    <ActivityCard
      activity={activity}
      onViewDetails={onViewDetails}
      onActionComplete={onActionComplete}
      readOnly={readOnly}
      renderExtra={() => (
        <div className="mt-head pt-line border-t border-gray-100">
          <div className="flex items-center gap-toolbar text-xs">
            <span className="text-gray-600">
              {activity.startDate && formatDate(activity.startDate)} - {activity.endDate && formatDate(activity.endDate)}
            </span>
          </div>
        </div>
      )}
    />
  );
}

export function ProjectTaskCard({ activity, onViewDetails, onActionComplete, readOnly }: { activity: Activity; onViewDetails: (activity: Activity) => void; onActionComplete?: () => void; readOnly?: boolean }) {
  const { t } = useTranslation('msp/user-activities');
  const { openActivityDrawer } = useActivityDrawer();
  const projectTask = activity as any; // Type assertion for project-specific fields

  return (
    <ActivityCard
      activity={activity}
      onViewDetails={onViewDetails}
      onActionComplete={onActionComplete}
      readOnly={readOnly}
      renderExtra={() => (
        <div className="mt-head pt-line border-t border-gray-100">
          <div className="flex items-center gap-toolbar text-xs">
            {projectTask.projectName && (
              <span className="text-gray-600">{projectTask.projectName}</span>
            )}
            {projectTask.estimatedHours && (
              <span className="text-gray-600">{t('card.estimatedHours', { defaultValue: 'Est: {{hours}}h', hours: projectTask.estimatedHours })}</span>
            )}
          </div>
        </div>
      )}
    />
  );
}

export function TicketCard({ activity, onViewDetails, onActionComplete, readOnly }: { activity: Activity; onViewDetails: (activity: Activity) => void; onActionComplete?: () => void; readOnly?: boolean }) {
  const { openActivityDrawer } = useActivityDrawer();
  const ticket = activity as any; // Type assertion for ticket-specific fields
  
  return (
    <ActivityCard
      activity={activity}
      onViewDetails={onViewDetails}
      onActionComplete={onActionComplete}
      readOnly={readOnly}
      renderExtra={() => (
        <div className="mt-head pt-line border-t border-gray-100">
          <div className="flex items-center gap-toolbar text-xs">
            <span className="font-identifier bg-gray-100 px-fact rounded">#{ticket.ticketNumber}</span>
            {ticket.clientName && (
              <span className="text-gray-600">{ticket.clientName}</span>
            )}
          </div>
        </div>
      )}
    />
  );
}

export function TimeEntryCard({ activity, onViewDetails, onActionComplete, readOnly }: { activity: Activity; onViewDetails: (activity: Activity) => void; onActionComplete?: () => void; readOnly?: boolean }) {
  const { t } = useTranslation('msp/user-activities');
  const { openActivityDrawer } = useActivityDrawer();
  const timeEntry = activity as any; // Type assertion for time entry-specific fields

  return (
    <ActivityCard
      activity={activity}
      onViewDetails={onViewDetails}
      onActionComplete={onActionComplete}
      readOnly={readOnly}
      renderExtra={() => (
        <div className="mt-head pt-line border-t border-gray-100">
          <div className="flex items-center gap-toolbar text-xs">
            <span className="text-gray-600">
              {t('card.duration', { defaultValue: 'Duration: {{hours}}h', hours: (timeEntry.billableDuration / 60).toFixed(1) })}
            </span>
            {timeEntry.approvalStatus && (
              <Badge variant={timeEntry.approvalStatus === 'approved' ? 'success' : 'default'}>
                {timeEntry.approvalStatus}
              </Badge>
            )}
          </div>
        </div>
      )}
    />
  );
}

export function WorkflowTaskCard({ activity, onViewDetails, onActionComplete, readOnly }: { activity: Activity; onViewDetails: (activity: Activity) => void; onActionComplete?: () => void; readOnly?: boolean }) {
  const { t } = useTranslation('msp/user-activities');
  const { openActivityDrawer } = useActivityDrawer();
  const workflowTask = activity as any; // Type assertion for workflow task-specific fields

  return (
    <ActivityCard
      activity={activity}
      onViewDetails={onViewDetails}
      onActionComplete={onActionComplete}
      readOnly={readOnly}
      renderExtra={() => (
        <div className="mt-head pt-line border-t border-gray-100">
          <div className="flex items-center gap-toolbar text-xs">
            {workflowTask.formId && (
              <span className="text-blue-600">{t('card.hasForm', { defaultValue: 'Has form' })}</span>
            )}
            {workflowTask.assignedRoles && workflowTask.assignedRoles.length > 0 && (
              <span className="text-gray-600">
                {t('card.roles', { defaultValue: 'Roles: {{roles}}', roles: workflowTask.assignedRoles.join(', ') })}
              </span>
            )}
          </div>
        </div>
      )}
    />
  );
}
