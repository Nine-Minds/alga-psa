import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { effectiveAssetTagSql, normalizeAssetTag } from '../services/assetNumbering';

export type StrongAssetMatchKey = 'serial' | 'asset_tag';

export interface FindStrongKeyAssetMatchInput {
  tenant: string;
  clientId: string | null | undefined;
  /** Mapping namespace stored in tenant_external_entity_mappings.integration_type (e.g. 'ninjaone', 'tacticalrmm', provider, or inboundAssetMappingNamespace(slug)). */
  integrationType: string;
  serialNumber?: string | null;
  assetTag?: string | null;
  /** Lock matched candidate row(s) FOR UPDATE when running inside an active Knex transaction. */
  forUpdate?: boolean;
}

export type StrongKeyAssetMatchResult =
  | {
      outcome: 'matched';
      matchKey: StrongAssetMatchKey;
      assetId: string;
      normalizedKey: string;
    }
  | {
      outcome: 'ambiguous';
      matchKey: StrongAssetMatchKey;
      normalizedKey: string;
      candidateAssetIds: string[];
    }
  | {
      outcome: 'none';
    };

export const KNOWN_RMM_PROVIDERS = [
  'ninjaone',
  'tacticalrmm',
  'xcitium',
  'action1',
  'tanium',
  'levelio',
  'unifi',
  'datto',
  'connectwise_automate',
  'huntress',
] as const;

const PLACEHOLDER_ASSET_SERIALS = new Set<string>([
  'to be filled by o.e.m.',
  'to be filled by o.e.m',
  'to be filled by oem',
  'filled by o.e.m.',
  'default string',
  'system serial number',
  'chassis serial number',
  'board serial number',
  'base board serial number',
  'mb-1234567890',
  'asset-1234567890',
  'none',
  'n/a',
  'na',
  'null',
  'nil',
  'unknown',
  'unavailable',
  'not specified',
  'not available',
  'not applicable',
  'empty',
  'invalid',
  'tbd',
  'pending',
  'test',
  'serial',
  'serialnumber',
  'serial number',
  'oem',
  'default',
  '0123456789',
  '1234567890',
  '123456789',
  '123456',
  '12345',
]);

const CANDIDATE_LIMIT = 10;

/**
 * Trim and lowercase an asset serial number; empty or non-string values return null.
 * Aligned with `packages/assets/src/lib/assetMatchResolver.ts#normalizeAssetSerial`.
 */
export function normalizeAssetSerial(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

/**
 * Reject blank, OEM/BIOS/DMI placeholder, sequential dummy, single-character,
 * and single-repeated-character serial strings before any DB lookup.
 */
export function isPlaceholderAssetSerial(value: unknown): boolean {
  const normalized = normalizeAssetSerial(value);
  if (!normalized) return true;

  const collapsed = normalized.replace(/\s+/g, ' ');
  if (PLACEHOLDER_ASSET_SERIALS.has(collapsed)) return true;

  const stripped = normalized.replace(/[-_.\s:/\\]+/g, '');
  if (stripped.length < 2) return true;
  if (/^(.)\1*$/u.test(stripped)) return true;

  return false;
}

/**
 * Normalize a serial number for unattended strong-key RMM matching.
 * Returns null when blank or rejected by the OEM placeholder blocklist.
 */
export function normalizeStrongAssetSerial(value: unknown): string | null {
  const normalized = normalizeAssetSerial(value);
  if (!normalized || isPlaceholderAssetSerial(normalized)) return null;
  return normalized;
}

/**
 * Normalize a physical asset tag using the canonical asset-numbering rule.
 */
export function normalizeStrongAssetTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = normalizeAssetTag(trimmed);
  return normalized.length > 0 ? normalized : null;
}

/**
 * Extract a physical asset tag from a normalized RMM snapshot, rejecting
 * synthetic provider-prefixed identifiers (e.g. `tanium:<id>`, `datto:<uid>`).
 */
