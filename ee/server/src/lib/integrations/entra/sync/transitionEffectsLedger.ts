import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { compareCanonical, normalizeEntraId } from '../ownership/criteria';
import {
  ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
  acquireEntraIdentityTransitionLock,
  lockAndValidateManagedDirectoryMappings,
  normalizeJsonbObject,
  selectCanonicalEntraLinkForUpdate,
} from './transitionCommitGuards';
import {
  ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
  entraCoManagedSeatTransitionEffectHandler,
  registerEntraCoManagedContactAuthorityGuard,
} from './coManagedSeatTransitionEffect';
import {
  ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
  entraClientPortalTransitionEffectHandler,
} from './clientPortalTransitionEffect';
import {
  ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
  type EntraLegacyCoManagedSeatReviewStatus,
  type EntraLegacyCoManagedSeatReviewTriggerKind,
} from './legacyCoManagedSeatReview';

export type EntraTransitionEffectKind =
  | 'join'
  | 'same_owner'
  | 'transfer'
  | 'exclusion'
  | 'departure'
  | 'return';

export type EntraTransitionEffectPhase = 'block' | 'enable';

export type EntraTransitionEffectStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_ATTEMPTS = 5;
export const DEFAULT_ENTRA_TRANSITION_EFFECT_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_BACKOFF_EXPONENT = 7;
export const DEFAULT_ENTRA_TRANSITION_EFFECT_IN_PROGRESS_LEASE_MS = 5 * 60_000;
export const DEFAULT_ENTRA_TRANSITION_EFFECT_DRAIN_MAX_BATCHES = 100;

export interface EntraTransitionEffectPlanContext {
  readonly tenantId: string;
  readonly managedTenantId?: string | null;
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly transitionKind: EntraTransitionEffectKind;
  readonly transitionId?: string | null;
  readonly linkId?: string | null;
  readonly sourceClientId?: string | null;
  readonly sourceContactNameId?: string | null;
  readonly sourceMappingId?: string | null;
  readonly destinationClientId?: string | null;
  readonly destinationContactNameId?: string | null;
  readonly destinationMappingId?: string | null;
  readonly sourceDeactivated?: boolean;
  readonly reason?: string | null;
  readonly snapshotId?: string | null;
  readonly snapshotRevision?: string | null;
  readonly syncRunId?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export interface EntraPlannedTransitionEffect {
  readonly effectType: string;
  readonly phase: EntraTransitionEffectPhase;
  readonly dedupeKey: string;
  readonly payload?: Record<string, unknown>;
  readonly maxAttempts?: number;
}

export interface EntraPersistedTransitionEffect {
  readonly effectId: string;
  readonly tenantId: string;
  readonly transitionId: string | null;
  readonly linkId: string | null;
  readonly managedTenantId: string | null;
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly transitionKind: EntraTransitionEffectKind;
  readonly effectType: string;
  readonly phase: EntraTransitionEffectPhase;
  readonly dedupeKey: string;
  readonly sourceClientId: string | null;
  readonly sourceContactNameId: string | null;
  readonly sourceMappingId: string | null;
  readonly destinationClientId: string | null;
  readonly destinationContactNameId: string | null;
  readonly destinationMappingId: string | null;
  readonly payload: Record<string, unknown>;
  readonly snapshotId: string | null;
  readonly snapshotRevision: string | null;
  readonly syncRunId: string | null;
  readonly status: EntraTransitionEffectStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: string | null;
  readonly lastAttemptedAt: string | null;
  readonly completedAt: string | null;
  readonly lastError: string | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EntraTransitionEffectExecuteContext {
  readonly knex: Knex;
  readonly tenantId: string;
}

export interface EntraTransitionEffectHandler {
  readonly effectType: string;
  plan(context: EntraTransitionEffectPlanContext): readonly EntraPlannedTransitionEffect[];
  /**
   * Optional transaction-scoped read-only precheck (plain `SELECT` / `ACCESS SHARE`
   * only — MUST NEVER take row locks like `FOR UPDATE` / `FOR SHARE`, preserving
   * the canonical 5-stage Entra lock order).
   *
   * Used by `planEffectsInTrx` so transitions without matching cross-boundary
   * state (e.g. non-seat contacts) avoid emitting spurious ledger rows or
   * holding canonical links in `pending_reconciliation`.
   */
  planInTrx?(
    trx: Knex.Transaction,
    context: EntraTransitionEffectPlanContext
  ): Promise<readonly EntraPlannedTransitionEffect[]>;
  /**
   * Executes the persisted cross-boundary side effect outside any open DB transaction.
   *
   * **Idempotency requirement (S10, S11):** Concrete handlers MUST be idempotent
   * under both:
   *   1. **Concurrent redelivery** — an attempt stalls past `inProgressLeaseMs`
   *      and a second worker reclaims and executes the effect while the first
   *      attempt is still in flight (the first attempt's late completion/failure
   *      commit is fenced out by `(status = 'in_progress', attempt_count)`).
   *   2. **Crash-after-side-effect** — the external side effect succeeds, the
   *      worker crashes before `markEffectCompleted` commits, and a subsequent
   *      worker reclaims and re-executes the effect after lease expiry.
   */
  execute(
    effect: EntraPersistedTransitionEffect,
    context: EntraTransitionEffectExecuteContext
  ): Promise<void>;
}

/**
 * Injectable registry for cross-boundary Entra transition effect handlers.
 *
 * Downstream slices register concrete handlers on `defaultEntraTransitionEffectRegistry`:
 *   - S10: portal access block/enable effects
 *   - S11: co-managed invitation withdrawal & seat revocation effects
 */
export class EntraTransitionEffectRegistry {
  private readonly handlers = new Map<string, EntraTransitionEffectHandler>();

  public register(handler: EntraTransitionEffectHandler): void {
    const effectType =
      typeof handler?.effectType === 'string' ? handler.effectType.trim() : '';
    if (!effectType) {
      throw new Error('Entra transition effect handler must define a non-empty effectType.');
    }
    if (typeof handler.plan !== 'function' || typeof handler.execute !== 'function') {
      throw new Error(
        `Entra transition effect handler "${effectType}" must implement plan() and execute().`
      );
    }
    if (this.handlers.has(effectType)) {
      throw new Error(
        `Entra transition effect handler "${effectType}" is already registered.`
      );
    }
    this.handlers.set(effectType, {
      effectType,
      plan: handler.plan.bind(handler),
      ...(typeof handler.planInTrx === 'function'
        ? { planInTrx: handler.planInTrx.bind(handler) }
        : {}),
      execute: handler.execute.bind(handler),
    });
  }

  public unregister(effectType: string): boolean {
    const trimmed = typeof effectType === 'string' ? effectType.trim() : '';
    if (!trimmed) {
      return false;
    }
    return this.handlers.delete(trimmed);
  }

  public clear(): void {
    this.handlers.clear();
  }

  public get(effectType: string): EntraTransitionEffectHandler | undefined {
    const trimmed = typeof effectType === 'string' ? effectType.trim() : '';
    if (!trimmed) {
      return undefined;
    }
    return this.handlers.get(trimmed);
  }

  public has(effectType: string): boolean {
    return this.get(effectType) !== undefined;
  }

  public listEffectTypes(): string[] {
    return Array.from(this.handlers.keys()).sort(compareCanonical);
  }

  public get size(): number {
    return this.handlers.size;
  }

  private collectPlannedEffects(
    deduped: Map<string, EntraPlannedTransitionEffect>,
    defaultEffectType: string,
    produced: readonly EntraPlannedTransitionEffect[]
  ): void {
    for (const item of produced) {
      const resolvedType =
        typeof item?.effectType === 'string' && item.effectType.trim().length > 0
          ? item.effectType.trim()
          : defaultEffectType;
      if (item.phase !== 'block' && item.phase !== 'enable') {
        throw new Error(
          `Entra transition effect "${resolvedType}" planned invalid phase "${String(item.phase)}".`
        );
      }
      const dedupeKey =
        typeof item.dedupeKey === 'string' ? item.dedupeKey.trim() : '';
      if (!dedupeKey) {
        throw new Error(
          `Entra transition effect "${resolvedType}" must provide a non-empty dedupeKey.`
        );
      }
      if (!deduped.has(dedupeKey)) {
        deduped.set(dedupeKey, {
          effectType: resolvedType,
          phase: item.phase,
          dedupeKey,
          payload: item.payload ? { ...item.payload } : {},
          maxAttempts:
            Number.isInteger(item.maxAttempts) && (item.maxAttempts ?? 0) >= 1
              ? item.maxAttempts
              : DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_ATTEMPTS,
        });
      }
    }
  }

  private sortPlannedEffects(
    deduped: Map<string, EntraPlannedTransitionEffect>
  ): EntraPlannedTransitionEffect[] {
    return Array.from(deduped.values()).sort((a, b) => {
      if (a.phase !== b.phase) {
        return a.phase === 'block' ? -1 : 1;
      }
      const typeDiff = compareCanonical(a.effectType, b.effectType);
      return typeDiff !== 0 ? typeDiff : compareCanonical(a.dedupeKey, b.dedupeKey);
    });
  }

  /**
   * Purely plans cross-boundary effects across all registered handlers in
   * deterministic order, deduplicating by `dedupeKey` and ordering `'block'`
   * effects strictly before `'enable'` effects.
   */
  public planEffects(
    context: EntraTransitionEffectPlanContext
  ): EntraPlannedTransitionEffect[] {
    if (this.handlers.size === 0) {
      return [];
    }

    const deduped = new Map<string, EntraPlannedTransitionEffect>();
    for (const effectType of this.listEffectTypes()) {
      const handler = this.handlers.get(effectType)!;
      const produced = handler.plan(context) ?? [];
      this.collectPlannedEffects(deduped, effectType, produced);
    }

    return this.sortPlannedEffects(deduped);
  }

