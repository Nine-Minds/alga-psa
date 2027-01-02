'use client'

import React from 'react';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ProjectTaskBasicDetailsProps {
  projectName?: string | null;
  clientName?: string | null;
  startDate?: Date | string | null;
  dueDate?: Date | string | null;
  statusName?: string | null;
}

/** What someone booked on a task, who cannot open its project, sees beside the task name. */
export function ProjectTaskBasicDetails({
  projectName,
  clientName,
  startDate,
  dueDate,
  statusName,
}: ProjectTaskBasicDetailsProps): React.JSX.Element {
  const { t } = useTranslation('msp/schedule');
  const { t: tDispatch } = useTranslation('msp/dispatch');
  const { formatDate } = useFormatters();
  const notAvailable = t('projectTaskDetails.notAvailable');
  const day = (value: Date | string | null | undefined) => {
    if (!value) return notAvailable;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : formatDate(date, { year: 'numeric', month: 'numeric', day: 'numeric' });
  };

  const fields = [
    ['project', t('projectTaskDetails.fields.project.label'), projectName || notAvailable],
    ['client', tDispatch('details.fields.client', { defaultValue: 'Client' }), clientName || notAvailable],
    ['start-date', t('projectTaskDetails.fields.startDate.label'), day(startDate)],
    ['due-date', t('projectTaskDetails.fields.dueDate.label'), day(dueDate)],
    ['status', tDispatch('details.fields.status', { defaultValue: 'Status' }), statusName || notAvailable],
  ] as const;

  return (
    <dl id="project-task-basic-details" className="flex flex-col gap-block">
      {fields.map(([key, label, value]) => (
        <div key={key}>
          <dt className="text-sm font-bold">{label}</dt>
          <dd className="text-sm mt-label">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
