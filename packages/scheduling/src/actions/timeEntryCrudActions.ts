'use server'

import { delegateToTimeSource } from '../lib/timeSource';
import {
  resolveTimeEntryReadScope,
  resolveTimeSheetEntryAuthorizationScope,
  fetchHiddenTimeSheetEntryRows,
} from '../lib/timeEntryAuthorizationSql';
import { buildRestrictedTimeEntry, buildRestrictedWorkItem } from '../lib/restrictedTimeEntry';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
// Bucket usage MUST go through the shared canonical service. This package used
// to carry a local fork (src/services/bucketUsageService.ts) that kept querying
// the dropped `client_contract_lines` table and caused a prod outage on
// time-entry save. Don't recreate a local copy.
import {
  ITimeEntry,
  ITimeEntryWithWorkItem,
  IUser,
} from '@alga-psa/types';
import { IWorkItem } from '@alga-psa/types';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { formatISO } from 'date-fns';
import { validateData } from '@alga-psa/validation';
import { actionError } from '@alga-psa/ui/lib/errorHandling';
import {
  fetchTimeEntriesParamsSchema,
  FetchTimeEntriesParams,
  SaveTimeEntryParams,
  updateTimeEntryApprovalStatusParamsSchema,
  UpdateTimeEntryApprovalStatusParams,
} from './timeEntrySchemas'; // Import schemas
import { assertCanActOnBehalf } from './timeEntryDelegationAuth';
import { runTimeSheetTransition, TimeSheetTransitionError, type TimeSheetLifecycleOperation } from '../lib/timeSheetApprovalTransition';
import { sessionLifecycleActor } from '../lib/timeSheetLifecycleActor';
import {
  createTimeEntryChangeRequestRecord,
  fetchTimeEntryChangeRequestsForEntryIdsFromDb,
} from './timeEntryChangeRequestActions';
import { deleteTimeEntryCore, TimeEntryDeleteError, persistTimeEntry, publishPersistedTimeEntryEvents, type PersistedTimeEntry } from '../lib/timeEntryWriteCore';
import { logSession } from '../lib/stopwatch/stopwatchCore';
import { assertAdmissibleSubmittedApprovalStatus } from '../lib/timeEntryApprovalStatusInput';
import { prepareTimeEntryForSave, type PreparedTimeEntrySave } from '../lib/timeEntrySavePreparation';
import { commercialEntriesOnly } from '../lib/timeApprovalScope';
import { assertSeatOwnOperationalEntry, isSeatTimePrincipal } from '../lib/seatTimeAccess';
import { attachTimeEntryChangeRequests } from '../lib/timeEntryChangeRequests';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildTimeEntryApprovedPayload,
  buildTimeEntrySubmittedPayload,
  toWorkflowTimeEntryWorkItemType,
} from '@alga-psa/workflow-streams';
import {
  timeSheetActionErrorFrom,
  type TimeSheetActionError,
} from './timeSheetActionErrors';

function captureAnalytics(_event: string, _properties?: Record<string, any>, _userId?: string): void {
  // Intentionally no-op: avoid pulling analytics (and its tenancy/client-portal deps) into scheduling.
}

const NON_BILLABLE_FALLBACK_WORK_ITEM_ID = '__non_billable__';

/** Approver review outcomes for a single entry; every other status is set only by sheet transitions. */
const ENTRY_REVIEW_OPERATIONS: Partial<Record<ITimeEntry['approval_status'], TimeSheetLifecycleOperation>> = {
  APPROVED: 'approveEntries',
  CHANGES_REQUESTED: 'requestEntryChanges',
};

type TimeEntrySearchEventType =
  | 'TIME_ENTRY_CREATED'
  | 'TIME_ENTRY_UPDATED'
  | 'TIME_ENTRY_DELETED'
  | 'TIME_ENTRY_SUBMITTED'
  | 'TIME_ENTRY_APPROVED'
  | 'TIME_ENTRY_CHANGES_REQUESTED';

async function publishTimeEntrySearchEvent(
  eventType: TimeEntrySearchEventType,
  payload: {
    tenantId: string;
    timeEntryId: string;
    userId?: string;
    workItemId?: string | null;
    workItemType?: string | null;
    approvedBy?: string;
    requestedBy?: string;
    reason?: string;
    changes?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    const timestamp = new Date().toISOString();
    const workItemType = toWorkflowTimeEntryWorkItemType(payload.workItemType);
    if (
      (eventType === 'TIME_ENTRY_SUBMITTED' || eventType === 'TIME_ENTRY_APPROVED') &&
      workItemType &&
      payload.userId &&
      payload.workItemId
    ) {
      const params = {
        timeEntryId: payload.timeEntryId,
        userId: payload.userId,
        workItemId: payload.workItemId,
        workItemType,
        approvedBy: payload.approvedBy,
        reason: payload.reason,
        changes: payload.changes,
        timestamp,
      };
      const ctx = {
        tenantId: payload.tenantId,
        actor: { actorType: 'USER' as const, actorUserId: payload.approvedBy ?? payload.userId },
      };
      if (eventType === 'TIME_ENTRY_SUBMITTED') {
        await publishWorkflowEvent({ eventType, payload: buildTimeEntrySubmittedPayload(params), ctx });
      } else {
        await publishWorkflowEvent({ eventType, payload: buildTimeEntryApprovedPayload(params), ctx });
      }
      return;
    }
    // Ad-hoc / interaction / non-billable time has no workflow representation (the schema models
    // ticket and project-task time only), so it reindexes search through TIME_ENTRY_UPDATED.
    await publishEvent({
      eventType: eventType === 'TIME_ENTRY_SUBMITTED' || eventType === 'TIME_ENTRY_APPROVED' ? 'TIME_ENTRY_UPDATED' : eventType,
      payload: { ...payload, timestamp },
    });
  } catch (eventError) {
    console.error(`[TimeEntryActions] Failed to publish ${eventType} event`, eventError);
  }
}

