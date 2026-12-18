'use client';

import React from 'react';
import { toast } from 'react-hot-toast';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation, translate } from '@alga-psa/ui/lib/i18n/client';
import {
  bootstrapWorkItemTimeEntry,
  type TimeEntryBootstrapCommercialData,
} from '../actions/timeEntryActions';
import {
  isEditableSheetStatus,
  dateOnlyToLocalDate,
  periodLastInclusiveDay,
  resolveEntryDefaults,
  resolveSingleDayPlanDefaults,
  zonedWorkDayCalendar,
  type ResolvedEntryDefaults,
} from './timeEntryPeriodSelection';
import { toEntryPlan, type StopwatchEntryPlanItem } from './stopwatch/stopwatchMath';
import { createTimeEntrySaveHandler } from './timeEntrySaveAdapter';
import type {
  IExtendedWorkItem,
  ITimeEntryWithWorkItem,
  ITimeSheetView,
  TimeEntryWorkItemContext,
} from '@alga-psa/types';
import TimeEntryDialog from '../components/time-management/time-entry/time-sheet/TimeEntryDialog';
import NewWorkItemTimeEntry from '../components/time-management/time-entry/time-sheet/NewWorkItemTimeEntry';
import type { OpenDrawerFn } from '@alga-psa/ui/context';

interface LaunchTimeEntryParams {
  openDrawer: OpenDrawerFn;
  closeDrawer: () => void;
  context: TimeEntryWorkItemContext;
  onComplete?: () => void;
  existingEntryId?: string;
}

// Precondition failures happen before any dialog opens, so this toast is the only
// feedback the user gets. Keep it on screen long enough to read, and reuse one id
// so repeated clicks refresh the message instead of looking like a dead button.
const launchBlockedToast = (message: string) => {
  toast.error(message, { id: 'time-entry-launch-blocked', duration: 10000 });
};

// Launcher failures fire outside a React tree, so they translate through the
// module-level helper; the English default keeps them readable before the
// namespace loads.
const launchMessage = (key: string, fallback: string): string =>
  translate('msp/time-entry', `launch.${key}`, { defaultValue: fallback });

const buildWorkItem = (context: TimeEntryWorkItemContext): Omit<IExtendedWorkItem, 'tenant'> => {
  return {
    work_item_id: context.workItemId,
    type: context.workItemType,
    name: context.workItemName,
    description: context.timeDescription || '',
    ticket_number: context.ticketNumber,
    master_ticket_id: context.masterTicketId,
    master_ticket_number: context.masterTicketNumber,
    interaction_type: context.interactionType,
    client_name: context.clientName ?? undefined,
    startTime: context.startTime,
    endTime: context.endTime,
    project_name: context.projectName,
    phase_name: context.phaseName,
    task_name: context.taskName,
    service_id: context.serviceId,
    service_name: context.serviceName,
    service_source: context.serviceSource,
  };
};

const saveAndComplete = createTimeEntrySaveHandler;

interface AnchoredTimeEntryDialogProps {
  existingEntry: ITimeEntryWithWorkItem;
  savedSheet: ITimeSheetView;
  workItem: Omit<IExtendedWorkItem, 'tenant'>;
  onClose: () => void;
  onComplete?: () => void;
  workTimeZone?: string;
  initialBootstrap?: TimeEntryBootstrapCommercialData | null;
}

/**
 * An existing entry is edited against its own saved sheet: the sheet's actual
 * period bounds the date field and its status decides editability. A small
 * component so the period context label uses the application formatter.
 */
function AnchoredTimeEntryDialog({
  existingEntry,
  savedSheet,
  workItem,
  onClose,
  onComplete,
  workTimeZone,
  initialBootstrap,
}: AnchoredTimeEntryDialogProps): React.JSX.Element {
  const { t } = useTranslation('msp/time-entry');
  const { formatDate } = useFormatters();
  const timePeriod = savedSheet.time_period!;
  const periodContextLabel = t('launch.periodRange', {
    start: formatDate(dateOnlyToLocalDate(timePeriod.start_date), {
      dateStyle: 'medium',
    }),
    end: formatDate(dateOnlyToLocalDate(periodLastInclusiveDay(timePeriod.end_date)), {
      dateStyle: 'medium',
    }),
  });

  return (
    <TimeEntryDialog
      isOpen={true}
      onClose={onClose}
      onSave={saveAndComplete(onComplete)}
      workItem={workItem}
      date={new Date(existingEntry.start_time)}
      existingEntries={[existingEntry]}
      timePeriod={timePeriod}
      isEditable={isEditableSheetStatus(savedSheet.approval_status)}
      timeSheetId={savedSheet.id}
      inDrawer={true}
      periodContextLabel={periodContextLabel}
      workTimeZone={workTimeZone}
      initialBootstrap={initialBootstrap}
    />
  );
}