  /**
   * Plans cross-boundary effects inside a transition's DB transaction, invoking
   * each handler's optional read-only `planInTrx(trx, context)` when present
   * and falling back to pure `plan(context)` otherwise.
   */
  public async planEffectsInTrx(
    trx: Knex.Transaction,
    context: EntraTransitionEffectPlanContext
  ): Promise<EntraPlannedTransitionEffect[]> {
    if (this.handlers.size === 0) {
      return [];
    }

    const deduped = new Map<string, EntraPlannedTransitionEffect>();
    for (const effectType of this.listEffectTypes()) {
      const handler = this.handlers.get(effectType)!;
      const produced =
        typeof handler.planInTrx === 'function'
          ? (await handler.planInTrx(trx, context)) ?? []
          : handler.plan(context) ?? [];
      this.collectPlannedEffects(deduped, effectType, produced);
    }

    return this.sortPlannedEffects(deduped);
  }
}

/**
 * Default process-wide effect handler registry. Includes the built-in Slice S10
 * client-portal access reconciliation handler and Slice S11 co-managed seat
 * reconciliation handler automatically.
 */
export const defaultEntraTransitionEffectRegistry = new EntraTransitionEffectRegistry();

/**
 * Idempotently registers the built-in S10 client-portal access reconciliation
 * effect handler onto `registry` (defaults to `defaultEntraTransitionEffectRegistry`).
 * Returns `true` when newly registered and `false` when already registered.
 */
export function registerEntraClientPortalTransitionEffect(
  registry: EntraTransitionEffectRegistry = defaultEntraTransitionEffectRegistry
): boolean {
  if (registry.has(ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE)) {
    return false;
  }
  registry.register(entraClientPortalTransitionEffectHandler);
  return true;
}

/**
 * Idempotently registers the built-in S11 co-managed seat reconciliation effect
 * handler onto `registry` (defaults to `defaultEntraTransitionEffectRegistry`).
 * Returns `true` when newly registered and `false` when already registered.
 */
export function registerEntraCoManagedSeatTransitionEffect(
  registry: EntraTransitionEffectRegistry = defaultEntraTransitionEffectRegistry
): boolean {
  registerEntraCoManagedContactAuthorityGuard();
  if (registry.has(ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE)) {
    return false;
  }
  registry.register(entraCoManagedSeatTransitionEffectHandler);
  return true;
}

registerEntraClientPortalTransitionEffect(defaultEntraTransitionEffectRegistry);
registerEntraCoManagedSeatTransitionEffect(defaultEntraTransitionEffectRegistry);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeOptionalUuid(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function mapPendingEffectRow(
  row: Record<string, unknown>,
  fallbackTenantId: string
): EntraPersistedTransitionEffect {
  return {
    effectId: String(row.effect_id),
    tenantId: row.tenant ? String(row.tenant) : fallbackTenantId,
    transitionId: row.transition_id ? String(row.transition_id) : null,
    linkId: row.link_id ? String(row.link_id) : null,
    managedTenantId: row.managed_tenant_id ? String(row.managed_tenant_id) : null,
    entraTenantId: String(row.entra_tenant_id),
    entraObjectId: String(row.entra_object_id),
    transitionKind: String(row.transition_kind) as EntraTransitionEffectKind,
    effectType: String(row.effect_type),
    phase: String(row.phase) as EntraTransitionEffectPhase,
    dedupeKey: String(row.dedupe_key),
    sourceClientId: row.source_client_id ? String(row.source_client_id) : null,
    sourceContactNameId: row.source_contact_name_id ? String(row.source_contact_name_id) : null,
    sourceMappingId: row.source_mapping_id ? String(row.source_mapping_id) : null,
    destinationClientId: row.destination_client_id ? String(row.destination_client_id) : null,
    destinationContactNameId: row.destination_contact_name_id
      ? String(row.destination_contact_name_id)
      : null,
    destinationMappingId: row.destination_mapping_id ? String(row.destination_mapping_id) : null,
    payload: normalizeJsonbObject(row.payload),
    snapshotId: row.snapshot_id ? String(row.snapshot_id) : null,
    snapshotRevision: row.snapshot_revision ? String(row.snapshot_revision) : null,
    syncRunId: row.sync_run_id ? String(row.sync_run_id) : null,
    status: String(row.status) as EntraTransitionEffectStatus,
    attemptCount: Number(row.attempt_count ?? 0),
    maxAttempts: Number(row.max_attempts ?? DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_ATTEMPTS),
    nextAttemptAt: toIsoOrNull(row.next_attempt_at),
    lastAttemptedAt: toIsoOrNull(row.last_attempted_at),
    completedAt: toIsoOrNull(row.completed_at),
    lastError: row.last_error ? String(row.last_error) : null,
    lastErrorCode: row.last_error_code ? String(row.last_error_code) : null,
    createdAt: toIsoOrNull(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIsoOrNull(row.updated_at) ?? new Date().toISOString(),
  };
}

export interface PersistPlannedEntraTransitionEffectsResult {
  readonly plannedCount: number;
  readonly insertedCount: number;
  readonly insertedEffectIds: string[];
  readonly hasBlockEffects: boolean;
}

/**
 * Atomically persists planned cross-boundary effects into
 * `entra_transition_pending_effects` inside the transition's database transaction
 * using `ON CONFLICT (tenant, dedupe_key) DO NOTHING`.
 *
 * When `plannedEffects` is empty (default dark posture in S8), this is a zero-DB no-op.
 */
export async function persistPlannedEntraTransitionEffectsInTrx(
  trx: Knex.Transaction,
  params: {
    context: EntraTransitionEffectPlanContext;
    plannedEffects: readonly EntraPlannedTransitionEffect[];
  }
): Promise<PersistPlannedEntraTransitionEffectsResult> {
  const { context, plannedEffects } = params;
  const hasBlockEffects = plannedEffects.some((effect) => effect.phase === 'block');
  if (plannedEffects.length === 0) {
    return {
      plannedCount: 0,
      insertedCount: 0,
      insertedEffectIds: [],
      hasBlockEffects: false,
    };
  }

  const db = tenantDb(trx, context.tenantId);
  const now = trx.fn.now();
  const persistedSyncRunId = normalizeOptionalUuid(context.syncRunId);
  const insertedEffectIds: string[] = [];

  for (const effect of plannedEffects) {
    const effectId = randomUUID();
    const inserted = await db
      .table('entra_transition_pending_effects')
      .insert({
        tenant: context.tenantId,
        effect_id: effectId,
        transition_id: context.transitionId ?? null,
        link_id: context.linkId ?? null,
        managed_tenant_id: context.managedTenantId ?? null,
        entra_tenant_id: context.entraTenantId,
        entra_object_id: context.entraObjectId,
        transition_kind: context.transitionKind,
        effect_type: effect.effectType,
        phase: effect.phase,
        dedupe_key: effect.dedupeKey,
        source_client_id: context.sourceClientId ?? null,
        source_contact_name_id: context.sourceContactNameId ?? null,
        source_mapping_id: context.sourceMappingId ?? null,
        destination_client_id: context.destinationClientId ?? null,
        destination_contact_name_id: context.destinationContactNameId ?? null,
        destination_mapping_id: context.destinationMappingId ?? null,
        payload: trx.raw('?::jsonb', [JSON.stringify(effect.payload ?? {})]),
        snapshot_id: context.snapshotId ?? null,
        snapshot_revision: context.snapshotRevision ?? null,
        sync_run_id: persistedSyncRunId,
        status: 'pending',
        attempt_count: 0,
        max_attempts: effect.maxAttempts ?? DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_ATTEMPTS,
        next_attempt_at: null,
        last_attempted_at: null,
        completed_at: null,
        last_error: null,
        last_error_code: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict(['tenant', 'dedupe_key'])
      .ignore()
      .returning(['effect_id']);

    if (Array.isArray(inserted) && inserted.length > 0 && inserted[0]?.effect_id) {
      insertedEffectIds.push(String(inserted[0].effect_id));
    }
  }

  return {
    plannedCount: plannedEffects.length,
    insertedCount: insertedEffectIds.length,
    insertedEffectIds,
    hasBlockEffects,
  };
}

export interface DrainPendingEntraTransitionEffectsInput {
  readonly tenantId: string;
  readonly managedTenantId?: string | null;
  readonly entraTenantId?: string | null;
  readonly entraObjectId?: string | null;
  readonly transitionId?: string | null;
  readonly registry?: EntraTransitionEffectRegistry;
  /** When true (explicit recovery/replay), ignores `next_attempt_at` backoff. */
  readonly ignoreBackoff?: boolean;
  /**
   * When true (default in `drainAllPendingEntraTransitionEffectsWithDb` and
   * sync-level drains), exhausted rows (`attempt_count >= max_attempts`) remain
   * recoverable once their capped backoff cooldown expires (or immediately when
   * `ignoreBackoff` is true), strictly ordered behind non-exhausted rows so
   * repeatedly failing rows can never starve healthy runnable work.
   */
  readonly retryExhausted?: boolean;
  /**
   * When true (or when `limit` is omitted and `drainAllBatches` is not false),
   * drains in bounded batches until no eligible work remains. When an explicit
   * `limit` is supplied without `drainAllBatches: true`, executes a single batch
   * of at most `limit` rows so callers asserting single-batch pagination keep
   * exact single-batch semantics.
   */
  readonly drainAllBatches?: boolean;
  /** Safety bound on the number of batches per drain invocation (defaults to 100). */
  readonly maxBatches?: number;
  /**
   * Lease timeout (in milliseconds) after which a stranded `in_progress` row
   * (e.g., from a crashed worker) becomes eligible to be reclaimed.
   * Defaults to 5 minutes (`DEFAULT_ENTRA_TRANSITION_EFFECT_IN_PROGRESS_LEASE_MS`).
   */
  readonly inProgressLeaseMs?: number;
  readonly limit?: number;
  readonly backoffBaseMs?: number;
  readonly nowMs?: number;
}

export interface DrainedEntraTransitionEffectOutcome {
  readonly effectId: string;
  readonly transitionId: string | null;
  readonly effectType: string;
  readonly phase: EntraTransitionEffectPhase;
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly status: 'completed' | 'failed' | 'skipped';
  readonly attemptCount: number;
  readonly error?: string;
  readonly errorCode?: string;
}

export interface DrainPendingEntraTransitionEffectsResult {
  readonly processed: number;
  readonly completed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly linksPromoted: number;
  readonly blockedByIncompleteBlockPhase: number;
  readonly outcomes: DrainedEntraTransitionEffectOutcome[];
}

function isEligibleForExecution(
  effect: EntraPersistedTransitionEffect,
  nowMs: number,
  ignoreBackoff: boolean,
  inProgressLeaseMs: number,
  retryExhausted: boolean
): boolean {
  if (!retryExhausted && effect.attemptCount >= effect.maxAttempts) {
    return false;
  }
  if (effect.status === 'pending' || effect.status === 'failed') {
    if (!ignoreBackoff && effect.nextAttemptAt) {
      const nextMs = Date.parse(effect.nextAttemptAt);
      if (!Number.isNaN(nextMs) && nextMs > nowMs) {
        return false;
      }
    }
    return true;
  }
  if (effect.status === 'in_progress') {
    if (!effect.lastAttemptedAt) {
      return true;
    }
    const lastAttemptedMs = Date.parse(effect.lastAttemptedAt);
    if (Number.isNaN(lastAttemptedMs)) {
      return true;
    }
    return lastAttemptedMs <= nowMs - inProgressLeaseMs;
  }
  return false;
}

function extractErrorCode(error: unknown): string | null {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    const code = (error as { code: string }).code.trim();
    return code.length > 0 ? code : null;
  }
  return null;
}

async function claimEffectForExecution(
  knex: Knex,
  params: {
    tenantId: string;
    effectId: string;
    entraTenantId: string;
    entraObjectId: string;
    getNowMs: () => number;
    ignoreBackoff: boolean;
    inProgressLeaseMs: number;
    retryExhausted: boolean;
  }
): Promise<EntraPersistedTransitionEffect | null> {
  return withTransaction(knex, async (trx) => {
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: params.tenantId,
      entraTenantId: params.entraTenantId,
      entraObjectId: params.entraObjectId,
    });

    const db = tenantDb(trx, params.tenantId);
    const query = db
      .table('entra_transition_pending_effects')
      .where({ effect_id: params.effectId });
    const row = (await (
      typeof query.forUpdate === 'function' ? query.forUpdate() : query
    ).first()) as Record<string, unknown> | undefined;

    if (!row?.effect_id) {
      return null;
    }

    // Capture the claim clock strictly AFTER acquiring both the per-identity
    // advisory lock and the row FOR UPDATE lock so lock-wait time cannot eat
    // into the new in_progress lease and eligibility matches the post-lock clock.
    const claimedAtMs = params.getNowMs();
    const claimedAtIso = new Date(claimedAtMs).toISOString();

    const mapped = mapPendingEffectRow(row, params.tenantId);
    if (
      !isEligibleForExecution(
        mapped,
        claimedAtMs,
        params.ignoreBackoff,
        params.inProgressLeaseMs,
        params.retryExhausted
      )
    ) {
      return null;
    }

    const nextAttemptCount = mapped.attemptCount + 1;
    await db
      .table('entra_transition_pending_effects')
      .where({ effect_id: mapped.effectId })
      .update({
        status: 'in_progress',
        attempt_count: nextAttemptCount,
        last_attempted_at: claimedAtIso,
        updated_at: claimedAtIso,
      });

    return {
      ...mapped,
      status: 'in_progress',
      attemptCount: nextAttemptCount,
      lastAttemptedAt: claimedAtIso,
      updatedAt: claimedAtIso,
    };
  });
}

async function markEffectCompleted(
  knex: Knex,
  params: {
    tenantId: string;
    effectId: string;
    entraTenantId: string;
    entraObjectId: string;
    attemptCount: number;
    getNowMs: () => number;
  }
): Promise<boolean> {
  return withTransaction(knex, async (trx) => {
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: params.tenantId,
      entraTenantId: params.entraTenantId,
      entraObjectId: params.entraObjectId,
    });
    const completedAtIso = new Date(params.getNowMs()).toISOString();
    const updated = await tenantDb(trx, params.tenantId)
      .table('entra_transition_pending_effects')
      .where({
        effect_id: params.effectId,
        status: 'in_progress',
        attempt_count: params.attemptCount,
      })
      .update({
        status: 'completed',
        completed_at: completedAtIso,
        next_attempt_at: null,
        last_error: null,
        last_error_code: null,
        updated_at: completedAtIso,
      });
    return Number(updated) > 0;
  });
}

async function markEffectFailed(
  knex: Knex,
  params: {
    tenantId: string;
    effectId: string;
    transitionId: string | null;
    effectType: string;
    phase: EntraTransitionEffectPhase;
    entraTenantId: string;
    entraObjectId: string;
    attemptCount: number;
    maxAttempts: number;
    errorMessage: string;
    errorCode: string | null;
    getNowMs: () => number;
    backoffBaseMs: number;
  }
): Promise<boolean> {
  const exponent = Math.max(
    0,
    Math.min(params.attemptCount - 1, DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_BACKOFF_EXPONENT)
  );
  const delayMs = params.backoffBaseMs * Math.pow(2, exponent);

  let nextAttemptAtIso = '';
  const applied = await withTransaction(knex, async (trx) => {
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: params.tenantId,
      entraTenantId: params.entraTenantId,
      entraObjectId: params.entraObjectId,
    });
    const failedAtMs = params.getNowMs();
    const failedAtIso = new Date(failedAtMs).toISOString();
    nextAttemptAtIso = new Date(failedAtMs + delayMs).toISOString();
    const updated = await tenantDb(trx, params.tenantId)
      .table('entra_transition_pending_effects')
      .where({
        effect_id: params.effectId,
        status: 'in_progress',
        attempt_count: params.attemptCount,
      })
      .update({
        status: 'failed',
        next_attempt_at: nextAttemptAtIso,
        last_error: params.errorMessage,
        last_error_code: params.errorCode,
        updated_at: failedAtIso,
      });
    return Number(updated) > 0;
  });

  if (applied && params.maxAttempts > 0 && params.attemptCount >= params.maxAttempts) {
    logger.error(
      'Entra transition effect reached max attempts and requires operator attention; recovery retry scheduled after cooldown',
      {
        tenantId: params.tenantId,
        effectId: params.effectId,
        transitionId: params.transitionId,
        effectType: params.effectType,
        phase: params.phase,
        entraTenantId: params.entraTenantId,
        entraObjectId: params.entraObjectId,
        attemptCount: params.attemptCount,
        maxAttempts: params.maxAttempts,
        errorCode: params.errorCode,
        error: params.errorMessage,
        nextAttemptAt: nextAttemptAtIso,
      }
    );
  }

  return applied;
}

