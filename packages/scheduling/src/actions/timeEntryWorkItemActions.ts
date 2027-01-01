'use server'

import { delegateToTimeSource } from '../lib/timeSource';
import { resolveTimeSheetEntryAuthorizationScope, fetchHiddenTimeSheetEntryRows } from '../lib/timeEntryAuthorizationSql';
import { buildRestrictedWorkItem } from '../lib/restrictedTimeEntry';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { IWorkItem, IExtendedWorkItem } from '@alga-psa/types';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { validateData } from '@alga-psa/validation';
import { assertCanActOnBehalf } from './timeEntryDelegationAuth';
import {
  fetchTimeEntriesParamsSchema, // Re-use for fetching work items based on time sheet
  FetchTimeEntriesParams,
  addWorkItemParamsSchema,
  AddWorkItemParams,
  deleteWorkItemParamsSchema,
  DeleteWorkItemParams
} from './timeEntrySchemas'; // Import schemas
import {
  timeSheetActionErrorFrom,
  type TimeSheetActionError,
} from './timeSheetActionErrors';
import { recalculateProjectTaskActualHours } from '@alga-psa/db';
import { deleteTimeEntryCore } from '../lib/timeEntryWriteCore';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import {
  effectiveServiceIdSql,
  effectiveServiceNameSql,
  effectiveServiceSourceSql,
} from '@alga-psa/core';

const NON_BILLABLE_FALLBACK_WORK_ITEM_ID = '__non_billable__';

function normalizeNonBillableWorkItemId(workItemId: string | null | undefined): string {
  return workItemId || NON_BILLABLE_FALLBACK_WORK_ITEM_ID;
}

/**
 * Whether the time-entry drawer may save time on this work item without a service. The answer comes only from a
 * registered time source; native (and every tenant no source serves) answers false, so "service required" stands.
 */
export const isServiceOptionalForWorkItem = withAuth(async (
  user,
  { tenant },
  workItemType: string,
  workItemId: string
): Promise<boolean> => {
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id, workItemType, workItemId },
    (source, ctx) => source.work.serviceOptional(ctx, workItemType, workItemId));
  return delegated.handled ? delegated.value === true : false;
});

