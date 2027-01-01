import type { Knex } from 'knex';
import { compareCanonical, normalizeEntraId } from '../ownership/criteria';

/**
 * Canonical namespace prefix for per-identity Entra contact write serialization.
 * Shared across S14 and S8 so every Entra writer acquires the exact same 64-bit
 * transaction-scoped advisory lock at stage 3 of the 5-stage canonical lock order:
 *   1. `entra_managed_tenants` (`FOR UPDATE`, `managed_tenant_id ASC`)
 *   2. `entra_client_tenant_mappings` (`FOR UPDATE`, `mapping_id ASC`)
 *   3. Per-identity `pg_advisory_xact_lock(hashtextextended(key, 0))` (ascending key order)
 *   4. `entra_contact_links` (`FOR UPDATE` / `INSERT` / `UPDATE`)
 *   5. `entra_contact_reconciliation_queue` (`FOR UPDATE`, `queue_item_id ASC`)
 */
export const ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_PREFIX = 'entra:contact_identity';

export const ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))';

export interface EntraIdentityAdvisoryLockTarget {
  tenantId: string;
  entraTenantId: string;
  entraObjectId: string;
}

/**
 * Builds the deterministic per-identity advisory lock key:
 * `entra:contact_identity:${normalizedTenant}:${normalizedEntraTenantId}:${normalizedEntraObjectId}`
 * where `tenantId` is trimmed + lowercased and `entraTenantId` / `entraObjectId`
 * are normalized via `normalizeEntraId`.
 */
export function buildEntraIdentityAdvisoryLockKey(
  target: EntraIdentityAdvisoryLockTarget
): string {
  const normalizedTenant =
    typeof target.tenantId === 'string' ? target.tenantId.trim().toLowerCase() : '';
  const normalizedEntraTenantId = normalizeEntraId(target.entraTenantId);
  const normalizedEntraObjectId = normalizeEntraId(target.entraObjectId);

  if (!normalizedTenant || !normalizedEntraTenantId || !normalizedEntraObjectId) {
    throw new Error(
      'tenantId, entraTenantId, and entraObjectId are required to build an Entra identity advisory lock key.'
    );
  }

  return `${ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_PREFIX}:${normalizedTenant}:${normalizedEntraTenantId}:${normalizedEntraObjectId}`;
}

/**
 * Acquires the transaction-scoped PostgreSQL advisory lock for a single Entra
 * contact identity (`SELECT pg_advisory_xact_lock(hashtextextended(?, 0))`).
 */
export async function lockEntraIdentityAdvisoryInTrx(
  trx: Knex.Transaction,
  target: EntraIdentityAdvisoryLockTarget
): Promise<string> {
  const key = buildEntraIdentityAdvisoryLockKey(target);
  if (typeof trx?.raw === 'function') {
    await trx.raw(ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL, [key]);
  }
  return key;
}

/**
 * Deduplicates and sorts multiple Entra contact identities by their canonical
 * advisory lock key ascending (`compareCanonical`), then acquires their
 * transaction-scoped PostgreSQL advisory locks strictly sequentially.
 */
export async function lockEntraIdentitiesAdvisoryInTrx(
  trx: Knex.Transaction,
  targets: readonly EntraIdentityAdvisoryLockTarget[]
): Promise<string[]> {
  if (targets.length === 0) {
    return [];
  }

  const uniqueKeys = Array.from(
    new Set(targets.map((target) => buildEntraIdentityAdvisoryLockKey(target)))
  ).sort(compareCanonical);

  if (typeof trx?.raw === 'function') {
    for (const key of uniqueKeys) {
      await trx.raw(ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL, [key]);
    }
  }

  return uniqueKeys;
}
