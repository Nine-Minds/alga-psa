import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import type { ITimeEntry, IUser } from '@alga-psa/types';
import { validateData } from '@alga-psa/validation';
import {
  saveOperationalTimeEntryParamsSchema,
  saveTimeEntryParamsSchema,
  type SaveTimeEntryParams,
} from '../actions/timeEntrySchemas';
import { resolveTimeEntryMode, serviceRequiredForTimeEntry } from './timeEntryMode';

export interface PreparedTimeEntrySave {
  mode: Awaited<ReturnType<typeof resolveTimeEntryMode>>;
  requestCache: RequestLocalAuthorizationCache;
  validatedTimeEntry: SaveTimeEntryParams;
  /** The `approval_status` the caller sent, if any (validation strips it); checked against the stored row at write time. */
  submittedApprovalStatus?: unknown;
}

/**
 * The preamble every time-entry save runs: permission for the create/update, the billing mode
 * from the authenticated principal, payload validation and the service requirement. Shared by
 * saveTimeEntry, logStopwatchSession and the comment composer's log, so every entry is checked
 * exactly like a manual one.
 */
export async function prepareTimeEntryForSave(
  db: Knex | Knex.Transaction,
  tenant: string,
  user: IUser,
  timeEntry: Omit<ITimeEntry, 'tenant' | 'approval_status'> & { approval_status?: unknown; stopwatch_session_id?: string | null },
  requestCache: RequestLocalAuthorizationCache = new RequestLocalAuthorizationCache(),
): Promise<PreparedTimeEntrySave> {
  // Check permission based on whether this is a create or update operation
  if (timeEntry.entry_id) {
    // Update operation
    if (!await hasPermission(user, 'time_entry', 'update', db)) {
      throw new Error('Permission denied: Cannot update time entries');
    }
  } else {
    // Create operation
    if (!await hasPermission(user, 'time_entry', 'create', db)) {
      throw new Error('Permission denied: Cannot create time entries');
    }
  }

  // The billing mode is decided here from the authenticated principal, never from the payload: a seat
  // technician always writes operational, everyone else always commercial. A commercial field arriving
  // on a seat save is rejected by the write core (OPERATIONAL_TIME_COMMERCIAL_FIELDS), not dropped.
  const mode = await resolveTimeEntryMode(db, tenant, user.user_id, requestCache);
  const serviceRequired = serviceRequiredForTimeEntry({ participates: mode === 'operational', mode });

  // Validate input
  const validatedTimeEntry = validateData<SaveTimeEntryParams>(
    mode === 'operational' ? saveOperationalTimeEntryParamsSchema : saveTimeEntryParamsSchema,
    timeEntry,
  );

  if (serviceRequired && !validatedTimeEntry.service_id?.trim()) {
    throw new Error('Service is required for time entries');
  }

  return {
    mode,
    requestCache,
    validatedTimeEntry,
    ...(Object.prototype.hasOwnProperty.call(timeEntry, 'approval_status')
      ? { submittedApprovalStatus: (timeEntry as { approval_status?: unknown }).approval_status }
      : {}),
  };
}