/**
 * Intersects optional `managedTenantId` and `entraTenantId` directory selectors
 * for a tenant. Whenever `managedTenantId` is provided, its authoritative
 * `entra_tenant_id` is always resolved from `entra_managed_tenants`; if no row
 * exists or if `entraTenantId` disagrees with the resolved directory, the
 * intersection is empty.
 */
async function resolveScopedEntraTenantFilter(
  db: ReturnType<typeof tenantDb>,
  params: {
    managedTenantId?: string | null;
    entraTenantId?: string | null;
  }
): Promise<{ empty: boolean; managedTenantId: string | null; entraTenantId: string | null }> {
  const managedTenantId =
    typeof params.managedTenantId === 'string' && params.managedTenantId.trim().length > 0
      ? params.managedTenantId.trim()
      : null;
  const requestedEntraTenantId =
    typeof params.entraTenantId === 'string' && params.entraTenantId.trim().length > 0
      ? params.entraTenantId.trim()
      : null;

  if (!managedTenantId) {
    return { empty: false, managedTenantId: null, entraTenantId: requestedEntraTenantId };
  }

  const managedTenantRow = (await db
    .table('entra_managed_tenants')
    .where({ managed_tenant_id: managedTenantId })
    .first(['entra_tenant_id'])) as { entra_tenant_id?: unknown } | undefined;

  if (!managedTenantRow?.entra_tenant_id) {
    return { empty: true, managedTenantId, entraTenantId: null };
  }

  const resolvedEntraTenantId = String(managedTenantRow.entra_tenant_id);
  if (
    requestedEntraTenantId &&
    normalizeEntraId(resolvedEntraTenantId) !== normalizeEntraId(requestedEntraTenantId)
  ) {
    return { empty: true, managedTenantId, entraTenantId: null };
  }

  return { empty: false, managedTenantId, entraTenantId: resolvedEntraTenantId };
}

/**
 * Phase-1 barrier check under the per-identity advisory lock (Step 3 -> Step 5):
 * verifies that ZERO unfinished `'block'` effects exist for this identity before
 * any `'enable'` effect may run.
 */
async function isBlockPhaseComplete(
  knex: Knex,
  params: {
    tenantId: string;
    entraTenantId: string;
    entraObjectId: string;
  }
): Promise<boolean> {
  return withTransaction(knex, async (trx) => {
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: params.tenantId,
      entraTenantId: params.entraTenantId,
      entraObjectId: params.entraObjectId,
    });

    const db = tenantDb(trx, params.tenantId);
    // Always enforce the block barrier across ALL unfinished block effects for
    // this identity so no prior transition's pending revocation can be bypassed.
    const unfinishedBlock = await db
      .table('entra_transition_pending_effects')
      .where({
        entra_tenant_id: params.entraTenantId,
        entra_object_id: params.entraObjectId,
        phase: 'block',
      })
      .whereIn('status', ['pending', 'in_progress', 'failed'])
      .first(['effect_id']);
    return !unfinishedBlock?.effect_id;
  });
}

/**
 * Final link promotion under the strict lock order (Steps 1 -> 2 -> 3 -> 4 -> 5):
 *   1. `entra_managed_tenants` (`FOR SHARE`)
 *   2. Active confirmed `entra_client_tenant_mappings` (`ORDER BY mapping_id ASC`, `FOR SHARE`)
 *   3. Per-identity advisory lock
 *   4. Canonical `entra_contact_links` row (`FOR UPDATE`)
 *   5. `entra_transition_pending_effects` check
 *
 * Promotes a `pending_reconciliation` canonical link to `is_active = true,
 * link_status = 'active'` ONLY AFTER verifying the destination client mapping
 * (and specific destination `mapping_id` when recorded) is still actively mapped,
 * zero unfinished effects remain across BOTH `'block'` and `'enable'` phases,
 * exact `transitionId` metadata matches (when scoped), and no active-contact
 * uniqueness conflict exists.
 */
async function promotePendingLinkIfReady(
  knex: Knex,
  params: {
    tenantId: string;
    managedTenantId?: string | null;
    entraTenantId: string;
    entraObjectId: string;
    transitionId?: string | null;
    getNowMs: () => number;
  }
): Promise<boolean> {
  const scopedTransitionId =
    typeof params.transitionId === 'string' && params.transitionId.trim().length > 0
      ? params.transitionId.trim()
      : null;

  return withTransaction(knex, async (trx) => {
    // Steps 1 & 2: lock entra_managed_tenants (FOR SHARE) and active confirmed
    // entra_client_tenant_mappings (ORDER BY mapping_id ASC, FOR SHARE) BEFORE
    // acquiring the per-identity advisory lock (Step 3) and entra_contact_links (Step 4).
    const { managedTenantId: lockedManagedTenantId, activeMappings } =
      await lockAndValidateManagedDirectoryMappings(trx, {
        tenantId: params.tenantId,
        managedTenantId: params.managedTenantId,
        entraTenantId: params.entraTenantId,
        allowMissingDirectory: true,
      });

    // Step 3: per-identity advisory lock.
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: params.tenantId,
      entraTenantId: params.entraTenantId,
      entraObjectId: params.entraObjectId,
    });

    // Step 4: lock canonical entra_contact_links row (FOR UPDATE).
    const link = await selectCanonicalEntraLinkForUpdate(
      trx,
      params.tenantId,
      params.entraTenantId,
      params.entraObjectId
    );

    if (!link?.link_id || link.link_status !== ENTRA_PENDING_RECONCILIATION_LINK_STATUS) {
      return false;
    }

    const linkMetadata = normalizeJsonbObject(link.metadata);
    const pendingMarker =
      typeof linkMetadata.pendingReconciliationTransitionId === 'string'
        ? linkMetadata.pendingReconciliationTransitionId.trim()
        : '';
    if (scopedTransitionId && pendingMarker !== scopedTransitionId) {
      return false;
    }

    // Verify the destination client mapping is still actively mapped (never
    // promote a pending link onto a retired/unmapped/retargeted mapping).
    const linkClientId = link.client_id ? String(link.client_id).trim() : '';
    if (!lockedManagedTenantId || !linkClientId || activeMappings.length === 0) {
      return false;
    }

    const db = tenantDb(trx, params.tenantId);

    let expectedDestinationMappingId =
      typeof linkMetadata.pendingReconciliationMappingId === 'string' &&
      linkMetadata.pendingReconciliationMappingId.trim().length > 0
        ? linkMetadata.pendingReconciliationMappingId.trim()
        : null;

    if (!expectedDestinationMappingId && pendingMarker) {
      try {
        const transitionRow = (await db
          .table('entra_contact_link_transitions')
          .where({ transition_id: pendingMarker })
          .first(['to_mapping_id'])) as { to_mapping_id?: unknown } | undefined;
        if (
          transitionRow?.to_mapping_id &&
          String(transitionRow.to_mapping_id).trim().length > 0
        ) {
          expectedDestinationMappingId = String(transitionRow.to_mapping_id).trim();
        }
      } catch {
        // Partial unit-test DB doubles may not stub the append-only transition history table.
      }
    }

    const targetMappingStillActive = expectedDestinationMappingId
      ? activeMappings.some(
          (mapping) =>
            mapping.mappingId === expectedDestinationMappingId &&
            mapping.clientId === linkClientId
        )
      : activeMappings.some((mapping) => mapping.clientId === linkClientId);

    if (!targetMappingStillActive) {
      return false;
    }

    // Step 5: verify ZERO unfinished effects remain across BOTH 'block' and 'enable'.
    const unfinishedEffect = await db
      .table('entra_transition_pending_effects')
      .where({
        entra_tenant_id: params.entraTenantId,
        entra_object_id: params.entraObjectId,
      })
      .whereIn('status', ['pending', 'in_progress', 'failed'])
      .first(['effect_id']);
    if (unfinishedEffect?.effect_id) {
      return false;
    }

    // Protect ux_entra_contact_links_active_contact before activating.
    const conflictingActive = await db
      .table('entra_contact_links')
      .where({
        contact_name_id: link.contact_name_id,
        is_active: true,
      })
      .first(['link_id']);

    if (conflictingActive?.link_id && String(conflictingActive.link_id) !== String(link.link_id)) {
      return false;
    }

    const promotedAtIso = new Date(params.getNowMs()).toISOString();
    const updatedMetadata = { ...linkMetadata };
    delete updatedMetadata.pendingReconciliationTransitionId;
    delete updatedMetadata.pendingReconciliationMappingId;
    updatedMetadata.lastReconciledAt = promotedAtIso;

    await db
      .table('entra_contact_links')
      .where({
        link_id: link.link_id,
        entra_tenant_id: params.entraTenantId,
        entra_object_id: params.entraObjectId,
      })
      .update({
        is_active: true,
        link_status: 'active',
        last_seen_at: promotedAtIso,
        last_synced_at: promotedAtIso,
        metadata: trx.raw('?::jsonb', [JSON.stringify(updatedMetadata)]),
        updated_at: promotedAtIso,
      });

    return true;
  });
}