export function strongAssetTagFromSnapshot(args: {
  provider: string;
  assetTag?: string | null;
}): string | null {
  if (typeof args.assetTag !== 'string') return null;
  const trimmed = args.assetTag.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  const providerPrefix = typeof args.provider === 'string' && args.provider.trim().length > 0
    ? `${args.provider.trim().toLowerCase()}:`
    : '';
  if (providerPrefix && lower.startsWith(providerPrefix)) return null;
  if (KNOWN_RMM_PROVIDERS.some((provider) => lower.startsWith(`${provider}:`))) return null;

  return normalizeStrongAssetTag(trimmed);
}

function buildEligibleCandidateQuery(
  conn: Knex | Knex.Transaction,
  input: {
    tenant: string;
    clientId: string;
    integrationType: string;
    forUpdate?: boolean;
  },
): Knex.QueryBuilder {
  const db = tenantDb(conn, input.tenant);
  const query = db
    .table('assets as a')
    .where('a.client_id', input.clientId)
    .whereRaw("LOWER(COALESCE(a.status, '')) <> 'retired'")
    .whereNull('a.rmm_provider')
    .whereNull('a.rmm_device_id')
    .whereNotExists(function archivedStatus() {
      this.select(conn.raw('1'))
        .from('asset_statuses as s')
        .where('s.tenant', input.tenant)
        .andWhereRaw('s.tenant = a.tenant')
        .andWhereRaw('s.slug = a.status')
        .andWhere('s.kind', 'archived');
    })
    .whereNotExists(function activeRmmMapping() {
      this.select(conn.raw('1'))
        .from('tenant_external_entity_mappings as m')
        .where('m.tenant', input.tenant)
        .andWhereRaw('m.tenant = a.tenant')
        .andWhere('m.alga_entity_type', 'asset')
        .andWhereRaw('m.alga_entity_id = a.asset_id::text')
        .whereNull('m.deleted_at')
        .andWhereRaw(
          "(m.integration_type = ? OR m.integration_type = ANY(?::text[]) OR m.integration_type LIKE 'asset:%')",
          [input.integrationType, [...KNOWN_RMM_PROVIDERS]],
        );
    })
    .select('a.asset_id')
    .orderBy('a.asset_id', 'asc')
    .limit(CANDIDATE_LIMIT);

  if (input.forUpdate) {
    query.forUpdate();
  }

  return query;
}

/**
 * Find a single eligible unmapped manual asset for unattended RMM auto-matching.
 *
 * Evaluates normalized serial number first, then normalized asset tag only when
 * serial is absent/blocklisted or matched zero rows. Never falls back to asset
 * tag after a serial ambiguity, and never matches on hostname, name, or MAC.
 */
export async function findStrongKeyAssetMatch(
  conn: Knex | Knex.Transaction,
  input: FindStrongKeyAssetMatchInput,
): Promise<StrongKeyAssetMatchResult> {
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (!clientId) {
    return { outcome: 'none' };
  }

  const normalizedSerial = normalizeStrongAssetSerial(input.serialNumber);
  if (normalizedSerial) {
    const serialRows = await buildEligibleCandidateQuery(conn, {
      tenant: input.tenant,
      clientId,
      integrationType: input.integrationType,
      forUpdate: input.forUpdate,
    })
      .whereNotNull('a.serial_number')
      .whereRaw("LOWER(BTRIM(a.serial_number, E' \\t\\r\\n')) = ?", [normalizedSerial]);

    const candidateAssetIds = (serialRows as Array<{ asset_id: string }>).map((row) => String(row.asset_id));
    if (candidateAssetIds.length === 1) {
      return {
        outcome: 'matched',
        matchKey: 'serial',
        assetId: candidateAssetIds[0]!,
        normalizedKey: normalizedSerial,
      };
    }
    if (candidateAssetIds.length > 1) {
      return {
        outcome: 'ambiguous',
        matchKey: 'serial',
        normalizedKey: normalizedSerial,
        candidateAssetIds,
      };
    }
  }

  const normalizedAssetTag = normalizeStrongAssetTag(input.assetTag);
  if (normalizedAssetTag) {
    const tagRows = await buildEligibleCandidateQuery(conn, {
      tenant: input.tenant,
      clientId,
      integrationType: input.integrationType,
      forUpdate: input.forUpdate,
    }).whereRaw(`${effectiveAssetTagSql('a')} = ?`, [normalizedAssetTag]);

    const candidateAssetIds = (tagRows as Array<{ asset_id: string }>).map((row) => String(row.asset_id));
    if (candidateAssetIds.length === 1) {
      return {
        outcome: 'matched',
        matchKey: 'asset_tag',
        assetId: candidateAssetIds[0]!,
        normalizedKey: normalizedAssetTag,
      };
    }
    if (candidateAssetIds.length > 1) {
      return {
        outcome: 'ambiguous',
        matchKey: 'asset_tag',
        normalizedKey: normalizedAssetTag,
        candidateAssetIds,
      };
    }
  }

  return { outcome: 'none' };
}

