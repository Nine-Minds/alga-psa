'use server';

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { IStandardPriority, IPriority, DeletionValidationResult } from '@alga-psa/types';
import { IStandardStatus, IStatus } from '@alga-psa/types';
import { IStandardServiceType } from '@alga-psa/types';
import { IInteractionType } from '@alga-psa/types';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { statusDeletionPermissions } from '@alga-psa/auth/rbac';
import { retainStandardCategoryIdentities } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { requireBoardCreator } from '../lib/boardCreator';
import { BOARD_PERMISSION_DENIED, evaluateBoardMutationPolicy } from '@alga-psa/auth/boardPolicy';
import { permissionError, type ActionResultMessageKey } from '@alga-psa/ui/lib/errorHandling';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { publishEvent } from '@alga-psa/event-bus/publishers';

export type ReferenceDataType = 'priorities' | 'statuses' | 'service_types' | 'task_types' | 'interaction_types' | 'service_categories' | 'categories' | 'boards';

const STATUS_DELETE_DENIED = 'Permission denied: Cannot delete status';

interface ReferenceDataConfig {
  sourceTable: string;
  targetTable: string;
  mapFields: (sourceData: any, tenantId: string, userId: string, options?: any) => any;
  conflictCheck?: (data: any, tenantId: string, trx?: Knex.Transaction) => Promise<boolean>;
}

const tenantScopedTable = (trx: Knex | Knex.Transaction, table: string, tenant: string) =>
  tenantDb(trx, tenant).table(table);

function referenceDataDeleteErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';

  if (
    message === 'Cannot delete service type that is being used by services. Please update or delete the services first.'
  ) {
    return message;
  }

  return 'Failed to delete reference data item';
}

