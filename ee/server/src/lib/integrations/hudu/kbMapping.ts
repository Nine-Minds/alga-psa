/**
 * Hudu article ↔ AlgaPSA document mapping (Phase 3, EE-only).
 *
 * Third sibling on the SHARED CE table `tenant_external_entity_mappings`
 * (`integration_type='hudu'`, `alga_entity_type='document'`). One-to-one per
 * tenant, both directions.
 *
 * `external_realm_id` carries the Hudu company id as a string, or the literal
 * `'global'` for central-KB articles that belong to no company. Like the asset
 * and contact rows this keeps the (not entity-type-scoped)
 * idx_unique_external_mapping index disjoint from the client mapping rows,
 * whose realm is null.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { HUDU_INTEGRATION_TYPE, HUDU_MAPPING_TABLE } from './contracts';
import { HUDU_MAPPING_SYNC_STATUS } from './companyMapping';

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
  /** Hash of the last body applied FROM Hudu into AlgaPSA. */
  last_pull_hash?: string | null;
  /** Hash of the last body pushed FROM AlgaPSA into Hudu. */
  last_push_hash?: string | null;
  hudu_updated_at?: string | null;
  alga_updated_at?: string | null;
  conflict?: boolean;
  conflict_at?: string | null;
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
  if (filter.realm !== undefined) {
    query.andWhere({ 'm.external_realm_id': huduKbRealm(filter.realm) });
  }
  return query;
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