function normalizeFetchedWorkItemId(entry: Pick<ITimeEntry, 'work_item_id' | 'work_item_type'>): string {
  if (entry.work_item_type === 'non_billable_category' && !entry.work_item_id) {
    return NON_BILLABLE_FALLBACK_WORK_ITEM_ID;
  }

  return entry.work_item_id;
}

export const fetchTimeEntriesForTimeSheet = withAuth(async (
  user,
  { tenant },
  timeSheetId: string
): Promise<ITimeEntryWithWorkItem[] | TimeSheetActionError> => {
  // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id }, (source, ctx) => source.entries.list(ctx, timeSheetId));
  if (delegated.handled) return delegated.value;
  try {
    const {knex: db} = await createTenantKnex();
    const tenantScopedDb = tenantDb(db, tenant) as any;

  // Check permission for time entry reading
  if (!await hasPermission(user, 'time_entry', 'read', db)) {
    throw new Error('Permission denied: Cannot read time entries');
  }

  // Validate input
  const validatedParams = validateData<FetchTimeEntriesParams>(fetchTimeEntriesParamsSchema, { timeSheetId });

  const timeSheet = await tenantScopedDb.table('time_sheets')
    .where({ id: validatedParams.timeSheetId })
    .select('user_id')
    .first();

  if (!timeSheet) {
    throw new Error('Time sheet not found');
  }

  await assertCanActOnBehalf(user, tenant, timeSheet.user_id, db);

  const entryAuthz = await resolveTimeSheetEntryAuthorizationScope(db, tenant, user, {
    alias: 'time_entries',
    timeSheetId: validatedParams.timeSheetId,
  });
  const timeEntriesQuery = tenantScopedDb.table('time_entries');
  await entryAuthz.apply(timeEntriesQuery);
  // Someone else reading a sheet (an approver or manager) sees its commercial entries only; the owner sees their own.
  if (timeSheet.user_id !== user.user_id) commercialEntriesOnly(timeEntriesQuery);
  tenantScopedDb.tenantJoin(
    timeEntriesQuery,
    'service_catalog',
    'time_entries.service_id',
    'service_catalog.service_id',
    { type: 'left' },
  );
  const timeEntries: any[] = await timeEntriesQuery
    .where({
      'time_entries.time_sheet_id': validatedParams.timeSheetId
    })
    .orderBy('time_entries.start_time', 'desc')
    .select('time_entries.*', 'service_catalog.service_name');

  const changeRequestsByEntryId = await fetchTimeEntryChangeRequestsForEntryIdsFromDb(
    db,
    tenant,
    timeEntries
      .map((entry: any) => entry.entry_id)
      .filter((entryId: any): entryId is string => Boolean(entryId)),
  );

  // Fetch work item details for these time entries
  const workItemDetails = await Promise.all(timeEntries.map(async (entry: any): Promise<IWorkItem> => {
    const normalizedWorkItemId = normalizeFetchedWorkItemId(entry);
    let workItem;
    switch (entry.work_item_type) {
      case 'ticket':
        [workItem] = await tenantScopedDb.table('tickets')
          .where({
            ticket_id: entry.work_item_id
          })
          .select('ticket_id as work_item_id', 'title as name', 'url as description', 'ticket_number');
        break;
      case 'project_task':
        const projectTaskQuery = tenantScopedDb.table('project_tasks')
          .where({
            task_id: entry.work_item_id
          });
        tenantScopedDb.tenantJoin(projectTaskQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
        tenantScopedDb.tenantJoin(projectTaskQuery, 'projects', 'project_phases.project_id', 'projects.project_id');
        [workItem] = await projectTaskQuery
          .select(
            'task_id as work_item_id',
            'task_name as name',
            'project_tasks.description',
            'projects.project_name as project_name',
            'project_phases.phase_name as phase_name'
          );
        break;
      case 'non_billable_category':
        workItem = {
          work_item_id: normalizedWorkItemId,
          name: entry.notes?.trim() || 'Non-billable',
          description: '',
          type: 'non_billable_category',
        };
        break;
      case null:
      case undefined:
        workItem = {
          work_item_id: normalizedWorkItemId || '',
          name: entry.notes?.trim() || 'Unassigned',
          description: '',
          type: 'non_billable_category',
        };
        break;
      case 'ad_hoc':
        // For ad_hoc entries, get the title from schedule entries
        const scheduleEntry = await tenantScopedDb.table('schedule_entries')
          .where({
            entry_id: entry.work_item_id
          })
          .first();

        workItem = {
          work_item_id: entry.work_item_id,
          name: scheduleEntry?.title || entry.work_item_id,
          description: '',
          type: 'ad_hoc',
        };
        break;
      case 'interaction':
        const interactionQuery = tenantScopedDb.table('interactions')
          .where({
            'interactions.interaction_id': entry.work_item_id
          });
        tenantScopedDb.tenantJoin(interactionQuery, 'clients', 'interactions.client_id', 'clients.client_id', { type: 'left' });
        tenantScopedDb.tenantJoin(interactionQuery, 'contacts', 'interactions.contact_name_id', 'contacts.contact_name_id', { type: 'left' });
        tenantScopedDb.tenantJoin(interactionQuery, 'interaction_types', 'interactions.type_id', 'interaction_types.type_id', { type: 'left' });
        [workItem] = await interactionQuery
          .select(
            'interactions.interaction_id as work_item_id',
            'interactions.title as name',
            db.raw("'' as description"), // Don't copy interaction notes to time entry
            'clients.client_name',
            'contacts.full_name as contact_name',
            'interaction_types.type_name as interaction_type'
          );
        
        // If interaction not found, create a placeholder
        if (!workItem) {
          console.warn(`Interaction not found for time entry: ${entry.work_item_id}`);
          workItem = {
            work_item_id: entry.work_item_id,
            name: 'Deleted interaction',
            description: '',
            type: 'interaction'
          };
        }
        break;
      default: {
        // Time-source seam: a registered provider may own this work item type; native keeps its failure.
        const described = await delegateToTimeSource(
          { tenant, userId: user.user_id, workItemType: entry.work_item_type, workItemId: entry.work_item_id },
          (source, ctx) => source.work.describeItem(ctx, db, entry.work_item_type, entry.work_item_id));
        if (!described.handled) throw new Error(`Unknown work item type: ${entry.work_item_type}`);
        workItem = described.value;
      }
    }

    // Fetch service information without treating billing mode as service identity/type.
    const serviceQuery = tenantScopedDb.table('service_catalog as sc');
    tenantScopedDb.tenantJoin(serviceQuery, 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' });
    const [service] = await serviceQuery
      .where({
        'sc.service_id': entry.service_id
      })
      .select(
        'sc.service_name',
        'st.name as service_type',
        'sc.billing_method as billing_mode',
        'sc.item_kind',
        db.raw('CAST(sc.default_rate AS FLOAT) as default_rate')
      );

    return {
      ...workItem,
      created_at: formatISO(entry.created_at),
      updated_at: formatISO(entry.updated_at),
      start_date: formatISO(entry.start_time),
      end_date: formatISO(entry.end_time),
      type: entry.work_item_type,
      is_billable: entry.billable_duration > 0,
      ticket_number: workItem.ticket_number, // only ticket (and provider-described) items select one
      service: service ? {
        id: entry.service_id,
        name: service.service_name,
        type: service.service_type,
        billing_mode: service.billing_mode,
        item_kind: service.item_kind,
        default_rate: service.default_rate
      } : null
    };
  }));

  const workItemMap = new Map(workItemDetails.map((item): [string, IWorkItem] => [item.work_item_id, item]));

  const entriesWithWorkItems = timeEntries.map((entry: any): ITimeEntryWithWorkItem => {
    const normalizedWorkItemId = normalizeFetchedWorkItemId(entry);

    return {
      ...entry,
      work_item_id: normalizedWorkItemId,
      date: new Date(entry.start_time),
      start_time: formatISO(entry.start_time),
      end_time: formatISO(entry.end_time),
      updated_at: formatISO(entry.updated_at),
      created_at: formatISO(entry.created_at),
      // work_date is a DATE column - convert to ISO string (YYYY-MM-DD)
      work_date: entry.work_date instanceof Date
        ? entry.work_date.toISOString().slice(0, 10)
        : (typeof entry.work_date === 'string' ? entry.work_date.slice(0, 10) : undefined),
      workItem: workItemMap.get(normalizedWorkItemId),
    };
  });

    const readable = attachTimeEntryChangeRequests(entriesWithWorkItems, changeRequestsByEntryId);
    if (!entryAuthz.restricted) return readable;

    // Entries this reader can't read still count on the sheet, so they come back as placeholders.
    const hiddenRows = await fetchHiddenTimeSheetEntryRows(db, tenant, {
      timeSheetId: validatedParams.timeSheetId,
      visibleEntryIds: timeEntries.map((entry: any) => entry.entry_id),
      commercialOnly: timeSheet.user_id !== user.user_id,
    });
    const placeholders = hiddenRows.map((row, index) => ({
      ...buildRestrictedTimeEntry({
        ...row,
        start_time: formatISO(row.start_time),
        end_time: formatISO(row.end_time),
        created_at: formatISO(row.created_at),
        updated_at: formatISO(row.updated_at),
        work_date: row.work_date instanceof Date
          ? row.work_date.toISOString().slice(0, 10)
          : (typeof row.work_date === 'string' ? row.work_date.slice(0, 10) : undefined),
      }, index),
      date: new Date(row.start_time),
      workItem: buildRestrictedWorkItem(),
    }) as unknown as ITimeEntryWithWorkItem);

    return [...readable, ...placeholders].sort((a, b) => String(b.start_time).localeCompare(String(a.start_time)));
  } catch (error) {
    console.error('Error fetching time entries for time sheet:', error);
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/** Work item details, analytics and the client-facing shape of one just-persisted entry. */
async function buildSavedTimeEntryResult(
  db: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  tenant: string,
  user: IUser,
  persisted: PersistedTimeEntry,
  validatedTimeEntry: SaveTimeEntryParams,
): Promise<ITimeEntryWithWorkItem> {
  const tenantScopedDb = tenantDb(db, tenant) as any;
  const entry = persisted.entry;
  const entry_id = validatedTimeEntry.entry_id;
  const { notes, service_id, tax_region, contract_line_id } = validatedTimeEntry;
  const finalBillableDuration = persisted.finalBillableDuration;

  // Fetch work item details based on the saved entry
  let workItemDetails: IWorkItem;
  switch (entry.work_item_type) {
    case 'project_task': {
      const taskQuery = tenantScopedDb.table('project_tasks')
        .where({
          task_id: entry.work_item_id
        });
      tenantScopedDb.tenantJoin(taskQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
      tenantScopedDb.tenantJoin(taskQuery, 'projects', 'project_phases.project_id', 'projects.project_id');
      const [task] = await taskQuery
        .select(
          'task_id as work_item_id',
          'task_name as name',
          'project_tasks.description',
          'projects.project_name as project_name',
          'project_phases.phase_name as phase_name'
        );
      workItemDetails = {
        ...task,
        type: 'project_task',
        is_billable: entry.billable_duration > 0,
        project_name: task.project_name,
        phase_name: task.phase_name
      };
      break;
    }
    case 'ad_hoc': {
      const schedule = await tenantScopedDb.table('schedule_entries')
        .where({
          entry_id: entry.work_item_id
        })
        .first();
      workItemDetails = {
        work_item_id: entry.work_item_id,
        name: schedule?.title || 'Ad hoc entry',
        description: '',
        type: 'ad_hoc',
        is_billable: entry.billable_duration > 0
      };
      break;
    }
    case 'ticket': {
      const [ticket] = await tenantScopedDb.table('tickets')
        .where({
          ticket_id: entry.work_item_id
        })
        .select(
          'ticket_id as work_item_id',
          'title as name',
          'url as description',
          'ticket_number'
        );
      workItemDetails = {
        ...ticket,
        type: 'ticket',
        is_billable: entry.billable_duration > 0,
        ticket_number: ticket.ticket_number
      };
      break;
    }
    case 'non_billable_category':
      workItemDetails = {
        work_item_id: entry.work_item_id,
        name: entry.work_item_id,
        description: '',
        type: 'non_billable_category',
        is_billable: false
      };
      break;
    case 'interaction': {
      const interactionQuery = tenantScopedDb.table('interactions')
        .where({
          'interactions.interaction_id': entry.work_item_id
        });
      tenantScopedDb.tenantJoin(interactionQuery, 'clients', 'interactions.client_id', 'clients.client_id', { type: 'left' });
      tenantScopedDb.tenantJoin(interactionQuery, 'contacts', 'interactions.contact_name_id', 'contacts.contact_name_id', { type: 'left' });
      tenantScopedDb.tenantJoin(interactionQuery, 'interaction_types', 'interactions.type_id', 'interaction_types.type_id', { type: 'left' });
      const [interaction] = await interactionQuery
        .select(
          'interactions.interaction_id as work_item_id',
          'interactions.title as name',
          db.raw("'' as description"), // Don't copy interaction notes to time entry
          'clients.client_name',
          'contacts.full_name as contact_name',
          'interaction_types.type_name as interaction_type'
        );
      workItemDetails = {
        ...interaction,
        type: 'interaction',
        is_billable: entry.billable_duration > 0,
        client_name: interaction.client_name,
        contact_name: interaction.contact_name,
        interaction_type: interaction.interaction_type
      };
      break;
    }
    default:
      throw new Error(`Unknown work item type: ${entry.work_item_type}`);
  }

  // Track time entry analytics
  const isUpdate = !!entry_id;
  captureAnalytics(isUpdate ? 'time_entry_updated' : 'time_entry_created', {
    work_item_type: entry.work_item_type,
    duration_minutes: finalBillableDuration,
    is_billable: finalBillableDuration > 0,
    has_notes: !!notes,
    has_service: !!service_id,
    has_tax_region: !!tax_region,
    has_contract_line: !!contract_line_id,
    approval_status: entry.approval_status || 'pending',
    // Track if this was a duration adjustment
    duration_changed: isUpdate ? (entry.billable_duration !== finalBillableDuration) : false,
    duration_delta: isUpdate ? (finalBillableDuration - entry.billable_duration) : finalBillableDuration,
  }, user.user_id);

  // Return the complete time entry with work item details
  // Format work_date properly (DATE column comes back as Date object)
  const result: ITimeEntryWithWorkItem = {
    ...entry,
    work_date: (entry.work_date as unknown) instanceof Date
      ? (entry.work_date as unknown as Date).toISOString().slice(0, 10)
      : (typeof entry.work_date === 'string' ? entry.work_date.slice(0, 10) : undefined),
    workItem: workItemDetails
  };
  return result;
}

/**
 * Log a stopwatch session as the given prepared entries, atomically (logSession semantics): the
 * session must be the acting user's own open session, and any failure rolls back every entry and
 * leaves the session as it was. Events are published after commit. The billing mode is not passed on:
 * logSession resolves it from the acting user itself (seat technician -> operational entries), the same
 * decision prepareTimeEntryForSave used for validation.
 */
async function logPreparedStopwatchEntries(
  db: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  tenant: string,
  user: IUser,
  sessionId: string,
  prepared: PreparedTimeEntrySave[],
): Promise<ITimeEntryWithWorkItem[]> {
  if (prepared.length === 0) {
    throw new Error('Validation failed: a stopwatch session needs at least one time entry');
  }
  for (const { validatedTimeEntry, submittedApprovalStatus } of prepared) {
    // A stopwatch log only creates entries: a submitted status is admitted only when it is the new-entry DRAFT.
    assertAdmissibleSubmittedApprovalStatus(submittedApprovalStatus, null);
    if (validatedTimeEntry.entry_id) {
      throw new Error('Validation failed: a stopwatch session can only be logged as a new time entry');
    }
    // One session has one subject: the split and every sheet are resolved in that user's timezone.
    if ((validatedTimeEntry.user_id ?? user.user_id) !== (prepared[0].validatedTimeEntry.user_id ?? user.user_id)) {
      throw new Error('Validation failed: all entries of a stopwatch session must belong to the same user');
    }
  }

  // withTransaction, not db.transaction: it sends the events the write core queues for after the commit.
  const persisted = await withTransaction(db, async (trx) => {
    const logged = await logSession(trx, tenant, user, sessionId, {
      entries: prepared.map(({ validatedTimeEntry: entry }) => ({
        work_item_id: entry.work_item_id,
        work_item_type: entry.work_item_type,
        start_time: entry.start_time,
        end_time: entry.end_time,
        billable_duration: entry.billable_duration,
        notes: entry.notes,
        service_id: entry.service_id,
        contract_line_id: entry.contract_line_id,
        tax_region: entry.tax_region,
        tax_rate_id: entry.tax_rate_id,
        time_sheet_id: entry.time_sheet_id,
        user_id: entry.user_id,
      })),
    });
    return logged.persisted;
  });

  // Post-commit: publish only after the transaction above has committed.
  for (const item of persisted) {
    await publishPersistedTimeEntryEvents(item);
  }

  const results: ITimeEntryWithWorkItem[] = [];
  for (let index = 0; index < persisted.length; index += 1) {
    results.push(await buildSavedTimeEntryResult(db, tenant, user, persisted[index], prepared[index].validatedTimeEntry));
  }
  return results;
}

export const saveTimeEntry = withAuth(async (
  user,
  { tenant },
  rawTimeEntry: Omit<ITimeEntry, 'tenant' | 'approval_status'> & { approval_status?: unknown; stopwatch_session_id?: string | null }
): Promise<ITimeEntryWithWorkItem | TimeSheetActionError> => {
  // A submitted approval_status is never written: prepareTimeEntryForSave records it and the write core checks it
  // against the locked stored row (new entry: DRAFT only; existing entry: its current status only).
  // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
  const { approval_status: submittedApprovalStatus, ...timeEntry } = rawTimeEntry;
  // A submitted status is refused before a time source sees the call or anything is written. It is read only when one
  // was sent, so an ordinary save keeps its statement count. An entry with no native row is left to its owner.
  if (submittedApprovalStatus !== undefined) {
    try {
      const { knex: statusDb } = await createTenantKnex();
      const stored = timeEntry.entry_id
        ? await (tenantDb(statusDb, tenant) as any).table('time_entries').where({ entry_id: timeEntry.entry_id }).first('approval_status')
        : null;
      if (!timeEntry.entry_id || stored) assertAdmissibleSubmittedApprovalStatus(submittedApprovalStatus, stored?.approval_status ?? null);
    } catch (error) {
      console.error('Error saving time entry:', error);
      const expected = timeSheetActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  }
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id, workItemType: timeEntry.work_item_type, workItemId: timeEntry.work_item_id }, (source, ctx) => source.entries.admit(ctx, timeEntry));
  if (delegated.handled) return delegated.value;
  const {knex: db} = await createTenantKnex();
  const tenantScopedDb = tenantDb(db, tenant) as any;

  try {
    const prepared = await prepareTimeEntryForSave(db, tenant, user, rawTimeEntry);
    const { mode, requestCache, validatedTimeEntry } = prepared;

    // With a stopwatch session the entry and the session close together: a one-element call to the
    // same path logStopwatchSession uses.
    if (validatedTimeEntry.stopwatch_session_id) {
      const [saved] = await logPreparedStopwatchEntries(db, tenant, user, validatedTimeEntry.stopwatch_session_id, [prepared]);
      return saved;
    }

    // Everything from ownership checks to bucket/hour-block draws lives in the
    // shared write core (D6); it runs inside this action-owned transaction.
    // A seat technician edits only their own operational entries; the write core refuses a commercial row, and this
    // refuses someone else's, by principal, before anything is written.
    if (mode === 'operational' && validatedTimeEntry.entry_id) {
      const target = await tenantScopedDb.table('time_entries').where({ entry_id: validatedTimeEntry.entry_id }).first('user_id', 'billing_mode');
      if (target) assertSeatOwnOperationalEntry(target, user.user_id);
    }
    const persisted = await withTransaction(db, async (trx) =>
      persistTimeEntry(trx, { tenant, actor: user, entry: validatedTimeEntry, submittedApprovalStatus: prepared.submittedApprovalStatus, requestCache, ...(mode === 'operational' ? { mode } : {}) }),
    );

    // Post-commit: publish only after the transaction above has committed.
    await publishPersistedTimeEntryEvents(persisted);

    return await buildSavedTimeEntryResult(db, tenant, user, persisted, validatedTimeEntry);
  } catch (error) {
    console.error('Error saving time entry:', error);
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Log a stopwatch session as one time entry per work day, atomically. `entries` are the drawer's
 * reviewed days; each is checked like a manual save and resolves its own sheet from its own date.
 * Any failure rolls back every entry and leaves the session paused.
 */
export const logStopwatchSession = withAuth(async (
  user,
  { tenant },
  sessionId: string,
  entries: Array<Omit<ITimeEntry, 'tenant' | 'approval_status'>>,
): Promise<ITimeEntryWithWorkItem[] | TimeSheetActionError> => {
  const { knex: db } = await createTenantKnex();
  try {
    const requestCache = new RequestLocalAuthorizationCache();
    const prepared: PreparedTimeEntrySave[] = [];
    for (const entry of entries) {
      prepared.push(await prepareTimeEntryForSave(db, tenant, user, { ...entry, stopwatch_session_id: sessionId }, requestCache));
    }
    return await logPreparedStopwatchEntries(db, tenant, user, sessionId, prepared);
  } catch (error) {
    console.error('Error logging stopwatch session:', error);
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const updateTimeEntryApprovalStatus = withAuth(async (
  user,
  { tenant },
  params: {
    entryId: string;
    approvalStatus: ITimeEntry['approval_status'];
    changeRequestComment?: string;
  }
): Promise<void | TimeSheetActionError> => {
  // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id }, (source, ctx) => source.entries.review(ctx, params));
  if (delegated.handled) return delegated.value;
  const { knex: db } = await createTenantKnex();
  const tenantScopedDb = tenantDb(db, tenant) as any;

  try {
    if (!await hasPermission(user, 'time_sheet', 'approve', db)) {
      throw new Error('Permission denied: Cannot update time entry approval status');
    }

    const validatedParams = validateData<UpdateTimeEntryApprovalStatusParams>(
      updateTimeEntryApprovalStatusParamsSchema,
      params,
    );

    const existingEntry = await tenantScopedDb.table('time_entries')
      .where({
        entry_id: validatedParams.entryId,
      })
      .select('entry_id', 'user_id', 'time_sheet_id', 'work_item_id', 'work_item_type', 'billing_mode')
      .first();

    if (!existingEntry) {
      throw new Error('Time entry not found');
    }

    // Operational (seat technician) time is never reviewed or approved.
    if (existingEntry.billing_mode === 'operational') {
      throw new Error('Permission denied: Operational time entries are not part of timesheet approval.');
    }

    const operation = ENTRY_REVIEW_OPERATIONS[validatedParams.approvalStatus];
    if (!operation) {
      throw new TimeSheetTransitionError('wrong_state', `Time entries cannot be reviewed to ${validatedParams.approvalStatus}`);
    }
    // The engine locks the parent sheet (when the entry has one) and its entries, then re-checks the actor,
    // the sheet state and entry eligibility before any entry or parent-sheet write. An entry that belongs
    // to no sheet is reviewed through the same engine with the same permission and self-approval checks.
    await db.transaction(async (trx) => {
      await runTimeSheetTransition({
        knex: trx,
        tenant,
        timeSheetId: existingEntry.time_sheet_id ?? null,
        operation,
        actor: sessionLifecycleActor(user, tenant),
        entryIds: [validatedParams.entryId],
      });

      if (
        validatedParams.approvalStatus === 'CHANGES_REQUESTED' &&
        validatedParams.changeRequestComment &&
        existingEntry.time_sheet_id // change requests hang off a sheet; a sheetless entry has none to attach to
      ) {
        await createTimeEntryChangeRequestRecord(trx, {
          tenant,
          timeEntryId: validatedParams.entryId,
          timeSheetId: existingEntry.time_sheet_id,
          comment: validatedParams.changeRequestComment,
          createdBy: user.user_id,
        });
      }
    });

    const eventType =
      validatedParams.approvalStatus === 'APPROVED'
        ? 'TIME_ENTRY_APPROVED'
        : validatedParams.approvalStatus === 'CHANGES_REQUESTED'
          ? 'TIME_ENTRY_CHANGES_REQUESTED'
          : validatedParams.approvalStatus === 'SUBMITTED'
            ? 'TIME_ENTRY_SUBMITTED'
            : 'TIME_ENTRY_UPDATED';

    await publishTimeEntrySearchEvent(eventType, {
      tenantId: tenant,
      timeEntryId: validatedParams.entryId,
      userId: existingEntry.user_id,
      workItemId: existingEntry.work_item_id,
      workItemType: existingEntry.work_item_type,
      approvedBy: validatedParams.approvalStatus === 'APPROVED' ? user.user_id : undefined,
      requestedBy: validatedParams.approvalStatus === 'CHANGES_REQUESTED' ? user.user_id : undefined,
      reason: validatedParams.changeRequestComment,
      changes: {
        approvalStatus: validatedParams.approvalStatus,
      },
    });
  } catch (error) {
    console.error('Error updating time entry approval status:', error);
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const deleteTimeEntry = withAuth(async (
  user,
  { tenant },
  entryId: string
): Promise<void | TimeSheetActionError> => {
  // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id }, (source, ctx) => source.entries.remove(ctx, entryId));
  if (delegated.handled) return delegated.value;
  const {knex: db} = await createTenantKnex();

  try {
  // Check permission for time entry deletion
  if (!await hasPermission(user, 'time_entry', 'delete', db)) {
    throw new Error('Permission denied: Cannot delete time entries');
  }
  const seatPrincipal = await isSeatTimePrincipal(db, tenant, user.user_id);

    const deletedTimeEntry = await db.transaction(async (trx) => {
      const { timeEntry, deleteCount } = await deleteTimeEntryCore(trx, tenant, entryId, {
        guard: async (entry) => {
          // A seat technician deletes only their own operational entries (checked first: no delegation can widen it).
          if (seatPrincipal) assertSeatOwnOperationalEntry(entry, user.user_id);
          await assertCanActOnBehalf(user, tenant, entry.user_id, trx);
        },
      });

      if (deleteCount === 0) {
         // This shouldn't happen if the initial fetch succeeded, but handle defensively
         console.warn(`Attempted to delete time entry ${entryId}, but it was not found (possibly deleted concurrently).`);
      } else {
         console.log(`Successfully deleted time entry ${entryId}`);
         
         // Track time entry deletion analytics
         captureAnalytics('time_entry_deleted', {
           work_item_type: timeEntry.work_item_type,
           duration_minutes: timeEntry.billable_duration || 0,
           was_billable: (timeEntry.billable_duration || 0) > 0,
           had_notes: !!timeEntry.notes,
           approval_status: timeEntry.approval_status || 'pending',
           age_in_days: timeEntry.created_at ? 
             Math.round((Date.now() - new Date(timeEntry.created_at).getTime()) / 1000 / 60 / 60 / 24) : 0,
         }, user.user_id);
      }

      return timeEntry as ITimeEntry;
    });

    if (!deletedTimeEntry.entry_id) {
      throw new Error('Time entry delete returned a row without an entry ID.');
    }

    await publishTimeEntrySearchEvent('TIME_ENTRY_DELETED', {
      tenantId: tenant,
      timeEntryId: deletedTimeEntry.entry_id,
      userId: deletedTimeEntry.user_id,
      workItemId: deletedTimeEntry.work_item_id,
      workItemType: deletedTimeEntry.work_item_type,
    });
  } catch (error) {
    console.error('Error deleting time entry:', error);
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    if (error instanceof TimeEntryDeleteError) return actionError(error.message);
    throw error;
  }
});

/**
 * Fetches a single time entry by its ID, including work item details.
 * @param entryId The ID of the time entry.
 * @returns The time entry with work item details, or null if not found.
 */
export const getTimeEntryById = withAuth(async (
  user,
  { tenant },
  entryId: string
): Promise<ITimeEntryWithWorkItem | null | TimeSheetActionError> => {
  // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id }, (source, ctx) => source.entries.read(ctx, entryId));
  if (delegated.handled) return delegated.value;
  const { knex: db } = await createTenantKnex();
  const tenantScopedDb = tenantDb(db, tenant) as any;

  try {
  // Check permission for time entry reading
  if (!await hasPermission(user, 'time_entry', 'read', db)) {
    throw new Error('Permission denied: Cannot read time entries');
  }

      // An entry outside the reader's client scope reads as missing.
      const readScope = await resolveTimeEntryReadScope(db, tenant, user);
      const entryQuery = tenantScopedDb.table('time_entries').where({ entry_id: entryId });
      readScope.apply(entryQuery);
      const entry = await entryQuery.first();

      if (!entry) {
        return null;
      }

      // A seat technician reads only their own operational entries.
      if (await isSeatTimePrincipal(db, tenant, user.user_id)) assertSeatOwnOperationalEntry(entry, user.user_id);
      await assertCanActOnBehalf(user, tenant, entry.user_id, db);

      // Fetch work item details based on the saved entry
      let workItemDetails: IWorkItem;
      switch (entry.work_item_type) {
        case 'project_task': {
          const taskQuery = tenantScopedDb.table('project_tasks')
            .where({
              task_id: entry.work_item_id
            });
          tenantScopedDb.tenantJoin(taskQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
          tenantScopedDb.tenantJoin(taskQuery, 'projects', 'project_phases.project_id', 'projects.project_id');
          const [task] = await taskQuery
            .select(
              'task_id as work_item_id',
              'task_name as name',
              'project_tasks.description',
              'projects.project_name as project_name',
              'project_phases.phase_name as phase_name'
            );
          workItemDetails = {
            ...task,
            type: 'project_task',
            is_billable: entry.billable_duration > 0,
            project_name: task.project_name,
            phase_name: task.phase_name
          };
          break;
        }
        case 'ad_hoc': {
          const schedule = await tenantScopedDb.table('schedule_entries')
            .where({
              entry_id: entry.work_item_id
            })
            .first();
          workItemDetails = {
            work_item_id: entry.work_item_id,
            name: schedule?.title || 'Ad hoc entry',
            description: '',
            type: 'ad_hoc',
            is_billable: entry.billable_duration > 0
          };
          break;
        }
        case 'ticket': {
          const [ticket] = await tenantScopedDb.table('tickets')
            .where({
              ticket_id: entry.work_item_id
            })
            .select(
              'ticket_id as work_item_id',
              'title as name',
              'url as description',
              'ticket_number'
            );
          workItemDetails = {
            ...ticket,
            type: 'ticket',
            is_billable: entry.billable_duration > 0,
            ticket_number: ticket.ticket_number
          };
          break;
        }
        case 'non_billable_category':
          workItemDetails = {
            work_item_id: entry.work_item_id,
            name: entry.work_item_id,
            description: '',
            type: 'non_billable_category',
            is_billable: false
          };
          break;
        case 'interaction': {
          const interactionQuery = tenantScopedDb.table('interactions')
            .where({
              'interactions.interaction_id': entry.work_item_id
            });
          tenantScopedDb.tenantJoin(interactionQuery, 'clients', 'interactions.client_id', 'clients.client_id', { type: 'left' });
          tenantScopedDb.tenantJoin(interactionQuery, 'contacts', 'interactions.contact_name_id', 'contacts.contact_name_id', { type: 'left' });
          tenantScopedDb.tenantJoin(interactionQuery, 'interaction_types', 'interactions.type_id', 'interaction_types.type_id', { type: 'left' });
          const [interaction] = await interactionQuery
            .select(
              'interactions.interaction_id as work_item_id',
              'interactions.title as name',
              db.raw("'' as description"), // Don't copy interaction notes to time entry
              'clients.client_name',
              'contacts.full_name as contact_name',
              'interaction_types.type_name as interaction_type'
            );
          workItemDetails = {
            ...interaction,
            type: 'interaction',
            is_billable: entry.billable_duration > 0,
            client_name: interaction.client_name,
            contact_name: interaction.contact_name,
            interaction_type: interaction.interaction_type
          };
          break;
        }
        default: {
          // Time-source seam: a registered provider may own this work item type; native keeps its failure.
          const described = await delegateToTimeSource(
            { tenant, userId: user.user_id, workItemType: entry.work_item_type, workItemId: entry.work_item_id },
            (source, ctx) => source.work.describeItem(ctx, db, entry.work_item_type, entry.work_item_id));
          if (!described.handled) throw new Error(`Unknown work item type: ${entry.work_item_type}`);
          workItemDetails = { ...described.value, is_billable: entry.billable_duration > 0 } as IWorkItem;
        }
      }

      // Return the complete time entry with work item details.
      // Knex returns timestamps as Date objects; downstream callers (TimeEntryProvider)
      // expect ISO strings and pass them to date-fns parseISO, which requires strings.
      const result: ITimeEntryWithWorkItem = {
        ...entry,
        start_time: formatISO(entry.start_time),
        end_time: formatISO(entry.end_time),
        created_at: formatISO(entry.created_at),
        updated_at: formatISO(entry.updated_at),
        work_date: (entry.work_date as unknown) instanceof Date
          ? (entry.work_date as unknown as Date).toISOString().slice(0, 10)
          : (typeof entry.work_date === 'string' ? entry.work_date.slice(0, 10) : undefined),
        workItem: workItemDetails
      };
      return result;

  } catch (error) {
    console.error(`Error fetching time entry by ID ${entryId}:`, error);
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
