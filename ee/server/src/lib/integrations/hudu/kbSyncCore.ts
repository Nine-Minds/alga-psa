/**
 * Hudu knowledge-base (article) two-way sync core (Phase 3, EE-only, session-free).
 *
 * One realm per invocation — a mapped client's Hudu company, or Hudu's central
 * KB (`HUDU_KB_GLOBAL_REALM`). The tenant engine (runHuduTenantSync) loops
 * realms; the manual action calls it for one.
 *
 * Direction rules (see ee/plans/2026-12-04-hudu-contact-kb-sync/DECISIONS.md):
 * - pull: Hudu articles → in-app BlockNote documents, filed under the
 *   `Hudu KB` folder path and associated to the client.
 * - push: mapped documents (plus, with push_unmapped, unmapped documents in
 *   that folder) → Hudu articles.
 * - two_way: both, decided per record by resolveSyncWinner.
 *
 * Same invariants as the contact core: echo suppression via body fingerprints,
 * newest-wins with an explicit conflict flag, and NO deletes — an archived or
 * vanished article flags the mapping `stale` and leaves the document alone.
 *
 * Session-free: documents are written through the models inside a caller-owned
 * transaction and attributed to the supplied actor, because the withAuth
 * document actions need a session the daily job does not have.
 */

import logger from '@alga-psa/core/logger';
import { createTenantKnex } from 'server/src/lib/db';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import Document from '@alga-psa/documents/models/document';
import DocumentAssociation from '@alga-psa/documents/models/documentAssociation';
import type { IDocument } from '@alga-psa/types';
import { createHuduClient, HuduRequestError } from './huduClient';
import type { HuduClient, HuduErrorKind } from './huduClient';
import { getHuduIntegration } from './huduIntegrationRepository';
import { resolveHuduCompanyIdForClient } from './companyMapping';
import { buildHuduRecordUrl } from './referenceData';
import { blocksToHuduHtml, huduHtmlToBlocks, parseBlockData } from './articleContent';
import {
  HUDU_KB_FOLDER_PATH,
  parseHuduKbSync,
  type HuduKbSyncSettings,
} from './kbSyncConfig';
import {
  getHuduKbMappingRows,
  HUDU_KB_GLOBAL_REALM,
  huduKbRealm,
  setHuduKbMappingRow,
  updateHuduKbMappingMetadata,
  type HuduKbMappingRow,
} from './kbMapping';
import { huduPayloadHash, resolveSyncWinner } from './syncFingerprint';
import type { HuduArticle } from './contracts';
import { directionPulls, directionPushes } from './contactFieldMap';

export interface HuduKbSyncCounts {
  /** Documents created in AlgaPSA from Hudu articles. */
  created: number;
  /** Documents updated in AlgaPSA from Hudu. */
  updated: number;
  /** Hudu articles created from AlgaPSA documents. */
  pushedCreated: number;
  /** Hudu articles updated from AlgaPSA documents. */
  pushedUpdated: number;
  skipped: number;
  stale: number;
  conflicts: number;
  failed: number;
}

export type HuduKbSyncResult =
  | ({ state: 'ok'; syncedAt: string } & HuduKbSyncCounts)
  | { state: 'unmapped' }
  | { state: 'disabled' }
  | { state: 'error'; error: string; errorKind?: HuduErrorKind };

