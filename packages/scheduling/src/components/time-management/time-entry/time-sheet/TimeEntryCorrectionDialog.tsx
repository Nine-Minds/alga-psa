'use client';

import type { IExtendedWorkItem, ITimeEntry, ITimePeriodView } from '@alga-psa/types';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { correctTimeEntry } from '../../../../actions/timeEntryCorrectionActions';
import type { TimeEntryCorrectionSurface } from '../../../../lib/timeEntryCorrection';
import { TimeEntrySaveRejectedError } from '../../../../lib/timeEntrySaveAdapter';
import TimeEntryDialog from './TimeEntryDialog';

export default function TimeEntryCorrectionDialog({
  surface, entryId, entry, timePeriod, workItem, onClose, onSaved, inDrawer,
}: {
  surface: TimeEntryCorrectionSurface;
  entryId: string;
  entry: ITimeEntry;
  timePeriod: ITimePeriodView;
  workItem: Omit<IExtendedWorkItem, 'tenant'>;
  onClose: () => void;
  onSaved?: (changes: Pick<ITimeEntry, 'start_time' | 'end_time' | 'work_date' | 'notes' | 'billable_duration'>) => void;
  inDrawer?: boolean;
}) {
  const anchoredWorkItem = { ...workItem, work_item_id: entry.work_item_id, type: entry.work_item_type };
  return (
    <TimeEntryDialog
      id="time-entry-correction-dialog"
      isOpen
      isEditable
      auditedCorrection
      inDrawer={inDrawer}
      workItem={anchoredWorkItem}
      timePeriod={timePeriod}
      timeSheetId={entry.time_sheet_id}
      workTimeZone={entry.work_timezone}
      date={new Date(entry.start_time)}
      existingEntries={[{ ...entry, workItem: { ...anchoredWorkItem, tenant: entry.tenant } }]}
      onClose={onClose}
      onSave={async (changes, reason) => {
        const { start_time, end_time, notes, billable_duration, service_id, tax_region, tax_rate_id, contract_line_id } = changes;
        const result = await correctTimeEntry(surface, entryId, {
          start_time, end_time, notes, billable_duration, service_id, tax_region, tax_rate_id, contract_line_id,
        }, reason ?? '');
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          throw new TimeEntrySaveRejectedError(getErrorMessage(result));
        }
        onSaved?.(result);
      }}
    />
  );
}
