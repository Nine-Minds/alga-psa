import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { assertWorkItemParentAllowed } from '@alga-psa/authorization/recordCreateAuthorization';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';
import {
  assertTimeEntryWorkItemAccess,
  authorizeTimeEntryMutation,
  canStaffProjectTaskOnTimeEntry,
  canStaffTicketOnTimeEntry,
  type TimeEntryWorkItemAccessResult,
} from './timeEntryAuthorization';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { formatISO } from 'date-fns';
import {
  computeWorkDateFields,
  recalculateProjectTaskActualHoursForEntryChange,
  recordTicketAssigneeChange,
  resolveUserTimeZone,
  tenantDb,
  truncateToMinute,
} from '@alga-psa/db';
import { toPlainDate } from '@alga-psa/core';
import {
  type ContractLineSource,
  type ITimeEntry,
  type IUser,
} from '@alga-psa/types';
// Bucket usage MUST go through the shared canonical service. See the note in
// actions/timeEntryCrudActions.ts history: a local fork once queried the dropped
// `client_contract_lines` table and caused a prod outage on time-entry save.
import { applySystemTaskPatch } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { assertHumanWorkAssignee, assertHumanWorkOwner, timeEntryWorkItem } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import { recordTicketUpdateActivity, TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE } from '@alga-psa/shared/lib/ticketActivity';
import { adjustTimeSpanDraw } from '@alga-psa/shared/billingClients/drawAdjustments';
import { isBucketUsageError } from '@alga-psa/shared/billingClients/bucketUsageErrors';
// Hour-block burn MUST go through the shared canonical service too.
import {
  reverseTimeEntryAllocations,
} from '@alga-psa/shared/billingClients/hourBlockService';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { delegateToTimeSource } from './timeSource';
import { resolveTimeEntryContract } from './timeEntryContract';
import { reconcileTimeEntryBillingAllocations } from './timeEntryBillingAllocations';
import { getClientIdForWorkItem } from '../actions/timeEntryHelpers';
import { assertTimeEntryCreateInScope } from './timeEntryCreateScope';
import { assertCanActOnBehalf } from '../actions/timeEntryDelegationAuth';
import { markTimeEntryChangeRequestsHandled } from '../actions/timeEntryChangeRequestActions';
import type { SaveTimeEntryParams } from '../actions/timeEntrySchemas';
import { operationalTimeEntryFields, type CoManagedTimeEntryMode } from './timeEntryMode';
import { assertAdmissibleSubmittedApprovalStatus } from './timeEntryApprovalStatusInput';

export { assertTimeEntryCreateInScope };

const EDITABLE_STATUSES = new Set(['DRAFT', 'CHANGES_REQUESTED']);

/**
 * Shared time-entry write core (plan D6).
 *
 * `persistTimeEntry` is the body of `saveTimeEntry` from validation onward:
 * subject/ownership resolution, invoiced guard, sheet owner + period check,
 * contract line resolution, sheet row locking, insert/update, change-request
 * handling, project-hours recalculation, ticket/task resource adding, bucket
 * draw adjustment and the best-effort hour-block burn.
 *
 * Callers (saveTimeEntry, stopwatch log, API stopwatch log endpoint) MUST:
 *  1. Check the role permission BEFORE calling, with the connection they own:
 *     hasPermission(actor, 'time_entry', entry.entry_id ? 'update' : 'create').
 *     That check is deliberately NOT here because API callers authenticate
 *     differently from `withAuth` actions.
 *  2. Validate the input with saveTimeEntryParamsSchema (and require service_id).
 *  3. Run the call inside a transaction they own, and commit it themselves, so
 *     that session/other writes can share the transaction.
 *  4. Call `publishPersistedTimeEntryEvents(result)` only AFTER that
 *     transaction has committed.
 *
 * The core itself enforces assertCanActOnBehalf for the entry's subject user
 * (the existing entry's owner on update, otherwise entry.user_id or the actor),
 * because that depends on the resolved subject.
 *
 * Expected user-facing failures are thrown as plain Errors whose messages are
 * mapped by timeSheetActionErrorFrom (actions/timeSheetActionErrors.ts).
 */

export type TimeEntrySearchEventType = 'TIME_ENTRY_CREATED' | 'TIME_ENTRY_UPDATED';

export type TimeEntryWriteAuthorizationContext =
  | { kind: 'user'; user: IUser & SubjectUserInput }
  | { kind: 'system'; actor: IUser; reason: string };

