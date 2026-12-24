/**
 * Record links in the shared `tenant_external_entity_mappings` table.
 *
 * `external_realm_id` is the Salesbuildr host, so links to one account can
 * never be used against another and reconnecting to the same account restores
 * them. A row without a Salesbuildr id holds `unlinked:<AlgaPSA id>`, because
 * the column is NOT NULL and unique per realm.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  SALESBUILDR_INTEGRATION_TYPE,
  SalesbuildrError,
  UNLINKED_PREFIX,
  isUnlinkedId,
  safeJson,
  type SalesbuildrEntity,
  type SalesbuildrLinkMetadata,
  type SalesbuildrRecordStatus,
} from './contracts';

const TABLE = 'tenant_external_entity_mappings';
export const LINK_PAGE_SIZE = 500;

type Conn = Knex | Knex.Transaction;

export interface SalesbuildrLink {
  id: string;
  algaId: string;
  externalId: string;
  status: SalesbuildrRecordStatus;
  metadata: SalesbuildrLinkMetadata;
  lastSyncedAt: Date | null;
}

export interface LinkScope {
  tenant: string;
  /** The Salesbuildr origin the links belong to. */
  realm: string;
}

export const unlinkedId = (algaId: string): string => `${UNLINKED_PREFIX}${algaId}`;
export const isLinked = (link: SalesbuildrLink): boolean => !isUnlinkedId(link.externalId);

function toLink(row: Record<string, any>): SalesbuildrLink {
  return {
    id: row.id,
    algaId: row.alga_entity_id,
    externalId: row.external_entity_id,
    status: row.sync_status,
    metadata: ((typeof row.metadata === 'string' ? safeJson(row.metadata) : row.metadata) ?? {}) as SalesbuildrLinkMetadata,
    lastSyncedAt: row.last_synced_at ?? null,
  };
}

const COLUMNS = ['id', 'alga_entity_id', 'external_entity_id', 'sync_status', 'metadata', 'last_synced_at'] as const;

/** Live links of one entity type in one Salesbuildr account. */
export function linkQuery(conn: Conn, scope: LinkScope, entity: SalesbuildrEntity): Knex.QueryBuilder {
  return tenantDb(conn, scope.tenant).table(TABLE)
    .where({ integration_type: SALESBUILDR_INTEGRATION_TYPE, alga_entity_type: entity, external_realm_id: scope.realm })
    .whereNull('deleted_at');
}

export async function getLinks(conn: Conn, scope: LinkScope, entity: SalesbuildrEntity, algaIds: readonly string[]): Promise<Map<string, SalesbuildrLink>> {
  if (algaIds.length === 0) return new Map();
  const rows = await linkQuery(conn, scope, entity).whereIn('alga_entity_id', [...algaIds]).select(...COLUMNS);
  return new Map(rows.map((row: Record<string, any>) => [String(row.alga_entity_id), toLink(row)]));
}

export async function pageLinks(conn: Conn, scope: LinkScope, entity: SalesbuildrEntity, afterAlgaId: string | null, limit = LINK_PAGE_SIZE): Promise<SalesbuildrLink[]> {
  const query = linkQuery(conn, scope, entity).orderBy('alga_entity_id').limit(limit).select(...COLUMNS);
  if (afterAlgaId) query.where('alga_entity_id', '>', afterAlgaId);
  return (await query).map(toLink);
}

/** Salesbuildr ids already linked, so a matcher never proposes one twice. */
export async function getTakenExternalIds(conn: Conn, scope: LinkScope, entity: SalesbuildrEntity): Promise<Set<string>> {
  const ids: string[] = await linkQuery(conn, scope, entity).whereNot('external_entity_id', 'like', `${UNLINKED_PREFIX}%`).pluck('external_entity_id');
  return new Set(ids);
}

export interface NewLink {
  algaId: string;
  externalId?: string;
  status: SalesbuildrRecordStatus;
  metadata: SalesbuildrLinkMetadata;
}

/** Insert rows for records that have none; a row another writer added first wins. */
export async function insertLinks(conn: Conn, scope: LinkScope, entity: SalesbuildrEntity, links: readonly NewLink[]): Promise<void> {
  if (links.length === 0) return;
  const now = new Date();
  await tenantDb(conn, scope.tenant).table(TABLE)
    .insert(links.map((link) => ({
      tenant: scope.tenant,
      integration_type: SALESBUILDR_INTEGRATION_TYPE,
      alga_entity_type: entity,
      alga_entity_id: link.algaId,
      external_entity_id: link.externalId ?? unlinkedId(link.algaId),
      external_realm_id: scope.realm,
      sync_status: link.status,
      metadata: JSON.stringify(link.metadata),
      created_at: now,
      updated_at: now,
    })))
    .onConflict()
    .ignore();
}

export async function updateLink(
  conn: Conn,
  scope: LinkScope,
  id: string,
  patch: { externalId?: string; status?: SalesbuildrRecordStatus; metadata?: SalesbuildrLinkMetadata; syncedAt?: Date },
): Promise<void> {
  const update = tenantDb(conn, scope.tenant).table(TABLE).where({ id, integration_type: SALESBUILDR_INTEGRATION_TYPE }).update({
    ...(patch.externalId !== undefined ? { external_entity_id: patch.externalId } : {}),
    ...(patch.status !== undefined ? { sync_status: patch.status } : {}),
    ...(patch.metadata !== undefined ? { metadata: JSON.stringify(patch.metadata) } : {}),
    ...(patch.syncedAt !== undefined ? { last_synced_at: patch.syncedAt } : {}),
    updated_at: new Date(),
  });
  try {
    await update;
  } catch (error) {
    if ((error as { code?: string })?.code === '23505') {
      throw new SalesbuildrError('conflict', 'This Salesbuildr record is already linked to another AlgaPSA record.');
    }
    throw error;
  }
}

