/**
 * Hudu article ↔ AlgaPSA document mapping (Phase 3, EE-only).
 *
 * Third sibling on the SHARED CE table `tenant_external_entity_mappings`
 * (`integration_type='hudu'`, `alga_entity_type='document'`). One-to-one per
 * tenant, both directions.
 *
 * `external_realm_id` carries the Hudu company id as a string, or the literal
 * `'global'` for central-KB articles that belong to no company.
 * idx_unique_external_mapping IS scoped by alga_entity_type (migration
 * 20260611130000), so the realm is not there to keep the index disjoint — it
 * records WHICH Hudu KB an article lives in. The push reads it to make sure a
 * client's documentation is never copied into a second KB: a document mapped
 * in one realm is skipped by every other realm's run rather than created
 * again (which is how one client document became N central-KB articles).
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { HUDU_INTEGRATION_TYPE, HUDU_MAPPING_TABLE } from './contracts';
import { HUDU_MAPPING_SYNC_STATUS } from './companyMapping';
import { isConflictPending } from './syncFingerprint';
import type { HuduConflictResolution } from './contactFieldMap';

export const HUDU_KB_MAPPING_ENTITY_TYPE = 'document' as const;

/** Realm for a Hudu article with no company (the central knowledge base). */
export const HUDU_KB_GLOBAL_REALM = 'global' as const;

export function huduKbRealm(companyId: string | number | null | undefined): string {
  return companyId === null || companyId === undefined || companyId === ''
    ? HUDU_KB_GLOBAL_REALM
    : String(companyId);
}

export interface HuduKbMappingMetadata {
  hudu_article_name?: string | null;
  hudu_company_id?: string | number | null;
  folder_id?: number | null;
  url?: string | null;
  draft?: boolean | null;
  stale?: boolean;
  /** The mapped AlgaPSA document no longer exists: a dangling link, not a failure. */
  alga_missing?: boolean;
  /** Hash of the last body applied FROM Hudu into AlgaPSA. */
  last_pull_hash?: string | null;
  /** Hash of the last body pushed FROM AlgaPSA into Hudu. */
  last_push_hash?: string | null;
  hudu_updated_at?: string | null;
  alga_updated_at?: string | null;
  /**
   * Both sides advanced since the last sync (two-way only). The link is INERT
   * in both directions until an operator picks a winner — see
   * conflictDetectedPatch / conflictResolutionPatch.
   */
  conflict?: boolean;
  conflict_at?: string | null;
  /** Each side's live `updated_at` when the conflict was detected. */
  conflict_alga_updated_at?: string | null;
  conflict_hudu_updated_at?: string | null;
  conflict_resolved_winner?: HuduConflictResolution | null;
  conflict_resolved_at?: string | null;
}

export interface HuduKbMappingRow {
  id: string;
  tenant: string;
  integration_type: string;
  alga_entity_type: string;
  alga_entity_id: string;
  external_entity_id: string;
  external_realm_id: string | null;
  sync_status: string | null;
  last_synced_at: Date | string | null;
  metadata: HuduKbMappingMetadata | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export type HuduKbMappingErrorCode =
  | 'document_already_mapped'
  | 'article_already_mapped'
  | 'mapping_conflict';

export type HuduKbMappingWriteResult =
  | { ok: true; mapping: HuduKbMappingRow }
  | { ok: false; code: HuduKbMappingErrorCode; message: string };

export interface SetHuduKbMappingInput {
  documentId: string;
  huduArticleId: string | number;
  huduCompanyId?: string | number | null;
  metadata?: HuduKbMappingMetadata;
}

const scope = {
  integration_type: HUDU_INTEGRATION_TYPE,
  alga_entity_type: HUDU_KB_MAPPING_ENTITY_TYPE,
};

/** Create a mapping row; both sides must be unmapped (replace is clear+set). */
export async function setHuduKbMappingRow(
  knex: Knex,
  tenant: string,
  input: SetHuduKbMappingInput
): Promise<HuduKbMappingWriteResult> {
  const externalId = String(input.huduArticleId);
  const db = tenantDb(knex, tenant);

  const documentTaken = await db.table(HUDU_MAPPING_TABLE)
    .where({ ...scope, alga_entity_id: input.documentId })
    .first('id', 'external_entity_id');
  if (documentTaken) {
    return {
      ok: false,
      code: 'document_already_mapped',
      message: `Document is already linked to Hudu article ${documentTaken.external_entity_id}. Clear that link first.`,
    };
  }

  const articleTaken = await db.table(HUDU_MAPPING_TABLE)
    .where({ ...scope, external_entity_id: externalId })
    .first('id', 'alga_entity_id');
  if (articleTaken) {
    return {
      ok: false,
      code: 'article_already_mapped',
      message: `Hudu article ${externalId} is already linked to another document. Clear that link first.`,
    };
  }

  try {
    const [row] = await db.table(HUDU_MAPPING_TABLE)
      .insert({
        tenant,
        ...scope,
        alga_entity_id: input.documentId,
        external_entity_id: externalId,
        external_realm_id: huduKbRealm(input.huduCompanyId),
        sync_status: HUDU_MAPPING_SYNC_STATUS,
        metadata: JSON.stringify({
          hudu_article_name: input.metadata?.hudu_article_name ?? null,
          hudu_company_id:
            input.huduCompanyId === null || input.huduCompanyId === undefined
              ? null
              : String(input.huduCompanyId),
          folder_id: input.metadata?.folder_id ?? null,
          url: input.metadata?.url ?? null,
          draft: input.metadata?.draft ?? null,
          stale: input.metadata?.stale ?? false,
          last_pull_hash: input.metadata?.last_pull_hash ?? null,
          last_push_hash: input.metadata?.last_push_hash ?? null,
          hudu_updated_at: input.metadata?.hudu_updated_at ?? null,
          alga_updated_at: input.metadata?.alga_updated_at ?? null,
        }),
      })
      .returning('*');
    return { ok: true, mapping: row as HuduKbMappingRow };
  } catch (error) {
    if ((error as { code?: string })?.code === '23505') {
      return {
        ok: false,
        code: 'mapping_conflict',
        message: 'This document or Hudu article was just linked by someone else. Refresh and try again.',
      };
    }
    throw error;
  }
}

export interface ClearHuduKbMappingRef {
  mappingId?: string;
  huduArticleId?: string | number;
  documentId?: string;
}

export async function clearHuduKbMappingRow(
  knex: Knex,
  tenant: string,
  ref: ClearHuduKbMappingRef
): Promise<number> {
  if (!ref.mappingId && ref.huduArticleId === undefined && !ref.documentId) {
    throw new Error('clearHuduKbMappingRow requires mappingId, huduArticleId or documentId');
  }

  const query = tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE).where(scope);
  if (ref.mappingId) {
    query.andWhere({ id: ref.mappingId });
  } else if (ref.huduArticleId !== undefined) {
    query.andWhere({ external_entity_id: String(ref.huduArticleId) });
  } else {
    query.andWhere({ alga_entity_id: ref.documentId });
  }
  return query.del();
}