export function emptyKbSyncCounts(): HuduKbSyncCounts {
  return {
    created: 0,
    updated: 0,
    pushedCreated: 0,
    pushedUpdated: 0,
    skipped: 0,
    stale: 0,
    conflicts: 0,
    failed: 0,
  };
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorResult(error: unknown): Extract<HuduKbSyncResult, { state: 'error' }> {
  return {
    state: 'error',
    error: toErrorMessage(error),
    ...(error instanceof HuduRequestError ? { errorKind: error.hudu.kind } : {}),
  };
}

export interface HuduKbSyncConfig {
  settings: HuduKbSyncSettings;
  baseUrl: string | null;
}

export async function resolveKbSyncConfig(knex: Knex, tenant: string): Promise<HuduKbSyncConfig> {
  const row = await getHuduIntegration(knex, tenant);
  return { settings: parseHuduKbSync(row?.settings), baseUrl: row?.base_url ?? null };
}

interface AlgaDocumentRow {
  document_id: string;
  document_name: string;
  updated_at: Date | string | null;
  block_data: unknown;
}

/**
 * Sync one realm's KB. `clientId` is null for the central (global) Hudu KB,
 * where documents are created without a client association.
 */
export async function syncHuduKbRealmCore(
  tenant: string,
  actorUserId: string,
  clientId: string | null,
  options: { config?: HuduKbSyncConfig } = {}
): Promise<HuduKbSyncResult> {
  try {
    const { knex } = await createTenantKnex(tenant);
    const config = options.config ?? (await resolveKbSyncConfig(knex, tenant));
    if (!config.settings.enabled) return { state: 'disabled' };

    let huduCompanyId: string | null = null;
    if (clientId) {
      huduCompanyId = await resolveHuduCompanyIdForClient(knex, tenant, clientId);
      if (!huduCompanyId) return { state: 'unmapped' };
    }
    const realm = huduKbRealm(huduCompanyId);

    const counts = emptyKbSyncCounts();
    const syncedAt = new Date().toISOString();
    const client = await createHuduClient(tenant);

    const articles = await fetchRealmArticles(client, huduCompanyId);
    const articleById = new Map(articles.map((article) => [String(article.id), article]));

    const mappingRows = await getHuduKbMappingRows(knex, tenant, { realm });
    // Typed to the base row so a freshly written mapping (no joined document
    // name) can be cached alongside the joined ones.
    const mappingByArticleId = new Map<string, HuduKbMappingRow>(
      mappingRows.map((row) => [row.external_entity_id, row])
    );
    const mappingByDocumentId = new Map<string, HuduKbMappingRow>(
      mappingRows.map((row) => [row.alga_entity_id, row])
    );

    // ---- Pull: Hudu article → in-app document ----
    if (directionPulls(config.settings.direction)) {
      for (const article of articles) {
        try {
          const mapping = mappingByArticleId.get(String(article.id)) ?? null;

          if (article.archived === true) {
            if (mapping && mapping.metadata?.stale !== true) {
              counts.stale += 1;
              await updateHuduKbMappingMetadata(knex, tenant, mapping.id, { stale: true }, syncedAt);
            } else {
              counts.skipped += 1;
            }
            continue;
          }
          if (article.draft === true && !config.settings.include_drafts) {
            counts.skipped += 1;
            continue;
          }

          const body = await loadArticleBody(client, article);
          const pullHash = huduPayloadHash({ name: article.name, content: body });

          if (!mapping) {
            const blocks = await huduHtmlToBlocks(body);
            const documentId = await createDocumentFromArticle(
              knex,
              tenant,
              actorUserId,
              clientId,
              article.name,
              blocks
            );
            const write = await setHuduKbMappingRow(knex, tenant, {
              documentId,
              huduArticleId: article.id,
              huduCompanyId,
              metadata: {
                hudu_article_name: article.name,
                folder_id: article.folder_id ?? null,
                url: buildHuduRecordUrl(article, config.baseUrl),
                draft: article.draft ?? null,
                last_pull_hash: pullHash,
                hudu_updated_at: article.updated_at ?? null,
                alga_updated_at: syncedAt,
              },
            });
            if (!write.ok) {
              counts.failed += 1;
              continue;
            }
            mappingByArticleId.set(String(article.id), write.mapping);
            mappingByDocumentId.set(documentId, write.mapping);
            counts.created += 1;
            continue;
          }

          // ECHO SUPPRESSION: our own push, or an unchanged body.
          if (
            mapping.metadata?.last_push_hash === pullHash ||
            mapping.metadata?.last_pull_hash === pullHash
          ) {
            counts.skipped += 1;
            await updateHuduKbMappingMetadata(
              knex,
              tenant,
              mapping.id,
              { hudu_updated_at: article.updated_at ?? null, stale: false },
              syncedAt
            );
            continue;
          }

          const document = await readDocument(knex, tenant, mapping.alga_entity_id);
          if (!document) {
            counts.failed += 1;
            continue;
          }

          if (config.settings.direction === 'two_way') {
            const winner = resolveSyncWinner({
              algaUpdatedAt: document.updated_at,
              huduUpdatedAt: article.updated_at ?? null,
              lastAlgaUpdatedAt: mapping.metadata?.alga_updated_at ?? null,
              lastHuduUpdatedAt: mapping.metadata?.hudu_updated_at ?? null,
            });
            if (winner === 'conflict') {
              counts.conflicts += 1;
              await updateHuduKbMappingMetadata(
                knex,
                tenant,
                mapping.id,
                { conflict: true, conflict_at: syncedAt },
                syncedAt
              );
              if (config.settings.conflict_winner === 'alga') {
                counts.skipped += 1;
                continue;
              }
            } else if (winner !== 'hudu') {
              counts.skipped += 1;
              continue;
            }
          }

          const blocks = await huduHtmlToBlocks(body);
          await writeDocumentContent(knex, tenant, actorUserId, document.document_id, article.name, blocks);
          counts.updated += 1;
          await updateHuduKbMappingMetadata(
            knex,
            tenant,
            mapping.id,
            {
              hudu_article_name: article.name,
              stale: false,
              conflict: false,
              last_pull_hash: pullHash,
              hudu_updated_at: article.updated_at ?? null,
              alga_updated_at: new Date().toISOString(),
            },
            syncedAt
          );
        } catch (error) {
          counts.failed += 1;
          logger.warn('[HuduKbSyncCore] pull article failed', {
            tenant,
            realm,
            articleId: article.id,
            error: toErrorMessage(error),
          });
        }
      }
    }

    // ---- Push: in-app document → Hudu article ----
    if (directionPushes(config.settings.direction)) {
      const documents = await listPushableDocuments(knex, tenant, clientId, {
        mappedDocumentIds: [...mappingByDocumentId.keys()],
        includeUnmapped: config.settings.push_unmapped,
      });

      for (const document of documents) {
        try {
          const mapping = mappingByDocumentId.get(document.document_id) ?? null;
          const content = blocksToHuduHtml(parseBlockData(document.block_data));
          const pushHash = huduPayloadHash({ name: document.document_name, content });

          if (!mapping) {
            const created = await client.createArticle({
              name: document.document_name,
              content,
              ...(huduCompanyId ? { company_id: Number(huduCompanyId) } : {}),
            });
            const write = await setHuduKbMappingRow(knex, tenant, {
              documentId: document.document_id,
              huduArticleId: created.id,
              huduCompanyId,
              metadata: {
                hudu_article_name: created.name,
                url: buildHuduRecordUrl(created, config.baseUrl),
                last_push_hash: pushHash,
                hudu_updated_at: created.updated_at ?? null,
                alga_updated_at: isoOrNull(document.updated_at),
              },
            });
            if (!write.ok) {
              counts.failed += 1;
              continue;
            }
            mappingByDocumentId.set(document.document_id, write.mapping);
            mappingByArticleId.set(String(created.id), write.mapping);
            counts.pushedCreated += 1;
            continue;
          }

          if (
            mapping.metadata?.last_push_hash === pushHash ||
            mapping.metadata?.last_pull_hash === pushHash
          ) {
            counts.skipped += 1;
            continue;
          }

          const article = articleById.get(mapping.external_entity_id) ?? null;
          if (config.settings.direction === 'two_way') {
            const winner = resolveSyncWinner({
              algaUpdatedAt: document.updated_at,
              huduUpdatedAt: article?.updated_at ?? null,
              lastAlgaUpdatedAt: mapping.metadata?.alga_updated_at ?? null,
              lastHuduUpdatedAt: mapping.metadata?.hudu_updated_at ?? null,
            });
            if (winner === 'conflict' && config.settings.conflict_winner !== 'alga') {
              counts.skipped += 1;
              continue;
            }
            if (winner !== 'alga' && winner !== 'conflict') {
              counts.skipped += 1;
              continue;
            }
          }

          const updated = await client.updateArticle(Number(mapping.external_entity_id), {
            name: document.document_name,
            content,
          });
          counts.pushedUpdated += 1;
          await updateHuduKbMappingMetadata(
            knex,
            tenant,
            mapping.id,
            {
              hudu_article_name: updated.name,
              stale: false,
              conflict: false,
              last_push_hash: pushHash,
              hudu_updated_at: updated.updated_at ?? null,
              alga_updated_at: isoOrNull(document.updated_at),
            },
            syncedAt
          );
        } catch (error) {
          counts.failed += 1;
          logger.warn('[HuduKbSyncCore] push document failed', {
            tenant,
            realm,
            documentId: document.document_id,
            error: toErrorMessage(error),
          });
        }
      }
    }

    // ---- Mapped articles that vanished from Hudu ⇒ stale, never deleted ----
    for (const mapping of mappingRows) {
      if (articleById.has(mapping.external_entity_id)) continue;
      if (mapping.metadata?.stale === true) continue;
      counts.stale += 1;
      await updateHuduKbMappingMetadata(knex, tenant, mapping.id, { stale: true }, syncedAt);
    }

    logger.info('[HuduKbSyncCore] sync completed', { tenant, realm, clientId, ...counts });

    return { state: 'ok', syncedAt, ...counts };
  } catch (error) {
    logger.error('[HuduKbSyncCore] syncHuduKbRealm failed', {
      tenant,
      clientId,
      error: toErrorMessage(error),
    });
    return errorResult(error);
  }
}

// ============ Hudu reads ============

/**
 * Every article in a realm. The company-scoped list is paginated by the client;
 * the central KB has no company filter, so pages are walked here and
 * company-owned articles are filtered out.
 */
async function fetchRealmArticles(
  client: HuduClient,
  huduCompanyId: string | null
): Promise<HuduArticle[]> {
  if (huduCompanyId) {
    return client.getArticles(Number(huduCompanyId));
  }

  const collected: HuduArticle[] = [];
  const maxPages = 200; // 25/page ⇒ 5k central articles, well past any real KB
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = await client.listAllArticles({ page });
    collected.push(
      ...batch.filter((article) => article.company_id === null || article.company_id === undefined)
    );
    if (batch.length < 25) break;
  }
  return collected;
}