/**
 * Change some metadata keys and leave the rest as they are in the database,
 * where the web app may have written meanwhile. `null` and `undefined` remove a key.
 */
export async function patchLink(
  conn: Conn, scope: LinkScope, link: Pick<SalesbuildrLink, 'id'>,
  patch: Partial<Record<keyof SalesbuildrLinkMetadata, unknown>>,
  columns: { externalId?: string; status?: SalesbuildrRecordStatus; syncedAt?: Date } = {},
): Promise<void> {
  const removed = Object.keys(patch).filter((key) => patch[key as keyof SalesbuildrLinkMetadata] == null);
  const written = Object.fromEntries(Object.entries(patch).filter(([, value]) => value != null));
  await tenantDb(conn, scope.tenant).table(TABLE).where({ id: link.id, integration_type: SALESBUILDR_INTEGRATION_TYPE }).update({
    metadata: conn.raw(`(COALESCE(metadata, '{}'::jsonb) - ?::text[]) || ?::jsonb`, [removed, JSON.stringify(written)]),
    ...(columns.externalId !== undefined ? { external_entity_id: columns.externalId } : {}),
    ...(columns.status !== undefined ? { sync_status: columns.status } : {}),
    ...(columns.syncedAt !== undefined ? { last_synced_at: columns.syncedAt } : {}),
    updated_at: new Date(),
  });
}

/** Lock one opportunity's link by its AlgaPSA or its Salesbuildr id. */
export async function lockLink(
  trx: Knex.Transaction, scope: LinkScope, entity: SalesbuildrEntity, by: { algaId: string } | { externalId: string } | { id: string },
): Promise<SalesbuildrLink | null> {
  const where = 'algaId' in by ? { alga_entity_id: by.algaId } : 'externalId' in by ? { external_entity_id: by.externalId } : { id: by.id };
  const row = await linkQuery(trx, scope, entity).where(where).forUpdate().first(...COLUMNS);
  return row ? toLink(row) : null;
}

/**
 * AlgaPSA ids by Salesbuildr id, for records that are linked and not held back.
 * An excluded record is still linked, which `withExcluded` asks for.
 */
export async function getAlgaIds(
  conn: Conn, scope: LinkScope, entity: SalesbuildrEntity, externalIds: readonly string[], { withExcluded = false } = {},
): Promise<Map<string, string>> {
  if (externalIds.length === 0) return new Map();
  const rows = await linkQuery(conn, scope, entity).whereIn('external_entity_id', [...externalIds])
    .whereNotIn('sync_status', withExcluded ? ['proposed'] : ['proposed', 'excluded']).select('external_entity_id', 'alga_entity_id');
  return new Map(rows.map((row: Record<string, any>) => [String(row.external_entity_id), String(row.alga_entity_id)]));
}

/** Remember, before a batch create leaves, that its records may exist afterwards. */
export async function markBatchAttempted(conn: Conn, scope: LinkScope, ids: readonly string[]): Promise<void> {
  await tenantDb(conn, scope.tenant).table(TABLE).whereIn('id', [...ids]).where({ integration_type: SALESBUILDR_INTEGRATION_TYPE })
    .update({ metadata: conn.raw(`COALESCE(metadata, '{}'::jsonb) || '{"batchAttempted": true}'::jsonb`), updated_at: new Date() });
}

/** Our own placeholder rows only: a linked row is never removed. */
export async function deleteUnlinkedRows(conn: Conn, scope: LinkScope, entity: SalesbuildrEntity, algaIds: readonly string[]): Promise<void> {
  if (algaIds.length === 0) return;
  await linkQuery(conn, scope, entity).whereIn('alga_entity_id', [...algaIds]).where('external_entity_id', 'like', `${UNLINKED_PREFIX}%`).delete();
}

export type LinkCounts = Record<SalesbuildrEntity, { linked: number; pending: number; review: number; failed: number; excluded: number }>;

export async function countLinks(conn: Conn, scope: LinkScope): Promise<LinkCounts> {
  const empty = () => ({ linked: 0, pending: 0, review: 0, failed: 0, excluded: 0 });
  const counts: LinkCounts = { client: empty(), contact: empty(), service: empty(), opportunity: empty() };
  const rows = await tenantDb(conn, scope.tenant).table(TABLE)
    .where({ integration_type: SALESBUILDR_INTEGRATION_TYPE, external_realm_id: scope.realm })
    .whereNull('deleted_at')
    .groupBy('alga_entity_type', 'sync_status')
    .select('alga_entity_type', 'sync_status')
    .count('* as count');
  for (const row of rows as Array<Record<string, any>>) {
    const bucket = counts[row.alga_entity_type as SalesbuildrEntity];
    if (!bucket) continue;
    const count = Number(row.count);
    const status = row.sync_status as SalesbuildrRecordStatus;
    if (status === 'synced' || status === 'inactive') bucket.linked += count;
    else if (status === 'proposed' || status === 'conflict') bucket.review += count;
    else if (status === 'create' || status === 'confirmed') bucket.pending += count;
    else if (status === 'error') bucket.failed += count;
    else if (status === 'excluded') bucket.excluded += count;
  }
  return counts;
}