export interface GetHuduKbMappingRowsFilter {
  /** Hudu company id, or HUDU_KB_GLOBAL_REALM for the central KB. */
  realm?: string | number | null;
  /**
   * Also return rows for these Hudu article ids WHATEVER realm they carry. An
   * article that moved between Hudu companies (or a client re-mapped to a
   * different company) leaves its row stamped with the old realm; without this
   * the realm-scoped query reads the article as unmapped, imports it a second
   * time, and then fails the link — one orphan document per run, forever.
   */
  articleIds?: Array<string | number>;
  /**
   * Cap the rows returned (settings table). Set ⇒ pending conflicts are
   * ordered first, so the links that need a human are on the first page.
   */
  limit?: number;
  /**
   * Client realms the caller may see (mappingScope.ts `huduScopedRealms`), on
   * top of the central KB, which is nobody's client data. Compiled INTO the
   * query so the settings table's rows and its total agree. Omitted (undefined)
   * ⇒ nothing narrows and every realm is returned; an EMPTY array ⇒ the central
   * KB only.
   */
  scopedRealms?: string[];
}

/** `(realm in scope) or central` — the predicate the list and its count share. */
function applyScopedRealms(query: Knex.QueryBuilder, scopedRealms: string[]): Knex.QueryBuilder {
  return query.andWhere((builder) => {
    builder.whereNull('m.external_realm_id').orWhere('m.external_realm_id', HUDU_KB_GLOBAL_REALM);
    if (scopedRealms.length > 0) {
      builder.orWhereIn('m.external_realm_id', scopedRealms);
    }
  });
}

/** The tenant's Hudu article mappings, with the mapped document's name joined on. */
export async function getHuduKbMappingRows(
  knex: Knex,
  tenant: string,
  filter: GetHuduKbMappingRowsFilter = {}
): Promise<Array<HuduKbMappingRow & { document_name: string | null }>> {
  const db = tenantDb(knex, tenant);
  const query = db.table(`${HUDU_MAPPING_TABLE} as m`);
  db.tenantJoin(query, 'documents as d', 'd.tenant', 'm.tenant', {
    type: 'left',
    on(join) {
      join.andOn(knex.raw('d.document_id::text = m.alga_entity_id'));
    },
  });
  query
    .where({
      'm.integration_type': HUDU_INTEGRATION_TYPE,
      'm.alga_entity_type': HUDU_KB_MAPPING_ENTITY_TYPE,
    })
    .select('m.*', 'd.document_name as document_name');
  const articleIds = (filter.articleIds ?? []).map(String);
  if (filter.realm !== undefined) {
    if (articleIds.length === 0) {
      query.andWhere({ 'm.external_realm_id': huduKbRealm(filter.realm) });
    } else {
      query.andWhere((builder) => {
        builder
          .where('m.external_realm_id', huduKbRealm(filter.realm))
          .orWhereIn('m.external_entity_id', articleIds);
      });
    }
  }
  if (filter.scopedRealms !== undefined) {
    applyScopedRealms(query, filter.scopedRealms);
  }
  if (filter.limit !== undefined) {
    query
      .orderByRaw(
        `case when coalesce(m.metadata->>'conflict', 'false') = 'true' then 0 else 1 end, m.last_synced_at desc nulls last`
      )
      .limit(filter.limit);
  }
  return query;
}