/** List payloads already carry `content`; a missing body falls back to a single GET. */
async function loadArticleBody(client: HuduClient, article: HuduArticle): Promise<string> {
  if (typeof article.content === 'string') return article.content;
  const full = await client.getArticle(article.id);
  return full?.content ?? '';
}

// ============ Document reads/writes ============

async function readDocument(
  knex: Knex,
  tenant: string,
  documentId: string
): Promise<AlgaDocumentRow | null> {
  const db = tenantDb(knex, tenant);
  const document = await db.table('documents')
    .where({ document_id: documentId })
    .first('document_id', 'document_name', 'updated_at');
  if (!document) return null;
  const content = await db.table('document_block_content')
    .where({ document_id: documentId })
    .first('block_data');
  return { ...(document as Omit<AlgaDocumentRow, 'block_data'>), block_data: content?.block_data ?? null };
}

/**
 * Documents the push considers: everything already mapped, plus (opt-in) the
 * unmapped block documents filed under the Hudu KB folder for this realm.
 */
async function listPushableDocuments(
  knex: Knex,
  tenant: string,
  clientId: string | null,
  options: { mappedDocumentIds: string[]; includeUnmapped: boolean }
): Promise<AlgaDocumentRow[]> {
  const db = tenantDb(knex, tenant);
  const ids = new Set(options.mappedDocumentIds);

  if (options.includeUnmapped) {
    const query = db.table('documents as d')
      .where('d.folder_path', HUDU_KB_FOLDER_PATH)
      .select('d.document_id');
    if (clientId) {
      db.tenantJoin(query, 'document_associations as a', 'a.document_id', 'd.document_id', {
        type: 'inner',
      });
      query.andWhere({ 'a.entity_type': 'client', 'a.entity_id': clientId });
    }
    const rows = await query;
    for (const row of rows as Array<{ document_id: string }>) ids.add(String(row.document_id));
  }

  if (ids.size === 0) return [];

  const documents = await db.table('documents')
    .whereIn('document_id', [...ids])
    .select('document_id', 'document_name', 'updated_at');
  const contents = await db.table('document_block_content')
    .whereIn('document_id', [...ids])
    .select('document_id', 'block_data');
  const blockByDocument = new Map(
    (contents as Array<{ document_id: string; block_data: unknown }>).map((row) => [
      String(row.document_id),
      row.block_data,
    ])
  );

  // A document with no block content is a file upload, not a KB article.
  return (documents as Array<Omit<AlgaDocumentRow, 'block_data'>>)
    .filter((document) => blockByDocument.has(String(document.document_id)))
    .map((document) => ({
      ...document,
      block_data: blockByDocument.get(String(document.document_id)) ?? null,
    }));
}