const referenceDataConfigs: Record<ReferenceDataType, ReferenceDataConfig> = {
  priorities: {
    sourceTable: 'standard_priorities',
    targetTable: 'priorities',
    mapFields: (source: IStandardPriority, tenantId: string, userId: string, options?: any) => ({
      priority_name: source.priority_name,
      order_number: source.order_number,
      color: source.color,
      item_type: source.item_type,
      is_from_itil_standard: Boolean(source.is_itil_standard),
      itil_priority_level: source.is_itil_standard ? (source.itil_priority_level ?? null) : null,
      tenant: tenantId,
      created_by: userId
    }),
    conflictCheck: async (data: any, tenantId: string, trx?: Knex.Transaction) => {
      const db = trx || (await createTenantKnex()).knex;
      const existing = await tenantDb(db, tenantId).table('priorities')
        .where({
          priority_name: data.priority_name,
          item_type: data.item_type
        })
        .first();
      return !!existing;
    }
  },
  statuses: {
    sourceTable: 'standard_statuses',
    targetTable: 'statuses',
    mapFields: (source: IStandardStatus, tenantId: string, userId: string, options?: any) => ({
      name: source.name,
      status_type: source.item_type,
      ...(source.item_type === 'ticket' ? { board_id: options?.board_id } : {}),
      order_number: source.display_order,
      is_closed: source.is_closed,
      is_default: source.is_default,
      tenant: tenantId,
      created_by: userId
    }),
    conflictCheck: async (data: any, tenantId: string, trx?: Knex.Transaction) => {
      const db = trx || (await createTenantKnex()).knex;
      const existing = await tenantDb(db, tenantId).table('statuses')
        .where({
          name: data.name,
          status_type: data.status_type,
          ...(data.status_type === 'ticket' ? { board_id: data.board_id ?? null } : {})
        })
        .first();
      return !!existing;
    }
  },
  service_types: {
    sourceTable: 'standard_service_types',
    targetTable: 'service_types',
    mapFields: (source: IStandardServiceType, tenantId: string, userId: string, options?: any) => ({
      name: source.name,
      tenant: tenantId,
      is_active: true,
      description: null,
      standard_service_type_id: source.id,
      order_number: source.display_order || 0
    }),
    conflictCheck: async (data: any, tenantId: string, trx?: Knex.Transaction) => {
      const db = trx || (await createTenantKnex()).knex;
      const existing = await tenantDb(db, tenantId).table('service_types')
        .where({
          name: data.name
        })
        .first();
      return !!existing;
    }
  },
  task_types: {
    sourceTable: 'standard_task_types',
    targetTable: 'custom_task_types',
    mapFields: (source: any, tenantId: string, userId: string, options?: any) => ({
      type_key: source.type_key,
      type_name: source.type_name,
      icon: source.icon,
      color: source.color,
      display_order: source.display_order,
      is_active: source.is_active,
      tenant: tenantId,
      created_by: userId
    }),
    conflictCheck: async (data: any, tenantId: string, trx?: Knex.Transaction) => {
      const db = trx || (await createTenantKnex()).knex;
      const existing = await tenantDb(db, tenantId).table('custom_task_types')
        .where({
          type_key: data.type_key
        })
        .first();
      return !!existing;
    }
  },
  interaction_types: {
    sourceTable: 'system_interaction_types',
    targetTable: 'interaction_types',
    mapFields: (source: any, tenantId: string, userId: string, options?: any) => ({
      type_name: source.type_name,
      is_request: source.is_request || false,
      icon: source.icon,
      color: source.color,
      system_type_id: source.type_id,
      display_order: source.display_order || 0,
      tenant: tenantId,
      created_by: userId
    }),
    conflictCheck: async (data: any, tenantId: string, trx?: Knex.Transaction) => {
      const db = trx || (await createTenantKnex()).knex;
      const existing = await tenantDb(db, tenantId).table('interaction_types')
        .where({
          type_name: data.type_name
        })
        .first();
      return !!existing;
    }
  },
  service_categories: {
    sourceTable: 'standard_service_categories',
    targetTable: 'service_categories',
    mapFields: (source: any, tenantId: string, userId: string, options?: any) => ({
      category_name: source.category_name,
      description: source.description,
      display_order: source.display_order,
      tenant: tenantId
    }),
    conflictCheck: async (data: any, tenantId: string, trx?: Knex.Transaction) => {
      const db = trx || (await createTenantKnex()).knex;
      const existing = await tenantDb(db, tenantId).table('service_categories')
        .where({
          category_name: data.category_name
        })
        .first();
      return !!existing;
    }
  },
  categories: {
    sourceTable: 'standard_categories',
    targetTable: 'categories',
    mapFields: (source: any, tenantId: string, userId: string, options?: any) => ({
      category_name: source.category_name,
      display_order: source.display_order,
      tenant: tenantId,
      board_id: options?.board_id,
      created_by: userId
    }),
    conflictCheck: async (data: any, tenantId: string, trx?: Knex.Transaction) => {
      const db = trx || (await createTenantKnex()).knex;
      const existing = await tenantDb(db, tenantId).table('categories')
        .where({
          category_name: data.category_name
        })
        .first();
      return !!existing;
    }
  },
  boards: {
    sourceTable: 'standard_boards',
    targetTable: 'boards',
    mapFields: (source: any, tenantId: string, userId: string, options?: any) => ({
      board_name: source.board_name,
      description: source.description,
      display_order: source.display_order,
      is_inactive: source.is_inactive || false,
      is_default: source.is_default || false,
      // R1/F111: the standard board's kind comes with it, so an imported ITIL board is an ITIL
      // board — with its priorities, its own copy of the standard categories and its SLA policy —
      // instead of a custom board wearing a standard board's name.
      category_type: source.category_type || 'custom',
      priority_type: source.priority_type || 'custom',
      tenant: tenantId
    }),
    conflictCheck: async (data: any, tenantId: string, trx?: Knex.Transaction) => {
      const db = trx || (await createTenantKnex()).knex;
      const existing = await tenantDb(db, tenantId).table('boards')
        .where({
          board_name: data.board_name
        })
        .first();
      return !!existing;
    }
  }
};

export async function getReferenceData(dataType: ReferenceDataType, filters?: any) {
  const config = referenceDataConfigs[dataType];
  const { knex: db } = await createTenantKnex();
  
  let query = db(config.sourceTable);
  
  if (filters) {
    // board_id is only relevant for tenant data, not standard-library lookups
    const filteredFilters = { ...filters };
    if ((dataType === 'categories' || dataType === 'statuses') && 'board_id' in filteredFilters) {
      delete filteredFilters.board_id;
    }
    
    Object.entries(filteredFilters).forEach(([key, value]) => {
      query = query.where(key, value as any);
    });
  }
  
  // Add ordering for specific data types
  if (dataType === 'priorities') {
    query = query.orderBy('order_number', 'asc');
  } else if (dataType === 'statuses' || dataType === 'task_types' || dataType === 'service_types' || 
             dataType === 'service_categories' || dataType === 'boards') {
    query = query.orderBy('display_order', 'asc');
  } else if (dataType === 'categories') {
    // For categories, order by parent_category_uuid first (nulls first) then by display_order
    // This ensures parent categories are imported before their children
    query = query.orderByRaw('parent_category_uuid NULLS FIRST').orderBy('display_order', 'asc');
  }
  
  return await query;
}