/**
 * How many KB links the caller may see (the table shows a capped page).
 * `scopedRealms` counts the same rows the list returns.
 */
export async function countHuduKbMappingRows(
  knex: Knex,
  tenant: string,
  options: { scopedRealms?: string[] } = {}
): Promise<number> {
  const query = tenantDb(knex, tenant).table(`${HUDU_MAPPING_TABLE} as m`).where({
    'm.integration_type': HUDU_INTEGRATION_TYPE,
    'm.alga_entity_type': HUDU_KB_MAPPING_ENTITY_TYPE,
  });
  if (options.scopedRealms !== undefined) {
    applyScopedRealms(query, options.scopedRealms);
  }
  const row = await query.count<{ count: string }>({ count: '*' }).first();
  return Number(row?.count ?? 0);
}

/** One mapping row by id (no joins) — the conflict-resolution path reads its metadata. */
export async function getHuduKbMappingById(
  knex: Knex,
  tenant: string,
  mappingId: string
): Promise<HuduKbMappingRow | null> {
  const row = await tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, id: mappingId })
    .first('*');
  return (row as HuduKbMappingRow) ?? null;
}

/**
 * Whether a row is parked on a two-way conflict: both sides changed the same
 * article since the last sync, so NEITHER change is applied until an operator
 * picks a winner (resolveHuduKbConflict).
 */
export function isConflictedHuduKbMapping(
  row: Pick<HuduKbMappingRow, 'metadata'> | null | undefined
): boolean {
  return isConflictPending(row?.metadata);
}

/**
 * Re-stamp a row's realm after its article moved to another Hudu KB. The link
 * itself (document ↔ article) is unchanged; only the recorded KB moves, so the
 * next run finds the row in the realm the article actually lives in.
 */
export async function realignHuduKbMappingRealm(
  knex: Knex,
  tenant: string,
  mappingId: string,
  huduCompanyId: string | number | null
): Promise<number> {
  const realm = huduKbRealm(huduCompanyId);
  return tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, id: mappingId })
    .update({
      external_realm_id: realm,
      metadata: knex.raw(`coalesce(metadata, '{}'::jsonb) || ?::jsonb`, JSON.stringify({
        hudu_company_id: huduCompanyId === null || huduCompanyId === undefined ? null : String(huduCompanyId),
      })),
    });
}

/** Merge a metadata patch into a mapping row and optionally stamp last_synced_at. */
export async function updateHuduKbMappingMetadata(
  knex: Knex,
  tenant: string,
  mappingId: string,
  patch: HuduKbMappingMetadata,
  syncedAt?: Date | string
): Promise<number> {
  const update: Record<string, unknown> = {
    metadata: knex.raw(`coalesce(metadata, '{}'::jsonb) || ?::jsonb`, JSON.stringify(patch)),
  };
  if (syncedAt !== undefined) {
    update.last_synced_at = syncedAt;
  }
  return tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, id: mappingId })
    .update(update);
}

/**
 * Realm of each already-mapped document, whatever realm that is. The push uses
 * it to refuse to create a SECOND article for a document that is already
 * linked to another Hudu KB (its own realm's run keeps it in sync).
 */
export async function getHuduKbMappingRealmsForDocuments(
  knex: Knex,
  tenant: string,
  documentIds: string[]
): Promise<Map<string, string | null>> {
  if (documentIds.length === 0) return new Map();
  const rows = await tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where(scope)
    .whereIn('alga_entity_id', documentIds)
    .select('alga_entity_id', 'external_realm_id');
  return new Map(
    (rows as Array<{ alga_entity_id: string; external_realm_id: string | null }>).map((row) => [
      String(row.alga_entity_id),
      row.external_realm_id,
    ])
  );
}

/** Hudu article ids already imported, for the Documents tab's "Imported" badge. */
export async function listMappedHuduArticleIds(
  knex: Knex,
  tenant: string
): Promise<Set<string>> {
  const rows = await tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where(scope)
    .select('external_entity_id');
  return new Set(rows.map((row: { external_entity_id: string }) => String(row.external_entity_id)));
}

export async function resolveDocumentIdForHuduArticle(
  knex: Knex,
  tenant: string,
  huduArticleId: string | number
): Promise<string | null> {
  const row = await tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, external_entity_id: String(huduArticleId) })
    .first('alga_entity_id');
  return row?.alga_entity_id ?? null;
}