export async function launchTimeEntryForWorkItem({ openDrawer, closeDrawer, context, onComplete, existingEntryId }: LaunchTimeEntryParams): Promise<void> {
  try {
    const effectiveDate = context.startTime instanceof Date
      ? context.startTime.toISOString()
      : typeof context.startTime === 'string'
        ? context.startTime
        : undefined;

    const bootstrap = await bootstrapWorkItemTimeEntry({
      workItemId: context.workItemId,
      workItemType: context.workItemType,
      workItemServiceId: context.serviceId ?? null,
      existingEntryId,
      effectiveDate,
    });

    if (isActionMessageError(bootstrap) || isActionPermissionError(bootstrap)) {
      launchBlockedToast(getErrorMessage(bootstrap));
      return;
    }

    if (!bootstrap?.userId) {
      launchBlockedToast(launchMessage('noUser', 'Unable to load current user for time entry.'));
      return;
    }

    if (bootstrap.kind === 'existing') {
      const { existingEntry, savedSheet, commercial } = bootstrap;
      if (!existingEntry) {
        launchBlockedToast(launchMessage('entryNotFound', 'Time entry not found.'));
        return;
      }
      if (!existingEntry.time_sheet_id) {
        launchBlockedToast(
          launchMessage(
            'entryMissingSheet',
            'This time entry is not attached to a time sheet, so it can’t be edited here.',
          ),
        );
        return;
      }
      if (!savedSheet?.time_period) {
        launchBlockedToast(
          launchMessage(
            'entryMissingPeriod',
            'The time sheet for this entry is missing its period and can’t be opened.',
          ),
        );
        return;
      }

      openDrawer(
        <AnchoredTimeEntryDialog
          existingEntry={existingEntry}
          savedSheet={savedSheet}
          workItem={buildWorkItem(context)}
          onClose={closeDrawer}
          onComplete={onComplete}
          workTimeZone={existingEntry.work_timezone ?? undefined}
          initialBootstrap={commercial}
        />,
        undefined,
        undefined,
        '900px',
      );
      return;
    }

    const { periods, userTimeZone, userId, commercial } = bootstrap;

    if (!periods.length) {
      launchBlockedToast(
        launchMessage(
          'noPeriods',
          'No time periods are set up yet, so time can’t be entered. Ask an administrator to create time periods under Settings → Time Entry.',
        ),
      );
      return;
    }

    const timeZone = typeof userTimeZone === 'string' ? userTimeZone : 'UTC';
    // A stopwatch session becomes one entry per work day in the user's zone (the zone the server
    // stamps work_date with). One day is the ordinary single-entry drawer; several days keep their
    // real dates, so a locked or uncovered day is reported on its entry instead of being moved.
    const plan: StopwatchEntryPlanItem[] | null =
      context.stopwatchSessionId && context.stopwatchSegments?.length
        ? toEntryPlan(context.stopwatchSegments, Date.now(), zonedWorkDayCalendar(timeZone))
        : null;
    const multiDayPlan = plan && plan.length > 1 ? plan : null;

    const defaults: ResolvedEntryDefaults | null = multiDayPlan
      ? {
          defaultStartTime: multiDayPlan[0].start,
          defaultEndTime: multiDayPlan[0].end,
          date: multiDayPlan[0].start,
          source: 'context',
          moved: { kind: 'none' },
        }
      : plan?.length === 1
        ? resolveSingleDayPlanDefaults({ context, planItem: plan[0], periods, timeZone })
        : resolveEntryDefaults({ context, periods, timeZone });
    if (!defaults) {
      launchBlockedToast(
        launchMessage(
          'noEditablePeriods',
          'Every time sheet is submitted or approved, so there is no day to add time to. Ask an approver to reopen a sheet, or an administrator to add a time period.',
        ),
      );
      return;
    }

    openDrawer(
      <NewWorkItemTimeEntry
        closeDrawer={closeDrawer}
        onComplete={onComplete}
        workItem={buildWorkItem(context)}
        userId={userId}
        userTimeZone={timeZone}
        periods={periods}
        defaults={defaults}
        contextNotice={context.notice}
        stopwatchSessionId={context.stopwatchSessionId}
        entryPlan={multiDayPlan?.map(({ start, end }) => ({ start, end }))}
        initialBootstrap={commercial}
      />,
      undefined,
      undefined,
      '900px',
    );
  } catch (error) {
    console.error('Failed to launch time entry dialog:', error);
    toast.error(
      launchMessage('prepareFailed', 'An error occurred while preparing the time entry. Please try again.'),
    );
  }
}