export const fetchWorkItemsForTimeSheet = withAuth(async (
  user,
  { tenant },
  timeSheetId: string
): Promise<IExtendedWorkItem[] | TimeSheetActionError> => {
  // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id }, (source, ctx) => source.sheets.listWorkItems(ctx, timeSheetId));
  if (delegated.handled) return delegated.value;
  try {
  const {knex: db} = await createTenantKnex();
  const scopedDb = tenantDb(db, tenant) as any;

  // Check permission for time entry reading (reading work items for time entries)
  if (!await hasPermission(user, 'time_entry', 'read', db)) {
    throw new Error('Permission denied: Cannot read time entry work items');
  }

  // Validate input
  const validatedParams = validateData<FetchTimeEntriesParams>(fetchTimeEntriesParamsSchema, { timeSheetId });

  const timeSheet = await scopedDb.table('time_sheets')
    .where({ id: validatedParams.timeSheetId })
    .select('user_id')
    .first();

  if (!timeSheet) {
    throw new Error(`Time sheet with id ${validatedParams.timeSheetId} not found`);
  }

  await assertCanActOnBehalf(user, tenant, timeSheet.user_id, db);

  // Authorize the sheet's time entries and their referenced work items (tickets, project tasks,
  // interactions, ad-hoc entries) as one operation so a denied entry never brings its work-item
  // details with it.
  const entryAuthz = await resolveTimeSheetEntryAuthorizationScope(db, tenant, user, {
    alias: 'time_entries',
    timeSheetId: validatedParams.timeSheetId,
  });
  const timeEntriesInScope = async (): Promise<{ query: ReturnType<typeof scopedDb.table> }> => {
    const query = scopedDb.table('time_entries');
    await entryAuthz.apply(query);
    return { query };
  };

  // Get tickets
  const ticketsQuery = scopedDb.table('tickets')
    .whereIn(
      'tickets.ticket_id',
      (await timeEntriesInScope()).query
        .select('work_item_id')
        .where({
          'time_entries.work_item_type': 'ticket',
          'time_entries.time_sheet_id': validatedParams.timeSheetId
        })
    );
  scopedDb.tenantJoin(ticketsQuery, 'tickets as mt', 'tickets.master_ticket_id', 'mt.ticket_id', { type: 'left' });
  const tickets = await ticketsQuery
    .select(
      'tickets.ticket_id as work_item_id',
      'tickets.title as name',
      'tickets.url as description',
      'tickets.ticket_number',
      'tickets.master_ticket_id',
      'mt.ticket_number as master_ticket_number',
      db.raw("'ticket' as type")
    );

  // Get project tasks
  const projectTasksQuery = scopedDb.table('project_tasks')
    .whereIn(
      'task_id',
      (await timeEntriesInScope()).query
        .select('work_item_id')
        .where({
          'time_entries.work_item_type': 'project_task',
          'time_entries.time_sheet_id': validatedParams.timeSheetId
        })
    );
  scopedDb.tenantJoin(projectTasksQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
  scopedDb.tenantJoin(projectTasksQuery, 'projects', 'project_phases.project_id', 'projects.project_id');
  // One catalog join per level so the effective service's name comes from the
  // same row its id does (see effectiveServiceNameSql).
  scopedDb.tenantJoin(projectTasksQuery, 'service_catalog as task_service', 'project_tasks.service_id', 'task_service.service_id', { type: 'left' });
  scopedDb.tenantJoin(projectTasksQuery, 'service_catalog as phase_service', 'project_phases.service_id', 'phase_service.service_id', { type: 'left' });
  scopedDb.tenantJoin(projectTasksQuery, 'service_catalog as project_service', 'projects.service_id', 'project_service.service_id', { type: 'left' });
  const serviceAliases = { task: 'project_tasks', phase: 'project_phases', project: 'projects' };
  const serviceCatalogAliases = { task: 'task_service', phase: 'phase_service', project: 'project_service' };
  const projectTasks = await projectTasksQuery
    .select(
      'task_id as work_item_id',
      'task_name as name',
      'project_tasks.description',
      'projects.project_name as project_name',
      'project_phases.phase_name as phase_name',
      db.raw(`${effectiveServiceIdSql(serviceAliases)} as service_id`),
      db.raw(`${effectiveServiceSourceSql(serviceAliases)} as service_source`),
      db.raw(`${effectiveServiceNameSql(serviceCatalogAliases)} as service_name`),
      db.raw("'project_task' as type")
    );

  // Get ad-hoc entries
  const adHocEntries = await scopedDb.table('schedule_entries')
    .whereIn(
      'entry_id',
      (await timeEntriesInScope()).query
        .select('work_item_id')
        .where({
          'time_entries.work_item_type': 'ad_hoc',
          'time_entries.time_sheet_id': validatedParams.timeSheetId
        })
    )
    .select(
      'entry_id as work_item_id',
      'title as name',
      db.raw("'' as description"),
      db.raw("'ad_hoc' as type")
    );

  // Get interactions
  const interactionsQuery = scopedDb.table('interactions')
    .whereIn(
      'interaction_id',
      (await timeEntriesInScope()).query
        .select('work_item_id')
        .where({
          'time_entries.work_item_type': 'interaction',
          'time_entries.time_sheet_id': validatedParams.timeSheetId
        })
    );
  scopedDb.tenantJoin(interactionsQuery, 'clients', 'interactions.client_id', 'clients.client_id', { type: 'left' });
  scopedDb.tenantJoin(interactionsQuery, 'contacts', 'interactions.contact_name_id', 'contacts.contact_name_id', { type: 'left' });
  scopedDb.tenantJoin(interactionsQuery, 'interaction_types', 'interactions.type_id', 'interaction_types.type_id', { type: 'left' });
  const interactions = await interactionsQuery
    .select(
      'interactions.interaction_id as work_item_id',
      'interactions.title as name',
      db.raw("'' as description"), // Don't copy interaction notes to time entry
      'clients.client_name',
      'contacts.full_name as contact_name',
      'interaction_types.type_name as interaction_type',
      db.raw("'interaction' as type")
    );

  const nonBillableEntries = await (await timeEntriesInScope()).query
    .where({
      'time_entries.work_item_type': 'non_billable_category',
      'time_entries.time_sheet_id': validatedParams.timeSheetId
    })
    .select('work_item_id', 'notes');

  const nonBillableWorkItems = Array.from(
    nonBillableEntries.reduce((map: Map<string, Pick<IWorkItem, 'work_item_id' | 'name' | 'description' | 'type'>>, entry: any) => {
      const workItemId = normalizeNonBillableWorkItemId(entry.work_item_id);

      if (!map.has(workItemId)) {
        map.set(workItemId, {
          work_item_id: workItemId,
          name: entry.notes?.trim() || 'Non-billable',
          description: '',
          type: 'non_billable_category'
        });
      }

      return map;
    }, new Map<string, Pick<IWorkItem, 'work_item_id' | 'name' | 'description' | 'type'>>()).values()
  );

  // Time-source seam: a registered provider lists the work items it owns on this sheet; native misses (0 statements).
  const contributed = await delegateToTimeSource({ tenant, userId: user.user_id },
    (source, ctx) => source.work.listSheetItems(ctx, db, validatedParams.timeSheetId));
  const providerItems = contributed.handled ? contributed.value : [];

  const workItems = [...tickets, ...projectTasks, ...adHocEntries, ...interactions, ...nonBillableWorkItems, ...(providerItems as any[])].map((item): IExtendedWorkItem => ({
    ...item,
    is_billable: item.type !== 'non_billable_category',
    ticket_number: item.type === 'ticket' || providerItems.includes(item) ? item.ticket_number : undefined
  }));

  // One anonymous item carries every entry the reader can't read, so its placeholder rows have a home.
  if (entryAuthz.restricted) {
    const visible: Array<{ entry_id: string }> = await (await timeEntriesInScope()).query
      .where('time_entries.time_sheet_id', validatedParams.timeSheetId)
      .select('time_entries.entry_id');
    const hiddenRows = await fetchHiddenTimeSheetEntryRows(db, tenant, {
      timeSheetId: validatedParams.timeSheetId,
      visibleEntryIds: visible.map((entry) => entry.entry_id),
      commercialOnly: timeSheet.user_id !== user.user_id,
    });
    if (hiddenRows.length > 0) workItems.push(buildRestrictedWorkItem());
  }

  return workItems;
  } catch (error) {
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const addWorkItem = withAuth(async (
  user,
  { tenant },
  workItem: Omit<IWorkItem, 'tenant'>
): Promise<IWorkItem | TimeSheetActionError> => {
  // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id }, (source, ctx) => source.sheets.addWorkItem(ctx, workItem));
  if (delegated.handled) return delegated.value;
  try {
  const {knex: db} = await createTenantKnex();
  const scopedDb = tenantDb(db, tenant) as any;

  // Check permission for time entry creation (adding work items for time entries)
  if (!await hasPermission(user, 'time_entry', 'create', db)) {
    throw new Error('Permission denied: Cannot add work items for time entries');
  }

  // Validate input
  const validatedWorkItem = validateData<AddWorkItemParams>(addWorkItemParamsSchema, workItem);

  // Note: This function seems to insert into 'service_catalog', which might be incorrect
  // based on the function name 'addWorkItem'. Review if this logic is correct.
  // Assuming it's meant to add a generic work item representation somewhere or
  // perhaps this function is misnamed/misplaced.
  // For now, keeping the original logic but adding a comment.
  const [newWorkItem] = await scopedDb.table('service_catalog') // <-- Review this table name
    .insert({
      service_id: validatedWorkItem.work_item_id, // Using work_item_id as service_id
      service_name: validatedWorkItem.name,
      description: validatedWorkItem.description,
      service_type: validatedWorkItem.type, // Using type as service_type
      default_rate: validatedWorkItem.is_billable ? 0 : null, // Assuming 0 rate for billable?
      tenant
    })
    .returning(['service_id as work_item_id', 'service_name as name', 'description', 'service_type as type']);

  return {
    ...newWorkItem,
    is_billable: newWorkItem.type !== 'non_billable_category', // Inferring billable status
  };
  } catch (error) {
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});


export const deleteWorkItem = withAuth(async (
  user,
  { tenant },
  workItemId: string,
  timeSheetId: string,
  workItemType: string,
): Promise<void | TimeSheetActionError> => {
  // Time-source seam: a registered non-native source may own this call; native falls through untouched (0 statements).
  const delegated = await delegateToTimeSource({ tenant, userId: user.user_id }, (source, ctx) => source.sheets.removeWorkItem(ctx, workItemId, timeSheetId, workItemType));
  if (delegated.handled) return delegated.value;
  try {
  const {knex: db} = await createTenantKnex();
  const validatedParams = validateData<DeleteWorkItemParams>(deleteWorkItemParamsSchema, {
    workItemId,
    timeSheetId,
    workItemType,
  });

  // Check permission for time entry deletion (deleting work items affects time entries)
  if (!await hasPermission(user, 'time_entry', 'delete', db)) {
    throw new Error('Permission denied: Cannot delete work items for time entries');
  }

  const scopedDb = tenantDb(db, tenant) as any;
  const timeSheet = await scopedDb.table('time_sheets')
    .where({ id: validatedParams.timeSheetId })
    .select('user_id')
    .first();
  if (!timeSheet) {
    throw new Error(`Time sheet with id ${validatedParams.timeSheetId} not found`);
  }
  await assertCanActOnBehalf(user, tenant, timeSheet.user_id, db);

  const deletedEntries = await db.transaction(async (trx) => {
    const transactionDb = tenantDb(trx, tenant) as any;
    const entries = await transactionDb.table('time_entries')
      .where({
        work_item_id: validatedParams.workItemId,
        work_item_type: validatedParams.workItemType,
        time_sheet_id: validatedParams.timeSheetId,
      })
      .select('entry_id', 'user_id', 'invoiced', 'work_item_type', 'time_sheet_id', 'work_item_id')
      // Keep both row-lock acquisition and billing reversal order deterministic.
      .orderBy('entry_id', 'asc')
      .forUpdate();

    for (const entry of entries) {
      await deleteTimeEntryCore(trx, tenant, entry.entry_id, {
        guard: async (currentEntry) => {
          await assertCanActOnBehalf(user, tenant, currentEntry.user_id, trx);
          if (currentEntry.invoiced) {
            throw new Error('This time entry has already been invoiced and cannot be deleted.');
          }
        },
      });
    }

    await recalculateProjectTaskActualHours(
      trx,
      tenant,
      entries
        .filter((entry: { work_item_type: string }) => entry.work_item_type === 'project_task')
        .map((entry: { work_item_id: string }) => entry.work_item_id),
    );
    return entries;
  });

  for (const entry of deletedEntries) {
    try {
      await publishEvent({
        eventType: 'TIME_ENTRY_DELETED',
        payload: {
          tenantId: tenant,
          timeEntryId: entry.entry_id,
          userId: entry.user_id,
          workItemId: entry.work_item_id,
          workItemType: entry.work_item_type,
          timestamp: new Date().toISOString(),
        },
      });
    } catch (eventError) {
      console.error('[TimeEntryActions] Failed to publish TIME_ENTRY_DELETED event', eventError);
    }
  }
  console.log(`Deleted time entries associated with work item ${validatedParams.workItemId}`);
  } catch (error) {
    console.error('Error deleting work item (associated time entries):', error);
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
