import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { compareCanonical, normalizeEntraId } from '../ownership/criteria';
import { toNullableBooleanValue } from '../entraRowMappers';
import {
  ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_PREFIX,
  lockEntraIdentityAdvisoryInTrx,
} from './identityLock';

export type EntraContactLinkGuardErrorCode =
  | 'MISSING_CLIENT_ID'
  | 'CONTACT_CLIENT_MISMATCH'
  | 'INACTIVE_MAPPING'
  | 'STALE_MAPPING_REVISION'
  | 'STALE_SIBLING_MAPPINGS'
  | 'STALE_SNAPSHOT'
  | 'PENDING_RECONCILIATION'
  | 'FOREIGN_OWNER'
  | 'PRIOR_OWNER_MISMATCH';

export const ENTRA_STALE_TRANSITION_ERROR_CODES = [
  'STALE_SIBLING_MAPPINGS',
  'STALE_MAPPING_REVISION',
  'STALE_SNAPSHOT',
  'PRIOR_OWNER_MISMATCH',
  'INACTIVE_MAPPING',
  'FOREIGN_OWNER',
] as const;

const STALE_TRANSITION_ERROR_CODE_SET = new Set<string>(ENTRA_STALE_TRANSITION_ERROR_CODES);

const FRESH_SNAPSHOT_REQUIRED_ERROR_CODE_SET = new Set<string>([
  'STALE_SNAPSHOT',
  'STALE_SIBLING_MAPPINGS',
  'STALE_MAPPING_REVISION',
  'INACTIVE_MAPPING',
]);

export class EntraContactLinkGuardError extends Error {
  public readonly code: EntraContactLinkGuardErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: EntraContactLinkGuardErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'EntraContactLinkGuardError';
    this.code = code;
    this.details = details;
  }
}

export function isEntraContactLinkGuardError(
  error: unknown
): error is EntraContactLinkGuardError {
  return (
    error instanceof Error &&
    (error as { name?: string }).name === 'EntraContactLinkGuardError' &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}

/**
 * Classifies whether a transition commit error indicates a stale worker plan
 * that should trigger bounded context/snapshot reload and re-evaluation rather
 * than letting a last writer win.
 *
 * `PENDING_RECONCILIATION` is deliberately excluded: an identity mid-recovery
 * must be drained through the pending-effects ledger rather than overwritten by
 * re-planning a normal transition.
 */
export function isEntraStaleTransitionError(
  error: unknown
): error is EntraContactLinkGuardError {
  return (
    isEntraContactLinkGuardError(error) &&
    STALE_TRANSITION_ERROR_CODE_SET.has(error.code)
  );
}

/**
 * Whether recovering from a stale commit error requires collecting a fresh
 * directory snapshot (e.g., stale snapshot watermark or sibling partition rule
 * changes that may require additional group memberships or attributes).
 */
export function doesStaleErrorRequireFreshSnapshot(error: unknown): boolean {
  return (
    isEntraContactLinkGuardError(error) &&
    FRESH_SNAPSHOT_REQUIRED_ERROR_CODE_SET.has(error.code)
  );
}

export interface EntraExpectedSiblingMapping {
  readonly mappingId: string;
  readonly clientId: string;
  readonly revision: number;
}

export interface EntraSnapshotFreshnessGuard {
  readonly snapshotId?: string | null;
  readonly snapshotRevision?: string | null;
  readonly snapshotCollectedAt?: string | null;
  readonly snapshotComplete?: boolean;
  readonly maxSnapshotAgeMs?: number | null;
  /** Optional clock override for deterministic unit tests. */
  readonly nowMs?: number;
}

export interface EntraLinkSnapshotWatermark {
  readonly lastSnapshotId: string | null;
  readonly lastSnapshotRevision: string | null;
  readonly lastSnapshotCollectedAt: string | null;
}

export interface ExistingCanonicalEntraContactLinkRow {
  link_id: string;
  client_id: string | null;
  contact_name_id: string;
  is_active: boolean;
  link_status: string;
  metadata?: unknown;
}

export interface LockedActiveEntraMappingRow {
  mappingId: string;
  managedTenantId: string;
  clientId: string;
  revision: number;
  deactivateExcludedContacts: boolean | null;
}

export const ENTRA_IDENTITY_TRANSITION_LOCK_PREFIX = ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_PREFIX;
export const ENTRA_PENDING_RECONCILIATION_LINK_STATUS = 'pending_reconciliation';
export const DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS = 30 * 60_000;

/**
 * Normalizes a JSONB value returned by PostgreSQL/Knex without ever calling
 * `JSON.parse()` on JSONB objects.
 */
export function normalizeJsonbObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

export function isKnexTransaction(trx: Knex.Transaction | Knex): boolean {
  return Boolean((trx as { isTransaction?: boolean }).isTransaction);
}

export function buildExpectedSiblingMappings(
  mappings: readonly Pick<EntraExpectedSiblingMapping, 'mappingId' | 'clientId' | 'revision'>[]
): EntraExpectedSiblingMapping[] {
  return mappings
    .map((mapping) => ({
      mappingId: String(mapping.mappingId).trim(),
      clientId: String(mapping.clientId).trim(),
      revision: Number(mapping.revision),
    }))
    .sort((a, b) => {
      const idDiff = compareCanonical(a.mappingId, b.mappingId);
      return idDiff !== 0 ? idDiff : compareCanonical(a.clientId, b.clientId);
    });
}

export function areExpectedSiblingMappingsEqual(
  left: readonly EntraExpectedSiblingMapping[],
  right: readonly EntraExpectedSiblingMapping[]
): boolean {
  const sortedLeft = buildExpectedSiblingMappings(left);
  const sortedRight = buildExpectedSiblingMappings(right);
  if (sortedLeft.length !== sortedRight.length) {
    return false;
  }
  for (let index = 0; index < sortedLeft.length; index += 1) {
    const a = sortedLeft[index];
    const b = sortedRight[index];
    if (
      a.mappingId !== b.mappingId ||
      a.clientId !== b.clientId ||
      a.revision !== b.revision
    ) {
      return false;
    }
  }
  return true;
}

export async function acquireEntraIdentityTransitionLock(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    entraTenantId: string;
    entraObjectId: string;
  }
): Promise<void> {
  if (typeof trx.raw !== 'function') {
    return;
  }
  await lockEntraIdentityAdvisoryInTrx(trx, params);
}

