// EE implementation of the user-activities workflow-task source.
//
// `@alga-psa/user-activities/server/workflow-tasks` resolves here in the EE app build
// (and to packages/user-activities/src/server/workflow-tasks.ts in CE). This is the
// real query against `workflow_tasks`; gating is by build placement, not imports, so the
// base CE package never depends on EE/workflow code.
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { applyWorkflowTaskAccess, type WorkflowTaskSubject } from '@shared/workflow/persistence/workflowTaskAccess';
import {
  ACCOUNTING_EXCEPTIONS_TASK_SCOPE,
  applyAccountingExceptionScope,
  isAccountingExceptionProvider,
} from '@shared/workflow/persistence/accountingExceptionScope';
import { getStoredQboCredentialsMap } from '@alga-psa/integrations/lib/qbo/qboClientService';
import { getStoredXeroConnections } from '@alga-psa/integrations/lib/xero/xeroClientService';
import { resolveXeroRealmAliasIds } from '@alga-psa/integrations/lib/xero/xeroRealmIdentity';
import {
  Activity,
  ActivityFilters,
  workflowTaskToActivity,
} from '@alga-psa/types';
import { activityClientIds } from '@alga-psa/user-activities/lib/activityClientIds';

// Helper function to convert ISO string to plain date
function toPlainDate(isoString: string): string {
  const date = new Date(isoString);
  return date.toISOString().split('T')[0];
}

/**
 * Interface for workflow task data from database
 */
interface WorkflowTaskData {
  task_id: string;
  title: string;
  description?: string;
  status: string;
  priority?: string;
  due_date?: string;
  assigned_users?: string[];
  assigned_roles?: string[];
  claimed_by?: string | null;
  claimed_at?: string | null;
  system_task_definition_task_type?: string | null;
  execution_id: string;
  form_id?: string;
  context_data?: Record<string, any>;
  tenant: string;
  created_at: string;
  updated_at: string;
  workflow_name?: string;
  workflow_version?: string;
  current_state?: string;
  execution_status?: string;
}

/**
 * Fetch workflow task activities for a user
 */