export interface PersistTimeEntryInput {
  tenant: string;
  /** The acting user (who is doing the write; may differ from the entry's subject). May carry `apiKeyId`. */
  actor: IUser & SubjectUserInput;
  /** Explicit authorization context; defaults to `{ kind: 'user', user: actor }`. */
  authorizationContext?: TimeEntryWriteAuthorizationContext;
  /** Optional EE attribution supplied by an authenticated API boundary. */
  viaPrincipalUserId?: string | null;
  /** Already validated with saveTimeEntryParamsSchema. */
  entry: SaveTimeEntryParams;
  /**
   * The `approval_status` the caller sent with the save, if any (validation strips it from `entry`). Accepted only
   * when it changes nothing (see timeEntryApprovalStatusInput) and never written.
   */
  submittedApprovalStatus?: unknown;
  /**
   * Contract-line linkage the caller already decided (the REST time-entry API
   * validates an explicit line, preserves a still-eligible one on update and
   * rejects ambiguity with a 400 before writing). When present the core stores
   * it verbatim — `id: null` clears the linkage — and does NOT run the
   * resolver. Omitted (UI save, stopwatch log) keeps the original behaviour:
   * a supplied `contract_line_id` is 'explicit', otherwise the resolver picks
   * or records why it could not.
   */
  contractLine?: { id: string | null; source: ContractLineSource | null };
  /**
   * Which of the entry's dates must fall inside the sheet's time period.
   *
   *  - 'span' (default — UI save, stopwatch log): both the start and the end
   *    work date. The user picked the sheet themselves, so an entry reaching
   *    past the period is a mis-picked sheet they can correct.
   *  - 'work_date' (REST time-entry API): the work date only. There the server
   *    picks the sheet FROM work_date, which is start-based by design, so an
   *    entry running past local midnight into the next period has no sheet the
   *    caller could have picked instead and 'span' would make it a permanent
   *    400 rather than a correctable one.
   */
  sheetPeriodCheck?: 'span' | 'work_date';
  /**
   * Billing mode the SERVER resolved for the acting principal (`resolveTimeEntryMode`); never taken from
   * the client payload. Omitted means `commercial`: every existing caller keeps today's path. `operational`
   * writes the row from `operationalTimeEntryFields()` (no service, contract line or tax, zero billable
   * minutes), and runs neither contract resolution nor billing allocation.
   */
  mode?: CoManagedTimeEntryMode;
  /** Request cache the caller used to resolve `mode`; shared so the tenant authorization probe runs once. */
  requestCache?: AuthorizationRequestCache;
}

export interface WorkItemBillingContext {
  clientId: string | null;
  /** The work item's billing profile; narrows contract-line selection (F134). */
  billingProfileId: string | null;
}

/**
 * The client (and billing profile) a work item bills to. Shared by the write
 * core's resolution and the REST time-entry API's pre-write validation so both
 * derive the resolver inputs identically.
 */
export async function getWorkItemBillingContext(
  tenantScopedDb: any,
  workItemType: string | null | undefined,
  workItemId: string | null | undefined,
  preloadedTicketRow?: { client_id?: string | null; billing_profile_id?: string | null },
): Promise<WorkItemBillingContext> {
  // Time-source seam: a registered non-native source may own this work item; native falls through (0 statements).
  const delegated = await delegateToTimeSource(
    { tenant: tenantScopedDb?.tenant, workItemType, workItemId },
    (source, ctx) => source.work.billingContext(ctx, tenantScopedDb, workItemType, workItemId),
  );
  if (delegated.handled) return delegated.value;
  let clientId: string | null = null;
  // The work item's billing profile narrows contract-line selection when
  // more than one line is eligible — the case parallel per-profile
  // contracts create (F134). Selected alongside the client so the
  // narrowing costs no extra round trip.
  let billingProfileId: string | null = null;

  if (workItemType === 'project_task') {
    const projectTaskClientQuery = tenantScopedDb.table('project_tasks');
    tenantScopedDb.tenantJoin(
      projectTaskClientQuery,
      'project_phases',
      'project_tasks.phase_id',
      'project_phases.phase_id',
    );
    tenantScopedDb.tenantJoin(
      projectTaskClientQuery,
      'projects',
      'project_phases.project_id',
      'projects.project_id',
    );
    const projectRow = await projectTaskClientQuery
      .where({ 'project_tasks.task_id': workItemId })
      .first('projects.client_id', 'projects.billing_profile_id');
    clientId = projectRow?.client_id ?? null;
    billingProfileId = projectRow?.billing_profile_id ?? null;
  } else if (workItemType === 'ticket') {
    const ticketRow = preloadedTicketRow ?? await tenantScopedDb.table('tickets')
      .where({ ticket_id: workItemId })
      .first('client_id', 'billing_profile_id');
    clientId = ticketRow?.client_id ?? null;
    billingProfileId = ticketRow?.billing_profile_id ?? null;
  } else if (workItemType === 'interaction') {
    clientId = (await tenantScopedDb.table('interactions')
      .where({ interaction_id: workItemId })
      .first('client_id'))?.client_id ?? null;
  }

  return { clientId, billingProfileId };
}

export interface PersistedTimeEntry {
  /** The saved row. */
  entry: ITimeEntry;
  isUpdate: boolean;
  /** Billable minutes actually stored (after the explicit-zero / actual-duration rule). */
  finalBillableDuration: number;
  /**
   * Set when the save drew minutes from a contract-issued Prepaid Block. The
   * caller publishes PREPAID_BLOCK_USAGE_CHANGED after commit via
   * publishPersistedTimeEntryEvents.
   */
  prepaidBlockUsage?: { clientId: string; contractLineId: string };
  /** Post-commit event for the caller to publish via publishPersistedTimeEntryEvents. */
  searchEvent: {
    eventType: TimeEntrySearchEventType;
    payload: {
      tenantId: string;
      timeEntryId: string;
      userId?: string;
      workItemId?: string | null;
      workItemType?: string | null;
      changes?: Record<string, unknown>;
    };
  };
}

/**
 * The PREPAID_BLOCK_USAGE_CHANGED payload. `occurredAt` is required by
 * BaseDomainEventPayloadSchema; without it EventBus.publish throws and the
 * best-effort catch below swallows it, so the follow-on block invoice is never drafted.
 */