/**
 * Step 4 of the strict total lock order: locks the canonical `entra_contact_links` row
 * (`FOR UPDATE`) for `(tenant, entra_tenant_id, entra_object_id)` regardless of
 * owning client so prior-owner, foreign-owner, pending-reconciliation, and snapshot
 * watermark checks run against authoritative committed state.
 */
export async function selectCanonicalEntraLinkForUpdate(
  trx: Knex.Transaction,
  tenantId: string,
  entraTenantId: string,
  entraObjectId: string
): Promise<ExistingCanonicalEntraContactLinkRow | undefined> {
  const db = tenantDb(trx, tenantId);
  const query = db.table('entra_contact_links').where({
    entra_tenant_id: entraTenantId,
    entra_object_id: entraObjectId,
  });
  return (typeof query.forUpdate === 'function' ? query.forUpdate() : query).first([
    'link_id',
    'client_id',
    'contact_name_id',
    'is_active',
    'link_status',
    'metadata',
  ]);
}

export function extractSnapshotWatermarkFromLinkMetadata(
  metadata: unknown
): EntraLinkSnapshotWatermark {
  const normalized = normalizeJsonbObject(metadata);
  const lastSnapshotId =
    typeof normalized.lastSnapshotId === 'string' && normalized.lastSnapshotId.trim().length > 0
      ? normalized.lastSnapshotId.trim()
      : null;
  const lastSnapshotRevision =
    typeof normalized.lastSnapshotRevision === 'string' &&
    normalized.lastSnapshotRevision.trim().length > 0
      ? normalized.lastSnapshotRevision.trim()
      : null;
  const lastSnapshotCollectedAt =
    typeof normalized.lastSnapshotCollectedAt === 'string' &&
    normalized.lastSnapshotCollectedAt.trim().length > 0
      ? normalized.lastSnapshotCollectedAt.trim()
      : null;
  return {
    lastSnapshotId,
    lastSnapshotRevision,
    lastSnapshotCollectedAt,
  };
}

