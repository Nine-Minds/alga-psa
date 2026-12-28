'use server'

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { hasPermission, statusMutationPermission } from '@alga-psa/auth/rbac';
import { withAuth } from '@alga-psa/auth';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import type { DeletionValidationResult } from '@alga-psa/types';
import { IStatus, ItemType, type IUserWithRoles } from '@alga-psa/types';
import { readableBoardIdsForOptions } from '@alga-psa/shared/lib/boardOptionAccess';
import { createWorkItemStatusNameFilterValue } from './workItemStatusFilter';
import { actionError } from '@alga-psa/ui/lib/errorHandling';
import { statusActionErrorFrom, type StatusActionError } from './statusActionErrors';

type StatusSearchEventType = 'STATUS_CREATED' | 'STATUS_UPDATED' | 'STATUS_DELETED';

const statusesQuery = (trx: Knex | Knex.Transaction, tenant: string) =>
  tenantDb(trx, tenant).table<IStatus>('statuses');

async function assertStatusMutationAllowed(
  user: IUserWithRoles,
  trx: Knex.Transaction,
  operation: 'create' | 'update' | 'delete',
  ...statusTypes: ItemType[]
): Promise<void> {
  // Some status lookups still classify rows by item_type.
  if (statusTypes.includes('ticket')) throw new Error('Ticket statuses must be managed from board settings');
  for (const type of new Set(statusTypes)) {
    const permission = statusMutationPermission(type, operation, user);
    if (!permission || !await hasPermission(user, permission.resource, permission.action, trx)) {
      throw new Error('Permission denied: Cannot manage status');
    }
  }
}

function statusDeleteErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';

  if (message === 'Status not found' || message.startsWith('Permission denied') || message.startsWith('Ticket statuses')) {
    return message;
  }

  return 'Failed to delete status';
}

// Keeps the app-wide search index in sync when project / project_task statuses
// change. Failures are swallowed: the daily search reconcile job is the backstop.
async function publishStatusSearchEvent(
  eventType: StatusSearchEventType,
  tenant: string,
  statusId: string,
  statusType?: ItemType,
  userId?: string,
): Promise<void> {
  try {
    await publishEvent({
      eventType,
      payload: {
        tenantId: tenant,
        statusId,
        statusType,
        userId,
      },
    });
  } catch (eventError) {
    console.error(`[statusActions] Failed to publish ${eventType} search event:`, eventError);
  }
}

export const getStatuses = withAuth(async (_user, { tenant }, type?: ItemType, boardId?: string | null) => {
  try {
    // Get the database connection with tenant
    const {knex: db} = await createTenantKnex();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // Build query
      const query = statusesQuery(trx, tenant)
        .select('*')
        .orderBy('order_number');

      // Add type filter if specified
      if (type) {
        query.where({ status_type: type });
        if (type === ('ticket' as ItemType)) {
          query.whereNotNull('board_id');
          if (boardId) {
            query.andWhere({ board_id: boardId });
          }
        }
      }

      return await query;
    });
  } catch (error) {
    console.error('Error fetching ticket statuses:', error);
    throw error;
  }
});

export const getTicketStatuses = withAuth(async (user, { tenant }, boardId?: string | null) => {
  try {
    // Get the database connection with tenant
    const {knex: db} = await createTenantKnex();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // A board's statuses follow the board: a seat technician gets them only for a board it may read, and with
      // no board named gets the statuses of the boards it may read, never the tenant's whole set.
      const readableBoardIds = await readableBoardIdsForOptions(trx, tenant, user as IUserWithRoles);
      if (readableBoardIds && (boardId ? !readableBoardIds.includes(boardId) : readableBoardIds.length === 0)) {
        return [] as IStatus[];
      }
      // Fetch statuses for the current tenant
      const statuses = await statusesQuery(trx, tenant)
        .where({
          status_type: 'ticket' as ItemType
        })
        .modify((queryBuilder) => {
          if (boardId) {
            queryBuilder.andWhere({ board_id: boardId });
          } else if (readableBoardIds) {
            queryBuilder.whereIn('board_id', readableBoardIds);
          }
        })
        .select('*')
        .orderBy('order_number') as IStatus[];

      return statuses;
    });
  } catch (error) {
    console.error('Error fetching ticket statuses:', error);
    throw error;
  }
});

