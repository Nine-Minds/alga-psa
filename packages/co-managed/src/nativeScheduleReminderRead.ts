import type { Knex } from 'knex';
import { isAppointmentFieldHidden, retainNativeAppointmentRequest } from './nativeAppointmentRequest';
import { isScheduleFieldHidden, retainNativeScheduleEntryRead, scheduleView, type ScheduleEntrySourceRef } from './nativeScheduleRead';
import { retainCoManagedWorkspace } from './nativeWorkspace';
import { isCoManagedSharedWorkError, lockCoManagedRecipientIdentity } from './sharedWorkIdentity';

/** Apply the workspace's read policy to a background recipient without a session. */
export async function canReadCoManagedScheduleReminder(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  entry: ScheduleEntrySourceRef,
) {
  try {
    if (!await retainCoManagedWorkspace(trx, tenant)) return { handled: false as const };
    const actor = { tenant, userId };
    const subject = await lockCoManagedRecipientIdentity(trx, actor);
    // The scan can try again if a writer locks assignments before the schedule row.
    const { row, assignments, source, redactedFields } = await retainNativeScheduleEntryRead(trx, actor, subject, entry, {
      canReadOthers: false, skipLockedAssignments: true,
    });
    const view = scheduleView(row, assignments, actor, redactedFields, source);
    const contentVisible = view.title === row.title && view.work_item_type === row.work_item_type
      && view.work_item_id === row.work_item_id
      && !(row.is_recurring && isScheduleFieldHidden(redactedFields, ['recurrence_pattern', 'is_recurring', 'original_entry_id']));
    if (!contentVisible) return { handled: true as const, allowed: false };

    if (row.work_item_type === 'appointment_request') {
      const { request, fields } = await retainNativeAppointmentRequest(trx, actor, subject, row.work_item_id);
      return {
        handled: true as const,
        allowed: request.status === 'approved' && !isAppointmentFieldHidden(fields, ['service_id', 'service_name', 'ticket_id']),
      };
    }
    return { handled: true as const, allowed: true };
  } catch (error) {
    if (isCoManagedSharedWorkError(error)) return { handled: true as const, allowed: false };
    throw error;
  }
}