export interface ImportConflict {
  referenceItem: any;
  conflictType: 'name' | 'order';
  existingItem?: any;
  suggestedOrder?: number;
}

export const checkImportConflicts = withAuth(async (
  user,
  { tenant },
  dataType: ReferenceDataType,
  referenceIds: string[],
  filters?: any
): Promise<ImportConflict[]> => {
  const config = referenceDataConfigs[dataType];
  const { knex: db } = await createTenantKnex();

  // Wrap in transaction
  let referenceData = await getReferenceData(dataType, filters);
  return await withTransaction(db, async (trx) => {

    if (referenceIds && referenceIds.length > 0) {
      referenceData = referenceData.filter((item: any) =>
        referenceIds.includes(item.id || item.priority_id || item.standard_status_id || item.status_id || item.type_id)
      );
    }

    const conflicts: ImportConflict[] = [];

    for (const item of referenceData) {
      const mappedData = config.mapFields(item, tenant, user.user_id, filters);
      
      let hasNameConflict = false;
      let hasOrderConflict = false;

      // Check name conflict
      if (config.conflictCheck) {
        hasNameConflict = await config.conflictCheck(mappedData, tenant, trx);
        if (hasNameConflict) {
          conflicts.push({
            referenceItem: item,
            conflictType: 'name',
            existingItem: hasNameConflict
          });
        }
      }
    
    // Check order conflict for data types that have order (even if there's a name conflict)
    if (dataType === 'priorities' || dataType === 'statuses' || dataType === 'service_types' ||
        dataType === 'interaction_types' || dataType === 'service_categories' ||
        dataType === 'categories' || dataType === 'boards') {
      const orderField = (dataType === 'priorities' || dataType === 'service_types' || dataType === 'statuses') ? 'order_number' : 'display_order';
      const orderValue = mappedData[orderField];

      if (orderValue && !hasNameConflict) { // Only check order if no name conflict
        // For categories, skip subcategories - they don't conflict with parent category orders
        if (dataType === 'categories' && item.parent_category_uuid) {
          // Subcategories have their own order space within their parent
          // No need to check for conflicts here
        } else {
          const whereClause: any = {
            [orderField]: orderValue
          };
          
          // For statuses, use status_type; for priorities, use item_type
          if (dataType === 'statuses' && mappedData.status_type) {
            whereClause.status_type = mappedData.status_type;
          } else if (dataType === 'priorities' && mappedData.item_type) {
            whereClause.item_type = mappedData.item_type;
          } else if (dataType === 'categories') {
            // For parent categories, only check against other parent categories
            whereClause.parent_category = null;
          }
          
          const existingWithOrder = await tenantDb(trx, tenant).table(config.targetTable)
            .where(whereClause)
            .first();

          if (existingWithOrder) {
            // Find next available order number
            const maxOrderWhereClause: any = {};
            
            // For statuses, use status_type; for priorities, use item_type
            if (dataType === 'statuses' && mappedData.status_type) {
              maxOrderWhereClause.status_type = mappedData.status_type;
            } else if (dataType === 'priorities' && mappedData.item_type) {
              maxOrderWhereClause.item_type = mappedData.item_type;
            } else if (dataType === 'categories') {
              // For parent categories, only check against other parent categories
              maxOrderWhereClause.parent_category = null;
            }
            
            const maxOrder = await tenantDb(trx, tenant).table(config.targetTable)
              .where(maxOrderWhereClause)
              .max(orderField + ' as max')
              .first();
              
            conflicts.push({
              referenceItem: item,
              conflictType: 'order',
              existingItem: existingWithOrder,
              suggestedOrder: (maxOrder?.max || 0) + 1
            });
            hasOrderConflict = true;
          }
        }
      }
    }
  }

    return conflicts;
  });
});

