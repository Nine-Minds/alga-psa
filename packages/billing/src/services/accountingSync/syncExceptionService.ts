import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { OPEN_STATUSES } from '@shared/workflow/persistence/workflowTaskAccess';
import type { SyncExceptionInput, SyncExceptionService, SyncExceptionType } from './syncExceptions.types';

/**
 * Files sync exceptions as system workflow tasks in the existing task inbox
 * (task definitions from migration 20260611100200). Deduplicated: one OPEN
 * task per entity+type — repeat occurrences update the task's context instead
 * of spamming the inbox every cycle.
 */

type TaskContext = Record<string, unknown>;

/** `in_progress` is not a task status today, but rows written with it may exist. */
const OPEN_EXCEPTION_STATUSES = [...OPEN_STATUSES, 'in_progress'];

/**
 * Assigned in place of the MSP Admin role when that cannot be resolved. No role has the nil
 * UUID, so the task is closed to everyone, whereas an unassigned one is open to every
 * internal user. A later occurrence with a resolvable role replaces it.
 */
const SEALED_ROLES = JSON.stringify(['00000000-0000-0000-0000-000000000000']);

/** `cause` says why there is no `roleId`. Not a union: some compiles lack strictNullChecks. */
interface AdminRoleLookup {
  roleId: string | null;
  lookupFailed?: boolean;
  cause?: string;
}

function dedupeKey(entityType: string, entityId: string): string {
  return `${entityType}:${entityId}`;
}

export class WorkflowTaskSyncExceptionService implements SyncExceptionService {
  private adminRolePromise: Promise<AdminRoleLookup> | null = null;

  constructor(
    private readonly knex: Knex,
    private readonly tenantId: string
  ) {}

  private scopedDb() {
    return tenantDb(this.knex, this.tenantId);
  }

  /**
   * Only assignees may open an assigned task, so exception tasks carry the tenant's
   * MSP admin role. The client portal has its own role named "Admin".
   * Only a found role is cached; anything else is looked up again next time.
   */
  private getAdminRole(): Promise<AdminRoleLookup> {
    if (!this.adminRolePromise) {
      this.adminRolePromise = this.scopedDb().table('roles')
        .where({ msp: true })
        .whereRaw('LOWER(role_name) = ?', ['admin'])
        .first<{ role_id: string } | undefined>('role_id')
        .then(
          (row): AdminRoleLookup => row
            ? { roleId: row.role_id }
            : { roleId: null, cause: 'no MSP role named Admin' },
          (error): AdminRoleLookup => ({
            roleId: null,
            lookupFailed: true,
            cause: error instanceof Error ? error.message : String(error)
          })
        )
        .then((lookup) => {
          if (!lookup.roleId) this.adminRolePromise = null;
          return lookup;
        });
    }
    return this.adminRolePromise;
  }

  private openTaskQuery(type: SyncExceptionType, entityType: string, entityId: string) {
    return this.scopedDb().table('workflow_tasks')
      .where({
        task_definition_type: 'system',
        system_task_definition_task_type: type
      })
      .whereIn('status', OPEN_EXCEPTION_STATUSES)
      .whereRaw("context_data->>'dedupe_key' = ?", [dedupeKey(entityType, entityId)]);
  }

