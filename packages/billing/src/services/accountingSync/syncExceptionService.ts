import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import logger from '@alga-psa/core/logger';
import { resolveMspAdminRoleId, tenantDb } from '@alga-psa/db';
import {
  OPEN_EXCEPTION_STATUSES,
  accountingProviderLabel,
  applyAccountingExceptionScope,
  isAccountingExceptionProvider,
} from '@shared/workflow/persistence/accountingExceptionScope';
import type {
  AccountingExceptionCountOptions,
  SyncExceptionContextResolver,
  SyncExceptionInput,
  SyncExceptionRecordLinks,
  SyncExceptionScopeOptions,
  SyncExceptionService,
  SyncExceptionType,
} from './syncExceptions.types';

export { OPEN_EXCEPTION_STATUSES };

/**
 * Files sync exceptions as system workflow tasks in the existing task inbox
 * (task definitions from migration 20260611100200). Deduplicated: one OPEN
 * task per (type, adapter_type, realm, dedupe_key) — repeat occurrences update
 * the task's context without spamming the inbox or stripping active claims.
 */

type TaskContext = Record<string, unknown>;

const CLOSED_EXCEPTION_STATUSES = ['completed', 'cancelled', 'canceled'];

/**
 * Assigned in place of the MSP Admin role when that cannot be resolved. No role has the nil
 * UUID, so the task is closed to everyone, whereas an unassigned one is open to every
 * internal user. A later occurrence with a resolvable role replaces it.
 */
export const SEALED_ROLE_ID = '00000000-0000-0000-0000-000000000000';
const SEALED_ROLES = JSON.stringify([SEALED_ROLE_ID]);

/** `cause` says why there is no `roleId`. Not a union: some compiles lack strictNullChecks. */
interface AdminRoleLookup {
  roleId: string | null;
  lookupFailed?: boolean;
  cause?: string;
}