export const importReferenceData = withAuth(async (
  user,
  { tenant },
  dataType: ReferenceDataType,
  referenceIds?: string[],
  filters?: any,
  conflictResolutions?: Record<string, { action: 'skip' | 'rename' | 'reorder', newName?: string, newOrder?: number }>
) => {
  if (dataType === 'categories' && !await hasPermission(user, 'ticket_settings', 'update')) {
    return permissionError(
      'Permission denied: Cannot update ticket settings',
      'features/tickets:errors.settings.updateDenied',
    );
  }
  // Importing boards creates boards: apply the same policy as createBoard
  // (internal principal + ticket_settings:create) before any read or write.
  if (dataType === 'boards') {
    const decision = await evaluateBoardMutationPolicy(user, 'create', hasPermission);
    if (!decision.allowed) {
      const denied = BOARD_PERMISSION_DENIED.create;
      return permissionError(denied.message, denied.i18nKey);
    }
  }

  // Validate required filters for specific data types
  if (dataType === 'categories' && !filters?.board_id) {
    throw new Error('Board ID is required when importing categories');
  }
  if (dataType === 'statuses' && filters?.item_type === 'ticket' && !filters?.board_id) {
    throw new Error('Board ID is required when importing ticket statuses');
  }

  const config = referenceDataConfigs[dataType];
  const { knex: db } = await createTenantKnex();

  // Wrap everything in a transaction
  let referenceData = await getReferenceData(dataType, filters);
  return await withTransaction(db, async (trx) => {
    if (dataType === 'categories') {
      // Hold the destination stable while importing categories.
      const board = await tenantDb(trx, tenant).table('boards')
        .where({ board_id: filters.board_id }).forUpdate().first();
      if (!board) throw new Error('The selected board no longer exists');
      if (board.category_type === 'itil') {
        throw new Error('Cannot add categories to a board using ITIL standard categories');
      }
    }

    if (referenceIds && referenceIds.length > 0) {
      referenceData = referenceData.filter((item: any) =>
        referenceIds.includes(item.id || item.priority_id || item.standard_status_id || item.status_id || item.type_id)
      );
    }

    const importedItems: any[] = [];
    const skippedItems: Array<{ name: any; reason: string }> = [];

    for (const item of referenceData) {
    const itemId = item.id || item.priority_id || item.standard_status_id || item.status_id || item.type_id;
    const resolution = conflictResolutions?.[itemId];

    if (resolution?.action === 'skip') {
      const itemName = item.name || item.priority_name || item.type_name || item.service_type || item.category_name || item.board_name;
      skippedItems.push({
        name: itemName,
        reason: 'Skipped by user'
      });
      continue;
    }

    let mappedData = config.mapFields(item, tenant, user.user_id, filters);
    
    // Apply conflict resolutions
    if (resolution?.action === 'rename' && resolution.newName) {
      let nameField = 'name';
      if (item.priority_name !== undefined) nameField = 'priority_name';
      else if (item.type_name !== undefined) nameField = 'type_name';
      // Service and ticket categories carry `category_name`, not `name`; writing
      // the wrong field would insert an unknown column and abort the whole
      // import transaction (Postgres poisons the tx on any error).
      else if (item.category_name !== undefined) nameField = 'category_name';
      mappedData[nameField] = resolution.newName;
    }
    
    if (resolution?.action === 'reorder' && resolution.newOrder !== undefined) {
      const orderField = (dataType === 'priorities' || dataType === 'service_types' || dataType === 'statuses') ? 'order_number' : 'display_order';
      mappedData[orderField] = resolution.newOrder;
    }
    
    // Check for name conflict one more time after resolution
    if (config.conflictCheck && !resolution) {
      const hasConflict = await config.conflictCheck(mappedData, tenant, trx);
      if (hasConflict) {
        const itemName = item.name || item.priority_name || item.type_name || item.service_type || item.category_name || item.board_name;
        skippedItems.push({
          name: itemName,
          reason: 'Already exists'
        });
        continue;
      }
    }
    
    // Check for order conflicts proactively for data types with orders
    const orderField = (dataType === 'priorities' || dataType === 'service_types' || dataType === 'statuses') ? 'order_number' : 'display_order';
    const hasOrderField = dataType === 'priorities' || dataType === 'statuses' || 
                          dataType === 'service_types' || dataType === 'interaction_types' || 
                          dataType === 'service_categories' || dataType === 'categories' || 
                          dataType === 'boards';
    
    if (hasOrderField && mappedData[orderField] !== undefined) {
      // Skip order conflict checking for subcategories
      if (dataType === 'categories' && item.parent_category_uuid) {
        // Subcategories maintain their order within parent groups
        // No conflict checking needed
      } else {
        const orderCheckClause: any = {
          [orderField]: mappedData[orderField]
        };
        
        // Add type-specific constraints for order checking
        if (dataType === 'statuses' && mappedData.status_type) {
          orderCheckClause.status_type = mappedData.status_type;
          if (mappedData.status_type === 'ticket') {
            orderCheckClause.board_id = mappedData.board_id ?? null;
          }
        } else if (dataType === 'priorities' && mappedData.item_type) {
          orderCheckClause.item_type = mappedData.item_type;
        } else if (dataType === 'categories') {
          // For parent categories, only check against other parent categories
          orderCheckClause.parent_category = null;
        }
        
        const existingWithOrder = await tenantDb(trx, tenant).table(config.targetTable)
          .where(orderCheckClause)
          .first();
        
        if (existingWithOrder) {
          // Find next available order
          const maxOrderWhereClause: any = {};
          
          if (dataType === 'statuses' && mappedData.status_type) {
            maxOrderWhereClause.status_type = mappedData.status_type;
            if (mappedData.status_type === 'ticket') {
              maxOrderWhereClause.board_id = mappedData.board_id ?? null;
            }
          } else if (dataType === 'priorities' && mappedData.item_type) {
            maxOrderWhereClause.item_type = mappedData.item_type;
          } else if (dataType === 'categories') {
            // For parent categories, only check against other parent categories
            maxOrderWhereClause.parent_category = null;
          }
          
          const maxOrderResult = await tenantDb(trx, tenant).table(config.targetTable)
            .where(maxOrderWhereClause)
            .max(orderField + ' as max')
            .first();
          
          const nextOrder = (maxOrderResult?.max || 0) + 1;
          mappedData[orderField] = nextOrder;
        }
      }
    }
    
    try {
      // Special handling for categories with parent relationships
      if (dataType === 'categories' && item.parent_category_uuid) {
        // We need to map the standard parent UUID to the tenant's parent category
        // First, find the standard parent category
        const standardParentCategory = await tenantDb(trx, tenant).table('standard_categories')
          .where('id', item.parent_category_uuid)
          .first();

        if (standardParentCategory) {
          // Now find the corresponding category in the tenant
          const parentCategory = await tenantDb(trx, tenant).table('categories')
            .where({
              category_name: standardParentCategory.category_name,
              board_id: filters?.board_id
            })
            .first();
            
          if (parentCategory) {
            mappedData.parent_category = parentCategory.category_id;
          } else {
            // Skip if parent not found
            skippedItems.push({
              name: item.category_name,
              reason: `Parent category "${standardParentCategory.category_name}" not found. Import parent categories first.`
            });
            continue;
          }
        }
      }
      
      // Check for existing defaults before inserting
      if (dataType === 'boards' && mappedData.is_default === true) {
        // Check if there's already a default board
        const existingDefault = await tenantScopedTable(trx, 'boards', tenant)
          .where({ is_default: true })
          .first();

        if (existingDefault) {
          // Don't import as default if one already exists
          mappedData.is_default = false;
        }
      }

      if (dataType === 'statuses' && mappedData.is_default === true) {
        // Check if there's already a default status of the same type
        const existingDefault = await tenantScopedTable(trx, 'statuses', tenant)
          .where({
            is_default: true,
            status_type: mappedData.status_type,
            ...(mappedData.status_type === 'ticket' ? { board_id: mappedData.board_id ?? null } : {})
          })
          .first();

        if (existingDefault) {
          // Don't import as default if one already exists
          mappedData.is_default = false;
        }
      }
      
	      // F111: an imported board is created by the one board create, registered with this package
	      // at startup (`@alga-psa/tickets/services/registerBoardLifecycle`), so it comes out the
	      // same as a board made in settings — kind check, statuses, default priority (R7), and an
	      // ITIL board's own category set and SLA policy. Everything else is inserted here.
	      const savedItem = dataType === 'boards'
	        ? await requireBoardCreator()(trx, tenant, { userId: user.user_id, userType: user.user_type }, mappedData as any)
	        : (await tenantDb(trx, tenant).table(config.targetTable)
	            .insert(mappedData)
	            .returning('*'))[0];

	      // BOARD_CREATED is published by the board create itself, with the row as it is after setup.
	      if (dataType === 'categories') {
	        await publishEvent({
	          eventType: 'CATEGORY_CREATED',
	          payload: {
	            tenantId: tenant,
	            categoryId: savedItem.category_id,
	            boardId: savedItem.board_id ?? null,
	            userId: user.user_id,
	            changes: { after: savedItem },
	            timestamp: new Date().toISOString(),
	          },
	        });
	      }

	      importedItems.push(savedItem);
    } catch (insertError: any) {
      // Board setup writes several related rows before it can fail. Let the import
      // transaction roll back all of them, including any earlier boards and their
      // queued events, rather than committing a partially configured skipped board.
      if (dataType === 'boards') throw insertError;
      console.error('Error inserting item:', insertError);
      
      if (insertError.code === '23505') {
        // Unique constraint violation
        const itemName = item.name || item.priority_name || item.type_name || item.service_type || item.category_name || item.board_name;
        skippedItems.push({
          name: itemName,
          reason: 'Already exists'
        });
      } else {
        const itemName = item.name || item.priority_name || item.type_name || item.service_type || item.category_name || item.board_name;
        skippedItems.push({
          name: itemName,
          reason: insertError.message || 'Unknown error'
        });
      }
    }
  }
  
    return {
      imported: importedItems,
      skipped: skippedItems,
      totalProcessed: referenceData.length
    };
  });
});

