import type { Knex } from 'knex';
import {
  applyWorkflowTaskAccess,
  OPEN_STATUSES,
  type WorkflowTaskSubject,
} from './workflowTaskAccess';
import {
  ACCOUNTING_EXCEPTION_TASK_TYPES,
  type AccountingExceptionProvider,
} from './accountingExceptionLinks';

export {
  ACCOUNTING_EXCEPTION_TASK_TYPES,
  ACCOUNTING_EXCEPTIONS_CHANGED_EVENT,
  ACCOUNTING_EXCEPTIONS_TASK_SCOPE,
  ACCOUNTING_EXCEPTIONS_URL_SCOPE,
  accountingProviderLabel,
  buildAccountingExceptionsActivitiesHref,
  isAccountingExceptionProvider,
  isAccountingExceptionTaskType,
} from './accountingExceptionLinks';
export type {
  AccountingExceptionProvider,
  AccountingExceptionTaskType,
} from './accountingExceptionLinks';

/** `in_progress` is not written today, but historical rows may still carry it. */
export const OPEN_EXCEPTION_STATUSES = [
  ...OPEN_STATUSES,
  'in_progress',
] as const;

export interface AccountingExceptionScopeFilter {
  adapterType?: AccountingExceptionProvider;
  targetRealm?: string;
  /** Xero connection id + uniquely owned xeroTenantId aliases for historical rows. */
  realmAliases?: string[];
  /**
   * Realms/connections known to belong to `adapterType`, used only when legacy
   * rows lack `context_data.adapter_type`. Pass `[]` to disable legacy fallback.
   */
  providerOwnedRealms?: string[];
  /** When true (default for Open exceptions), constrain to OPEN_EXCEPTION_STATUSES and non-hidden rows. */
  openOnly?: boolean;
  /** Optional SQL table alias (e.g. `'wt'` for `workflow_tasks as wt`). */
  tableAlias?: string;
}

function uniqueNonEmpty(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Shared SQL predicate for accounting sync exception tasks.
 *
 * Used by `WorkflowTaskSyncExceptionService.countOpen`, `getAccountingSyncHealth`,
 * and `fetchWorkflowTaskActivities` so the open-exception count, bell notifications,
 * and User Activities drilldown always agree on which tasks are in scope.
 */
export function applyAccountingExceptionScope<TQuery extends Knex.QueryBuilder>(
  query: TQuery,
  scope: AccountingExceptionScopeFilter = {},
  subject?: WorkflowTaskSubject,
): TQuery {
  const col = (name: string) => (scope.tableAlias ? `${scope.tableAlias}.${name}` : name);
  const contextCol = col('context_data');

  query.where(col('task_definition_type'), 'system');
  query.whereIn(col('system_task_definition_task_type'), [...ACCOUNTING_EXCEPTION_TASK_TYPES]);

  if (scope.openOnly !== false) {
    query.whereIn(col('status'), [...OPEN_EXCEPTION_STATUSES]);
    query.where(function () {
      this.where(col('is_hidden'), false).orWhereNull(col('is_hidden'));
    });
  }

  const targetRealms = uniqueNonEmpty([scope.targetRealm, ...(scope.realmAliases ?? [])]);
  if (targetRealms.length > 0) {
    const placeholders = targetRealms.map(() => '?').join(', ');
    query.whereRaw(`??->>'realm' IN (${placeholders})`, [contextCol, ...targetRealms]);
  }

  if (scope.adapterType) {
    const legacyRealms =
      scope.providerOwnedRealms !== undefined
        ? uniqueNonEmpty(scope.providerOwnedRealms)
        : targetRealms;
    query.where(function () {
      this.whereRaw("??->>'adapter_type' = ?", [contextCol, scope.adapterType!]);
      if (legacyRealms.length > 0) {
        const placeholders = legacyRealms.map(() => '?').join(', ');
        this.orWhere(function () {
          this.whereRaw("(??->>'adapter_type' IS NULL OR ??->>'adapter_type' = '')", [contextCol, contextCol])
            .whereRaw(`??->>'realm' IN (${placeholders})`, [contextCol, ...legacyRealms]);
        });
      }
    });
  }

  if (subject) {
    applyWorkflowTaskAccess(query, subject);
  }

  return query;
}