export async function fetchWorkflowTaskActivities(
  userId: string,
  tenantId: string,
  filters: ActivityFilters
): Promise<Activity[]> {
  try {
    const isAccountingScope = filters.taskScope === ACCOUNTING_EXCEPTIONS_TASK_SCOPE;
    const requestedClientIds = activityClientIds(filters);
    if (!isAccountingScope && requestedClientIds.length > 0) {
      return [];
    }

    const { knex: db, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error("Tenant is required");
    }

    // Resolve provider realms/aliases for accounting-exception drilldown so legacy rows
    // without context_data.adapter_type and historical Xero tenant-id rows match identically
    // to getAccountingSyncHealth / countOpen.
    let accountingRealmAliases: string[] | undefined;
    let accountingProviderOwnedRealms: string[] | undefined;
    const accountingProvider = isAccountingExceptionProvider(filters.accountingProvider)
      ? filters.accountingProvider
      : undefined;
    if (isAccountingScope && accountingProvider) {
      if (accountingProvider === 'xero') {
        const xeroConnections = await getStoredXeroConnections(tenant).catch(() => ({} as Record<string, any>));
        const xeroIds = Object.keys(xeroConnections);
        if (filters.accountingRealm) {
          accountingRealmAliases = resolveXeroRealmAliasIds(xeroConnections, filters.accountingRealm);
        }
        if (xeroIds.length > 0) {
          accountingProviderOwnedRealms = Array.from(new Set([...xeroIds, ...(accountingRealmAliases ?? [])]));
        }
      } else {
        const qboCredentials = await getStoredQboCredentialsMap(tenant).catch(() => ({} as Record<string, any>));
        const qboRealms = Object.keys(qboCredentials);
        if (qboRealms.length > 0) {
          accountingProviderOwnedRealms = qboRealms;
        }
      }
    }

    // Execute queries in transaction
    const { workflowTasks, clientNamesById } = await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);

      // Get user roles for role-based task assignment
      const userRoles = await scopedDb.table("user_roles")
        .where("user_roles.user_id", userId)
        .select("role_id");

      const roleIds = userRoles.map(role => role.role_id);
      const feedUser = await scopedDb.table("users")
        .where("user_id", userId)
        .first("user_type");
      const subject: WorkflowTaskSubject = { userId, userType: feedUser?.user_type, roleIds };

      // Go back to using the knex query builder instead of raw SQL to avoid binding issues
      const workflowTasksQuery = scopedDb.table("workflow_tasks as wt")
        .select("wt.*")
        .modify(function(queryBuilder) {
          if (isAccountingScope) {
            // Apply the single shared accounting-exception + access predicate so
            // countOpen, notifications, and User Activities never disagree.
            applyAccountingExceptionScope(
              queryBuilder,
              {
                adapterType: accountingProvider,
                targetRealm: filters.accountingRealm,
                realmAliases: accountingRealmAliases,
                providerOwnedRealms: accountingProviderOwnedRealms,
                openOnly: filters.isClosed !== true,
                tableAlias: 'wt',
              },
              subject,
            );

            if (requestedClientIds.length > 0) {
              const placeholders = requestedClientIds.map(() => '?').join(', ');
              queryBuilder.whereRaw(`wt.context_data->>'alga_client_id' IN (${placeholders})`, requestedClientIds);
            }
          } else {
            // Filter for tasks assigned to the user or their roles
            queryBuilder.where(function() {
              // Tasks assigned to the user
              this.whereRaw("wt.assigned_users::jsonb @> ?::jsonb", [JSON.stringify([userId])]);

              // Tasks assigned to user's roles
              if (roleIds.length > 0) {
                roleIds.forEach(roleId => {
                  this.orWhereRaw("wt.assigned_roles::jsonb @> ?::jsonb", [JSON.stringify([roleId])]);
                });
              }
            });
          }

          // Apply status filter if provided
          if (filters.status && filters.status.length > 0) {
            queryBuilder.whereIn("wt.status", filters.status);
          }

          // Apply priority filter if provided (case-insensitive comparison)
          if (filters.priority && filters.priority.length > 0) {
            queryBuilder.where(function() {
              this.whereRaw(
                "LOWER(wt.priority) IN (" + filters.priority!.map(() => "?").join(", ") + ")",
                filters.priority!.map(p => p.toLowerCase())
              );
            });
          }

          // Apply due date filter if provided
          if (filters.dueDateStart) {
            queryBuilder.where("wt.due_date", ">=", toPlainDate(filters.dueDateStart));
          }

          if (filters.dueDateEnd) {
            queryBuilder.where("wt.due_date", "<=", toPlainDate(filters.dueDateEnd));
          }

          // Apply created-date ("date entered") filter if provided. created_at is a full
          // timestamp, so compare against the raw ISO bounds (not toPlainDate, which would
          // truncate the time-of-day and drop rows created later on the end day).
          if (filters.createdAtStart) {
            queryBuilder.where("wt.created_at", ">=", filters.createdAtStart);
          }
          if (filters.createdAtEnd) {
            queryBuilder.where("wt.created_at", "<=", filters.createdAtEnd);
          }

          // Apply closed filter if provided
          if (filters.isClosed !== undefined) {
            if (filters.isClosed) {
              queryBuilder.whereIn("wt.status", ["completed", "cancelled", "canceled"]);
            } else if (!isAccountingScope) {
              queryBuilder.whereNotIn("wt.status", ["completed", "cancelled", "canceled"]);
            }
          }

          // Apply execution ID filter if provided
          if (filters.executionId) {
            queryBuilder.where("wt.execution_id", filters.executionId);
          }

          // Apply search filter if provided
          if (filters.search) {
            const searchTerm = `%${filters.search}%`;
            queryBuilder.where(function() {
              this.where("wt.title", 'ilike', searchTerm)
                .orWhere("wt.description", 'ilike', searchTerm);
            });
          }

          // Apply hidden filter if provided (accounting scope already excludes hidden when openOnly)
          if (!isAccountingScope) {
            if (filters.includeHidden !== undefined) {
              if (!filters.includeHidden) {
                queryBuilder.where(function() {
                  this.where("wt.is_hidden", false)
                    .orWhereNull("wt.is_hidden");
                });
              }
            } else {
              // Default behavior: exclude hidden tasks
              queryBuilder.where(function() {
                this.where("wt.is_hidden", false)
                  .orWhereNull("wt.is_hidden");
              });
            }
          }
        });

      // The shared access rule on top of the assignment filter for non-accounting queries
      // (accounting scope already applies applyWorkflowTaskAccess inside applyAccountingExceptionScope).
      if (!isAccountingScope) {
        applyWorkflowTaskAccess(workflowTasksQuery, subject);
      }

      const workflowTasks = await workflowTasksQuery;

      // Resolve client display names for tasks carrying alga_client_id without client_name.
      const missingClientIds = Array.from(
        new Set(
          workflowTasks
            .map((task: WorkflowTaskData) => {
              const ctx = task.context_data;
              if (!ctx || typeof ctx !== 'object') return null;
              if (typeof ctx.client_name === 'string' && ctx.client_name.trim()) return null;
              return typeof ctx.alga_client_id === 'string' && ctx.alga_client_id.trim()
                ? ctx.alga_client_id.trim()
                : null;
            })
            .filter((id: string | null): id is string => Boolean(id))
        )
      );

      const clientNamesById = new Map<string, string>();
      if (missingClientIds.length > 0) {
        const clientRows = await scopedDb.table('clients')
          .whereIn('client_id', missingClientIds)
          .select('client_id', 'client_name');
        for (const row of clientRows as Array<{ client_id: string; client_name?: string | null }>) {
          if (row.client_name) {
            clientNamesById.set(row.client_id, row.client_name);
          }
        }
      }

      return { workflowTasks, clientNamesById };
    });

    // Convert to activities
    const activities = workflowTasks.map((task: WorkflowTaskData) => {
      const activity = workflowTaskToActivity(task);
      if (!activity.clientName && activity.clientId) {
        const resolved = clientNamesById.get(activity.clientId);
        if (resolved) {
          activity.clientName = resolved;
        }
      }
      return activity;
    });

    return activities;
  } catch (error) {
    console.error("Error fetching workflow task activities:", error);
    return [];
  }
}