export const createStatus = withAuth(async (user, { tenant }, statusData: Omit<IStatus, 'status_id' | 'tenant'>): Promise<IStatus | StatusActionError> => {
  if (!statusData.name || statusData.name.trim() === '') {
    return actionError('Status name is required', 'msp/settings:errors.status.nameRequired');
  }

  if (statusData.status_type === 'ticket' || statusData.item_type === 'ticket') {
    return actionError('Ticket statuses must be managed from board settings', 'msp/settings:errors.status.manageFromBoard');
  }

  const {knex: db} = await createTenantKnex();
  try {
    const newStatus = await withTransaction(db, async (trx: Knex.Transaction) => {
      await assertStatusMutationAllowed(user, trx, 'create', statusData.status_type, statusData.item_type ?? statusData.status_type);
      // Check if status with same name already exists
      const existingStatus = await statusesQuery(trx, tenant)
        .where({
          name: statusData.name,
          status_type: statusData.status_type
        })
        .first();

      if (existingStatus) {
        throw new Error('A status with this name already exists');
      }

      // Get highest order_number if none specified
      if (!statusData.order_number) {
        const maxOrder = await statusesQuery(trx, tenant)
          .where({
            status_type: statusData.status_type
          })
          .max('order_number as max')
          .first() as { max?: number | string | null } | undefined;
        
        statusData.order_number = Number(maxOrder?.max || 0) + 10;
      }

      // Check if we should set as default
      let isDefault = statusData.is_default || false;
      if (isDefault && !statusData.is_closed) {
        // Check if there's already a default status of this type
        const existingDefault = await statusesQuery(trx, tenant)
          .where({ 
            is_default: true,
            status_type: statusData.status_type 
          })
          .first();
        
        if (existingDefault) {
          // Unset the existing default
          await statusesQuery(trx, tenant)
            .where({ 
              is_default: true,
              status_type: statusData.status_type 
            })
            .update({ is_default: false });
        }
      }
      
      // Don't allow closed status to be default
      if (statusData.is_closed && isDefault) {
        isDefault = false;
      }
      
      const [status] = await tenantDb(trx, tenant).table<IStatus>('statuses')
        .insert({
          ...statusData,
          tenant,
          name: statusData.name.trim(),
          is_default: isDefault,
          created_by: user.user_id
        })
        .returning('*');

      return status;
    });

    await publishStatusSearchEvent(
      'STATUS_CREATED',
      tenant,
      newStatus.status_id,
      newStatus.status_type,
      user.user_id,
    );
    return newStatus;

  } catch (error) {
    console.error('Error creating status:', error);
    const expected = statusActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const updateStatus = withAuth(async (_user, { tenant }, statusId: string, statusData: Partial<IStatus>): Promise<IStatus | StatusActionError> => {
  if (!statusId) {
    return actionError('Status ID is required', 'msp/settings:errors.status.idRequired');
  }

  if (statusData.name && statusData.name.trim() === '') {
    return actionError('Status name cannot be empty', 'msp/settings:errors.status.nameEmpty');
  }

  const {knex: db} = await createTenantKnex();
  try {
    const updatedStatus = await withTransaction(db, async (trx: Knex.Transaction) => {
      const currentStatus = await statusesQuery(trx, tenant)
        .where({
          status_id: statusId
        })
        .forUpdate()
        .first() as IStatus | undefined;

      if (!currentStatus) {
        throw new Error('Status not found');
      }

      const effectiveStatusType = statusData.status_type || currentStatus.status_type;
      await assertStatusMutationAllowed(
        _user, trx, 'update', currentStatus.status_type, currentStatus.item_type ?? currentStatus.status_type,
        effectiveStatusType, statusData.item_type || currentStatus.item_type || effectiveStatusType,
      );

      // New records are created with the default status, so it must stay open — otherwise
      // every logged interaction is born closed. Existing closed defaults (the old interaction
      // seed) stay editable so they can be repaired. Only interactions pick a default this way
      // and offer a UI to move it, so other status types are left alone — guarding them would
      // make a default-flagged status impossible to close with no way to clear the flag.
      const nextIsClosed = statusData.is_closed !== undefined ? statusData.is_closed : currentStatus.is_closed;
      const nextIsDefault = statusData.is_default !== undefined ? statusData.is_default : currentStatus.is_default;
      const wasClosedDefault = !!currentStatus.is_closed && !!currentStatus.is_default;
      const defaultPicksNewRecords = effectiveStatusType === ('interaction' as ItemType);

      if (defaultPicksNewRecords && currentStatus.is_default && nextIsClosed && !currentStatus.is_closed) {
        throw new Error('Set another status as the default before closing this one');
      }
      if (defaultPicksNewRecords && nextIsDefault && nextIsClosed && !wasClosedDefault) {
        throw new Error('A closed status cannot be the default status');
      }

      // Check if new name conflicts with existing status
      if (statusData.name) {
        const existingStatus = await statusesQuery(trx, tenant)
          .where({
            name: statusData.name,
            status_type: effectiveStatusType
          })
          .whereNot('status_id', statusId)
          .first();

        if (existingStatus) {
          throw new Error('A status with this name already exists');
        }
      }

      // Extract only updatable fields, excluding tenant
      const {
        name,
        status_type,
        order_number,
        is_closed,
        item_type,
        standard_status_id,
        is_custom,
        is_default
      } = statusData;

      // If setting as default, unset any other default status of the same type
      if (is_default) {
        const currentStatus = await statusesQuery(trx, tenant)
          .where({
            status_id: statusId
          })
          .first() as IStatus | undefined;

        if (currentStatus) {
          await statusesQuery(trx, tenant)
            .where({
              status_type: currentStatus.status_type,
              is_default: true
            })
            .whereNot('status_id', statusId)
            .update({ is_default: false });
        }
      }

      const [updatedStatus] = await statusesQuery(trx, tenant)
        .where({
          status_id: statusId
        })
        .update({
          ...(name && { name: name.trim() }),
          ...(status_type && { status_type }),
          ...(order_number && { order_number }),
          ...(is_closed !== undefined && { is_closed }),
          ...(item_type && { item_type }),
          ...(standard_status_id && { standard_status_id }),
          ...(is_custom !== undefined && { is_custom }),
          ...(is_default !== undefined && { is_default })
        })
        .returning('*') as IStatus[];

      if (!updatedStatus) {
        throw new Error('Status not found');
      }

      return updatedStatus;
    });

    await publishStatusSearchEvent(
      'STATUS_UPDATED',
      tenant,
      updatedStatus.status_id,
      updatedStatus.status_type,
      _user.user_id,
    );
    return updatedStatus;
  } catch (error) {
    console.error('Error updating status:', error);
    const expected = statusActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export interface StatusOption {
  value: string;
  label: string;
  isStandard?: boolean;
  statusName?: string;
  isClosed?: boolean;
  className?: string;
}

export const getWorkItemStatusOptions = withAuth(async (_user, { tenant }, itemType?: ItemType | ItemType[]): Promise<StatusOption[] | StatusActionError> => {
  try {
    const { knex: db } = await createTenantKnex();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const itemTypesToFetch = itemType
        ? (Array.isArray(itemType) ? itemType : [itemType])
        : ['ticket', 'project_task'];

      const statusesQueryBuilder = statusesQuery(trx, tenant)
        .select('status_id', 'name', 'order_number', 'is_closed')
        .orderBy('order_number', 'asc')
        .orderBy('name', 'asc');

      if (itemTypesToFetch.length > 0) {
        statusesQueryBuilder.whereIn('status_type', itemTypesToFetch);
      }
      const statuses = await statusesQueryBuilder as Array<{ name?: string | null; is_closed?: boolean | null }>;

      // Deduplicate by status name. Per-board ticket statuses can produce
      // multiple rows with the same name; the filter selects by name so a
      // single option per name is enough.
      const seenNames = new Map<string, { is_closed: boolean }>();
      for (const s of statuses) {
        if (!s.name || seenNames.has(s.name)) continue;
        seenNames.set(s.name, { is_closed: Boolean(s.is_closed) });
      }

      const options: StatusOption[] = [
        { value: 'all_open', label: 'All open' },
        { value: 'all_closed', label: 'All closed' },
        ...Array.from(seenNames.entries()).map(([name, { is_closed }]) => ({
          value: createWorkItemStatusNameFilterValue(name),
          label: name,
          isStandard: false,
          statusName: name,
          isClosed: is_closed,
          className: is_closed ? 'bg-gray-200 text-gray-600' : undefined,
        })),
      ];

      return options;
    });

  } catch (error) {
    console.error('Error fetching work item status options:', error);
    const expected = statusActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const deleteStatus = withAuth(async (
  _user,
  { tenant },
  statusId: string
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> => {
  if (!statusId) {
    return {
      success: false,
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message: 'Status ID is required',
      dependencies: [],
      alternatives: []
    };
  }

  try {
    const { knex } = await createTenantKnex();
    let statusType: ItemType | undefined;
    const result = await deleteEntityWithValidation('status', statusId, knex, tenant, async (trx, tenantId) => {
      const deletedCount = await statusesQuery(trx, tenantId)
        .where({
          status_id: statusId
        })
        .del();

      if (deletedCount === 0) {
        throw new Error('Status not found');
      }
    }, async trx => {
      const status = await statusesQuery(trx, tenant).where({ status_id: statusId }).forUpdate().first();
      if (!status) throw new Error('Status not found');
      statusType = status.status_type;
      await assertStatusMutationAllowed(_user, trx, 'delete', statusType, status.item_type ?? statusType);
    });

    if (result.deleted === true) {
      await publishStatusSearchEvent(
        'STATUS_DELETED',
        tenant,
        statusId,
        statusType,
        _user.user_id,
      );
    }

    return {
      ...result,
      success: result.deleted === true,
      deleted: result.deleted
    };
  } catch (error) {
    console.error('Error deleting status:', error);
    return {
      success: false,
      canDelete: false,
      code: statusDeleteErrorMessage(error).startsWith('Permission denied') ? 'PERMISSION_DENIED' : 'VALIDATION_FAILED',
      message: statusDeleteErrorMessage(error),
      dependencies: [],
      alternatives: []
    };
  }
});

export interface FindStatusByNameInput {
  name: string;
  item_type: string; // 'ticket', 'project', etc.
}

export interface FindStatusByNameOutput {
  id: string;
  name: string;
  item_type: string;
  is_closed: boolean;
  is_default: boolean;
}

/**
 * Find status by name and item type
 * This action searches for existing statuses by name and type
 */
export const findStatusByName = withAuth(async (_user, { tenant }, input: FindStatusByNameInput): Promise<FindStatusByNameOutput | null> => {
  const { knex: db } = await createTenantKnex();

  return await withTransaction(db, async (trx: Knex.Transaction) => {
    const status = await statusesQuery(trx, tenant)
      .select('status_id as id', 'name', 'item_type', 'is_closed', 'is_default')
      .whereRaw('LOWER(name) = LOWER(?)', [input.name])
      .where('item_type', input.item_type)
      .first() as FindStatusByNameOutput | undefined;

    return status || null;
  });
});