export const getAvailableReferenceData = withAuth(async (user, { tenant }, dataType: ReferenceDataType, filters?: any) => {
  const { knex: db } = await createTenantKnex();

  // Wrap in transaction to avoid multiple connections
  const referenceData = await getReferenceData(dataType, filters);
  return await withTransaction(db, async (trx) => {
    const config = referenceDataConfigs[dataType];

    const availableItems: any[] = [];

    for (const item of referenceData) {
      const mappedData = config.mapFields(item, tenant, user.user_id, filters);

      if (config.conflictCheck) {
        const hasConflict = await config.conflictCheck(mappedData, tenant, trx);
        if (!hasConflict) {
          availableItems.push(item);
        }
      } else {
        availableItems.push(item);
      }
    }

    return availableItems;
  });
});

export const deleteReferenceDataItem = withAuth(async (
  _user,
  { tenant },
  dataType: ReferenceDataType,
  itemId: string
): Promise<DeletionValidationResult & ActionResultMessageKey & { success: boolean; deleted?: boolean; error?: string }> => {
  // Boards are governed by the board mutation policy (internal principal +
  // ticket_settings:delete) and own statuses and other rows that must be cleaned
  // up with them. That lives in deleteBoard (@alga-psa/tickets), which this
  // package cannot import (tickets already depends on reference-data). This
  // generic path performs no authorization and no cleanup, so it refuses
  // boards outright instead of deleting them unguarded.
  if (dataType === 'boards') {
    return {
      success: false,
      canDelete: false,
      code: 'UNKNOWN_ENTITY',
      message: 'Boards must be deleted with deleteBoard; the generic reference-data delete does not support them.',
      dependencies: [],
      alternatives: [],
    };
  }

  if (dataType === 'categories') {
    // This path reached the categories table with no authorization and no ITIL guard. Both are
    // required now: deleting board configuration is a ticket_settings mutation, and a standard row
    // of an ITIL board is the product's, not the tenant's (R2).
    const { knex } = await createTenantKnex();
    const guard = await withTransaction(knex, async (trx) => {
      if (!await hasPermission(_user, 'ticket_settings', 'delete', trx)) {
        return 'Permission denied: Cannot delete ticket settings';
      }
      const category = await tenantDb(trx, tenant).table('categories')
        .where({ category_id: itemId })
        .first('category_name', 'board_id', 'standard_category_id');
      if (!category?.standard_category_id || !category.board_id) return null;
      const board = await tenantDb(trx, tenant).table('boards')
        .where({ board_id: category.board_id })
        .first('category_type');
      if (board?.category_type !== 'itil') return null;
      return `Standard ITIL category ‘${category.category_name}’ cannot be deleted while its board uses the standard ITIL categories.`;
    });
    if (guard) {
      return {
        success: false,
        canDelete: false,
        code: guard.startsWith('Permission denied') ? 'PERMISSION_DENIED' : 'VALIDATION_FAILED',
        message: guard,
        messageKey: guard.startsWith('Permission denied')
          ? 'features/tickets:errors.category.deleteDenied'
          : 'features/tickets:errors.category.standardLocked',
        dependencies: [],
        alternatives: [],
      };
    }
  }

  try {
    const config = referenceDataConfigs[dataType];

    // Define the ID field name for each data type
    const idFieldMap: Record<ReferenceDataType, string> = {
      priorities: 'priority_id',
      statuses: 'status_id',
      service_types: 'id',
      task_types: 'id',
      interaction_types: 'id',
      service_categories: 'id',
      categories: 'category_id',
      boards: 'board_id'
    };

    const idField = idFieldMap[dataType];
    if (!idField) {
      throw new Error(`Unknown ID field for data type: ${dataType}`);
    }

    if (dataType === 'categories' || dataType === 'statuses' || dataType === 'interaction_types') {
      const deletionEntityType =
        dataType === 'categories'
          ? 'category'
          : dataType === 'statuses'
            ? 'status'
            : 'interaction_type';
      const { knex } = await createTenantKnex();
      const result = await deleteEntityWithValidation(deletionEntityType, itemId, knex, tenant, async (trx, tenantId) => {
        if (dataType === 'categories') {
          // A standard copy left behind by a board that no longer uses the standard set keeps its
          // identity, so cross-board filters still match the other boards' copies. The same rule
          // as the board delete, the settings delete and the REST delete.
          await retainStandardCategoryIdentities(trx, tenantId, [itemId]);
        }

        const deletedCount = await tenantDb(trx, tenantId).table(config.targetTable)
          .where({
            [idField]: itemId
          })
          .delete();

        if (deletedCount === 0) {
          throw new Error('Item not found or access denied');
        }
      }, dataType === 'statuses' ? async trx => {
        const status = await tenantDb(trx, tenant).table<IStatus>('statuses')
          .where({ status_id: itemId }).forUpdate().first('status_type', 'item_type', 'board_id');
        if (!status) throw new Error('Item not found or access denied');
        const permissions = statusDeletionPermissions(status, _user);
        if (!permissions) throw new Error(STATUS_DELETE_DENIED);
        for (const { resource, action } of permissions) {
          if (!await hasPermission(_user, resource, action, trx)) throw new Error(STATUS_DELETE_DENIED);
        }
      } : undefined);

      if (result.deleted === true) {
        if (dataType === 'categories') {
          await publishEvent({
            eventType: 'CATEGORY_DELETED',
            payload: {
              tenantId: tenant,
              categoryId: itemId,
              userId: _user.user_id,
              timestamp: new Date().toISOString(),
            },
          });
        }
      }

      return {
        ...result,
        success: result.deleted === true,
        deleted: result.deleted
      };
    }

    const { knex: db } = await createTenantKnex();
    await withTransaction(db, async (trx) => {
      // Check if the item exists and belongs to the tenant
      const existing = await tenantDb(trx, tenant).table(config.targetTable)
        .where({
          [idField]: itemId
        })
        .first();

      if (!existing) {
        throw new Error('Item not found or access denied');
      }

      // Special handling for service_types - check if it has service catalog entries
      if (dataType === 'service_types') {
        const serviceCount = await tenantDb(trx, tenant).table('service_catalog')
          .where({
            custom_service_type_id: itemId
          })
          .count('* as count')
          .first();

        if (serviceCount && parseInt(serviceCount.count as string) > 0) {
          throw new Error('Cannot delete service type that is being used by services. Please update or delete the services first.');
        }
      }

      // Delete the item
      await tenantDb(trx, tenant).table(config.targetTable)
        .where({
          [idField]: itemId
        })
        .delete();
    });

    return {
      success: true,
      canDelete: true,
      dependencies: [],
      alternatives: []
    };
  } catch (error) {
    console.error('Error deleting reference data item:', error);
    const denied = error instanceof Error && error.message === STATUS_DELETE_DENIED;
    const message = denied ? STATUS_DELETE_DENIED : referenceDataDeleteErrorMessage(error);
    return {
      success: false,
      canDelete: false,
      code: denied ? 'PERMISSION_DENIED' : 'VALIDATION_FAILED',
      message,
      dependencies: [],
      alternatives: [],
      error: message
    };
  }
});