export interface UpsertRmmAssetExternalMappingInput {
  tenant: string;
  integrationType: string;
  assetId: string;
  externalDeviceId: string;
  externalRealmId?: string | null;
  metadata?: Record<string, unknown> | null;
  syncStatus?: string;
  now?: string;
  /** Populate `id` via `gen_random_uuid()` on insert when the caller explicitly passes it. */
  generateId?: boolean;
}

/**
 * Persist or revive an active `tenant_external_entity_mappings` row for an RMM asset.
 *
 * `idx_unique_alga_mapping` is a total (non-partial) unique index on
 * `(tenant, integration_type, alga_entity_type, alga_entity_id, COALESCE(external_realm_id, ''))`.
 * When strong-key matching links an asset that previously had a tombstoned mapping row
 * (`deleted_at IS NOT NULL`) in the same realm, a blind `INSERT` collides with 23505.
 * Look up any existing row on that exact unique key and revive/update it in place with
 * `deleted_at: null`, falling back to `INSERT` only when no row exists.
 */
export async function upsertRmmAssetExternalMapping(
  trx: Knex | Knex.Transaction,
  input: UpsertRmmAssetExternalMappingInput,
): Promise<void> {
  const db = tenantDb(trx, input.tenant);
  const realm = input.externalRealmId ?? null;
  const realmKey = realm ?? '';
  const now = input.now ?? new Date().toISOString();

  const existing = await db
    .table('tenant_external_entity_mappings')
    .where({
      integration_type: input.integrationType,
      alga_entity_type: 'asset',
      alga_entity_id: input.assetId,
    })
    .whereRaw("COALESCE(external_realm_id, '') = ?", [realmKey])
    .forUpdate()
    .first<{ id: string }>('id');

  if (existing?.id) {
    await db
      .table('tenant_external_entity_mappings')
      .where({ id: existing.id, integration_type: input.integrationType })
      .update({
        external_entity_id: input.externalDeviceId,
        external_realm_id: realm,
        sync_status: input.syncStatus ?? 'synced',
        last_synced_at: trx.fn.now(),
        metadata: input.metadata ?? null,
        deleted_at: null,
        updated_at: now,
      });
    return;
  }

  await db.table('tenant_external_entity_mappings').insert({
    ...(input.generateId ? { id: trx.raw('gen_random_uuid()') } : {}),
    tenant: input.tenant,
    integration_type: input.integrationType,
    alga_entity_type: 'asset',
    alga_entity_id: input.assetId,
    external_entity_id: input.externalDeviceId,
    external_realm_id: realm,
    sync_status: input.syncStatus ?? 'synced',
    last_synced_at: trx.fn.now(),
    metadata: input.metadata ?? null,
    created_at: now,
    updated_at: now,
  });
}