interface SingleBatchDrainState {
  readonly excludedEffectIds: Set<string>;
  readonly skipPendingLinkIdentityKeys: Set<string>;
}

async function drainSingleBatchEntraTransitionEffectsWithDb(
  knex: Knex,
  input: DrainPendingEntraTransitionEffectsInput,
  batchLimit: number,
  directoryScope: { managedTenantId: string | null; entraTenantId: string | null },
  batchState?: SingleBatchDrainState
): Promise<DrainPendingEntraTransitionEffectsResult> {
  const registry = input.registry ?? defaultEntraTransitionEffectRegistry;
  const ignoreBackoff = Boolean(input.ignoreBackoff);
  const retryExhausted = Boolean(input.retryExhausted);
  const inProgressLeaseMs = Math.max(
    0,
    input.inProgressLeaseMs ?? DEFAULT_ENTRA_TRANSITION_EFFECT_IN_PROGRESS_LEASE_MS
  );
  const limit = Math.max(1, Math.min(batchLimit, 1000));
  const backoffBaseMs = Math.max(
    1,
    input.backoffBaseMs ?? DEFAULT_ENTRA_TRANSITION_EFFECT_BACKOFF_BASE_MS
  );
  const currentNowMs = (): number => input.nowMs ?? Date.now();

  const scopedTransitionId =
    typeof input.transitionId === 'string' && input.transitionId.trim().length > 0
      ? input.transitionId.trim()
      : null;

  const db = tenantDb(knex, input.tenantId);

  const applyRetryEligibilityWhereRaw = (
    query: Knex.QueryBuilder,
    nowMsValue: number
  ): void => {
    if (typeof query.whereRaw !== 'function') {
      return;
    }
    const nowIsoValue = new Date(nowMsValue).toISOString();
    const leaseCutoffValue = new Date(nowMsValue - inProgressLeaseMs).toISOString();
    const attemptGuard = retryExhausted ? '' : 'attempt_count < max_attempts AND ';
    if (ignoreBackoff) {
      query.whereRaw(
        `(${attemptGuard}(status IN ('pending', 'failed') OR (status = 'in_progress' AND (last_attempted_at IS NULL OR last_attempted_at <= ?))))`,
        [leaseCutoffValue]
      );
    } else {
      query.whereRaw(
        `(${attemptGuard}((status IN ('pending', 'failed') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) OR (status = 'in_progress' AND (last_attempted_at IS NULL OR last_attempted_at <= ?))))`,
        [nowIsoValue, leaseCutoffValue]
      );
    }
  };

  const applyAntiStarvationOrder = (query: Knex.QueryBuilder): void => {
    // Always prioritize fresh/non-exhausted work strictly ahead of exhausted
    // recovery retries so repeatedly failing rows can never starve healthy rows.
    if (retryExhausted && typeof query.orderByRaw === 'function') {
      query.orderByRaw(`CASE WHEN attempt_count < max_attempts THEN 0 ELSE 1 END ASC`);
    }
    if (typeof query.orderBy === 'function') {
      query.orderBy('created_at', 'asc').orderBy('effect_id', 'asc');
    }
  };

  const scanNowMs = currentNowMs();
  const excludedIdsArray =
    batchState && batchState.excludedEffectIds.size > 0
      ? Array.from(batchState.excludedEffectIds)
      : [];

  const effectsQuery = db
    .table('entra_transition_pending_effects')
    .whereIn('status', ['pending', 'in_progress', 'failed']);

  if (directoryScope.managedTenantId) {
    effectsQuery.andWhere('managed_tenant_id', directoryScope.managedTenantId);
  }
  if (directoryScope.entraTenantId) {
    effectsQuery.andWhere('entra_tenant_id', directoryScope.entraTenantId);
  }
  if (input.entraObjectId) {
    effectsQuery.andWhere('entra_object_id', input.entraObjectId);
  }
  if (scopedTransitionId) {
    effectsQuery.andWhere('transition_id', scopedTransitionId);
  }
  if (excludedIdsArray.length > 0 && typeof effectsQuery.whereNotIn === 'function') {
    effectsQuery.whereNotIn('effect_id', excludedIdsArray);
  }
  // Filter ineligible (exhausted when !retryExhausted, backed-off, unexpired in_progress lease)
  // AND block-gated `'enable'` rows before applying batch `limit` so blocked `'enable'`
  // rows cannot starve their own `'block'` row (even when sharing `created_at` and
  // sorting earlier by UUID `effect_id`) or other identities' runnable effects.
  // `isBlockPhaseComplete` and `claimEffectForExecution` remain authoritative under lock.
  const filteredBlockedEnablesInSql = typeof effectsQuery.whereRaw === 'function';
  if (filteredBlockedEnablesInSql) {
    applyRetryEligibilityWhereRaw(effectsQuery, scanNowMs);
    effectsQuery.whereRaw(
      `(phase = 'block' OR (phase = 'enable' AND NOT EXISTS (SELECT 1 FROM entra_transition_pending_effects AS blk WHERE blk.tenant = entra_transition_pending_effects.tenant AND blk.tenant = ? AND blk.entra_tenant_id = entra_transition_pending_effects.entra_tenant_id AND blk.entra_object_id = entra_transition_pending_effects.entra_object_id AND blk.phase = 'block' AND blk.status IN ('pending', 'in_progress', 'failed'))))`,
      [input.tenantId]
    );
  }
  applyAntiStarvationOrder(effectsQuery);
  if (typeof effectsQuery.limit === 'function') {
    effectsQuery.limit(limit);
  }

  const rawEffects = (await effectsQuery.select('*')) as Array<Record<string, unknown>>;
  const effects = (Array.isArray(rawEffects) ? rawEffects : [])
    .filter((row) => Boolean(row?.effect_id))
    .map((row) => mapPendingEffectRow(row, input.tenantId))
    .filter((effect) => !batchState?.excludedEffectIds.has(effect.effectId));

  // Also include any canonical links stuck in pending_reconciliation whose
  // effects already completed (e.g., crash right after final effect completion),
  // strictly scoped by intersected directory, entraObjectId, and transitionId.
  const pendingLinksQuery = db
    .table('entra_contact_links')
    .where({ link_status: ENTRA_PENDING_RECONCILIATION_LINK_STATUS });
  if (directoryScope.entraTenantId) {
    pendingLinksQuery.andWhere('entra_tenant_id', directoryScope.entraTenantId);
  }
  if (input.entraObjectId) {
    pendingLinksQuery.andWhere('entra_object_id', input.entraObjectId);
  }
  if (scopedTransitionId) {
    pendingLinksQuery.whereRaw("metadata->>'pendingReconciliationTransitionId' = ?", [
      scopedTransitionId,
    ]);
  }
  const rawPendingLinks = (await pendingLinksQuery.select([
    'entra_tenant_id',
    'entra_object_id',
  ])) as Array<{ entra_tenant_id?: unknown; entra_object_id?: unknown }>;

  interface IdentityEffectGroup {
    entraTenantId: string;
    entraObjectId: string;
    blockEffects: EntraPersistedTransitionEffect[];
    enableEffects: EntraPersistedTransitionEffect[];
  }

  const groupsByKey = new Map<string, IdentityEffectGroup>();
  const ensureGroup = (entraTenantId: string, entraObjectId: string): IdentityEffectGroup => {
    const key = `${normalizeEntraId(entraTenantId) ?? entraTenantId}|${normalizeEntraId(entraObjectId) ?? entraObjectId}`;
    let group = groupsByKey.get(key);
    if (!group) {
      group = {
        entraTenantId,
        entraObjectId,
        blockEffects: [],
        enableEffects: [],
      };
      groupsByKey.set(key, group);
    }
    return group;
  };

  for (const effect of effects) {
    const group = ensureGroup(effect.entraTenantId, effect.entraObjectId);
    if (effect.phase === 'block') {
      group.blockEffects.push(effect);
    } else {
      group.enableEffects.push(effect);
    }
  }

  for (const linkRow of Array.isArray(rawPendingLinks) ? rawPendingLinks : []) {
    if (linkRow?.entra_tenant_id && linkRow?.entra_object_id) {
      const et = String(linkRow.entra_tenant_id);
      const eo = String(linkRow.entra_object_id);
      const key = `${normalizeEntraId(et) ?? et}|${normalizeEntraId(eo) ?? eo}`;
      if (batchState?.skipPendingLinkIdentityKeys.has(key) && !groupsByKey.has(key)) {
        continue;
      }
      ensureGroup(et, eo);
    }
  }

  if (groupsByKey.size === 0) {
    return {
      processed: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      linksPromoted: 0,
      blockedByIncompleteBlockPhase: 0,
      outcomes: [],
    };
  }

  let processed = 0;
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let linksPromoted = 0;
  let blockedByIncompleteBlockPhase = 0;
  let remainingBudget = Math.max(0, limit - effects.length);
  const outcomes: DrainedEntraTransitionEffectOutcome[] = [];

  const runEffect = async (effect: EntraPersistedTransitionEffect): Promise<void> => {
    const claimed = await claimEffectForExecution(knex, {
      tenantId: input.tenantId,
      effectId: effect.effectId,
      entraTenantId: effect.entraTenantId,
      entraObjectId: effect.entraObjectId,
      getNowMs: currentNowMs,
      ignoreBackoff,
      inProgressLeaseMs,
      retryExhausted,
    });

    if (!claimed) {
      skipped += 1;
      batchState?.excludedEffectIds.add(effect.effectId);
      outcomes.push({
        effectId: effect.effectId,
        transitionId: effect.transitionId,
        effectType: effect.effectType,
        phase: effect.phase,
        entraTenantId: effect.entraTenantId,
        entraObjectId: effect.entraObjectId,
        status: 'skipped',
        attemptCount: effect.attemptCount,
      });
      return;
    }

    processed += 1;
    const recordStaleLeaseOutcome = (): void => {
      skipped += 1;
      batchState?.excludedEffectIds.add(claimed.effectId);
      outcomes.push({
        effectId: claimed.effectId,
        transitionId: claimed.transitionId,
        effectType: claimed.effectType,
        phase: claimed.phase,
        entraTenantId: claimed.entraTenantId,
        entraObjectId: claimed.entraObjectId,
        status: 'skipped',
        attemptCount: claimed.attemptCount,
        error: 'Effect lease was lost before attempt outcome could be recorded.',
        errorCode: 'STALE_EFFECT_LEASE',
      });
    };

    const handler = registry.get(claimed.effectType);
    if (!handler) {
      const errorMessage = `No Entra transition effect handler is registered for effectType "${claimed.effectType}".`;
      const errorCode = 'UNREGISTERED_EFFECT_HANDLER';
      const applied = await markEffectFailed(knex, {
        tenantId: input.tenantId,
        effectId: claimed.effectId,
        transitionId: claimed.transitionId,
        effectType: claimed.effectType,
        phase: claimed.phase,
        entraTenantId: claimed.entraTenantId,
        entraObjectId: claimed.entraObjectId,
        attemptCount: claimed.attemptCount,
        maxAttempts: claimed.maxAttempts,
        errorMessage,
        errorCode,
        getNowMs: currentNowMs,
        backoffBaseMs,
      });
      if (!applied) {
        recordStaleLeaseOutcome();
        return;
      }
      failed += 1;
      batchState?.excludedEffectIds.add(claimed.effectId);
      outcomes.push({
        effectId: claimed.effectId,
        transitionId: claimed.transitionId,
        effectType: claimed.effectType,
        phase: claimed.phase,
        entraTenantId: claimed.entraTenantId,
        entraObjectId: claimed.entraObjectId,
        status: 'failed',
        attemptCount: claimed.attemptCount,
        error: errorMessage,
        errorCode,
      });
      return;
    }

    try {
      await handler.execute(claimed, {
        knex,
        tenantId: input.tenantId,
      });
      const applied = await markEffectCompleted(knex, {
        tenantId: input.tenantId,
        effectId: claimed.effectId,
        entraTenantId: claimed.entraTenantId,
        entraObjectId: claimed.entraObjectId,
        attemptCount: claimed.attemptCount,
        getNowMs: currentNowMs,
      });
      if (!applied) {
        recordStaleLeaseOutcome();
        return;
      }
      completed += 1;
      outcomes.push({
        effectId: claimed.effectId,
        transitionId: claimed.transitionId,
        effectType: claimed.effectType,
        phase: claimed.phase,
        entraTenantId: claimed.entraTenantId,
        entraObjectId: claimed.entraObjectId,
        status: 'completed',
        attemptCount: claimed.attemptCount,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorCode = extractErrorCode(error) ?? 'EFFECT_EXECUTION_FAILED';
      const applied = await markEffectFailed(knex, {
        tenantId: input.tenantId,
        effectId: claimed.effectId,
        transitionId: claimed.transitionId,
        effectType: claimed.effectType,
        phase: claimed.phase,
        entraTenantId: claimed.entraTenantId,
        entraObjectId: claimed.entraObjectId,
        attemptCount: claimed.attemptCount,
        maxAttempts: claimed.maxAttempts,
        errorMessage,
        errorCode,
        getNowMs: currentNowMs,
        backoffBaseMs,
      });
      if (!applied) {
        recordStaleLeaseOutcome();
        return;
      }
      failed += 1;
      batchState?.excludedEffectIds.add(claimed.effectId);
      outcomes.push({
        effectId: claimed.effectId,
        transitionId: claimed.transitionId,
        effectType: claimed.effectType,
        phase: claimed.phase,
        entraTenantId: claimed.entraTenantId,
        entraObjectId: claimed.entraObjectId,
        status: 'failed',
        attemptCount: claimed.attemptCount,
        error: errorMessage,
        errorCode,
      });
    }
  };

  const sortedKeys = Array.from(groupsByKey.keys()).sort(compareCanonical);
  for (const key of sortedKeys) {
    const group = groupsByKey.get(key)!;

    // Phase 1: execute all eligible `'block'` effects first.
    for (const blockEffect of group.blockEffects) {
      await runEffect(blockEffect);
    }

    // Strict phase-1 barrier: verify ALL `'block'` effects for this identity are
    // completed before running any `'enable'` effect or promoting the link.
    const blockComplete = await isBlockPhaseComplete(knex, {
      tenantId: input.tenantId,
      entraTenantId: group.entraTenantId,
      entraObjectId: group.entraObjectId,
    });

    if (!blockComplete) {
      batchState?.skipPendingLinkIdentityKeys.add(key);
      for (const enableEffect of group.enableEffects) {
        batchState?.excludedEffectIds.add(enableEffect.effectId);
      }
      if (group.enableEffects.length > 0) {
        blockedByIncompleteBlockPhase += group.enableEffects.length;
      } else if (filteredBlockedEnablesInSql) {
        const blockedEnableQuery = db
          .table('entra_transition_pending_effects')
          .where({
            entra_tenant_id: group.entraTenantId,
            entra_object_id: group.entraObjectId,
            phase: 'enable',
          })
          .whereIn('status', ['pending', 'in_progress', 'failed']);
        if (directoryScope.managedTenantId) {
          blockedEnableQuery.andWhere('managed_tenant_id', directoryScope.managedTenantId);
        }
        if (scopedTransitionId) {
          blockedEnableQuery.andWhere('transition_id', scopedTransitionId);
        }
        applyRetryEligibilityWhereRaw(blockedEnableQuery, currentNowMs());
        const blockedEnableRows = (await blockedEnableQuery.select(['effect_id'])) as Array<{
          effect_id?: unknown;
        }>;
        blockedByIncompleteBlockPhase += Array.isArray(blockedEnableRows)
          ? blockedEnableRows.filter((row) => Boolean(row?.effect_id)).length
          : 0;
      }
      continue;
    }

    // When SQL excluded blocked `'enable'` rows from the initial batch scan and
    // this drain's `'block'` phase just finished with remaining batch budget,
    // pick up newly unblocked eligible `'enable'` rows for this identity.
    if (filteredBlockedEnablesInSql && group.blockEffects.length > 0 && remainingBudget > 0) {
      const newlyUnblockedQuery = db
        .table('entra_transition_pending_effects')
        .where({
          entra_tenant_id: group.entraTenantId,
          entra_object_id: group.entraObjectId,
          phase: 'enable',
        })
        .whereIn('status', ['pending', 'in_progress', 'failed']);
      if (directoryScope.managedTenantId) {
        newlyUnblockedQuery.andWhere('managed_tenant_id', directoryScope.managedTenantId);
      }
      if (scopedTransitionId) {
        newlyUnblockedQuery.andWhere('transition_id', scopedTransitionId);
      }
      if (excludedIdsArray.length > 0 && typeof newlyUnblockedQuery.whereNotIn === 'function') {
        newlyUnblockedQuery.whereNotIn('effect_id', excludedIdsArray);
      }
      applyRetryEligibilityWhereRaw(newlyUnblockedQuery, currentNowMs());
      applyAntiStarvationOrder(newlyUnblockedQuery);
      if (typeof newlyUnblockedQuery.limit === 'function') {
        newlyUnblockedQuery.limit(remainingBudget);
      }
      const rawNewlyUnblocked = (await newlyUnblockedQuery.select('*')) as Array<
        Record<string, unknown>
      >;
      const existingEnableIds = new Set(group.enableEffects.map((effect) => effect.effectId));
      const newlyUnblocked = (Array.isArray(rawNewlyUnblocked) ? rawNewlyUnblocked : [])
        .filter((row) => Boolean(row?.effect_id))
        .map((row) => mapPendingEffectRow(row, input.tenantId))
        .filter(
          (effect) =>
            !existingEnableIds.has(effect.effectId) &&
            !batchState?.excludedEffectIds.has(effect.effectId)
        );
      if (newlyUnblocked.length > 0) {
        group.enableEffects.push(...newlyUnblocked);
        remainingBudget = Math.max(0, remainingBudget - newlyUnblocked.length);
      }
    }

    // Phase 2: execute eligible `'enable'` effects strictly after `'block'` barrier clears.
    for (const enableEffect of group.enableEffects) {
      await runEffect(enableEffect);
    }

    // Final activation: promote `pending_reconciliation` link to active ONLY AFTER
    // all required `'block'` AND `'enable'` effects have completed and the target
    // mapping is verified active.
    const promoted = await promotePendingLinkIfReady(knex, {
      tenantId: input.tenantId,
      managedTenantId: directoryScope.managedTenantId,
      entraTenantId: group.entraTenantId,
      entraObjectId: group.entraObjectId,
      transitionId: scopedTransitionId,
      getNowMs: currentNowMs,
    });
    if (promoted) {
      linksPromoted += 1;
    } else if (group.blockEffects.length === 0 && group.enableEffects.length === 0) {
      batchState?.skipPendingLinkIdentityKeys.add(key);
    }
  }

  return {
    processed,
    completed,
    failed,
    skipped,
    linksPromoted,
    blockedByIncompleteBlockPhase,
    outcomes,
  };
}

/**
 * Drains pending cross-boundary transition effects for a tenant while strictly
 * enforcing:
 *   1. Never holds an open DB transaction while executing any effect handler.
 *   2. Strict block-before-enable barrier per identity: ALL `'block'` effects
 *      must reach `status = 'completed'` before any `'enable'` effect executes.
 *   3. Deferred link activation: a `pending_reconciliation` canonical link is
 *      promoted to `is_active = true, link_status = 'active'` ONLY AFTER ALL
 *      required `'block'` AND `'enable'` effects have completed.
 *   4. Lease-fenced commits: late completion/failure commits after lease loss
 *      cannot overwrite a newer claim or completed row.
 *   5. Idempotent deduplicated retries: already-`'completed'` effects are never
 *      re-executed; failed effects record error/backoff and retry cleanly.
 *
 * When `limit` is omitted (or `drainAllBatches: true`), drains in bounded
 * batches (200 rows per batch by default) until no eligible work remains so
 * large moves (>200 movers) complete both `'block'` and `'enable'` phases in
 * one drain invocation without infinite-looping on persistently failing rows.
 * When an explicit `limit` is passed without `drainAllBatches: true`, runs a
 * single batch of at most `limit` rows.
 */
export async function drainPendingEntraTransitionEffectsWithDb(
  knex: Knex,
  input: DrainPendingEntraTransitionEffectsInput
): Promise<DrainPendingEntraTransitionEffectsResult> {
  const db = tenantDb(knex, input.tenantId);

  // Intersect (managedTenantId, entraTenantId) upfront so conflicting selectors
  // scan neither pending effects nor pending links and promote nothing.
  const directoryScope = await resolveScopedEntraTenantFilter(db, {
    managedTenantId: input.managedTenantId,
    entraTenantId: input.entraTenantId,
  });
  if (directoryScope.empty) {
    return {
      processed: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      linksPromoted: 0,
      blockedByIncompleteBlockPhase: 0,
      outcomes: [],
    };
  }

  const shouldDrainAllBatches =
    input.drainAllBatches === true ||
    (input.drainAllBatches !== false && input.limit === undefined);
  const batchLimit = Math.max(1, Math.min(input.limit ?? 200, 1000));

  if (!shouldDrainAllBatches) {
    return drainSingleBatchEntraTransitionEffectsWithDb(
      knex,
      input,
      batchLimit,
      directoryScope
    );
  }

  const maxBatches = Math.max(
    1,
    Math.min(input.maxBatches ?? DEFAULT_ENTRA_TRANSITION_EFFECT_DRAIN_MAX_BATCHES, 500)
  );
  const batchState: SingleBatchDrainState = {
    excludedEffectIds: new Set<string>(),
    skipPendingLinkIdentityKeys: new Set<string>(),
  };

  let processed = 0;
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let linksPromoted = 0;
  let blockedByIncompleteBlockPhase = 0;
  const outcomes: DrainedEntraTransitionEffectOutcome[] = [];

  for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
    const batch = await drainSingleBatchEntraTransitionEffectsWithDb(
      knex,
      input,
      batchLimit,
      directoryScope,
      batchState
    );

    processed += batch.processed;
    completed += batch.completed;
    failed += batch.failed;
    skipped += batch.skipped;
    linksPromoted += batch.linksPromoted;
    blockedByIncompleteBlockPhase += batch.blockedByIncompleteBlockPhase;
    outcomes.push(...batch.outcomes);

    if (batch.processed === 0 && batch.linksPromoted === 0) {
      break;
    }
  }

  return {
    processed,
    completed,
    failed,
    skipped,
    linksPromoted,
    blockedByIncompleteBlockPhase,
    outcomes,
  };
}

/**
 * Sync-level bounded-batch transition effect drainer: drains ALL eligible
 * batches (preserving per-identity block-before-enable ordering across batches)
 * and re-arms exhausted effects (`retryExhausted: true` by default) once their
 * cooldown expires so previously exhausted effects remain recoverable by later
 * sync runs without starving healthy runnable rows.
 */
export async function drainAllPendingEntraTransitionEffectsWithDb(
  knex: Knex,
  input: DrainPendingEntraTransitionEffectsInput
): Promise<DrainPendingEntraTransitionEffectsResult> {
  return drainPendingEntraTransitionEffectsWithDb(knex, {
    ...input,
    drainAllBatches: true,
    retryExhausted: input.retryExhausted ?? true,
  });
}

export async function drainAllPendingEntraTransitionEffects(
  input: DrainPendingEntraTransitionEffectsInput
): Promise<DrainPendingEntraTransitionEffectsResult> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return drainAllPendingEntraTransitionEffectsWithDb(knex, input);
  });
}

