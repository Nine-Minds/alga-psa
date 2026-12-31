import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { ALGAPAY_ACCOUNTING_OPERATIONS } from './accountingSync.types';
import type {
  AccountingSyncOperation,
  EnqueueSyncOperationInput,
  SyncOperationType
} from './accountingSync.types';

/** Failed ops retry until this many attempts, then become 'skipped' (terminal). */
export const MAX_OP_ATTEMPTS = 5;

const TABLE = 'accounting_sync_operations';

export function collectAdjustmentOriginalHolds(payloads: AccountingSyncOperation['payload'][]) {
  const heldInvoices = new Set<string>();
  const heldPayments = new Set<string>();
  for (const payload of payloads) {
    const source = payload?.source as { invoiceId?: unknown; paymentId?: unknown } | undefined;
    if (typeof source?.invoiceId === 'string') heldInvoices.add(source.invoiceId);
    if (typeof source?.paymentId === 'string') heldPayments.add(source.paymentId);
  }
  return { heldInvoices, heldPayments };
}

export class SyncOperationsRepository {
  constructor(private readonly knex: Knex) {}

  private table<Row extends object = Record<string, unknown>>(tenant: string) {
    return tenantDb(this.knex, tenant).table<Row>(TABLE);
  }

  /**
   * Enqueue an operation. Deduplicates: while a pending op exists for the same
   * tenant + operation + entity + target realm, the existing op is returned
   * instead of inserting a duplicate. The realm is part of the identity — the
   * same local entity queued against two QuickBooks companies is two distinct
   * operations, never collapsed into one.
   */
  async enqueue(input: EnqueueSyncOperationInput): Promise<AccountingSyncOperation> {
    // Atomic, idempotent enqueue. The partial unique index
    // `accounting_sync_operations_pending_unique` guarantees at most one pending
    // op per (tenant, adapter, operation, entity, realm). Rather than SELECT then
    // INSERT — which races: two concurrent callers both see no existing row and
    // the loser's INSERT hits the unique constraint — we INSERT ... ON CONFLICT
    // DO NOTHING and, on conflict, reuse the winner's pending row. Both callers
    // return the same single pending operation; neither throws.
    const inserted = await this.table<AccountingSyncOperation>(input.tenant)
      .insert({
        tenant: input.tenant,
        adapter_type: input.adapterType,
        target_realm: input.targetRealm,
        operation: input.operation,
        alga_entity_type: input.algaEntityType,
        alga_entity_id: input.algaEntityId,
        status: 'pending',
        attempts: 0,
        payload: input.payload ?? null
      })
      // Match the partial expression index exactly (columns, COALESCE, predicate)
      // so Postgres uses it as the conflict arbiter.
      .onConflict(
        this.knex.raw(
          "(tenant, adapter_type, operation, alga_entity_type, alga_entity_id, COALESCE(target_realm, '')) WHERE status = 'pending'"
        ) as unknown as string
      )
      .ignore()
      .returning('*');

    if (inserted.length > 0) {
      return inserted[0];
    }

    // Lost the race (or a pending op already existed): the INSERT was a no-op.
    // The conflicting row is committed by the time this statement returns, so
    // reuse it. This is the deduplication contract.
    const existing = await this.findExistingPending(input);
    if (existing) {
      return existing;
    }

    // Defensive: the pending row changed status between our INSERT and this
    // SELECT (e.g. it was picked up and marked in_progress). Retry the insert
    // once — there is now no pending row to conflict with.
    const [retry] = await this.table<AccountingSyncOperation>(input.tenant)
      .insert({
        tenant: input.tenant,
        adapter_type: input.adapterType,
        target_realm: input.targetRealm,
        operation: input.operation,
        alga_entity_type: input.algaEntityType,
        alga_entity_id: input.algaEntityId,
        status: 'pending',
        attempts: 0,
        payload: input.payload ?? null
      })
      .onConflict(
        this.knex.raw(
          "(tenant, adapter_type, operation, alga_entity_type, alga_entity_id, COALESCE(target_realm, '')) WHERE status = 'pending'"
        ) as unknown as string
      )
      .ignore()
      .returning('*');

    if (retry) {
      return retry;
    }

    // A new pending row raced in during the retry window; return it.
    const afterRetry = await this.findExistingPending(input);
    if (afterRetry) {
      return afterRetry;
    }

    throw new Error(
      `Failed to enqueue accounting sync operation for entity ${input.algaEntityId} (${input.operation}) in realm ${String(input.targetRealm)}: no row was inserted and none is pending.`
    );
  }