export function buildPrepaidBlockUsageChangedPayload(
  tenantId: string,
  usage: { clientId: string; contractLineId: string },
) {
  const now = new Date().toISOString();
  return {
    tenantId,
    clientId: usage.clientId,
    contractLineId: usage.contractLineId,
    occurredAt: now,
    timestamp: now,
  };
}

/**
 * Publish the events a persisted entry owes AFTER its transaction committed.
 * Best-effort, exactly like saveTimeEntry always was: a publish failure is
 * logged and never fails the save.
 */
export async function publishPersistedTimeEntryEvents(persisted: PersistedTimeEntry): Promise<void> {
  const { eventType, payload } = persisted.searchEvent;
  try {
    await publishEvent({
      eventType,
      payload: {
        ...payload,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (eventError) {
    console.error(`[TimeEntryActions] Failed to publish ${eventType} event`, eventError);
  }

  const usage = persisted.prepaidBlockUsage;
  if (usage) {
    try {
      await publishEvent({
        eventType: 'PREPAID_BLOCK_USAGE_CHANGED',
        payload: buildPrepaidBlockUsageChangedPayload(persisted.searchEvent.payload.tenantId, usage),
      });
    } catch (eventError) {
      console.error('[TimeEntryActions] Failed to publish PREPAID_BLOCK_USAGE_CHANGED event', eventError);
    }
  }
}

export async function persistTimeEntry(
  trx: Knex.Transaction,
  input: PersistTimeEntryInput,
): Promise<PersistedTimeEntry> {
  // Status is checked against the locked stored row below; it is never written from save input.
  const submittedApprovalStatus = input.submittedApprovalStatus ?? (input.entry as { approval_status?: unknown }).approval_status;
  const { tenant, actor } = input;
  if (!actor?.user_id) {
    throw new Error('Permission denied: Explicit actor authorization context is required to persist a time entry');
  }
  const authContext: TimeEntryWriteAuthorizationContext = input.authorizationContext ?? { kind: 'user', user: actor };
  const requestCache = input.requestCache ?? new RequestLocalAuthorizationCache();
  // Time-source seam: a registered non-native source may own this write; native falls through (0 statements).
  const delegated = await delegateToTimeSource(
    {
      tenant,
      userId: actor.user_id,
      workItemType: input.entry.work_item_type,
      workItemId: input.entry.work_item_id,
    },
    (source, ctx) => source.entries.persist(trx, ctx, input),
  );
  if (delegated.handled) return delegated.value;
  const tenantScopedDb = tenantDb(trx, tenant) as any;
  const isOperational = input.mode === 'operational';

  const validatedTimeEntry = input.entry;
  const actorUserId = actor.user_id;
  let timeEntryUserId = validatedTimeEntry.user_id || actorUserId;
  let originalEntryParentId: string | null | undefined;
  let existingRow: {
    user_id: string;
    time_sheet_id?: string | null;
    work_item_type?: string | null;
    work_item_id?: string | null;
    billing_mode?: string | null;
  } | null = null;

  if (validatedTimeEntry.entry_id) {
    const existing = await tenantScopedDb.table('time_entries')
      .where({ entry_id: validatedTimeEntry.entry_id })
      .select('user_id', 'time_sheet_id', 'work_item_type', 'work_item_id', 'approval_status', ...(isOperational ? ['billing_mode'] : []))
      .first();

    if (!existing) {
      throw new Error(`Original time entry with ID ${validatedTimeEntry.entry_id} not found for update.`);
    }
    // Refuse a forged status before any other work; re-checked below against the locked row.
    assertAdmissibleSubmittedApprovalStatus(submittedApprovalStatus, existing.approval_status);

    originalEntryParentId = existing.time_sheet_id;

    // An operational write never converts a commercial row: its bucket draws and allocations would be orphaned.
    if (isOperational && existing.billing_mode !== 'operational') {
      throw new Error('A commercial time entry cannot be saved as operational.');
    }

    existingRow = existing;
    timeEntryUserId = existing.user_id;
  }

  if (!validatedTimeEntry.entry_id) assertAdmissibleSubmittedApprovalStatus(submittedApprovalStatus, null);
  await assertCanActOnBehalf(actor, tenant, timeEntryUserId, trx);

  // Human-work guard (new entries only; an existing entry's owner never changes here).
  // An explicit owner must be a licensed user; a defaulted owner (the actor) must be one too.
  let workItemAccess: TimeEntryWorkItemAccessResult = {};
  if (!validatedTimeEntry.entry_id) {
    if (validatedTimeEntry.user_id) {
      await assertHumanWorkAssignee(trx, tenant, [validatedTimeEntry.user_id], timeEntryWorkItem(validatedTimeEntry.work_item_type, validatedTimeEntry.work_item_id));
    } else {
      await assertHumanWorkOwner(trx, tenant, actorUserId, 'user_id');
    }
    if (authContext.kind === 'user') {
      await assertTimeEntryCreateInScope(trx, tenant, authContext.user, timeEntryUserId, validatedTimeEntry, requestCache);
      workItemAccess = await assertTimeEntryWorkItemAccess(trx, {
        tenant,
        user: authContext.user,
        workItemType: validatedTimeEntry.work_item_type,
        workItemId: validatedTimeEntry.work_item_id,
        requestCache,
      });
    }
  } else {
    const destinationChanged =
      (validatedTimeEntry.work_item_type ?? null) !== (existingRow?.work_item_type ?? null) ||
      (validatedTimeEntry.work_item_id ?? null) !== (existingRow?.work_item_id ?? null);
    if (destinationChanged && authContext.kind === 'user') {
      const destDecision = await authorizeTimeEntryMutation(trx, {
        tenant,
        user: authContext.user,
        action: 'update',
        entryId: validatedTimeEntry.entry_id,
        ownerUserId: timeEntryUserId,
        workItemType: validatedTimeEntry.work_item_type,
        workItemId: validatedTimeEntry.work_item_id,
        requestCache,
      });
      if (!destDecision.allowed) {
        throw new Error('Permission denied: Cannot update time entries');
      }
      workItemAccess = await assertTimeEntryWorkItemAccess(trx, {
        tenant,
        user: authContext.user,
        workItemType: validatedTimeEntry.work_item_type,
        workItemId: validatedTimeEntry.work_item_id,
        requestCache,
      });
    }
    // An edit keeps the entry on its work item; a project unshared since it was logged closes the task to edits too.
    await assertWorkItemParentAllowed(trx, {
      tenant, user: actor, requestCache, resolver: 'work_item',
      discriminator: validatedTimeEntry.work_item_type, id: validatedTimeEntry.work_item_id,
    }, 'time entries');
  }

  // Extract only the fields that exist in the database schema.
  // approval_status is NEVER accepted from ordinary save input (F010): new entries are forced to DRAFT and
  // updates omit approval_status so the stored lifecycle state is preserved.
  const {
    entry_id,
    work_item_id,
    work_item_type,
    start_time,
    end_time,
    billable_duration,
    notes,
    time_sheet_id,
    service_id,
    tax_region,
    contract_line_id,
    tax_rate_id, // Extract tax_rate_id from input
  } = validatedTimeEntry;

  const subjectTimeZone = await resolveUserTimeZone(trx, tenant, timeEntryUserId);
  const { work_date, work_timezone } = computeWorkDateFields(start_time, subjectTimeZone);
  const { work_date: end_work_date } = computeWorkDateFields(end_time, subjectTimeZone);

  if (time_sheet_id) {
    const timeSheetWithPeriodQuery = tenantScopedDb.table('time_sheets');
    tenantScopedDb.tenantJoin(
      timeSheetWithPeriodQuery,
      'time_periods',
      'time_sheets.period_id',
      'time_periods.period_id',
    );
    const timeSheetWithPeriod = await timeSheetWithPeriodQuery
      .where({
        'time_sheets.id': time_sheet_id
      })
      .select('time_sheets.user_id', 'time_periods.start_date', 'time_periods.end_date')
      .first();

    if (!timeSheetWithPeriod) {
      throw new Error('Time sheet not found');
    }

    if (timeSheetWithPeriod.user_id !== timeEntryUserId) {
      throw new Error('Time entry user does not match time sheet owner');
    }

    const periodStart = toPlainDate(timeSheetWithPeriod.start_date).toString();
    const periodEnd = toPlainDate(timeSheetWithPeriod.end_date).toString();

    // See PersistTimeEntryInput.sheetPeriodCheck for why the REST API checks
    // the bucketing date only.
    const datesInPeriod = input.sheetPeriodCheck === 'work_date'
      ? [work_date]
      : [work_date, end_work_date];

    if (datesInPeriod.some((date) => date < periodStart || date >= periodEnd)) {
      throw new Error('Time entry must fall within the time period for the time sheet');
    }
  }

  // LEVERAGE: pattern time-entry-duration-persist — same normalize-to-minute + round shape
  // lives in TimeEntryService (create/update/stop); a shared persist layer would own it once.
  const startDate = truncateToMinute(start_time);
  const endDate = truncateToMinute(end_time);
  const actualDurationMinutes = Math.round((endDate.getTime() - startDate.getTime()) / 60000);
  
  // Always store actual duration, only set billable_duration to 0 if explicitly non-billable
  const finalBillableDuration = isOperational ? 0 : billable_duration === 0 ? 0 :
                             (typeof billable_duration === 'number' && billable_duration > 0 ? billable_duration : actualDurationMinutes);

  console.log('Calculating billable duration:', {
    providedBillableDuration: billable_duration,
    actualDurationMinutes,
    finalBillableDuration,
    isExplicitlyZero: billable_duration === 0,
    isValidNumber: typeof billable_duration === 'number' && billable_duration > 0,
    billableDurationType: typeof billable_duration
  });

  const cleanedEntry: Record<string, any> = {
    work_item_id,
    work_item_type,
    start_time: formatISO(startDate), // minute-truncated; keep stored instant in sync with duration
    end_time: formatISO(endDate),
    work_date,
    work_timezone,
    billable_duration: finalBillableDuration,
    notes,
    time_sheet_id,
    service_id,
    tax_region,
    contract_line_id,
    // Provenance for the contract line (F062). A caller-supplied line is
    // 'explicit' by definition; the resolver below overwrites this when it
    // picks (or fails to pick) one itself.
    contract_line_source: (contract_line_id ? 'explicit' : null) as ContractLineSource | null,
    tax_rate_id, // Add tax_rate_id to the object being saved
    user_id: timeEntryUserId,
    updated_by: actorUserId,
    tenant: tenant as string,
    updated_at: new Date().toISOString(),
    // The operational field set overrides every commercial column above and throws
    // OPERATIONAL_TIME_COMMERCIAL_FIELDS if the entry carries one (policy: reject, never silently drop).
    ...(isOperational ? operationalTimeEntryFields(validatedTimeEntry) : {}),
  };

  // Log the cleaned entry for debugging
  console.log('Cleaned entry data:', cleanedEntry);

  let resultingEntry: ITimeEntry | null = null;

  if (isOperational) {
    // Operational: nothing to resolve. The row is already built from operationalTimeEntryFields().
  } else if (input.contractLine) {
    // The caller already decided the linkage (see PersistTimeEntryInput.contractLine).
    cleanedEntry.contract_line_id = input.contractLine.id ?? (null as any);
    cleanedEntry.contract_line_source = input.contractLine.source;
  } else if (!contract_line_id && service_id) {
    // If no contract line ID is provided, try to determine the default one
    const resolved = await resolveTimeEntryContract({
      serviceId: service_id,
      effectiveDate: work_date || start_time,
      getBillingContext: () => getWorkItemBillingContext(tenantScopedDb, work_item_type, work_item_id, workItemAccess.ticketRow),
    });
    cleanedEntry.contract_line_id = resolved.contractLineId as any;
    cleanedEntry.contract_line_source = resolved.source;
  }


  console.log('Starting transaction for time entry');

  // Status is the editability gate: only DRAFT and CHANGES_REQUESTED sheets
  // accept writes. Lock the target sheet (and, on an update, the sheet the
  // entry is currently attached to) before any entry or billing write so a
  // concurrent submission cannot slip through and a caller cannot bypass a
  // locked original by pointing the entry at another sheet. Locking in
  // sorted id order keeps the lock order stable against other writers.
  const sheetIdsToLock = new Set<string>();
  if (cleanedEntry.time_sheet_id) {
    sheetIdsToLock.add(cleanedEntry.time_sheet_id);
  }
  if (entry_id) {
    if (originalEntryParentId) {
      sheetIdsToLock.add(originalEntryParentId);
    }
  }
  const lockedSheetStatuses = new Map<string, string>();
  for (const sheetId of Array.from(sheetIdsToLock).sort()) {
    const lockedSheet = await tenantScopedDb.table('time_sheets')
      .where({ id: sheetId })
      .forUpdate()
      .first('approval_status');
    if (!lockedSheet) {
      throw new Error('Time sheet not found');
    }
    // Operational time stays outside commercial approval (S28 / F068 + F070): a sheet's
    // approval state never locks it.
    if (!isOperational && !EDITABLE_STATUSES.has(lockedSheet.approval_status)) {
      throw new Error(
        sheetId === cleanedEntry.time_sheet_id
          ? 'Time sheet is not editable'
          : 'Original time sheet is not editable',
      );
    }
    lockedSheetStatuses.set(sheetId, lockedSheet.approval_status);
  }

  // Lock an existing row only after its parent sheets, matching the lifecycle engine's
  // sheet-then-entries order. Re-read canonical parent, lifecycle and invoicing state
  // under this lock: the pre-lock parent read only determines candidate sheet locks.
  // Its lifecycle status is retained on edits; new entries inherit the locked parent
  // sheet's trusted state (or DRAFT without a sheet).
  const originalEntry = entry_id
    ? await tenantScopedDb.table('time_entries')
      .where({ entry_id })
      .forUpdate()
      .first(
        'time_sheet_id',
        'approval_status',
        'invoiced',
        'user_id',
        'billable_duration',
        'work_item_id',
        'work_item_type',
        'service_id',
        'start_time',
        'end_time',
        'contract_line_id',
      )
    : undefined;
  if (entry_id && !originalEntry) {
    throw new Error(`Original time entry with ID ${entry_id} not found for update.`);
  }
  if (entry_id && originalEntry!.time_sheet_id !== originalEntryParentId) {
    throw new Error('Validation failed: Time entry sheet changed during save; retry the operation.');
  }
  if (originalEntry?.time_sheet_id && !lockedSheetStatuses.has(originalEntry.time_sheet_id)) {
    throw new Error('Validation failed: Time entry sheet changed during save; retry the operation.');
  }
  assertAdmissibleSubmittedApprovalStatus(submittedApprovalStatus, originalEntry?.approval_status);
  if (originalEntry?.invoiced) {
    throw new Error('This time entry has already been invoiced and cannot be modified.');
  }
  // A sibling request does not reopen every entry on its sheet. Only the reviewed
  // entry (or its sheet) can return an approved entry to an editable lifecycle state.
  if (originalEntry && !isOperational && !EDITABLE_STATUSES.has(originalEntry.approval_status)) {
    throw new Error('Validation failed: Time entry is not editable');
  }
  cleanedEntry.approval_status = originalEntry?.approval_status
    ?? (cleanedEntry.time_sheet_id ? lockedSheetStatuses.get(cleanedEntry.time_sheet_id) : undefined)
    ?? 'DRAFT';

  let oldDuration = 0; // Initialize oldDuration
  let oldEntrySpan: {
    service_id?: string | null;
    start_time?: string | Date;
    end_time?: string | Date;
    contract_line_id?: string | null;
    work_item_id?: string | null;
    work_item_type?: string | null;
  } | null = null;
  if (entry_id) {
    // Fetch original entry before update to calculate delta
    const originalEntryForUpdate = originalEntry!;
    oldDuration = originalEntryForUpdate.billable_duration || 0;
    oldEntrySpan = originalEntryForUpdate;

    // Update existing entry - exclude tenant from SET clause (partition key cannot be modified)
    const { tenant: _tenant, user_id: _user_id, ...updateData } = cleanedEntry;
    const [updated] = await tenantScopedDb.table('time_entries')
      .where({ entry_id })
      .update(updateData)
      .returning('*');

    if (!updated) {
      throw new Error('Time entry not found');
    }

    resultingEntry = updated;
    console.log('Updated entry:', resultingEntry);

    if (updated.time_sheet_id) {
      const timeSheetStatus = await tenantScopedDb.table('time_sheets')
        .where({
          id: updated.time_sheet_id,
        })
        .first('approval_status');

      if (timeSheetStatus?.approval_status === 'CHANGES_REQUESTED') {
        await markTimeEntryChangeRequestsHandled(trx, {
          tenant,
          timeEntryId: entry_id,
          handledBy: actorUserId,
        });
      }
    }

    await recalculateProjectTaskActualHoursForEntryChange(
      trx,
      tenant,
      originalEntryForUpdate,
      updated,
    );
  } else {
    // Insert new entry. The lifecycle state is server-derived above (the editable parent sheet's state, else
    // DRAFT); it is never taken from the payload, and transitions go through dedicated approval operations.
    const [inserted] = await tenantScopedDb.table('time_entries')
      .insert({
        ...cleanedEntry,
        entry_id: uuidv4(),
        created_at: new Date().toISOString(),
        created_by: actorUserId
      })
      .returning('*');

    if (!inserted) {
      throw new Error('Time entry insert completed without returning a saved row.');
    }

    resultingEntry = inserted;
    console.log('Inserted entry:', resultingEntry);

    // Add user to ticket_resources or task_resources when a new time entry is created,
    // ONLY when the actor also holds update authority on the target ticket/project (F011).
    if (work_item_type === 'project_task') {
      await recalculateProjectTaskActualHoursForEntryChange(trx, tenant, null, inserted);

      const canStaffTask =
        authContext.kind === 'system' ||
        await canStaffProjectTaskOnTimeEntry(trx, {
          tenant,
          user: authContext.user,
          projectRow: workItemAccess.projectRow,
          requestCache,
        });

      if (canStaffTask) {
        // Get current task to check if it already has an assignee
        const task = await tenantScopedDb.table('project_tasks')
          .where({
            task_id: work_item_id,
          })
          .first();

        if (task) {
          // Check if user is already in task_resources for this task
          const existingResource = await tenantScopedDb.table('task_resources')
            .where({
              task_id: work_item_id,
            })
            .where(function(this: any) {
              this.where('assigned_to', timeEntryUserId)
                .orWhere('additional_user_id', timeEntryUserId);
            })
            .first();

          // If task already has an assignee and it's not the current user
          if (task.assigned_to && task.assigned_to !== timeEntryUserId) {
            // Only add as additional user if not already in resources
            if (!existingResource) {
              await tenantScopedDb.table('task_resources').insert({
                task_id: work_item_id,
                assigned_to: task.assigned_to,
                additional_user_id: timeEntryUserId,
                assigned_at: new Date(),
                tenant,
              });
            }
          } else if (!task.assigned_to) {
            // If task has no assignee, only update the task's assigned_to field
            // Logging your own time is not being assigned by someone, so it sends no "you have been assigned" notice.
            await applySystemTaskPatch(trx, tenant, { userId: actorUserId }, { taskId: work_item_id }, { assigned_to: timeEntryUserId }, {
              skipAssigneeGuard: true,
              assignment: timeEntryUserId === actorUserId ? 'none' : 'publish',
            });
            // No task_resources record is created when there's no additional user
          }
        }
      }
    } else if (work_item_type === 'ticket') {
      const canStaffTicket =
        authContext.kind === 'system' ||
        await canStaffTicketOnTimeEntry(trx, {
          tenant,
          user: authContext.user,
          ticketId: work_item_id,
          ticketRow: workItemAccess.ticketRow,
          requestCache,
        });

      if (canStaffTicket) {
        // Check if user is already in ticket_resources for this ticket
        const existingResource = await tenantScopedDb.table('ticket_resources')
          .where({
            ticket_id: work_item_id,
          })
          .where(function(this: any) {
            this.where('assigned_to', timeEntryUserId)
              .orWhere('additional_user_id', timeEntryUserId);
          })
          .first();

        if (!existingResource) {
          // Get current ticket to check if it already has an assignee
          const ticket = workItemAccess.ticketRow ?? await tenantScopedDb.table('tickets')
            .where({
              ticket_id: work_item_id,
            })
            .first();

          if (ticket) {
            // If ticket already has an assignee, add user as additional_user_id
            if (ticket.assigned_to && ticket.assigned_to !== timeEntryUserId) {
              await tenantScopedDb.table('ticket_resources').insert({
                ticket_id: work_item_id,
                assigned_to: ticket.assigned_to,
                additional_user_id: timeEntryUserId,
                assigned_at: new Date(),
                tenant,
              });
            } else if (!ticket.assigned_to) {
              // If ticket has no assignee, update the ticket to set user as assigned_to
              // Note: We do NOT create a ticket_resources record here because that table
              // is only for additional agents, not the primary assignee
              const stampedAt = new Date();
              await tenantScopedDb.table('tickets')
                .where({
                  ticket_id: work_item_id,
                })
                .update({
                  assigned_to: timeEntryUserId,
                  updated_at: stampedAt.toISOString(),
                  updated_by: actorUserId,
                });
              // The stamp above moves "Last Updated", so the timeline says who was assigned and by whom.
              await recordTicketUpdateActivity(trx, {
                tenant,
                ticketId: work_item_id,
                before: ticket,
                patch: { assigned_to: timeEntryUserId },
                actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: actorUserId },
                source: TICKET_ACTIVITY_SOURCE.UI,
                occurredAt: stampedAt,
                details: { trigger: 'time_entry_auto_assign' },
              });
              // LEVERAGE: pattern ticket-assignee-write — every tickets.assigned_to change advances the seat work revision in its transaction
              await recordTicketAssigneeChange(trx, tenant, work_item_id);
            }
          }
        }
      }
    }
  }

  // Provenance columns belong to EE. The edition seam clears stale update
  // attribution for human writes and stamps the current principal for delegated
  // writes; its CE implementation is inert against the CE schema.
  const entryId = (resultingEntry as { entry_id?: string } | null)?.entry_id;
  if (entryId && resultingEntry) {
    const { stampTimeEntryAttribution } = await import('@product/service-principals/entry');
    const stampedAttribution = await stampTimeEntryAttribution(
      trx,
      tenant,
      entryId,
      entry_id ? 'update' : 'create',
      input.viaPrincipalUserId,
    );
    Object.assign(resultingEntry, stampedAttribution);
  }

  // Bucket draw + hour-block reconciliation (extracted verbatim; see timeEntryBillingAllocations.ts).
  // An operational entry draws from nothing, so allocation is skipped for it and only for it.
  const { prepaidBlockUsage } = isOperational
    ? { prepaidBlockUsage: undefined }
    : await reconcileTimeEntryBillingAllocations(trx, tenant, {
      entry_id,
      resultingEntry,
      oldEntrySpan,
      oldDuration,
      preloadedNewClientId:
        work_item_type === 'ticket' && workItemAccess.ticketRow
          ? (workItemAccess.ticketRow.client_id ?? null)
          : work_item_type === 'project_task' && workItemAccess.projectRow
            ? (workItemAccess.projectRow.client_id ?? null)
            : undefined,
    });

  if (!resultingEntry) {
    throw new Error('Time entry save completed without creating or updating a row.');
  }

  // Ensure resultingEntry is treated as ITimeEntry
  const entry = resultingEntry as ITimeEntry;
  if (!entry.entry_id) {
    throw new Error('Time entry save returned a row without an entry ID.');
  }

  return {
    entry,
    isUpdate: !!entry_id,
    finalBillableDuration,
    prepaidBlockUsage,
    searchEvent: {
      eventType: entry_id ? 'TIME_ENTRY_UPDATED' : 'TIME_ENTRY_CREATED',
      payload: {
        tenantId: tenant,
        timeEntryId: entry.entry_id,
        userId: entry.user_id,
        workItemId: entry.work_item_id,
        workItemType: entry.work_item_type,
        changes: entry_id ? (validatedTimeEntry as Record<string, unknown>) : undefined,
      },
    },
  };
}


export class TimeEntryDeleteError extends Error {
  constructor(readonly reason: 'not_found' | 'conflict', message: string) {
    super(message);
    this.name = 'TimeEntryDeleteError';
  }
}

/**
 * Shared immutable-sheet and invoiced delete guard (F012).
 *
 * Locks the parent `time_sheets` row (`FOR UPDATE`, canonical `time_sheets` -> `time_entries` lock order)
 * when `time_sheet_id` is present, runs caller-specific actor `guard(entry)`, and enforces:
 *  - never delete an invoiced entry,
 *  - never delete an `APPROVED` entry,
 *  - when attached to a time sheet, the sheet must be `DRAFT` or `CHANGES_REQUESTED`,
 *  - when standalone (no sheet), the entry itself must be `DRAFT` or `CHANGES_REQUESTED`.
 *
 * Shared by `deleteTimeEntryCore` and the delegated co-managed `removeCore` handler.
 */
export async function assertTimeEntryDeletableInTrx(
  trx: Knex.Transaction,
  tenant: string,
  entryId: string,
  options: { guard?: (entry: any) => Promise<void> | void } = {},
): Promise<any> {
  const trxTenantDb = tenantDb(trx, tenant);
  const entry = () => trxTenantDb.table('time_entries').where({ entry_id: entryId });
  const candidate = await entry().first('time_sheet_id');
  if (!candidate) {
    throw new TimeEntryDeleteError('not_found', 'Time entry not found');
  }

  // The first read only identifies the sheet to lock. If another writer moves
  // the entry, abort instead of acquiring its new parent lock out of order.
  const parent = candidate.time_sheet_id
    ? await trxTenantDb.table('time_sheets').where({ id: candidate.time_sheet_id })
      .forUpdate().first('user_id', 'approval_status')
    : undefined;
  const timeEntry = await entry().forUpdate().first();
  if (!timeEntry) {
    throw new TimeEntryDeleteError('not_found', 'Time entry not found');
  }
  await options.guard?.(timeEntry);
  if (timeEntry.time_sheet_id !== candidate.time_sheet_id || (timeEntry.time_sheet_id && !parent)) {
    throw new TimeEntryDeleteError('conflict', 'Time entry sheet changed during deletion. Retry the operation.');
  }
  if (parent && parent.user_id !== timeEntry.user_id) {
    throw new TimeEntryDeleteError('conflict', 'Time entry user does not match time sheet owner');
  }

  // Operational time stays outside commercial billing and approval (S28 / F068 + F070),
  // so a commercial approval state never blocks deleting an operational row.
  const isOperationalEntry = timeEntry.billing_mode === 'operational';
  if (!isOperationalEntry) {
    if (timeEntry.approval_status === 'APPROVED') {
      throw new TimeEntryDeleteError('conflict', 'Cannot delete approved time entries');
    }
    if (parent && !EDITABLE_STATUSES.has(parent.approval_status)) {
      throw new TimeEntryDeleteError('conflict', 'Time sheet is not editable');
    }
    // A sibling request does not reopen every entry on a sheet: the entry itself must be editable too.
    if (!EDITABLE_STATUSES.has(timeEntry.approval_status)) {
      throw new TimeEntryDeleteError('conflict', 'Time entry is not editable');
    }
  } else if (parent && !EDITABLE_STATUSES.has(parent.approval_status)) {
    throw new TimeEntryDeleteError('conflict', 'Time sheet is not editable');
  }
  const invoiceLink = await trxTenantDb.table('invoice_time_entries').where({ entry_id: entryId }).first('entry_id');
  if (timeEntry.invoiced || invoiceLink) {
    throw new TimeEntryDeleteError('conflict', 'This time entry has already been invoiced and cannot be deleted.');
  }

  return timeEntry;
}


/**
 * Shared time-entry delete core. Used by the UI `deleteTimeEntry` action and
 * the REST `TimeEntryService.delete` (single and bulk) so the billing
 * reversals cannot drift apart.
 *
 * Runs inside the caller's transaction (the caller commits):
 *  1. lock the parent sheet, then lock and re-read the entry,
 *  2. authorize through the caller's guard and check ownership, approval and billing,
 *  3. reverse the bucket draw (adjustTimeSpanDraw, -1, under the entry's own
 *     client and contract_line_id; only when it has a service and billable
 *     minutes and its work item resolves to a client),
 *  4. reverse the hour-block burn (best-effort, unconditional),
 *  5. delete the row and recalculate project-task actual hours.
 *
 * Permission checks and event publishing stay with the caller (publish only
 * after commit).
 */
export async function deleteTimeEntryCore(
  trx: Knex.Transaction,
  tenant: string,
  entryId: string,
  options: { guard?: (entry: any) => Promise<void> | void } = {},
): Promise<{ timeEntry: any; deleteCount: number }> {
  // Time-source seam: a registered non-native source may own this delete; native falls through (0 statements).
  const delegated = await delegateToTimeSource({ tenant }, (source, ctx) =>
    source.entries.removeCore(trx, ctx, tenant, entryId, options));
  if (delegated.handled) return delegated.value;
  const trxTenantDb = tenantDb(trx, tenant) as any;
  const timeEntry = await assertTimeEntryDeletableInTrx(trx, tenant, entryId, options);

  // --- Bucket Usage Update Logic (Before Delete) ---
  if (timeEntry.service_id && (timeEntry.billable_duration || 0) > 0) {
    let clientId: string | null = null;
    if (timeEntry.work_item_id && timeEntry.work_item_type) {
      clientId = await getClientIdForWorkItem(trx, tenant, timeEntry.work_item_id as string, timeEntry.work_item_type as string);
    }

    if (clientId && timeEntry.service_id) {
      // Scope-resolution gate + weighted burn, resolved under the deleted
      // entry's OWN client and line (negative on delete).
      try {
        const reversedDelta = await adjustTimeSpanDraw(
          trx,
          tenant,
          clientId,
          {
            service_id: timeEntry.service_id,
            start_time: timeEntry.start_time,
            end_time: timeEntry.end_time,
            billable_duration: timeEntry.billable_duration,
            contract_line_id: timeEntry.contract_line_id ?? null,
          },
          -1,
        );
        if (reversedDelta !== 0) {
          console.log(`Successfully decremented bucket usage for deleted entry ${entryId} (weighted delta ${reversedDelta})`);
        }
      } catch (bucketError) {
        console.error(`Error updating bucket usage for deleted time entry ${entryId}:`, bucketError);
        // Re-throwing ensures data consistency; preserve the typed code.
        if (isBucketUsageError(bucketError)) {
          throw bucketError;
        }
        throw new Error(`Bucket usage update failed while deleting time entry ${entryId}: ${bucketError instanceof Error ? bucketError.message : String(bucketError)}`);
      }
    }
  }
  // --- End Bucket Usage Update Logic ---

  // --- Hour-block burn reversal ---
  // Restore the minutes the deleted entry drew from any hour blocks. Best-
  // effort like the save path: failures are logged and the nightly reconcile
  // converges. Runs unconditionally (an entry may carry block allocations
  // without being contract-covered).
  try {
    await reverseTimeEntryAllocations(trx, tenant, entryId);
  } catch (blockReverseError) {
    console.error(`Error reversing hour-block burn for deleted time entry ${entryId}:`, blockReverseError);
  }
  // --- End Hour-block burn reversal ---

  // The FK cascades where it can be enforced; this covers a deployment where it cannot.
  await trxTenantDb.table('comment_time_entries').where({ entry_id: entryId }).delete();

  const deleteCount = await trxTenantDb.table('time_entries')
    .where({ entry_id: entryId })
    .delete();

  await recalculateProjectTaskActualHoursForEntryChange(trx, tenant, timeEntry, null);

  return { timeEntry, deleteCount };
}
