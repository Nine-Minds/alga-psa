'use client';

import RichTextViewer from '@alga-psa/ui/editor/RichTextViewer';

import React from 'react';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useOptionalActivityCrossFeature } from '@alga-psa/ui/context';
import type { SchedulingProjectTaskDetailsRecord } from '../../actions/projectTaskLookupActions';
import { ProjectTaskBasicDetails } from './ProjectTaskBasicDetails';

interface SchedulingProjectTaskDetailsProps {
  task: SchedulingProjectTaskDetailsRecord;
}

export function SchedulingProjectTaskDetails({
  task,
}: SchedulingProjectTaskDetailsProps): React.JSX.Element {
  const { t } = useTranslation('msp/schedule');
  const { formatDate } = useFormatters();

  function formatDateTime(value: Date | string | null | undefined): string {
    if (!value) return t('projectTaskDetails.notAvailable');
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : formatDate(date, {
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
  }

  const activityCrossFeature = useOptionalActivityCrossFeature();
  if (task.basic_details_only) {
    return (
      <div className="h-full bg-[rgb(var(--color-card))] p-card rounded-lg shadow-sm">
        <div className="flex flex-col gap-block">
          <h2 className="text-2xl font-semibold">{task.task_name || t('projectTaskDetails.title')}</h2>
          <ProjectTaskBasicDetails
            projectName={task.project_name}
            clientName={task.client_name}
            startDate={task.start_date}
            dueDate={task.due_date}
            statusName={task.status_name}
          />
        </div>
      </div>
    );
  }
  return (
    <div className="h-full bg-[rgb(var(--color-card))] p-card rounded-lg shadow-sm">
      <div className="flex flex-col gap-block">
        <h2 className="text-2xl font-semibold">{task.task_name || t('projectTaskDetails.title')}</h2>

        {activityCrossFeature?.renderActivityGroupControl
          ? activityCrossFeature.renderActivityGroupControl({
              id: 'scheduling-project-task-activity-group',
              activityType: 'projectTask',
              activityId: task.task_id,
              // Only the primary assignee is loaded here; the control re-checks eligibility on mount.
              assignmentKey: task.assigned_to ?? '',
            })
          : null}

        <div>
          <span className="text-sm font-bold">{t('projectTaskDetails.fields.description.label')}</span>
          <RichTextViewer className="text-sm mt-fact" content={task.task_description || t(task.task_description === undefined
            ? 'projectTaskDetails.notAvailable'
            : 'projectTaskDetails.noDescription')} />
        </div>

        <div>
          <span className="text-sm font-bold">{t('projectTaskDetails.fields.project.label')}</span>
          <span className="text-sm block mt-label">{task.project_name || t('projectTaskDetails.notAvailable')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('projectTaskDetails.fields.phase.label')}</span>
          <span className="text-sm block mt-label">{task.phase_name || t('projectTaskDetails.notAvailable')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('projectTaskDetails.fields.assignedTo.label')}</span>
          <span className="text-sm block mt-label">{task.assigned_to_name || t(task.assigned_to_name === undefined
            ? 'projectTaskDetails.notAvailable'
            : 'projectTaskDetails.unassigned')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('projectTaskDetails.fields.dueDate.label')}</span>
          <span className="text-sm block mt-label">{formatDateTime(task.due_date)}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('projectTaskDetails.fields.checklist.label')}</span>
          {task.checklist_items.length > 0 ? (
            <ul className="mt-head list-disc pl-indent text-sm text-[rgb(var(--color-text-700))]">
              {task.checklist_items.map((item) => (
                <li key={item.checklist_item_id}>
                  {item.completed === undefined ? '' : item.completed ? '[x] ' : '[ ] '}
                  {item.item_name || t('projectTaskDetails.untitledItem')}
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-sm block mt-fact">{t('projectTaskDetails.noChecklistItems')}</span>
          )}
        </div>
      </div>
    </div>
  );
}