  private async findExistingPending(
    input: EnqueueSyncOperationInput
  ): Promise<AccountingSyncOperation | undefined> {
    const query = this.table<AccountingSyncOperation>(input.tenant)
      .where({
        adapter_type: input.adapterType,
        operation: input.operation,
        alga_entity_type: input.algaEntityType,
        alga_entity_id: input.algaEntityId,
        status: 'pending'
      });

    // Match the index's COALESCE(target_realm, '') semantics so a null realm
    // is looked up correctly rather than via `= NULL` (which never matches).
    if (input.targetRealm === null || input.targetRealm === undefined) {
      query.whereNull('target_realm');
    } else {
      query.andWhere({ target_realm: input.targetRealm });
    }

    return query.first();
  }

  /**
   * A prerequisite is an original financial export. Keep its history as
   * evidence even after a terminal outcome. Callers serialize scheduling
   * on the original invoice row.
   */
  async ensureOriginalExport(input: EnqueueSyncOperationInput, schedule: boolean): Promise<AccountingSyncOperation | undefined> {
    const identity = {
      adapter_type: input.adapterType,
      target_realm: input.targetRealm,
      operation: input.operation,
      alga_entity_type: input.algaEntityType,
      alga_entity_id: input.algaEntityId,
    };
    const existing = await this.table<AccountingSyncOperation>(input.tenant)
      .where(identity).orderBy('created_at', 'desc').first();
    if (existing || !schedule) return existing;

    const [inserted] = await this.table<AccountingSyncOperation>(input.tenant).insert({
      tenant: input.tenant,
      ...identity,
      status: 'pending',
      attempts: 0,
      payload: input.payload ?? null,
    }).onConflict().ignore().returning('*');
    return inserted ?? this.findExistingPending(input);
  }

  /** Read the delivery fence without evaluating mappings or scheduling work. */
  async readAdjustmentOriginalHolds(tenant: string, adapterType: string, targetRealm: string) {
    const payloads = await this.table<AccountingSyncOperation>(tenant)
      .where({ adapter_type: adapterType, target_realm: targetRealm, status: 'pending' })
      .whereIn('operation', ALGAPAY_ACCOUNTING_OPERATIONS)
      .pluck('payload') as AccountingSyncOperation['payload'][];
    return collectAdjustmentOriginalHolds(payloads);
  }

  async setDependencyReason(tenant: string, opId: string, reason: string | null): Promise<void> {
    await this.table(tenant).where({ op_id: opId, status: 'pending' })
      .update({ last_error: reason });
  }

  async skipRepresentedOperation(tenant: string, opId: string): Promise<void> {
    await this.table(tenant).where({ op_id: opId, status: 'pending' })
      .update({
        status: 'skipped', processed_at: this.knex.fn.now(),
        last_error: 'Owned by an AlgaPay adjustment accounting effect',
      });
  }

  async listPending(
    tenant: string,
    adapterType: string,
    options: { operation?: SyncOperationType; targetRealm?: string; limit?: number } = {}
  ): Promise<AccountingSyncOperation[]> {
    const query = this.table<AccountingSyncOperation>(tenant)
      .where({ adapter_type: adapterType, status: 'pending' })
      .orderBy('created_at', 'asc');

    if (options.operation) {
      query.andWhere({ operation: options.operation });
    }
    if (options.targetRealm !== undefined) {
      // Realm-exact: an operation was enqueued against one immutable target
      // realm and may only drain in a cycle for that same realm. Legacy
      // null-realm ops never match; migration backfills or retires them.
      query.andWhere({ target_realm: options.targetRealm });
    }
    if (options.limit) {
      query.limit(options.limit);
    }

    return query;
  }

  async markInProgress(tenant: string, opId: string): Promise<boolean> {
    const claimed = await this.table(tenant)
      .where({ op_id: opId, status: 'pending' })
      .update({ status: 'in_progress' });
    return claimed > 0;
  }

  async markDone(tenant: string, opId: string): Promise<void> {
    await this.table(tenant)
      .where({ op_id: opId })
      .update({ status: 'done', processed_at: this.knex.fn.now(), last_error: null });
  }

  /**
   * Record a failure. Until MAX_OP_ATTEMPTS the op returns to 'pending' for the
   * next cycle; at the cap it becomes 'skipped' (terminal) and the caller files
   * an exception. Returns the resulting status.
   */
  async markFailed(tenant: string, opId: string, error: string): Promise<'pending' | 'skipped'> {
    const row = await this.table<AccountingSyncOperation>(tenant)
      .where({ op_id: opId })
      .first();

    const attempts = (row?.attempts ?? 0) + 1;
    const nextStatus = attempts >= MAX_OP_ATTEMPTS ? 'skipped' : 'pending';

    await this.table(tenant)
      .where({ op_id: opId })
      .update({
        status: nextStatus,
        attempts,
        last_error: error,
        processed_at: nextStatus === 'skipped' ? this.knex.fn.now() : null
      });

    return nextStatus;
  }