function dedupeKey(entityType: string, entityId: string): string {
  return `${entityType}:${entityId}`;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function uniqueNonEmpty(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const val = nonEmptyString(raw);
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

/** Validate MSP-relative paths only; reject protocol-relative or external URLs. */
export function sanitizeRelativeMspHref(href: unknown): string | null {
  const value = nonEmptyString(href);
  if (!value) return null;
  if (!value.startsWith('/msp/') || value.startsWith('//')) return null;
  return value;
}

export function buildAccountingSettingsHref(adapterType?: string | null): string {
  if (adapterType === 'xero') {
    return '/msp/settings?tab=integrations&category=accounting&accounting_integration=xero';
  }
  if (adapterType === 'quickbooks_online') {
    return '/msp/settings?tab=integrations&category=accounting&accounting_integration=qbo';
  }
  return '/msp/settings?tab=integrations&category=accounting';
}

function sanitizeRecordLinks(
  raw: unknown,
  adapterType?: string | null,
  algaClientId?: string | null,
  algaInvoiceId?: string | null,
  batchId?: string | null,
): SyncExceptionRecordLinks {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const clientHref =
    sanitizeRelativeMspHref(input.client_href) ??
    (algaClientId ? sanitizeRelativeMspHref(`/msp/clients/${encodeURIComponent(algaClientId)}`) : null);
  const invoiceHref =
    sanitizeRelativeMspHref(input.invoice_href) ??
    (algaInvoiceId ? sanitizeRelativeMspHref(`/msp/invoices/${encodeURIComponent(algaInvoiceId)}`) : null);
  const batchHref =
    sanitizeRelativeMspHref(input.batch_href) ??
    (batchId ? sanitizeRelativeMspHref(`/msp/billing?tab=accounting-exports&batchId=${encodeURIComponent(batchId)}`) : null);
  const settingsHref =
    sanitizeRelativeMspHref(input.settings_href) ?? buildAccountingSettingsHref(adapterType);

  return {
    ...(clientHref ? { client_href: clientHref } : {}),
    ...(invoiceHref ? { invoice_href: invoiceHref } : {}),
    ...(batchHref ? { batch_href: batchHref } : {}),
    settings_href: settingsHref,
  };
}

/**
 * Clean human-readable fallback text stored in `context_data.details` for
 * REST/mobile consumers and generic form renderers (never raw JSON dumps).
 */
function buildReadableDetails(input: SyncExceptionInput, ctx: TaskContext): string {
  const parts: string[] = [];
  const whatHappened = nonEmptyString(ctx.what_happened);
  const impact = nonEmptyString(ctx.impact);
  const nextStep = nonEmptyString(ctx.next_step);

  if (whatHappened) parts.push(whatHappened);
  if (impact) parts.push(`Impact: ${impact}`);
  if (nextStep) parts.push(`Next step: ${nextStep}`);

  if (parts.length > 0) {
    return parts.join('\n\n');
  }

  const explicitDetails = nonEmptyString(input.context.details);
  if (explicitDetails) return explicitDetails;

  const explicitMessage = nonEmptyString(input.context.message);
  if (explicitMessage) return explicitMessage;

  return input.title;
}

function isSameDismissedVersion(
  incoming: TaskContext,
  closed: { context_data?: TaskContext | null; completed_at?: string | null; updated_at?: string | null },
): boolean {
  const closedCtx = closed.context_data && typeof closed.context_data === 'object' ? closed.context_data : {};
  const incomingToken = nonEmptyString(incoming.external_sync_token);
  const closedToken = nonEmptyString(closedCtx.external_sync_token);

  if (incomingToken && closedToken) {
    return incomingToken === closedToken;
  }

  const incomingVersionAt = nonEmptyString(incoming.external_updated_at) ?? nonEmptyString(incoming.occurred_at);
  const closedVersionAt = nonEmptyString(closedCtx.external_updated_at) ?? nonEmptyString(closedCtx.occurred_at);

  if (incomingVersionAt && closedVersionAt) {
    if (incomingVersionAt === closedVersionAt) {
      return true;
    }
    const incomingMs = Date.parse(incomingVersionAt);
    const closedMs = Date.parse(closedVersionAt);
    if (Number.isFinite(incomingMs) && Number.isFinite(closedMs)) {
      return incomingMs <= closedMs;
    }
  }

  if (incomingVersionAt) {
    const incomingMs = Date.parse(incomingVersionAt);
    const completedAtRaw = closed.completed_at ?? closed.updated_at;
    const completedMs = completedAtRaw ? Date.parse(String(completedAtRaw)) : NaN;
    if (Number.isFinite(incomingMs) && Number.isFinite(completedMs)) {
      return incomingMs <= completedMs;
    }
  }

  return false;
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
   * built-in MSP Admin role (`system_role_key = 'msp_admin'`). Name matching is never used
   * because the client portal also has an "Admin" role and MSP roles may be renamed.
   * Only a found role is cached; anything else is looked up again next time.
   */
  private getAdminRole(): Promise<AdminRoleLookup> {
    if (!this.adminRolePromise) {
      this.adminRolePromise = resolveMspAdminRoleId(this.knex, this.tenantId)
        .then(
          (roleId): AdminRoleLookup => roleId
            ? { roleId }
            : { roleId: null, cause: 'no MSP Admin role with system_role_key=msp_admin' },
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

  private applyScopeToTaskQuery(
    query: Knex.QueryBuilder,
    scope?: SyncExceptionScopeOptions,
  ): Knex.QueryBuilder {
    const realms = uniqueNonEmpty([scope?.targetRealm, ...(scope?.realmAliases ?? [])]);
    if (realms.length > 0) {
      const placeholders = realms.map(() => '?').join(', ');
      query.whereRaw(`context_data->>'realm' IN (${placeholders})`, realms);
    }

    const adapterType = nonEmptyString(scope?.adapterType);
    if (adapterType) {
      query.where(function () {
        this.whereRaw("context_data->>'adapter_type' = ?", [adapterType]);
        if (realms.length > 0) {
          const placeholders = realms.map(() => '?').join(', ');
          this.orWhere(function () {
            this.whereRaw("(context_data->>'adapter_type' IS NULL OR context_data->>'adapter_type' = '')")
              .whereRaw(`context_data->>'realm' IN (${placeholders})`, realms);
          });
        }
      });
    }

    return query;
  }

  private openTaskQuery(
    type: SyncExceptionType,
    entityType: string,
    entityId: string,
    scope?: SyncExceptionScopeOptions,
  ) {
    const query = this.scopedDb().table('workflow_tasks')
      .where({
        task_definition_type: 'system',
        system_task_definition_task_type: type
      })
      .whereIn('status', [...OPEN_EXCEPTION_STATUSES])
      .whereRaw("context_data->>'dedupe_key' = ?", [dedupeKey(entityType, entityId)]);
    return this.applyScopeToTaskQuery(query, scope);
  }

  private closedTaskQuery(
    type: SyncExceptionType,
    entityType: string,
    entityId: string,
    scope?: SyncExceptionScopeOptions,
  ) {
    const query = this.scopedDb().table('workflow_tasks')
      .where({
        task_definition_type: 'system',
        system_task_definition_task_type: type
      })
      .whereIn('status', CLOSED_EXCEPTION_STATUSES)
      .whereRaw("context_data->>'dedupe_key' = ?", [dedupeKey(entityType, entityId)]);
    return this.applyScopeToTaskQuery(query, scope);
  }

  /**
   * Updates every open task for the entity+provider+realm, or files one. With `mergeContext`,
   * each open task gets its own stored context merged with the incoming one, so no task's
   * evidence is lost or copied onto another.
   */
  async createOrUpdate(
    input: SyncExceptionInput,
    mergeContext?: (previous: TaskContext, incoming: TaskContext) => TaskContext,
  ): Promise<{ created: boolean }> {
    const nowIso = new Date().toISOString();
    const adapterType = nonEmptyString(input.context.adapter_type);
    const realm = nonEmptyString(input.context.realm);
    const providerLabel =
      nonEmptyString(input.context.provider_label) ??
      (adapterType ? accountingProviderLabel(adapterType) : null);
    const algaClientId = nonEmptyString(input.context.alga_client_id);
    const algaInvoiceId =
      nonEmptyString(input.context.alga_invoice_id) ??
      (input.entityType === 'invoice' ? nonEmptyString(input.entityId) : null);
    const batchId = nonEmptyString(input.context.batch_id);
    const recordLinks = sanitizeRecordLinks(
      input.context.record_links,
      adapterType,
      algaClientId,
      algaInvoiceId,
      batchId,
    );

    const baseContextData: TaskContext = {
      dedupe_key: dedupeKey(input.entityType, input.entityId),
      entity_type: input.entityType,
      entity_id: input.entityId,
      message: input.title,
      ...input.context,
      ...(adapterType ? { adapter_type: adapterType } : {}),
      ...(providerLabel ? { provider_label: providerLabel } : {}),
      ...(realm ? { realm } : {}),
      record_links: recordLinks,
      first_seen_at: nonEmptyString(input.context.first_seen_at) ?? nowIso,
      last_seen_at: nowIso,
    };
    baseContextData.details = buildReadableDetails(input, baseContextData);

    const taskScope: SyncExceptionScopeOptions = {
      adapterType,
      targetRealm: realm,
    };

    const openTasks = () => this.openTaskQuery(input.type, input.entityType, input.entityId, taskScope);
    const existing: Array<{ task_id: string; context_data: TaskContext; created_at?: string | Date | null }> =
      await openTasks().select('task_id', 'context_data', 'created_at');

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
      // Preserve status (claimed stays claimed), claimed_by, claimed_at, assigned_users.
      const changes = {
        // Repairs tasks that were filed against the wrong "Admin" role.
        ...(keepRoles ? {} : { assigned_roles: assignedRoles }),
        title: input.title,
        updated_at: nowIso
      };

      for (const task of existing) {
        const prev = task.context_data && typeof task.context_data === 'object' ? task.context_data : {};
        const preservedFirstSeen =
          nonEmptyString(prev.first_seen_at) ??
          (task.created_at instanceof Date ? task.created_at.toISOString() : nonEmptyString(task.created_at)) ??
          nowIso;
        const incomingWithFirstSeen: TaskContext = {
          ...baseContextData,
          first_seen_at: preservedFirstSeen,
          last_seen_at: nowIso,
        };
        const nextContext = mergeContext
          ? mergeContext(prev, incomingWithFirstSeen)
          : incomingWithFirstSeen;
        if (adapterType && !nonEmptyString(nextContext.adapter_type)) {
          nextContext.adapter_type = adapterType;
        }
        await openTasks().where({ task_id: task.task_id }).update({
          ...changes,
          context_data: JSON.stringify(nextContext)
        });
      }

      if (keepRoles) {
        await openTasks()
          .whereRaw("(assigned_roles IS NULL OR assigned_roles IN ('null'::jsonb, '[]'::jsonb))")
          .update({ assigned_roles: assignedRoles });
      }
      return { created: false };
    }

    // Overlap-window suppression: when an operator dismisses/completes an unmapped external
    // payment exception and the next sync cycle re-polls the same unchanged payment within
    // CURSOR_OVERLAP_MS, do not file a duplicate task. If the provider payment genuinely
    // changed later (new SyncToken / updated timestamp), open a new task.
    if (input.type === 'accounting_sync_unmapped_payment' && input.entityType === 'external_payment') {
      const latestClosed = await this.closedTaskQuery(input.type, input.entityType, input.entityId, taskScope)
        .orderByRaw('COALESCE(completed_at, updated_at) DESC')
        .first<{ task_id: string; context_data: TaskContext; completed_at?: string | null; updated_at?: string | null } | undefined>(
          'task_id',
          'context_data',
          'completed_at',
          'updated_at'
        );
      if (latestClosed && isSameDismissedVersion(baseContextData, latestClosed)) {
        return { created: false };
      }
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
      context_data: JSON.stringify(baseContextData),
      created_at: nowIso,
      updated_at: nowIso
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
    type: SyncExceptionType,
    entityType: string,
    entityId: string,
    resolveContextOrScope?: SyncExceptionContextResolver | SyncExceptionScopeOptions,
    explicitScope?: SyncExceptionScopeOptions,
  ): Promise<void> {
    const resolveContext =
      typeof resolveContextOrScope === 'function' ? resolveContextOrScope : undefined;
    const scope =
      typeof resolveContextOrScope === 'function' ? explicitScope : resolveContextOrScope;

    const query = this.openTaskQuery(type, entityType, entityId, scope);
    if (!resolveContext) {
      await query.update({
        status: 'completed',
        completed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return;
    }

    // Callers that merge or resolve observation-specific context serialize
    // both operations on the same entity in their enclosing transaction.
    const tasks = await query.clone().select('task_id', 'context_data');
    for (const task of tasks) {
      const result = resolveContext(task.context_data);
      if (!result) continue;
      const nowIso = new Date().toISOString();
      await query.clone().where({ task_id: task.task_id }).update({
        ...(result.complete ? { status: 'completed', completed_at: nowIso } : {}),
        context_data: JSON.stringify(result.context),
        updated_at: nowIso,
      });
    }
  }

  /**
   * Open exception count for the health panel.
   * Accepts either a legacy `targetRealm` string or full scoped options (provider, realm, aliases, subject).
   */
  async countOpen(targetOrOptions?: string | AccountingExceptionCountOptions): Promise<number> {
    const options: AccountingExceptionCountOptions =
      typeof targetOrOptions === 'string'
        ? { targetRealm: targetOrOptions }
        : (targetOrOptions ?? {});

    const adapterType =
      options.adapterType && isAccountingExceptionProvider(options.adapterType)
        ? options.adapterType
        : undefined;

    const query = this.scopedDb().table('workflow_tasks');
    applyAccountingExceptionScope(
      query,
      {
        adapterType,
        targetRealm: options.targetRealm,
        realmAliases: options.realmAliases,
        providerOwnedRealms: options.providerOwnedRealms,
        openOnly: options.openOnly ?? true,
      },
      options.subject,
    );
    const row = await query
      .count<{ count: string }[]>('* as count')
      .first();

    return Number(row?.count ?? 0);
  }
}
