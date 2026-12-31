'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { Switch } from '@alga-psa/ui/components/Switch';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IOpportunityStep, IUser } from '@alga-psa/types';
import type { OpportunityLinkableWorkItem, OpportunityStepAssignee } from '../../actions/opportunityStepActions';

export interface StepEditorValue {
  title: string;
  due_at: string | null;
  has_time: boolean;
  duration_minutes: number;
  assigned_to: string | null;
  ticket_id: string | null;
  project_task_id: string | null;
}

const DURATIONS = [15, 30, 45, 60, 90, 120];

/**
 * One dialog for everything a step can carry: what it is, when it happens (and
 * whether it takes a slot in the assignee's calendar), who owns it, and which
 * ticket or project task it points at.
 */
export function StepEditorDialog({
  isOpen,
  onClose,
  step,
  assignees,
  tickets,
  projectTasks,
  focus = 'title',
  onSubmit,
}: {
  isOpen: boolean;
  onClose: () => void;
  /** Absent when adding a new step. */
  step?: IOpportunityStep | null;
  assignees: OpportunityStepAssignee[];
  tickets: OpportunityLinkableWorkItem[];
  projectTasks: OpportunityLinkableWorkItem[];
  /** Which part of the step the user came to change. */
  focus?: 'title' | 'schedule' | 'ticket' | 'task';
  onSubmit: (value: StepEditorValue) => Promise<void> | void;
}) {
  const { t } = useTranslation('msp/opportunities');
  const [title, setTitle] = useState('');
  const [due, setDue] = useState<Date | undefined>(undefined);
  const [hasTime, setHasTime] = useState(false);
  const [duration, setDuration] = useState(30);
  const [assignedTo, setAssignedTo] = useState('');
  const [ticketId, setTicketId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setTitle(step?.title ?? '');
    setDue(step?.due_at ? new Date(step.due_at) : undefined);
    // Arriving via "Schedule" means the user wants a time, not the current answer.
    setHasTime(focus === 'schedule' ? true : (step?.has_time ?? false));
    setDuration(step?.duration_minutes ?? 30);
    setAssignedTo(step?.assigned_to ?? '');
    setTicketId(step?.ticket_id ?? '');
    setTaskId(step?.project_task_id ?? '');
  }, [isOpen, step, focus]);

  const valid = title.trim().length > 0;

  const submit = async () => {
    if (saving) return;
    if (!valid) return;
    setSaving(true);
    try {
      await onSubmit({
        title: title.trim(),
        due_at: due ? due.toISOString() : null,
        has_time: hasTime && Boolean(due),
        duration_minutes: duration,
        assigned_to: assignedTo || null,
        ticket_id: ticketId || null,
        project_task_id: taskId || null,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const footer = (
    <FormActions
      id="opportunity-step-editor"
      mode={step ? 'edit' : 'create'}
      isSaving={saving}
      onCancel={onClose}
      form="opportunity-step-form"
      size="sm"
    />
  );

  return (
    <Dialog
      id="opportunity-step-editor-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={step
        ? t('opportunities.steps.editTitle', 'Edit step')
        : t('opportunities.steps.addTitle', 'Add a step')}
      footer={footer}
    >
      <Form id="opportunity-step-form" onSubmit={submit}>
        <FormField label={t('opportunities.steps.title', 'Step')} required error={String((title) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
          <Input
          id="opportunity-step-title"
          placeholder={t('opportunities.steps.titlePlaceholder', 'e.g. Walk the assessment findings with Dana')}
          value={title}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setTitle(e.target.value)}
          autoFocus={focus === 'title'}
        />
        </FormField>
        <FormField layout="inline" label={t('opportunities.steps.hasTime', 'Give it a time (shows on the calendar)')}>
          <Switch
            id="opportunity-step-has-time"
            checked={hasTime}
            onCheckedChange={(checked: boolean) => setHasTime(checked)}
          />
        </FormField>
        {hasTime ? (
          <FormRow>
            <FormField label={t('opportunities.steps.when', 'When')}>
              <DateTimePicker
                id="opportunity-step-due-at"
                value={due}
                onChange={(date?: Date) => setDue(date)}
                clearable
              />
            </FormField>
            <FormField label={t('opportunities.steps.duration', 'Length')}>
              <CustomSelect
              id="opportunity-step-duration"
              options={DURATIONS.map((minutes) => ({
                value: String(minutes),
                label: t('opportunities.steps.minutes', '{{count}} min', { count: minutes }),
              }))}
              value={String(duration)}
              onValueChange={(value: string) => setDuration(Number(value))}
            />
            </FormField>
          </FormRow>
        ) : (
          <FormField label={t('opportunities.steps.due', 'Due')}>
            <DatePicker
              id="opportunity-step-due"
              value={due}
              onChange={(date?: Date) => setDue(date)}
              clearable
            />
          </FormField>
        )}
        <FormField label={t('opportunities.steps.assignee', 'Assigned to')}>
          <UserPicker
            data-automation-id="opportunity-step-assignee"
            value={assignedTo}
            onValueChange={setAssignedTo}
            users={assignees as unknown as IUser[]}
            getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
            labelStyle="none"
            buttonWidth="full"
            placeholder={t('opportunities.steps.unassigned', 'The deal owner')}
            unassignedLabel={t('opportunities.steps.unassigned', 'The deal owner')}
          />
        </FormField>
        <FormField label={t('opportunities.steps.ticket', 'Linked ticket')}>
          <CustomSelect
          id="opportunity-step-ticket"
          options={[
            { value: '', label: t('opportunities.steps.noLink', 'Not linked') },
            ...tickets.map((ticket) => ({ value: ticket.id, label: ticket.label })),
          ]}
          value={ticketId}
          onValueChange={setTicketId}
        />
        </FormField>
        <FormField label={t('opportunities.steps.projectTask', 'Linked project task')}>
          <CustomSelect
          id="opportunity-step-task"
          options={[
            { value: '', label: t('opportunities.steps.noLink', 'Not linked') },
            ...projectTasks.map((task) => ({ value: task.id, label: task.label })),
          ]}
          value={taskId}
          onValueChange={setTaskId}
        />
        </FormField>
      </Form>
    </Dialog>
  );
}