  async markFailedTerminal(tenant: string, opId: string, error: string): Promise<'failed'> {
    const row = await this.table<AccountingSyncOperation>(tenant)
      .where({ op_id: opId })
      .first();

    await this.table(tenant)
      .where({ op_id: opId })
      .update({
        status: 'failed',
        attempts: (row?.attempts ?? 0) + 1,
        last_error: error,
        processed_at: this.knex.fn.now()
      });

    return 'failed';
  }

  /**
   * Mark pending ops done because the work happened elsewhere (e.g. a manual
   * export batch covered queued invoice exports). Realm-exact: work delivered
   * into one target realm only satisfies ops queued against that same realm —
   * a manual batch for company A must not retire a pending export for company
   * B. A null realm satisfies only legacy null-realm ops. Returns affected count.
   */
  async satisfyPending(
    tenant: string,
    adapterType: string,
    operation: SyncOperationType,
    algaEntityIds: string[],
    targetRealm: string | null
  ): Promise<number> {
    if (algaEntityIds.length === 0) {
      return 0;
    }

    const query = this.table(tenant)
      .where({ adapter_type: adapterType, operation, status: 'pending' })
      .whereIn('alga_entity_id', algaEntityIds);

    if (targetRealm === null) {
      query.whereNull('target_realm');
    } else {
      query.andWhere({ target_realm: targetRealm });
    }

    return query.update({ status: 'done', processed_at: this.knex.fn.now(), last_error: null });
  }

  /**
   * Retire queued work that must never reach the provider — the entity was
   * deliberately unlinked in AlgaPSA only. 'skipped' is the existing terminal
   * status for work that will not be delivered, and the reason is stored on
   * `last_error` so the errored-ops list explains itself. Adapter- and
   * realm-agnostic on purpose: the entity is leaving the integration entirely,
   * so every pending push for it goes, whichever realm queued it.
   */
  async skipPending(
    tenant: string,
    operations: SyncOperationType[],
    algaEntityType: string,
    algaEntityIds: string[],
    reason: string
  ): Promise<number> {
    if (algaEntityIds.length === 0 || operations.length === 0) {
      return 0;
    }

    return this.table(tenant)
      .whereIn('operation', operations)
      .where({ alga_entity_type: algaEntityType })
      .whereIn('alga_entity_id', algaEntityIds)
      .whereIn('status', ['pending', 'in_progress'])
      .update({ status: 'skipped', processed_at: this.knex.fn.now(), last_error: reason });
  }

  async countByStatus(
    tenant: string,
    adapterType: string,
    targetRealm?: string | null
  ): Promise<Record<string, number>> {
    const query = this.table(tenant).where({ adapter_type: adapterType })
      .whereNotIn('operation', ALGAPAY_ACCOUNTING_OPERATIONS);

    // Organisation-scoped when a realm is supplied: another company's op counts
    // must not appear in this organisation's health.
    if (targetRealm !== undefined) {
      if (targetRealm === null) {
        query.whereNull('target_realm');
      } else {
        query.andWhere({ target_realm: targetRealm });
      }
    }

    const rows = await query
      .select('status')
      .count<{ status: string; count: string }[]>('* as count')
      .groupBy('status');

    return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
  }

  /**
   * Terminal failures ('skipped' + 'failed'), newest first. Scoped exactly like
   * countByStatus (tenant, adapter type, optional realm) so the list and the
   * "Errored ops" badge always agree. `limit` follows listPending.
   */
  async listErrored(
    tenant: string,
    adapterType: string,
    targetRealm?: string | null,
    options: { limit?: number } = {}
  ): Promise<AccountingSyncOperation[]> {
    const query = this.table<AccountingSyncOperation>(tenant)
      .where({ adapter_type: adapterType })
      .whereIn('status', ['skipped', 'failed'])
      .orderBy('created_at', 'desc');

    if (targetRealm !== undefined) {
      if (targetRealm === null) {
        query.whereNull('target_realm');
      } else {
        query.andWhere({ target_realm: targetRealm });
      }
    }
    if (options.limit) {
      query.limit(options.limit);
    }

    return query;
  }

  async getById(tenant: string, opId: string): Promise<AccountingSyncOperation | undefined> {
    return this.table<AccountingSyncOperation>(tenant).where({ op_id: opId }).first();
  }
}