export function mergeSnapshotWatermarkIntoLinkMetadata(
  existingMetadata: unknown,
  freshness?: EntraSnapshotFreshnessGuard,
  extraPatch?: Record<string, unknown>
): Record<string, unknown> {
  const merged = normalizeJsonbObject(existingMetadata);
  if (freshness) {
    const committed = extractSnapshotWatermarkFromLinkMetadata(existingMetadata);
    const incomingId =
      typeof freshness.snapshotId === 'string' && freshness.snapshotId.trim().length > 0
        ? freshness.snapshotId.trim()
        : null;
    const incomingRevision =
      typeof freshness.snapshotRevision === 'string' &&
      freshness.snapshotRevision.trim().length > 0
        ? freshness.snapshotRevision.trim()
        : null;
    const isSameSnapshotReplay =
      incomingId !== null &&
      incomingRevision !== null &&
      committed.lastSnapshotId !== null &&
      committed.lastSnapshotRevision !== null &&
      incomingId === committed.lastSnapshotId &&
      incomingRevision === committed.lastSnapshotRevision;

    if (!isSameSnapshotReplay) {
      if (incomingId) {
        merged.lastSnapshotId = incomingId;
      }
      if (incomingRevision) {
        merged.lastSnapshotRevision = incomingRevision;
      }
      if (
        typeof freshness.snapshotCollectedAt === 'string' &&
        freshness.snapshotCollectedAt.trim().length > 0
      ) {
        merged.lastSnapshotCollectedAt = freshness.snapshotCollectedAt.trim();
      }
    }
  }
  if (extraPatch) {
    for (const [key, value] of Object.entries(extraPatch)) {
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
}

/**
 * Enforces snapshot freshness against the committed watermark in
 * `entra_contact_links.metadata`, an optional `maxSnapshotAgeMs` window, and
 * snapshot completeness.
 *
 * Whenever `freshness` is provided, non-empty `snapshotId`, `snapshotRevision`,
 * and parseable `snapshotCollectedAt` are required. Distinct snapshots must be
 * strictly newer (`incomingMs > committedMs`), while exact `(snapshotId,
 * snapshotRevision)` replays may not regress `collectedAt` (`incomingMs < committedMs`).
 */
export function assertSnapshotFreshness(params: {
  existingMetadata?: unknown;
  freshness?: EntraSnapshotFreshnessGuard;
  entraTenantId?: string;
  entraObjectId?: string;
  allowIncompleteSnapshot?: boolean;
}): void {
  const { freshness } = params;
  if (!freshness) {
    return;
  }

  if (freshness.snapshotComplete === false && !params.allowIncompleteSnapshot) {
    throw new EntraContactLinkGuardError(
      'STALE_SNAPSHOT',
      'Refusing to commit Entra ownership transition from an incomplete directory snapshot.',
      {
        entraTenantId: params.entraTenantId ?? null,
        entraObjectId: params.entraObjectId ?? null,
        snapshotId: freshness.snapshotId ?? null,
        snapshotRevision: freshness.snapshotRevision ?? null,
        snapshotComplete: false,
      }
    );
  }

  const incomingId =
    typeof freshness.snapshotId === 'string' && freshness.snapshotId.trim().length > 0
      ? freshness.snapshotId.trim()
      : null;
  const incomingRevision =
    typeof freshness.snapshotRevision === 'string' && freshness.snapshotRevision.trim().length > 0
      ? freshness.snapshotRevision.trim()
      : null;
  const incomingCollectedAt =
    typeof freshness.snapshotCollectedAt === 'string' &&
    freshness.snapshotCollectedAt.trim().length > 0
      ? freshness.snapshotCollectedAt.trim()
      : null;

  if (!incomingId || !incomingRevision || !incomingCollectedAt) {
    throw new EntraContactLinkGuardError(
      'STALE_SNAPSHOT',
      'Snapshot-driven Entra transitions require non-empty snapshotId, snapshotRevision, and snapshotCollectedAt.',
      {
        entraTenantId: params.entraTenantId ?? null,
        entraObjectId: params.entraObjectId ?? null,
        snapshotId: incomingId,
        snapshotRevision: incomingRevision,
        snapshotCollectedAt: incomingCollectedAt,
      }
    );
  }

  const incomingMs = Date.parse(incomingCollectedAt);
  if (Number.isNaN(incomingMs)) {
    throw new EntraContactLinkGuardError(
      'STALE_SNAPSHOT',
      `Invalid Entra snapshot collectedAt timestamp: ${incomingCollectedAt}.`,
      {
        entraTenantId: params.entraTenantId ?? null,
        entraObjectId: params.entraObjectId ?? null,
        snapshotId: incomingId,
        snapshotRevision: incomingRevision,
        snapshotCollectedAt: incomingCollectedAt,
      }
    );
  }

  if (
    freshness.maxSnapshotAgeMs !== undefined &&
    freshness.maxSnapshotAgeMs !== null &&
    Number.isFinite(freshness.maxSnapshotAgeMs)
  ) {
    const nowMs = freshness.nowMs ?? Date.now();
    const ageMs = nowMs - incomingMs;
    if (ageMs > freshness.maxSnapshotAgeMs) {
      throw new EntraContactLinkGuardError(
        'STALE_SNAPSHOT',
        `Entra directory snapshot collected at ${incomingCollectedAt} exceeded maxSnapshotAgeMs (${freshness.maxSnapshotAgeMs}ms).`,
        {
          entraTenantId: params.entraTenantId ?? null,
          entraObjectId: params.entraObjectId ?? null,
          snapshotId: incomingId,
          snapshotRevision: incomingRevision,
          snapshotCollectedAt: incomingCollectedAt,
          ageMs,
          maxSnapshotAgeMs: freshness.maxSnapshotAgeMs,
        }
      );
    }
  }

  const committed = extractSnapshotWatermarkFromLinkMetadata(params.existingMetadata);
  if (!committed.lastSnapshotCollectedAt) {
    return;
  }

  const committedMs = Date.parse(committed.lastSnapshotCollectedAt);
  if (Number.isNaN(committedMs)) {
    return;
  }

  const isSameSnapshotReplay =
    committed.lastSnapshotId !== null &&
    committed.lastSnapshotRevision !== null &&
    incomingId === committed.lastSnapshotId &&
    incomingRevision === committed.lastSnapshotRevision;

  if (isSameSnapshotReplay) {
    if (incomingMs < committedMs) {
      throw new EntraContactLinkGuardError(
        'STALE_SNAPSHOT',
        `Entra snapshot replay ${incomingId} (${incomingCollectedAt}) has an older collectedAt than committed watermark (${committed.lastSnapshotCollectedAt}).`,
        {
          entraTenantId: params.entraTenantId ?? null,
          entraObjectId: params.entraObjectId ?? null,
          incomingSnapshotId: incomingId,
          incomingSnapshotRevision: incomingRevision,
          incomingSnapshotCollectedAt: incomingCollectedAt,
          committedSnapshotId: committed.lastSnapshotId,
          committedSnapshotRevision: committed.lastSnapshotRevision,
          committedSnapshotCollectedAt: committed.lastSnapshotCollectedAt,
        }
      );
    }
    return;
  }

  if (incomingMs <= committedMs) {
    throw new EntraContactLinkGuardError(
      'STALE_SNAPSHOT',
      `Entra snapshot ${incomingId} (${incomingCollectedAt}) is not strictly newer than committed watermark ${committed.lastSnapshotId ?? 'unknown'} (${committed.lastSnapshotCollectedAt}).`,
      {
        entraTenantId: params.entraTenantId ?? null,
        entraObjectId: params.entraObjectId ?? null,
        incomingSnapshotId: incomingId,
        incomingSnapshotRevision: incomingRevision,
        incomingSnapshotCollectedAt: incomingCollectedAt,
        committedSnapshotId: committed.lastSnapshotId,
        committedSnapshotRevision: committed.lastSnapshotRevision,
        committedSnapshotCollectedAt: committed.lastSnapshotCollectedAt,
      }
    );
  }
}

/**
 * Refuses normal transitions when the canonical link is currently in
 * `link_status = 'pending_reconciliation'` or has unfinished ledger effects in
 * `entra_transition_pending_effects`.
 */
export async function assertNotPendingReconciliation(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    entraTenantId: string;
    entraObjectId: string;
    existingLink?: ExistingCanonicalEntraContactLinkRow | undefined;
    checkPendingEffectsTable?: boolean;
  }
): Promise<void> {
  if (params.existingLink?.link_status === ENTRA_PENDING_RECONCILIATION_LINK_STATUS) {
    throw new EntraContactLinkGuardError(
      'PENDING_RECONCILIATION',
      `Entra identity ${params.entraObjectId} is pending reconciliation and cannot accept normal transitions until pending effects finish.`,
      {
        entraTenantId: params.entraTenantId,
        entraObjectId: params.entraObjectId,
        linkId: String(params.existingLink.link_id),
        linkStatus: params.existingLink.link_status,
      }
    );
  }

  const shouldCheckTable =
    params.checkPendingEffectsTable ?? isKnexTransaction(trx);
  if (!shouldCheckTable) {
    return;
  }

  const db = tenantDb(trx, params.tenantId);
  const pendingEffect = await db
    .table('entra_transition_pending_effects')
    .where({
      entra_tenant_id: params.entraTenantId,
      entra_object_id: params.entraObjectId,
    })
    .whereIn('status', ['pending', 'in_progress', 'failed'])
    .first(['effect_id', 'effect_type', 'phase', 'status', 'transition_id']);

  if (pendingEffect?.effect_id) {
    throw new EntraContactLinkGuardError(
      'PENDING_RECONCILIATION',
      `Entra identity ${params.entraObjectId} has unfinished transition effect ${String(pendingEffect.effect_type)} (${String(pendingEffect.status)}) and must complete reconciliation before normal transitions.`,
      {
        entraTenantId: params.entraTenantId,
        entraObjectId: params.entraObjectId,
        effectId: String(pendingEffect.effect_id),
        effectType: String(pendingEffect.effect_type),
        phase: String(pendingEffect.phase),
        status: String(pendingEffect.status),
        transitionId: pendingEffect.transition_id ? String(pendingEffect.transition_id) : null,
      }
    );
  }
}

function applyRowShareLock(query: Knex.QueryBuilder): Knex.QueryBuilder {
  const candidate = query as Knex.QueryBuilder & {
    forShare?: () => Knex.QueryBuilder;
    forUpdate?: () => Knex.QueryBuilder;
  };
  if (typeof candidate.forShare === 'function') {
    return candidate.forShare();
  }
  if (typeof candidate.forUpdate === 'function') {
    return candidate.forUpdate();
  }
  return query;
}

/**
 * Steps 1 & 2 of the strict deadlock-free total lock order across all Entra writers:
 *   1. Locks `entra_managed_tenants` (`FOR SHARE`, compatible across concurrent
 *      identity/queue workers while serializing cleanly against `confirmMappingsService`'s
 *      `FOR UPDATE`).
 *   2. Locks all active confirmed `entra_client_tenant_mappings` for
 *      `(tenant, managed_tenant_id)` in deterministic `ORDER BY mapping_id ASC`
 *      with `FOR SHARE`.
 *   - Must be acquired BEFORE `acquireEntraIdentityTransitionLock` (Step 3),
 *     `selectCanonicalEntraLinkForUpdate` (Step 4), and any pending-effects or
 *     reconciliation-queue row lock (Step 5).
 *   - When `expectedSiblingMappings` is provided, verifies an exact set match
 *     on `(mapping_id, client_id, revision)`, throwing `STALE_SIBLING_MAPPINGS`
 *     if any sibling was added, removed, deactivated, retargeted, or revision-bumped.
 */
export async function lockAndValidateManagedDirectoryMappings(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    managedTenantId?: string | null;
    entraTenantId: string;
    expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
    allowMissingDirectory?: boolean;
  }
): Promise<{
  managedTenantId: string;
  activeMappings: LockedActiveEntraMappingRow[];
}> {
  const db = tenantDb(trx, params.tenantId);

  const managedTenantIdInput =
    typeof params.managedTenantId === 'string' ? params.managedTenantId.trim() : '';

  const managedTenantQuery = db.table('entra_managed_tenants').where(
    managedTenantIdInput
      ? { managed_tenant_id: managedTenantIdInput }
      : { entra_tenant_id: params.entraTenantId }
  );
  if (!managedTenantIdInput && typeof managedTenantQuery.orderBy === 'function') {
    managedTenantQuery.orderBy('managed_tenant_id', 'asc');
  }
  const lockedManagedQuery = applyRowShareLock(managedTenantQuery) as Knex.QueryBuilder & {
    first?: (cols?: string[]) => Promise<Record<string, unknown> | undefined>;
    select?: (cols?: string[]) => Promise<Array<Record<string, unknown>>>;
  };
  let managedTenantRow: Record<string, unknown> | undefined;
  if (typeof lockedManagedQuery.first === 'function') {
    managedTenantRow = await lockedManagedQuery.first(['managed_tenant_id', 'entra_tenant_id']);
  } else if (typeof lockedManagedQuery.select === 'function') {
    const rows = await lockedManagedQuery.select(['managed_tenant_id', 'entra_tenant_id']);
    managedTenantRow = Array.isArray(rows) ? rows[0] : undefined;
  }

  if (
    !managedTenantRow?.managed_tenant_id ||
    (managedTenantIdInput &&
      managedTenantRow.entra_tenant_id &&
      params.entraTenantId &&
      normalizeEntraId(String(managedTenantRow.entra_tenant_id)) !==
        normalizeEntraId(params.entraTenantId))
  ) {
    if (params.allowMissingDirectory && params.expectedSiblingMappings === undefined) {
      return {
        managedTenantId: '',
        activeMappings: [],
      };
    }
    throw new EntraContactLinkGuardError(
      'INACTIVE_MAPPING',
      `No managed Entra directory found for ${managedTenantIdInput || params.entraTenantId}.`,
      {
        managedTenantId: managedTenantIdInput || null,
        entraTenantId: params.entraTenantId,
      }
    );
  }

  const resolvedManagedTenantId = String(managedTenantRow.managed_tenant_id);
  const mappingsQuery = db
    .table('entra_client_tenant_mappings')
    .where({
      managed_tenant_id: resolvedManagedTenantId,
      is_active: true,
      mapping_state: 'mapped',
    });
  if (typeof mappingsQuery.whereNotNull === 'function') {
    mappingsQuery.whereNotNull('client_id');
  }
  if (typeof mappingsQuery.orderBy === 'function') {
    mappingsQuery.orderBy('mapping_id', 'asc');
  }

  const lockedMappingsQuery = applyRowShareLock(mappingsQuery) as Knex.QueryBuilder & {
    select?: (cols?: string[]) => Promise<Array<Record<string, unknown>>>;
    first?: (cols?: string[]) => Promise<Record<string, unknown> | undefined>;
  };
  let rawRows: Array<Record<string, unknown>>;
  if (typeof lockedMappingsQuery.select === 'function') {
    rawRows = await lockedMappingsQuery.select([
      'mapping_id',
      'managed_tenant_id',
      'client_id',
      'revision',
      'deactivate_excluded_contacts',
    ]);
  } else if (typeof lockedMappingsQuery.first === 'function') {
    const row = await lockedMappingsQuery.first([
      'mapping_id',
      'managed_tenant_id',
      'client_id',
      'revision',
      'deactivate_excluded_contacts',
    ]);
    rawRows = row ? [row] : [];
  } else {
    rawRows = [];
  }

  const activeMappings: LockedActiveEntraMappingRow[] = (Array.isArray(rawRows) ? rawRows : [])
    .filter((row) => Boolean(row?.mapping_id && row?.client_id))
    .map((row) => ({
      mappingId: String(row.mapping_id),
      managedTenantId: String(row.managed_tenant_id ?? resolvedManagedTenantId),
      clientId: String(row.client_id),
      revision: Number(row.revision),
      deactivateExcludedContacts: toNullableBooleanValue(
        row.deactivate_excluded_contacts,
        'deactivate_excluded_contacts'
      ),
    }));

  if (params.expectedSiblingMappings !== undefined) {
    const expected = buildExpectedSiblingMappings(params.expectedSiblingMappings);
    const actual = buildExpectedSiblingMappings(activeMappings);
    if (!areExpectedSiblingMappingsEqual(expected, actual)) {
      throw new EntraContactLinkGuardError(
        'STALE_SIBLING_MAPPINGS',
        `Live active Entra sibling mapping set for managed directory ${resolvedManagedTenantId} no longer matches the planned partition set.`,
        {
          managedTenantId: resolvedManagedTenantId,
          entraTenantId: params.entraTenantId,
          expectedSiblingMappings: expected,
          actualSiblingMappings: actual,
        }
      );
    }
  }

  return {
    managedTenantId: resolvedManagedTenantId,
    activeMappings,
  };
}