export async function drainPendingEntraTransitionEffects(
  input: DrainPendingEntraTransitionEffectsInput
): Promise<DrainPendingEntraTransitionEffectsResult> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return drainPendingEntraTransitionEffectsWithDb(knex, input);
  });
}

// ============================================================================
// Readable Incomplete Reconciliation List (for S15)
// ============================================================================

export interface ListIncompleteEntraTransitionReconciliationsInput {
  readonly tenantId: string;
  readonly managedTenantId?: string | null;
  readonly clientId?: string | null;
  readonly entraTenantId?: string | null;
  readonly entraObjectId?: string | null;
  readonly transitionId?: string | null;
  readonly statuses?: readonly EntraTransitionEffectStatus[];
  readonly limit?: number;
}

export type EntraIncompleteReconciliationTransitionKind =
  | EntraTransitionEffectKind
  | 'overlap';

export interface IncompleteEntraTransitionReconciliationSummary {
  readonly effectId: string;
  readonly transitionId: string | null;
  readonly transitionKind: EntraIncompleteReconciliationTransitionKind;
  readonly linkId: string | null;
  readonly linkStatus: string | null;
  readonly linkIsActive: boolean | null;
  readonly managedTenantId: string | null;
  readonly entraTenantId: string;
  readonly entraObjectId: string;
  readonly phase: EntraTransitionEffectPhase;
  readonly effectType: string;
  readonly status: EntraTransitionEffectStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly lastError: string | null;
  readonly lastErrorCode: string | null;
  readonly sourceClientId: string | null;
  readonly sourceClientName: string | null;
  readonly destinationClientId: string | null;
  readonly destinationClientName: string | null;
  readonly sourceContactNameId: string | null;
  readonly destinationContactNameId: string | null;
  readonly snapshotId: string | null;
  readonly snapshotRevision: string | null;
  readonly syncRunId: string | null;
  readonly payload: Record<string, unknown>;
  readonly blockedByIncompleteBlockPhase: boolean;
  readonly exhausted: boolean;
  readonly manualReviewRequired: boolean;
  readonly nextAttemptAt: string | null;
  readonly lastAttemptedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const DEFAULT_INCOMPLETE_STATUSES: readonly EntraTransitionEffectStatus[] = [
  'pending',
  'in_progress',
  'failed',
];

/**
 * Server-side reader of incomplete cross-boundary reconciliations scoped strictly
 * by `tenant`. Joins client display names via `db.tenantJoin` so downstream UI
 * (S15) never has to render raw client UUIDs, and flags `'enable'` entries that
 * are waiting behind unfinished `'block'` work.
 */
export async function listIncompleteEntraTransitionReconciliationsWithDb(
  knex: Knex,
  input: ListIncompleteEntraTransitionReconciliationsInput
): Promise<IncompleteEntraTransitionReconciliationSummary[]> {
  if (input.limit !== undefined && input.limit <= 0) {
    return [];
  }
  const db = tenantDb(knex, input.tenantId);
  const statuses =
    input.statuses && input.statuses.length > 0
      ? [...input.statuses]
      : [...DEFAULT_INCOMPLETE_STATUSES];
  const limit = Math.max(1, Math.min(input.limit ?? 200, 1000));
  const scopedTransitionId =
    typeof input.transitionId === 'string' && input.transitionId.trim().length > 0
      ? input.transitionId.trim()
      : null;

  const directoryScope = await resolveScopedEntraTenantFilter(db, {
    managedTenantId: input.managedTenantId,
    entraTenantId: input.entraTenantId,
  });
  if (directoryScope.empty) {
    return [];
  }

  const query = db
    .table('entra_transition_pending_effects as e')
    .whereIn('e.status', statuses)
    .select({
      effect_id: 'e.effect_id',
      transition_id: 'e.transition_id',
      transition_kind: 'e.transition_kind',
      link_id: 'e.link_id',
      managed_tenant_id: 'e.managed_tenant_id',
      entra_tenant_id: 'e.entra_tenant_id',
      entra_object_id: 'e.entra_object_id',
      phase: 'e.phase',
      effect_type: 'e.effect_type',
      status: 'e.status',
      attempt_count: 'e.attempt_count',
      max_attempts: 'e.max_attempts',
      last_error: 'e.last_error',
      last_error_code: 'e.last_error_code',
      source_client_id: 'e.source_client_id',
      source_client_name: 'sc.client_name',
      destination_client_id: 'e.destination_client_id',
      destination_client_name: 'dc.client_name',
      source_contact_name_id: 'e.source_contact_name_id',
      destination_contact_name_id: 'e.destination_contact_name_id',
      snapshot_id: 'e.snapshot_id',
      snapshot_revision: 'e.snapshot_revision',
      sync_run_id: 'e.sync_run_id',
      payload: 'e.payload',
      next_attempt_at: 'e.next_attempt_at',
      last_attempted_at: 'e.last_attempted_at',
      created_at: 'e.created_at',
      updated_at: 'e.updated_at',
      link_status: 'l.link_status',
      link_is_active: 'l.is_active',
    });

  db.tenantJoin(query, 'clients as sc', 'sc.client_id', 'e.source_client_id', {
    type: 'left',
    rootTenantColumn: 'e.tenant',
  });
  db.tenantJoin(query, 'clients as dc', 'dc.client_id', 'e.destination_client_id', {
    type: 'left',
    rootTenantColumn: 'e.tenant',
  });
  db.tenantJoin(query, 'entra_contact_links as l', 'l.link_id', 'e.link_id', {
    type: 'left',
    rootTenantColumn: 'e.tenant',
  });

  if (directoryScope.managedTenantId) {
    query.andWhere('e.managed_tenant_id', directoryScope.managedTenantId);
  }
  if (input.clientId) {
    const clientId = input.clientId;
    query.andWhere((qb) => {
      qb.where('e.source_client_id', clientId).orWhere('e.destination_client_id', clientId);
    });
  }
  if (directoryScope.entraTenantId) {
    query.andWhere('e.entra_tenant_id', directoryScope.entraTenantId);
  }
  if (input.entraObjectId) {
    query.andWhere('e.entra_object_id', input.entraObjectId);
  }
  if (scopedTransitionId) {
    query.andWhere('e.transition_id', scopedTransitionId);
  }
  if (typeof query.orderByRaw === 'function') {
    // Surface exhausted incomplete effects ahead of healthy retrying work so
    // operator attention items are never buried behind normal backlog.
    query.orderByRaw(
      `CASE WHEN e.status IN ('pending', 'in_progress', 'failed') AND e.max_attempts > 0 AND e.attempt_count >= e.max_attempts THEN 0 ELSE 1 END ASC`
    );
  }
  if (typeof query.orderBy === 'function') {
    query.orderBy('e.created_at', 'desc').orderBy('e.effect_id', 'asc');
  }
  if (typeof query.limit === 'function') {
    query.limit(limit);
  }

  const rawRows = (await query) as Array<Record<string, unknown>>;
  const rows = Array.isArray(rawRows) ? rawRows : [];

  // Determine which identities in the result set have unfinished `'block'` work
  // (checking across all incomplete statuses even if the caller filtered statuses).
  const identityKeysForEnable = new Set<string>();
  const enableEntraObjectIds = new Set<string>();
  const representedIdentityKeys = new Set<string>();
  for (const row of rows) {
    if (row.entra_tenant_id && row.entra_object_id) {
      const et = String(row.entra_tenant_id);
      const eo = String(row.entra_object_id);
      const key = `${normalizeEntraId(et) ?? et}|${normalizeEntraId(eo) ?? eo}`;
      representedIdentityKeys.add(key);
      if (row.phase === 'enable') {
        identityKeysForEnable.add(key);
        enableEntraObjectIds.add(eo);
      }
    }
  }

  const identitiesWithUnfinishedBlock = new Set<string>();
  for (const row of rows) {
    if (
      row.phase === 'block' &&
      (row.status === 'pending' || row.status === 'in_progress' || row.status === 'failed') &&
      row.entra_tenant_id &&
      row.entra_object_id
    ) {
      const et = String(row.entra_tenant_id);
      const eo = String(row.entra_object_id);
      identitiesWithUnfinishedBlock.add(
        `${normalizeEntraId(et) ?? et}|${normalizeEntraId(eo) ?? eo}`
      );
    }
  }

  if (identityKeysForEnable.size > 0 && enableEntraObjectIds.size > 0) {
    const extraBlocks = (await db
      .table('entra_transition_pending_effects')
      .where({ phase: 'block' })
      .whereIn('status', ['pending', 'in_progress', 'failed'])
      .whereIn('entra_object_id', Array.from(enableEntraObjectIds))
      .select(['entra_tenant_id', 'entra_object_id'])) as Array<{
      entra_tenant_id?: unknown;
      entra_object_id?: unknown;
    }>;

    for (const blockRow of Array.isArray(extraBlocks) ? extraBlocks : []) {
      if (blockRow?.entra_tenant_id && blockRow?.entra_object_id) {
        const et = String(blockRow.entra_tenant_id);
        const eo = String(blockRow.entra_object_id);
        identitiesWithUnfinishedBlock.add(
          `${normalizeEntraId(et) ?? et}|${normalizeEntraId(eo) ?? eo}`
        );
      }
    }
  }

  const effectSummaries: IncompleteEntraTransitionReconciliationSummary[] = rows.map((row) => {
    const entraTenantId = String(row.entra_tenant_id);
    const entraObjectId = String(row.entra_object_id);
    const identityKey = `${normalizeEntraId(entraTenantId) ?? entraTenantId}|${normalizeEntraId(entraObjectId) ?? entraObjectId}`;
    const phase = String(row.phase) as EntraTransitionEffectPhase;
    const status = String(row.status) as EntraTransitionEffectStatus;
    const attemptCount = Number(row.attempt_count ?? 0);
    const maxAttempts = Number(row.max_attempts ?? DEFAULT_ENTRA_TRANSITION_EFFECT_MAX_ATTEMPTS);
    const isIncomplete = status === 'pending' || status === 'in_progress' || status === 'failed';
    const exhausted = isIncomplete && maxAttempts > 0 && attemptCount >= maxAttempts;

    return {
      effectId: String(row.effect_id),
      transitionId: row.transition_id ? String(row.transition_id) : null,
      transitionKind: String(row.transition_kind) as EntraTransitionEffectKind,
      linkId: row.link_id ? String(row.link_id) : null,
      linkStatus: row.link_status ? String(row.link_status) : null,
      linkIsActive:
        row.link_is_active === undefined || row.link_is_active === null
          ? null
          : Boolean(row.link_is_active),
      managedTenantId: row.managed_tenant_id ? String(row.managed_tenant_id) : null,
      entraTenantId,
      entraObjectId,
      phase,
      effectType: String(row.effect_type),
      status,
      attemptCount,
      maxAttempts,
      lastError: row.last_error ? String(row.last_error) : null,
      lastErrorCode: row.last_error_code ? String(row.last_error_code) : null,
      sourceClientId: row.source_client_id ? String(row.source_client_id) : null,
      sourceClientName: row.source_client_name ? String(row.source_client_name) : null,
      destinationClientId: row.destination_client_id ? String(row.destination_client_id) : null,
      destinationClientName: row.destination_client_name
        ? String(row.destination_client_name)
        : null,
      sourceContactNameId: row.source_contact_name_id ? String(row.source_contact_name_id) : null,
      destinationContactNameId: row.destination_contact_name_id
        ? String(row.destination_contact_name_id)
        : null,
      snapshotId: row.snapshot_id ? String(row.snapshot_id) : null,
      snapshotRevision: row.snapshot_revision ? String(row.snapshot_revision) : null,
      syncRunId: row.sync_run_id ? String(row.sync_run_id) : null,
      payload: normalizeJsonbObject(row.payload),
      blockedByIncompleteBlockPhase:
        phase === 'enable' && identitiesWithUnfinishedBlock.has(identityKey),
      exhausted,
      manualReviewRequired: exhausted,
      nextAttemptAt: toIsoOrNull(row.next_attempt_at),
      lastAttemptedAt: toIsoOrNull(row.last_attempted_at),
      createdAt: toIsoOrNull(row.created_at) ?? new Date().toISOString(),
      updatedAt: toIsoOrNull(row.updated_at) ?? new Date().toISOString(),
    };
  });

  // Also surface canonical links still stuck in `pending_reconciliation` whose
  // effect rows already completed pre-crash (e.g., crash right before final
  // link promotion), deduplicated against identities already represented above.
  const remainingLimit = limit - effectSummaries.length;
  if (remainingLimit > 0 && statuses.includes('pending')) {
    const stuckLinksQuery = db
      .table('entra_contact_links as l')
      .where({ 'l.link_status': ENTRA_PENDING_RECONCILIATION_LINK_STATUS })
      .select({
        link_id: 'l.link_id',
        client_id: 'l.client_id',
        contact_name_id: 'l.contact_name_id',
        entra_tenant_id: 'l.entra_tenant_id',
        entra_object_id: 'l.entra_object_id',
        is_active: 'l.is_active',
        link_status: 'l.link_status',
        metadata: 'l.metadata',
        created_at: 'l.created_at',
        updated_at: 'l.updated_at',
        destination_client_name: 'dc.client_name',
        managed_tenant_id: 'mt.managed_tenant_id',
      });

    db.tenantJoin(stuckLinksQuery, 'clients as dc', 'dc.client_id', 'l.client_id', {
      type: 'left',
      rootTenantColumn: 'l.tenant',
    });
    db.tenantJoin(
      stuckLinksQuery,
      'entra_managed_tenants as mt',
      'mt.entra_tenant_id',
      'l.entra_tenant_id',
      {
        type: 'left',
        rootTenantColumn: 'l.tenant',
      }
    );

    if (directoryScope.entraTenantId) {
      stuckLinksQuery.andWhere('l.entra_tenant_id', directoryScope.entraTenantId);
    }
    if (input.clientId) {
      stuckLinksQuery.andWhere('l.client_id', input.clientId);
    }
    if (input.entraObjectId) {
      stuckLinksQuery.andWhere('l.entra_object_id', input.entraObjectId);
    }
    if (scopedTransitionId && typeof stuckLinksQuery.whereRaw === 'function') {
      stuckLinksQuery.whereRaw("l.metadata->>'pendingReconciliationTransitionId' = ?", [
        scopedTransitionId,
      ]);
    }
    if (typeof stuckLinksQuery.orderBy === 'function') {
      stuckLinksQuery.orderBy('l.updated_at', 'desc').orderBy('l.link_id', 'asc');
    }
    if (typeof stuckLinksQuery.limit === 'function') {
      stuckLinksQuery.limit(limit);
    }

    const rawStuckLinks = (await stuckLinksQuery) as Array<Record<string, unknown>>;
    const candidateStuckLinks = (Array.isArray(rawStuckLinks) ? rawStuckLinks : []).filter(
      (linkRow) => {
        if (!linkRow?.link_id || !linkRow?.entra_tenant_id || !linkRow?.entra_object_id) {
          return false;
        }
        const et = String(linkRow.entra_tenant_id);
        const eo = String(linkRow.entra_object_id);
        const key = `${normalizeEntraId(et) ?? et}|${normalizeEntraId(eo) ?? eo}`;
        return !representedIdentityKeys.has(key);
      }
    );

    if (candidateStuckLinks.length > 0) {
      const candidateObjectIds = Array.from(
        new Set(candidateStuckLinks.map((row) => String(row.entra_object_id)))
      );
      const unfinishedForCandidates = (await db
        .table('entra_transition_pending_effects')
        .whereIn('status', ['pending', 'in_progress', 'failed'])
        .whereIn('entra_object_id', candidateObjectIds)
        .select(['entra_tenant_id', 'entra_object_id'])) as Array<{
        entra_tenant_id?: unknown;
        entra_object_id?: unknown;
      }>;

      const identitiesWithUnfinishedEffects = new Set<string>();
      for (const eff of Array.isArray(unfinishedForCandidates) ? unfinishedForCandidates : []) {
        if (eff?.entra_tenant_id && eff?.entra_object_id) {
          const et = String(eff.entra_tenant_id);
          const eo = String(eff.entra_object_id);
          identitiesWithUnfinishedEffects.add(
            `${normalizeEntraId(et) ?? et}|${normalizeEntraId(eo) ?? eo}`
          );
        }
      }

      const seenStuckLinkIds = new Set<string>();
      for (const linkRow of candidateStuckLinks) {
        if (effectSummaries.length >= limit) {
          break;
        }
        const linkId = String(linkRow.link_id);
        if (seenStuckLinkIds.has(linkId)) {
          continue;
        }
        seenStuckLinkIds.add(linkId);

        const entraTenantId = String(linkRow.entra_tenant_id);
        const entraObjectId = String(linkRow.entra_object_id);
        const identityKey = `${normalizeEntraId(entraTenantId) ?? entraTenantId}|${normalizeEntraId(entraObjectId) ?? entraObjectId}`;
        if (identitiesWithUnfinishedEffects.has(identityKey)) {
          continue;
        }

        const linkMeta = normalizeJsonbObject(linkRow.metadata);
        const pendingTransitionId =
          typeof linkMeta.pendingReconciliationTransitionId === 'string' &&
          linkMeta.pendingReconciliationTransitionId.trim().length > 0
            ? linkMeta.pendingReconciliationTransitionId.trim()
            : null;
        if (scopedTransitionId && pendingTransitionId !== scopedTransitionId) {
          continue;
        }

        const watermark = extractSnapshotWatermarkFromMetadataObj(linkMeta);
        effectSummaries.push({
          effectId: `pending_link_promotion:${linkId}`,
          transitionId: pendingTransitionId,
          transitionKind: 'transfer',
          linkId,
          linkStatus: linkRow.link_status
            ? String(linkRow.link_status)
            : ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
          linkIsActive:
            linkRow.is_active === undefined || linkRow.is_active === null
              ? false
              : Boolean(linkRow.is_active),
          managedTenantId:
            directoryScope.managedTenantId ??
            (linkRow.managed_tenant_id ? String(linkRow.managed_tenant_id) : null),
          entraTenantId,
          entraObjectId,
          phase: 'enable',
          effectType: 'pending_link_promotion',
          status: 'pending',
          attemptCount: 0,
          maxAttempts: 1,
          lastError: null,
          lastErrorCode: null,
          sourceClientId: null,
          sourceClientName: null,
          destinationClientId: linkRow.client_id ? String(linkRow.client_id) : null,
          destinationClientName: linkRow.destination_client_name
            ? String(linkRow.destination_client_name)
            : null,
          sourceContactNameId: null,
          destinationContactNameId: linkRow.contact_name_id
            ? String(linkRow.contact_name_id)
            : null,
          snapshotId: watermark.snapshotId,
          snapshotRevision: watermark.snapshotRevision,
          syncRunId: null,
          payload: { reason: 'pending_link_promotion' },
          blockedByIncompleteBlockPhase: false,
          exhausted: false,
          manualReviewRequired: false,
          nextAttemptAt: null,
          lastAttemptedAt: null,
          createdAt: toIsoOrNull(linkRow.created_at) ?? new Date().toISOString(),
          updatedAt: toIsoOrNull(linkRow.updated_at) ?? new Date().toISOString(),
        });
      }
    }
  }

  // S12 (F038): Surface unresolved legacy co-managed seat manual-review items
  // (`contact_id IS NULL`) with joined client display names so S15 can render
  // them without raw UUIDs and without involving the automated effect drainer.
  // Query independently of effect backlog size so a full or newer pending-effect
  // queue can never starve open manual reviews.
  const reviewStatuses: EntraLegacyCoManagedSeatReviewStatus[] = [];
  if (statuses.includes('pending')) {
    reviewStatuses.push('open');
  }
  if (statuses.includes('completed')) {
    reviewStatuses.push('resolved');
  }
  if (statuses.includes('cancelled')) {
    reviewStatuses.push('dismissed');
  }

  const reviewSummaries: IncompleteEntraTransitionReconciliationSummary[] = [];
  if (reviewStatuses.length > 0) {
    const reviewQuery = db
      .table('entra_legacy_co_managed_seat_reviews as r')
      .whereIn('r.status', reviewStatuses)
      .select({
        review_id: 'r.review_id',
        managed_tenant_id: 'r.managed_tenant_id',
        client_id: 'r.client_id',
        legacy_client_name: 'lc.client_name',
        entra_tenant_id: 'r.entra_tenant_id',
        entra_object_id: 'r.entra_object_id',
        assignment_id: 'r.assignment_id',
        arrangement_id: 'r.arrangement_id',
        assignment_state: 'r.assignment_state',
        user_id: 'r.user_id',
        invitation_id: 'r.invitation_id',
        trigger_kind: 'r.trigger_kind',
        transition_id: 'r.transition_id',
        link_id: 'r.link_id',
        source_client_id: 'r.source_client_id',
        source_client_name: 'sc.client_name',
        source_contact_name_id: 'r.source_contact_name_id',
        destination_client_id: 'r.destination_client_id',
        destination_client_name: 'dc.client_name',
        destination_contact_name_id: 'r.destination_contact_name_id',
        matched_email: 'r.matched_email',
        matched_signal: 'r.matched_signal',
        entra_display_name: 'r.entra_display_name',
        entra_email: 'r.entra_email',
        entra_user_principal_name: 'r.entra_user_principal_name',
        snapshot_id: 'r.snapshot_id',
        snapshot_revision: 'r.snapshot_revision',
        sync_run_id: 'r.sync_run_id',
        status: 'r.status',
        payload: 'r.payload',
        created_at: 'r.created_at',
        updated_at: 'r.updated_at',
        link_status: 'l.link_status',
        link_is_active: 'l.is_active',
      });

    db.tenantJoin(reviewQuery, 'clients as lc', 'lc.client_id', 'r.client_id', {
      type: 'left',
      rootTenantColumn: 'r.tenant',
    });
    db.tenantJoin(reviewQuery, 'clients as sc', 'sc.client_id', 'r.source_client_id', {
      type: 'left',
      rootTenantColumn: 'r.tenant',
    });
    db.tenantJoin(reviewQuery, 'clients as dc', 'dc.client_id', 'r.destination_client_id', {
      type: 'left',
      rootTenantColumn: 'r.tenant',
    });
    db.tenantJoin(reviewQuery, 'entra_contact_links as l', 'l.link_id', 'r.link_id', {
      type: 'left',
      rootTenantColumn: 'r.tenant',
    });

    if (directoryScope.managedTenantId) {
      reviewQuery.andWhere('r.managed_tenant_id', directoryScope.managedTenantId);
    }
    if (input.clientId) {
      const scopedClientId = input.clientId.trim();
      if (scopedClientId) {
        reviewQuery.andWhere((qb) => {
          qb.where('r.client_id', scopedClientId)
            .orWhere('r.source_client_id', scopedClientId)
            .orWhere('r.destination_client_id', scopedClientId);
        });
      }
    }
    if (directoryScope.entraTenantId) {
      const normalizedDirTenantId =
        normalizeEntraId(directoryScope.entraTenantId) ??
        directoryScope.entraTenantId.trim().toLowerCase();
      reviewQuery.andWhere('r.entra_tenant_id', normalizedDirTenantId);
    }
    if (input.entraObjectId) {
      const normalizedObjId =
        normalizeEntraId(input.entraObjectId) ?? input.entraObjectId.trim().toLowerCase();
      reviewQuery.andWhere('r.entra_object_id', normalizedObjId);
    }
    if (scopedTransitionId) {
      reviewQuery.andWhere('r.transition_id', scopedTransitionId);
    }
    if (typeof reviewQuery.orderBy === 'function') {
      reviewQuery.orderBy('r.updated_at', 'desc').orderBy('r.review_id', 'asc');
    }
    if (typeof reviewQuery.limit === 'function') {
      reviewQuery.limit(limit);
    }

    const rawReviews = (await reviewQuery) as Array<Record<string, unknown>>;
    const reviewRows = Array.isArray(rawReviews) ? rawReviews : [];

    for (const reviewRow of reviewRows) {
      if (reviewSummaries.length >= limit) {
        break;
      }
      if (!reviewRow?.review_id) {
        continue;
      }

      const reviewId = String(reviewRow.review_id);
      const triggerKind = String(
        reviewRow.trigger_kind
      ) as EntraLegacyCoManagedSeatReviewTriggerKind;
      const legacyClientId = String(reviewRow.client_id);
      const legacyClientName = reviewRow.legacy_client_name
        ? String(reviewRow.legacy_client_name)
        : null;
      const rawSourceClientId = reviewRow.source_client_id
        ? String(reviewRow.source_client_id)
        : null;
      const rawSourceClientName = reviewRow.source_client_name
        ? String(reviewRow.source_client_name)
        : null;
      const rawDestClientId = reviewRow.destination_client_id
        ? String(reviewRow.destination_client_id)
        : null;
      const rawDestClientName = reviewRow.destination_client_name
        ? String(reviewRow.destination_client_name)
        : null;

      let sourceClientId = rawSourceClientId;
      let sourceClientName = rawSourceClientName;
      let destinationClientId = rawDestClientId;
      let destinationClientName = rawDestClientName;

      if (triggerKind === 'join' || triggerKind === 'return') {
        if (!destinationClientId) {
          destinationClientId = legacyClientId;
          destinationClientName = legacyClientName;
        }
      } else if (!sourceClientId) {
        sourceClientId = legacyClientId;
        sourceClientName = legacyClientName;
      }

      const reviewStatus = String(reviewRow.status) as EntraLegacyCoManagedSeatReviewStatus;
      const mappedStatus: EntraTransitionEffectStatus =
        reviewStatus === 'resolved'
          ? 'completed'
          : reviewStatus === 'dismissed'
            ? 'cancelled'
            : 'pending';

      const storedPayload = normalizeJsonbObject(reviewRow.payload);
      const mergedPayload: Record<string, unknown> = {
        ...storedPayload,
        manualReviewRequired: true,
        reviewId,
        reviewStatus,
        triggerKind,
        clientId: legacyClientId,
        clientName: legacyClientName,
        assignmentId: String(reviewRow.assignment_id),
        arrangementId: String(reviewRow.arrangement_id),
        assignmentState: reviewRow.assignment_state === 'active' ? 'active' : 'invited',
        userId: reviewRow.user_id ? String(reviewRow.user_id) : null,
        invitationId: reviewRow.invitation_id ? String(reviewRow.invitation_id) : null,
        matchedEmail: String(reviewRow.matched_email),
        matchedSignal: String(reviewRow.matched_signal),
        displayName: reviewRow.entra_display_name ? String(reviewRow.entra_display_name) : null,
        email: reviewRow.entra_email ? String(reviewRow.entra_email) : null,
        userPrincipalName: reviewRow.entra_user_principal_name
          ? String(reviewRow.entra_user_principal_name)
          : null,
      };

      reviewSummaries.push({
        effectId: `${ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE}:${reviewId}`,
        transitionId: reviewRow.transition_id ? String(reviewRow.transition_id) : null,
        transitionKind: triggerKind,
        linkId: reviewRow.link_id ? String(reviewRow.link_id) : null,
        linkStatus: reviewRow.link_status ? String(reviewRow.link_status) : null,
        linkIsActive:
          reviewRow.link_is_active === undefined || reviewRow.link_is_active === null
            ? null
            : Boolean(reviewRow.link_is_active),
        managedTenantId:
          directoryScope.managedTenantId ??
          (reviewRow.managed_tenant_id ? String(reviewRow.managed_tenant_id) : null),
        entraTenantId: String(reviewRow.entra_tenant_id),
        entraObjectId: String(reviewRow.entra_object_id),
        phase: 'block',
        effectType: ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
        status: mappedStatus,
        attemptCount: 0,
        maxAttempts: 0,
        lastError: null,
        lastErrorCode: null,
        sourceClientId,
        sourceClientName,
        destinationClientId,
        destinationClientName,
        sourceContactNameId: reviewRow.source_contact_name_id
          ? String(reviewRow.source_contact_name_id)
          : null,
        destinationContactNameId: reviewRow.destination_contact_name_id
          ? String(reviewRow.destination_contact_name_id)
          : null,
        snapshotId: reviewRow.snapshot_id ? String(reviewRow.snapshot_id) : null,
        snapshotRevision: reviewRow.snapshot_revision ? String(reviewRow.snapshot_revision) : null,
        syncRunId: reviewRow.sync_run_id ? String(reviewRow.sync_run_id) : null,
        payload: mergedPayload,
        blockedByIncompleteBlockPhase: false,
        exhausted: false,
        manualReviewRequired: true,
        nextAttemptAt: null,
        lastAttemptedAt: null,
        createdAt: toIsoOrNull(reviewRow.created_at) ?? new Date().toISOString(),
        updatedAt: toIsoOrNull(reviewRow.updated_at) ?? new Date().toISOString(),
      });
    }
  }

  if (effectSummaries.length + reviewSummaries.length <= limit) {
    return [...effectSummaries, ...reviewSummaries];
  }
  if (reviewSummaries.length === 0) {
    return effectSummaries.slice(0, limit);
  }
  if (effectSummaries.length === 0) {
    return reviewSummaries.slice(0, limit);
  }

  // Reserve guaranteed slots for manual-review items when `limit >= 2` so a
  // large automated effect backlog cannot starve unresolved legacy seat reviews,
  // while `limit === 1` still surfaces an automated effect instead of hiding it.
  const minReviewSlots = Math.min(reviewSummaries.length, Math.floor(limit / 2));
  const effectTake = Math.min(effectSummaries.length, limit - minReviewSlots);
  const reviewTake = Math.min(reviewSummaries.length, limit - effectTake);

  return [
    ...effectSummaries.slice(0, effectTake),
    ...reviewSummaries.slice(0, reviewTake),
  ];
}

function extractSnapshotWatermarkFromMetadataObj(meta: Record<string, unknown>): {
  snapshotId: string | null;
  snapshotRevision: string | null;
} {
  return {
    snapshotId:
      typeof meta.lastSnapshotId === 'string' && meta.lastSnapshotId.trim().length > 0
        ? meta.lastSnapshotId.trim()
        : null,
    snapshotRevision:
      typeof meta.lastSnapshotRevision === 'string' && meta.lastSnapshotRevision.trim().length > 0
        ? meta.lastSnapshotRevision.trim()
        : null,
  };
}

export async function listIncompleteEntraTransitionReconciliations(
  input: ListIncompleteEntraTransitionReconciliationsInput
): Promise<IncompleteEntraTransitionReconciliationSummary[]> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return listIncompleteEntraTransitionReconciliationsWithDb(knex, input);
  });
}
