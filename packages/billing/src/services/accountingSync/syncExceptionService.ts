import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import type { SyncExceptionInput, SyncExceptionService, SyncExceptionType } from './syncExceptions.types';

/**
 * Files sync exceptions as system workflow tasks in the existing task inbox
 * (task definitions from migration 20260611100200). Deduplicated: one OPEN
 * task per entity+type — repeat occurrences update the task's context instead
 * of spamming the inbox every cycle.
 */

type TaskContext = Record<string, unknown>;

const OPEN_STATUSES = ['pending', 'in_progress'];

function dedupeKey(entityType: string, entityId: string): string {
  return `${entityType}:${entityId}`;
}

export class WorkflowTaskSyncExceptionService implements SyncExceptionService {
  private adminRoleIdPromise: Promise<string | null> | null = null;

  constructor(
    private readonly knex: Knex,
    private readonly tenantId: string
  ) {}

  private scopedDb() {
    return tenantDb(this.knex, this.tenantId);
  }

  /**
   * The inbox only surfaces tasks assigned to the viewer's user id or role ids,
   * so exception tasks must carry the tenant's admin role to be visible.
   */
  private getAdminRoleId(): Promise<string | null> {
    if (!this.adminRoleIdPromise) {
      this.adminRoleIdPromise = this.scopedDb().table('roles')
        .whereRaw('LOWER(role_name) = ?', ['admin'])
        .first<{ role_id: string } | undefined>('role_id')
        .then((row) => row?.role_id ?? null)
        .catch(() => null);
    }
    return this.adminRoleIdPromise;
  }

  private openTaskQuery(type: SyncExceptionType, entityType: string, entityId: string) {
    return this.scopedDb().table('workflow_tasks')
      .where({
        task_definition_type: 'system',
        system_task_definition_task_type: type
      })
      .whereIn('status', OPEN_STATUSES)
      .whereRaw("context_data->>'dedupe_key' = ?", [dedupeKey(entityType, entityId)]);
  }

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

    const existing = await this.openTaskQuery(input.type, input.entityType, input.entityId).first();

    if (existing) {
      await this.scopedDb().table('workflow_tasks')
        .where({ task_id: existing.task_id })
        .update({
          context_data: JSON.stringify(mergeContext ? mergeContext(existing.context_data, contextData) : contextData),
          updated_at: new Date().toISOString()
        });
      return { created: false };
    }

    const adminRoleId = await this.getAdminRoleId();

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
      assigned_roles: adminRoleId ? JSON.stringify([adminRoleId]) : null,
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
      .whereIn('status', OPEN_STATUSES);
    if (targetRealm) {
      query.whereRaw("context_data->>'realm' = ?", [targetRealm]);
    }
    const row = await query
      .count<{ count: string }[]>('* as count')
      .first();

    return Number(row?.count ?? 0);
  }
}