async function createDocumentFromArticle(
  knex: Knex,
  tenant: string,
  actorUserId: string,
  clientId: string | null,
  name: string,
  blocks: unknown
): Promise<string> {
  return withTransaction(knex, async (trx) => {
    const documentId = uuidv4();
    const documentData: IDocument = {
      document_id: documentId,
      document_name: name,
      user_id: actorUserId,
      created_by: actorUserId,
      tenant,
      type_id: null,
      folder_path: HUDU_KB_FOLDER_PATH,
      order_number: 0,
    } as IDocument;
    await Document.insert(trx, documentData);

    await tenantDb(trx, tenant).table('document_block_content').insert({
      content_id: uuidv4(),
      document_id: documentId,
      block_data: JSON.stringify(blocks),
      tenant,
      created_at: trx.fn.now(),
      updated_at: trx.fn.now(),
    });

    if (clientId) {
      await DocumentAssociation.create(trx, {
        document_id: documentId,
        entity_id: clientId,
        entity_type: 'client',
        tenant,
      });
    }

    return documentId;
  });
}

async function writeDocumentContent(
  knex: Knex,
  tenant: string,
  actorUserId: string,
  documentId: string,
  name: string,
  blocks: unknown
): Promise<void> {
  await withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    const existing = await db.table('document_block_content').where({ document_id: documentId }).first('content_id');
    if (existing) {
      await db.table('document_block_content')
        .where({ document_id: documentId })
        .update({ block_data: JSON.stringify(blocks), updated_at: trx.fn.now() });
    } else {
      await db.table('document_block_content').insert({
        content_id: uuidv4(),
        document_id: documentId,
        block_data: JSON.stringify(blocks),
        tenant,
        created_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      });
    }
    await db.table('documents')
      .where({ document_id: documentId })
      .update({ document_name: name, edited_by: actorUserId, updated_at: trx.fn.now() });
  });
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export { HUDU_KB_GLOBAL_REALM };