  /**
   * Updates every open task for the entity, or files one. With `mergeContext`, each open task
   * gets its own stored context merged with the incoming one, so no task's evidence is lost
   * or copied onto another.
   */
  async createOrUpdate(
    input: SyncExceptionInput,
    mergeContext?: (previous: TaskContext, incoming: TaskContext) => TaskContext,
  ): Promise<{ created: boolean }> {
    const contextData = {
      dedupe_key: dedupeKey(input.entityType, input.entityId),
      entity_type: input.entityType,
      entity_id: input.entityId,
      message: input.title,
      details: JSON.stringify(input.context, null, 2),
      ...input.context,
      last_seen_at: new Date().toISOString()
    };

    const openTasks = () => this.openTaskQuery(input.type, input.entityType, input.entityId);
    const existing: Array<{ task_id: string; context_data: TaskContext }> =
      await openTasks().select('task_id', 'context_data');

    const adminRole = await this.getAdminRole();
    const assignedRoles = adminRole.roleId ? JSON.stringify([adminRole.roleId]) : SEALED_ROLES;
    if (!adminRole.roleId) {
      logger.error('[accountingSync] MSP Admin role unresolved; sync exception closed to other users', {
        tenantId: this.tenantId,
        type: input.type,
        entityType: input.entityType,
        entityId: input.entityId,
        cause: adminRole.cause
      });
    }

    if (existing.length) {
      // A failed lookup says nothing about the current assignment, so it is kept.
      const keepRoles = adminRole.lookupFailed === true;
      // Every open row: the same entity may have been filed more than once.
      const changes = {
        // Repairs tasks that were filed against the wrong "Admin" role.
        ...(keepRoles ? {} : { assigned_roles: assignedRoles }),
        updated_at: new Date().toISOString()
      };
      if (mergeContext) {
        for (const task of existing) {
          await openTasks().where({ task_id: task.task_id }).update({
            ...changes,
            context_data: JSON.stringify(mergeContext(task.context_data, contextData))
          });
        }
      } else {
        await openTasks().update({ ...changes, context_data: JSON.stringify(contextData) });
      }
      if (keepRoles) {
        await openTasks()
          .whereRaw("(assigned_roles IS NULL OR assigned_roles IN ('null'::jsonb, '[]'::jsonb))")
          .update({ assigned_roles: assignedRoles });
      }
      return { created: false };
    }

    await this.scopedDb().table('workflow_tasks').insert({
      task_id: uuidv4(),
      tenant: this.tenantId,
      execution_id: uuidv4(), // standalone inbox task; no workflow execution behind it
      task_definition_type: 'system',
      system_task_definition_task_type: input.type,
      title: input.title,
      description: '',
      status: 'pending',
      priority: 'medium',
      assigned_roles: assignedRoles,
      context_data: JSON.stringify(contextData),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    logger.info('[accountingSync] Filed sync exception', {
      tenantId: this.tenantId,
      type: input.type,
      entityType: input.entityType,
      entityId: input.entityId
    });

    return { created: true };
  }

  async resolve(
    type: SyncExceptionType, entityType: string, entityId: string,
    resolveContext?: (current: TaskContext) => { context: TaskContext; complete: boolean } | undefined,
  ): Promise<void> {
    const query = this.openTaskQuery(type, entityType, entityId);
    if (!resolveContext) {
      await query.update({ status: 'completed', updated_at: new Date().toISOString() });
      return;
    }

    // Callers that merge or resolve observation-specific context serialize
    // both operations on the same entity in their enclosing transaction.
    const tasks = await query.clone().select('task_id', 'context_data');
    for (const task of tasks) {
      const result = resolveContext(task.context_data);
      if (!result) continue;
      await query.clone().where({ task_id: task.task_id }).update({
        ...(result.complete ? { status: 'completed' } : {}),
        context_data: JSON.stringify(result.context),
        updated_at: new Date().toISOString(),
      });
    }
  }

  /** Open exception count for the health panel. */
  async countOpen(targetRealm?: string): Promise<number> {
    const query = this.scopedDb().table('workflow_tasks')
      .where({ task_definition_type: 'system' })
      .whereIn('system_task_definition_task_type', [
        'accounting_sync_drift',
        'accounting_sync_unmapped_payment',
        'accounting_sync_export_error',
        'accounting_sync_customer_unlinked',
        'accounting_connection_expired'
      ])
      .whereIn('status', OPEN_EXCEPTION_STATUSES);
    if (targetRealm) {
      query.whereRaw("context_data->>'realm' = ?", [targetRealm]);
    }
    const row = await query
      .count<{ count: string }[]>('* as count')
      .first();

    return Number(row?.count ?? 0);
  }
}
