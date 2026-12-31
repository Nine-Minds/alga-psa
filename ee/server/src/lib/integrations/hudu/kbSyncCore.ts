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
 * newest-wins, and NO deletes — an archived or vanished article flags the
 * mapping `stale` and leaves the document alone. When BOTH sides changed since
 * the last sync nothing is written at all: the link is parked as a pending
 * conflict (inert in both directions, counted in the summary) until an operator
 * picks the side to keep (resolveHuduKbConflict).
 *
 * Session-free: documents are written through the models inside a caller-owned
 * transaction and attributed to the supplied actor, because the withAuth
 * document actions need a session the daily job does not have.
 */

import logger from '@alga-psa/core/logger';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildDocumentAssociatedPayload } from '@alga-psa/workflow-streams';
import { CacheFactory } from 'server/src/lib/cache/CacheFactory';
import { createTenantKnex } from 'server/src/lib/db';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import DocumentAssociation from '@alga-psa/documents/models/documentAssociation';
import {
  createKbArticle,
  createKbArticleForDocument,
  publishKbArticleCreated,
} from '@alga-psa/shared/models/kbArticleModel';
import { createHuduClient, HuduRequestError } from './huduClient';
import type { HuduClient, HuduErrorKind } from './huduClient';
import { getHuduIntegration } from './huduIntegrationRepository';
import { resolveHuduCompanyIdForClient } from './companyMapping';
import { buildHuduRecordUrl } from './referenceData';
import { blocksToHuduHtml, huduArticleHasBody, huduHtmlToBlocks, readDocumentBlocks } from './articleContent';
import {
  HUDU_KB_FOLDER_PATH,
  parseHuduKbSync,
  type HuduKbSyncSettings,
} from './kbSyncConfig';
import {
  getHuduKbMappingRealmsForDocuments,
  getHuduKbMappingRows,
  HUDU_KB_GLOBAL_REALM,
  huduKbRealm,
  isConflictedHuduKbMapping,
  realignHuduKbMappingRealm,
  setHuduKbMappingRow,
  updateHuduKbMappingMetadata,
  type HuduKbMappingMetadata,
  type HuduKbMappingRow,
  type HuduKbMappingWriteResult,
} from './kbMapping';
import {
  conflictClearedPatch,
  conflictDetectedPatch,
  huduPayloadHash,
  recordedSyncTimestamps,
  resolveSyncWinner,
} from './syncFingerprint';
import type { HuduArticle } from './contracts';
import { directionPulls, directionPushes } from './contactFieldMap';

export interface HuduKbSyncCounts {
  /** KB articles created in AlgaPSA from Hudu articles. */
  created: number;
  /** KB articles updated in AlgaPSA from Hudu (title and body only). */
  updated: number;
  /**
   * Documents imported under `/Hudu KB` before this sync created KB articles,
   * given the article row they should have had. Content is untouched, so a
   * conversion is not an AlgaPSA edit.
   */
  converted: number;
  /** Hudu articles created from AlgaPSA documents. */
  pushedCreated: number;
  /** Hudu articles updated from AlgaPSA documents. */
  pushedUpdated: number;
  skipped: number;
  stale: number;
  /**
   * Links parked on a conflict: both sides changed since the last sync, so
   * nothing was written and an operator has to pick the side to keep.
   */
  conflicts: number;
  failed: number;
}

/**
 * How many per-record explanations one realm run reports. Same bound, and the
 * same reason, as the contact core's HUDU_CONTACT_ISSUE_LIMIT: the summary is
 * stored jsonb read by one card.
 */
export const HUDU_KB_ISSUE_LIMIT = 10;

export type HuduKbSyncResult =
  | ({ state: 'ok'; syncedAt: string; issues: string[] } & HuduKbSyncCounts)
  | { state: 'unmapped' }
  | { state: 'disabled' }
  | { state: 'error'; error: string; errorKind?: HuduErrorKind };

export function emptyKbSyncCounts(): HuduKbSyncCounts {
  return {
    created: 0,
    updated: 0,
    converted: 0,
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

/** Longest reason one issue line carries; the full text stays in the log. */
const ISSUE_REASON_MAX = 180;

/**
 * A failure reason an admin can read. The raw message is developer output: a
 * runtime error carries a stack, and a bundled module name
 * ("…react.js__[app-rsc]… createContext is not a function") says nothing about
 * the article that failed. Keep the first line, drop anything that looks like a
 * frame or a module path, and bound the length.
 */
function issueReason(error: unknown): string {
  const first = toErrorMessage(error).split('\n')[0] ?? '';
  const cleaned = first
    // Bundler/module noise: webpack ids, [app-rsc]/[server] layer tags, paths.
    .replace(/\(?(?:webpack-internal|file|node):\/\/[^\s)]*\)?/gi, '')
    .replace(/\[[a-z-]+\]__?/gi, '')
    .replace(/(?:[\w.-]*\/)*[\w.-]+\.(?:m?[jt]sx?|cjs)(?::\d+(?::\d+)?)?/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const reason = cleaned || 'the sync could not complete this record (see the server log)';
  return reason.length > ISSUE_REASON_MAX ? `${reason.slice(0, ISSUE_REASON_MAX - 1)}…` : reason;
}

/** How a document names itself in a run issue: its title, else its id. */
function documentLabel(document: Pick<AlgaDocumentRow, 'document_id' | 'document_name'>): string {
  return String(document.document_name ?? '').trim() || document.document_id;
}

/** Why a mapping write was refused. The EE tsconfig does not narrow on `.ok`. */
function mappingWriteMessage(write: HuduKbMappingWriteResult): string {
  return (write as Extract<HuduKbMappingWriteResult, { ok: false }>).message;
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
    /**
     * What went wrong, per record, in words an admin can act on. The card used
     * to show a bare "1 failed" with the reason only in the server log — which
     * is how a KB pull that failed on EVERY article looked like a counter
     * rather than a bug. Same bounded list the contact card shows.
     */
    const issues: string[] = [];
    let issuesOmitted = 0;
    const noteIssue = (message: string): void => {
      if (issues.length >= HUDU_KB_ISSUE_LIMIT) {
        issuesOmitted += 1;
        return;
      }
      issues.push(message);
    };
    // A parked conflict is counted once per record, not once per direction:
    // the pull flags it and the push then finds it already flagged.
    const conflicted = new Set<string>();
    const countConflict = (mappingId: string): void => {
      if (conflicted.has(mappingId)) return;
      conflicted.add(mappingId);
      counts.conflicts += 1;
    };
    const client = await createHuduClient(tenant);

    const articles = await fetchRealmArticles(client, huduCompanyId);
    const articleById = new Map(articles.map((article) => [String(article.id), article]));

    // Realm rows PLUS a row for any article we just fetched whatever realm it
    // carries, so an article that moved between Hudu KBs is recognised as
    // already imported instead of imported again (and then refused) every run.
    const mappingRows = await getHuduKbMappingRows(knex, tenant, {
      realm,
      articleIds: articles.map((article) => article.id),
    });
    // Typed to the base row so a freshly written mapping (no joined document
    // name) can be cached alongside the joined ones.
    const mappingByArticleId = new Map<string, HuduKbMappingRow>(
      mappingRows.map((row) => [row.external_entity_id, row])
    );
    const mappingByDocumentId = new Map<string, HuduKbMappingRow>(
      mappingRows.map((row) => [row.alga_entity_id, row])
    );

    /**
     * Persist a metadata patch AND keep the in-run caches coherent, so the push
     * phase sees the fingerprints the pull just stamped. Reading the pre-pull
     * copy made the push re-assert the lossy HTML round trip of an article
     * nobody had edited.
     */
    const stamp = async (
      mapping: HuduKbMappingRow,
      patch: HuduKbMappingMetadata
    ): Promise<HuduKbMappingRow> => {
      await updateHuduKbMappingMetadata(knex, tenant, mapping.id, patch, syncedAt);
      const merged: HuduKbMappingRow = {
        ...mapping,
        last_synced_at: syncedAt,
        metadata: { ...(mapping.metadata ?? {}), ...patch },
      };
      mappingByArticleId.set(merged.external_entity_id, merged);
      mappingByDocumentId.set(merged.alga_entity_id, merged);
      return merged;
    };

    /**
     * An article whose mapping row still names another realm moved between
     * Hudu KBs (or the client was re-mapped). The link is kept — it is the same
     * article — and only the recorded realm moves, which is what stops the pull
     * creating a second document for it.
     */
    const alignRealm = async (mapping: HuduKbMappingRow): Promise<HuduKbMappingRow> => {
      if (mapping.external_realm_id === realm) return mapping;
      await realignHuduKbMappingRealm(knex, tenant, mapping.id, huduCompanyId);
      logger.info('[HuduKbSyncCore] re-aligned a KB mapping to the article’s current Hudu KB', {
        tenant,
        mappingId: mapping.id,
        from: mapping.external_realm_id,
        to: realm,
      });
      const merged: HuduKbMappingRow = { ...mapping, external_realm_id: realm };
      mappingByArticleId.set(merged.external_entity_id, merged);
      mappingByDocumentId.set(merged.alga_entity_id, merged);
      return merged;
    };

    // ---- Convert the documents imported before articles existed ----
    // Every one of them carries a mapping row, so the links ARE the list. Runs
    // whatever the direction: it repairs a record, it does not sync one.
    for (const row of mappingRows) {
      const mapping = mappingByArticleId.get(row.external_entity_id) ?? row;
      if (mapping.metadata?.alga_missing === true) continue;
      try {
        const document = await readDocument(knex, tenant, mapping.alga_entity_id);
        if (!document) continue;
        const converted = await convertDocumentToKbArticle(
          knex,
          tenant,
          actorUserId,
          document,
          newArticleDefaults(config.settings, clientId, mapping.metadata?.draft === true)
        );
        if (converted) counts.converted += 1;
      } catch (error) {
        counts.failed += 1;
        noteIssue(
          `Hudu article "${String(mapping.metadata?.hudu_article_name ?? '').trim() || `#${mapping.external_entity_id}`}": ${issueReason(error)}`
        );
        logger.warn('[HuduKbSyncCore] converting an imported document into a KB article failed', {
          tenant,
          realm,
          documentId: mapping.alga_entity_id,
          error: toErrorMessage(error),
        });
      }
    }

    // ---- Pull: Hudu article → in-app document ----
    if (directionPulls(config.settings.direction)) {
      for (const article of articles) {
        try {
          const existing = mappingByArticleId.get(String(article.id)) ?? null;
          const mapping = existing ? await alignRealm(existing) : null;

          if (article.archived === true) {
            if (mapping && mapping.metadata?.stale !== true) {
              counts.stale += 1;
              await stamp(mapping, { stale: true });
            } else {
              counts.skipped += 1;
            }
            continue;
          }
          if (article.draft === true && !config.settings.include_drafts) {
            counts.skipped += 1;
            continue;
          }

          // A parked conflict is inert in BOTH directions: both sides changed
          // this article, so neither change is applied until an operator picks
          // the side to keep (resolveHuduKbConflict). Checked before the body
          // is fetched — there is nothing to do with it.
          if (isConflictedHuduKbMapping(mapping)) {
            countConflict(mapping!.id);
            continue;
          }

          const body = await loadArticleBody(client, article);
          const pullHash = articlePullHash(article.name, body);

          if (!mapping) {
            const blocks = await huduHtmlToBlocks(body);
            const { documentId, associationId } = await createArticleFromHuduArticle(
              knex,
              tenant,
              actorUserId,
              clientId,
              article.name,
              blocks,
              newArticleDefaults(config.settings, clientId, article.draft === true)
            );
            const written = await readDocument(knex, tenant, documentId);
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
                // The round trip is lossy by design, so the body we would push
                // back is NOT the body we received. Fingerprint it now or the
                // next two_way run reads our own import as a local edit and
                // overwrites Hudu's HTML with the degraded version.
                last_push_hash: documentPushHash(article.name, blocks),
                hudu_updated_at: isoOrNull(article.updated_at),
                alga_updated_at: isoOrNull(written?.updated_at) ?? syncedAt,
              },
            });
            if (!write.ok) {
              counts.failed += 1;
              noteIssue(`Hudu article "${article.name}": ${mappingWriteMessage(write)}`);
              continue;
            }
            mappingByArticleId.set(String(article.id), write.mapping);
            mappingByDocumentId.set(documentId, write.mapping);
            if (clientId && associationId) {
              await publishDocumentAssociated(tenant, documentId, clientId, associationId, actorUserId);
            }
            await publishDocumentUpdated(tenant, documentId, actorUserId, ['document_name', 'content']);
            counts.created += 1;
            continue;
          }

          // ECHO SUPPRESSION: the article is byte-identical to the body we last
          // applied, so there is nothing new on the Hudu side. (The pull only
          // ever compares the PULL fingerprint — a push-shaped hash lives in a
          // different namespace and could never match.)
          if (mapping.metadata?.last_pull_hash === pullHash) {
            counts.skipped += 1;
            await stamp(mapping, {
              hudu_updated_at: isoOrNull(article.updated_at),
              stale: false,
            });
            continue;
          }

          const document = await readDocument(knex, tenant, mapping.alga_entity_id);
          if (!document) {
            // The mapped AlgaPSA document is gone (deleted by hand). Flag the
            // dangling link once instead of reporting a permanent per-run
            // failure, and never re-import it: that would resurrect a document
            // the tenant deleted.
            if (mapping.metadata?.alga_missing === true) {
              counts.skipped += 1;
            } else {
              counts.stale += 1;
              await stamp(mapping, { stale: true, alga_missing: true });
            }
            continue;
          }

          // Same first-link rule as the contact core: with no fingerprint
          // recorded there is no history to compare against, so the decision is
          // plain newest-wins (see recordedSyncTimestamps).
          if (config.settings.direction === 'two_way') {
            const winner = resolveSyncWinner({
              algaUpdatedAt: document.updated_at,
              huduUpdatedAt: article.updated_at ?? null,
              ...recordedSyncTimestamps(mapping.metadata),
            });
            if (winner === 'conflict') {
              // BOTH sides moved: park it, write nothing, snapshot the live
              // pair so a resolution can acknowledge the losing side later.
              countConflict(mapping.id);
              await stamp(
                mapping,
                conflictDetectedPatch({
                  algaUpdatedAt: isoOrNull(document.updated_at),
                  huduUpdatedAt: isoOrNull(article.updated_at),
                  detectedAt: syncedAt,
                })
              );
              continue;
            }
            if (winner !== 'hudu') {
              counts.skipped += 1;
              continue;
            }
          }

          const blocks = await huduHtmlToBlocks(body);
          await writeDocumentContent(knex, tenant, actorUserId, document.document_id, article.name, blocks);
          await invalidatePreview(tenant, document.document_id);
          await publishDocumentUpdated(tenant, document.document_id, actorUserId, [
            'document_name',
            'content',
          ]);
          await publishKbArticleUpdated(knex, tenant, document.document_id, actorUserId);
          counts.updated += 1;
          const written = await readDocument(knex, tenant, document.document_id);
          await stamp(mapping, {
            hudu_article_name: article.name,
            stale: false,
            alga_missing: false,
            ...conflictClearedPatch(),
            last_pull_hash: pullHash,
            // See the create path: stamp the PUSH shape from what we wrote.
            last_push_hash: documentPushHash(article.name, blocks),
            hudu_updated_at: isoOrNull(article.updated_at),
            alga_updated_at: isoOrNull(written?.updated_at) ?? new Date().toISOString(),
          });
        } catch (error) {
          counts.failed += 1;
          noteIssue(`Hudu article "${String(article.name ?? '').trim() || `#${article.id}`}": ${issueReason(error)}`);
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
      const pushable = await listPushableDocuments(knex, tenant, clientId, realm, {
        mappedDocumentIds: [...mappingByDocumentId.keys()],
        includeUnmapped: config.settings.push_unmapped,
        includeDrafts: config.settings.include_drafts,
      });
      // Both refusals are reported, not silent: a document linked to another
      // Hudu KB, and a client-owned document the central KB must not take.
      counts.skipped += pushable.ownedElsewhere + pushable.clientOwned;

      for (const document of pushable.documents) {
        try {
          const mapping = mappingByDocumentId.get(document.document_id) ?? null;
          // A parked conflict is inert in this direction too (the pull may have
          // flagged it moments ago; countConflict counts the record once).
          if (isConflictedHuduKbMapping(mapping)) {
            countConflict(mapping!.id);
            continue;
          }
          // The column holds either a BlockNote array or the editor's
          // ProseMirror document; a shape that is neither is REFUSED here. A
          // body we cannot read must never be serialized as an empty paragraph
          // over the customer's real article — that is unrecoverable from
          // AlgaPSA, so it is reported as a failed record instead.
          const body = readDocumentBlocks(document.block_data);
          if (!body.ok) {
            counts.failed += 1;
            noteIssue(
              `Document "${documentLabel(document)}": its stored content is in a format this sync cannot read, so nothing was written to Hudu and the existing article was left as it is.`
            );
            logger.warn('[HuduKbSyncCore] unreadable document body, push refused', {
              tenant,
              realm,
              documentId: document.document_id,
            });
            continue;
          }
          const blocks = body.blocks;
          const content = blocksToHuduHtml(blocks);
          const pushHash = documentPushHash(document.document_name, blocks);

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
                last_pull_hash: articlePullHash(created.name ?? document.document_name, created.content ?? content),
                hudu_updated_at: isoOrNull(created.updated_at),
                alga_updated_at: isoOrNull(document.updated_at),
              },
            });
            if (!write.ok) {
              counts.failed += 1;
              noteIssue(`Document "${document.document_name}": ${mappingWriteMessage(write)}`);
              continue;
            }
            mappingByDocumentId.set(document.document_id, write.mapping);
            mappingByArticleId.set(String(created.id), write.mapping);
            counts.pushedCreated += 1;
            continue;
          }

          const article = articleById.get(mapping.external_entity_id) ?? null;
          if (!article) {
            // The mapped article is gone from this KB (deleted, or moved out).
            // The end-of-run sweep flags the mapping stale; a write here would
            // 404 on every run.
            counts.skipped += 1;
            continue;
          }
          // ECHO SUPPRESSION: our body is byte-identical to the one we last
          // pushed AND the article has not moved since. A drifted article is
          // re-asserted, which is what a push direction means.
          const huduUnchanged =
            isoOrNull(article.updated_at) === (mapping.metadata?.hudu_updated_at ?? null);
          if (mapping.metadata?.last_push_hash === pushHash && huduUnchanged) {
            counts.skipped += 1;
            // Nothing left to send, so a two_way run acknowledges the AlgaPSA
            // clock (the mirror of the pull's echo stamp); otherwise a later
            // Hudu edit read as "both sides changed" and parked a conflict over
            // a change that had already been delivered. A push-only run has no
            // winner to compute, so it stays write-free here.
            if (config.settings.direction === 'two_way') {
              await stamp(mapping, { alga_updated_at: isoOrNull(document.updated_at) });
            }
            continue;
          }

          if (config.settings.direction === 'two_way') {
            const winner = resolveSyncWinner({
              algaUpdatedAt: document.updated_at,
              huduUpdatedAt: article.updated_at ?? null,
              ...recordedSyncTimestamps(mapping.metadata),
            });
            if (winner === 'conflict') {
              // Park it; never write the configured side over the other one.
              countConflict(mapping.id);
              await stamp(
                mapping,
                conflictDetectedPatch({
                  algaUpdatedAt: isoOrNull(document.updated_at),
                  huduUpdatedAt: isoOrNull(article.updated_at),
                  detectedAt: syncedAt,
                })
              );
              continue;
            }
            if (winner !== 'alga') {
              counts.skipped += 1;
              continue;
            }
          }

          // Last stop before a destructive write: an in-app document with no
          // visible content would blank an article that still has a body in
          // Hudu. That is nobody's edit — a document row can simply have no
          // block content — so it is refused and reported rather than applied.
          //
          // The test is the BODY WE WOULD SEND, not the block count: the one
          // empty shape that actually reaches here carries a single empty
          // paragraph, never zero blocks. `blockNoteJsonToProsemirrorJson`
          // falls back to `emptyDoc()` — `{type:'doc',content:[{type:'paragraph'}]}`
          // — whenever it cannot read the stored blocks, and CollaborativeEditor
          // persists that on open. A `blocks.length` check let it through and
          // PUT `<p>&nbsp;</p>` over the customer's article, reported as a
          // successful update and unrecoverable from AlgaPSA. Serializing first
          // also covers a whitespace-only paragraph and any block that renders
          // to nothing, while still allowing a text-free body that a reader
          // would see (an image, a table).
          if (!huduArticleHasBody(content) && huduArticleHasBody(article.content)) {
            counts.failed += 1;
            noteIssue(
              `Document "${documentLabel(document)}": it has no visible content in AlgaPSA, so it was not pushed over the Hudu article's existing body. Edit the document, or clear the article in Hudu.`
            );
            logger.warn('[HuduKbSyncCore] empty document body, push refused', {
              tenant,
              realm,
              documentId: document.document_id,
              articleId: mapping.external_entity_id,
            });
            continue;
          }

          const updated = await client.updateArticle(Number(mapping.external_entity_id), {
            name: document.document_name,
            content,
          });
          counts.pushedUpdated += 1;
          await stamp(mapping, {
            hudu_article_name: updated.name,
            stale: false,
            ...conflictClearedPatch(),
            last_push_hash: pushHash,
            // Stamp the PULL shape from Hudu's own response: what we just
            // wrote must not read as a remote change on the next pull.
            last_pull_hash: articlePullHash(updated.name ?? document.document_name, updated.content ?? content),
            hudu_updated_at: isoOrNull(updated.updated_at),
            alga_updated_at: isoOrNull(document.updated_at),
          });
        } catch (error) {
          counts.failed += 1;
          noteIssue(
            `Document "${String(document.document_name ?? '').trim() || document.document_id}": ${issueReason(error)}`
          );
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
    for (const row of mappingRows) {
      // Read through the in-run cache so a row this run already flagged is not
      // counted a second time.
      const mapping = mappingByArticleId.get(row.external_entity_id) ?? row;
      if (articleById.has(mapping.external_entity_id)) continue;
      if (mapping.metadata?.stale === true) continue;
      counts.stale += 1;
      await stamp(mapping, { stale: true });
    }

    if (issuesOmitted > 0) {
      issues.push(`…and ${issuesOmitted} more records with problems (see the server log).`);
    }

    logger.info('[HuduKbSyncCore] sync completed', { tenant, realm, clientId, ...counts });

    return { state: 'ok', syncedAt, issues, ...counts };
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
 * Association targets that make a document SOMEONE'S: every entity type that
 * resolves to a client. Kept in step with `resolveAssociationTargetClientIds`
 * (shared/lib/documentAssociationTargetAuthorization.ts), which is the app's
 * own answer to "whose record is this?".
 *
 * A direct `client` row is only one of the ways a document becomes a client's.
 * `createBlockDocument` associates a new in-app document with the ONE entity it
 * was created from, so a runbook written on a ticket, asset or contact page
 * carries only that row — reading just `client` rows called it tenant-level and
 * copied it into Hudu's shared central KB, which every company in the instance
 * can read. Nothing in AlgaPSA can take that copy back.
 */
const CLIENT_OWNED_ASSOCIATION_TYPES: ReadonlySet<string> = new Set([
  'client',
  'contact',
  'ticket',
  'project_task',
  'contract',
  'quote',
  'invoice',
  'sales_order',
  'opportunity',
  'asset',
]);

/**
 * Which clients own each document: the ones named by a direct `client`
 * association, and whether ANY client owns it at all (through any of the
 * ownership types above).
 */
async function loadDocumentClientOwners(
  db: ReturnType<typeof tenantDb>,
  documentIds: string[]
): Promise<{ directClients: Map<string, Set<string>>; ownedByAnyClient: Set<string> }> {
  const directClients = new Map<string, Set<string>>();
  const ownedByAnyClient = new Set<string>();
  if (documentIds.length === 0) return { directClients, ownedByAnyClient };

  const associations = await db.table('document_associations')
    .whereIn('document_id', documentIds)
    .select('document_id', 'entity_type', 'entity_id');
  for (const row of associations as Array<{
    document_id: string;
    entity_type: string;
    entity_id: string;
  }>) {
    if (!CLIENT_OWNED_ASSOCIATION_TYPES.has(String(row.entity_type))) continue;
    const key = String(row.document_id);
    ownedByAnyClient.add(key);
    if (String(row.entity_type) !== 'client') continue;
    const clients = directClients.get(key) ?? new Set<string>();
    clients.add(String(row.entity_id));
    directClients.set(key, clients);
  }
  return { directClients, ownedByAnyClient };
}

/**
 * Documents the push considers: everything already mapped IN THIS REALM, plus
 * (opt-in) the KB ARTICLES that belong to this realm and have no Hudu mapping.
 *
 * "Belong to this realm" is the part that matters, and it is now stated in KB
 * terms (DECISIONS §11):
 *   - a company realm takes an article restricted to EXACTLY that one client.
 *     An article restricted to several clients, or an unrestricted one, is a
 *     different animal and is never planted in one company's KB — the wrong
 *     destination cannot be taken back from AlgaPSA;
 *   - the CENTRAL realm takes an unrestricted article whose document belongs to
 *     no client AT ALL. A client's documentation must never be copied into
 *     Hudu's shared central KB, and a document owned by a client through
 *     something other than a direct `client` association (a ticket, an asset, a
 *     contract…) is withheld and counted, not guessed at. That test also covers
 *     documents the central realm has ALREADY linked, so a link made before the
 *     rule existed stops re-publishing a client's document on every run;
 *   - a draft article is pushed only when the admin asked for drafts;
 *   - a document already mapped in another realm is skipped outright, because
 *     creating a second article for it is exactly how one document turns into a
 *     new copy on every run.
 */
async function listPushableDocuments(
  knex: Knex,
  tenant: string,
  clientId: string | null,
  realm: string,
  options: { mappedDocumentIds: string[]; includeUnmapped: boolean; includeDrafts: boolean }
): Promise<{ documents: AlgaDocumentRow[]; ownedElsewhere: number; clientOwned: number }> {
  const db = tenantDb(knex, tenant);
  const ids = new Set(options.mappedDocumentIds);
  let ownedElsewhere = 0;
  let clientOwned = 0;

  // Two kinds of candidate, qualified differently (see below).
  const articleCandidates: string[] = [];
  const folderCandidates: string[] = [];
  if (options.includeUnmapped) {
    articleCandidates.push(
      ...(await listRealmArticleDocumentIds(knex, tenant, clientId, options.includeDrafts))
    );
    // Documents filed under the legacy `/Hudu KB` folder that never became KB
    // articles (an import from before §11 whose conversion failed). They carry
    // no restriction, so they stay on the association test below.
    const folderRows = await db.table('documents')
      .where('folder_path', HUDU_KB_FOLDER_PATH)
      .select('document_id');
    folderCandidates.push(
      ...(folderRows as Array<{ document_id: string }>).map((row) => String(row.document_id))
    );
  }

  // Ownership is read for the scanned candidates AND for everything already
  // mapped in this realm.
  const owners = await loadDocumentClientOwners(db, [
    ...new Set([...ids, ...articleCandidates, ...folderCandidates]),
  ]);

  for (const documentId of articleCandidates) {
    // The article is already restricted to exactly this realm's client (§11),
    // and THAT is the statement of who it is for: an article written in the KB
    // editor has no `document_associations` row, so requiring one here meant
    // "push new articles" only ever pushed articles Hudu had sent us first.
    // A document explicitly associated with a DIFFERENT client is still
    // withheld — the wrong destination cannot be taken back.
    const direct = clientId ? owners.directClients.get(documentId) : undefined;
    if (direct && direct.size > 0 && !direct.has(clientId as string)) continue;
    ids.add(documentId);
  }

  for (const documentId of folderCandidates) {
    // A client realm takes only the documents associated with that client. The
    // central realm takes the candidates as they stand and then applies the
    // ownership sweep below, which covers the documents it already linked too.
    const belongs = clientId
      ? owners.directClients.get(documentId)?.has(clientId) === true
      : true;
    if (belongs) ids.add(documentId);
  }

  if (!clientId) {
    for (const documentId of [...ids]) {
      if (!owners.ownedByAnyClient.has(documentId)) continue;
      ids.delete(documentId);
      clientOwned += 1;
    }
    if (clientOwned > 0) {
      logger.info('[HuduKbSyncCore] withheld client-owned documents from the central KB', {
        tenant,
        documents: clientOwned,
      });
    }
  }

  if (ids.size > 0) {
    // Drop anything linked to a different Hudu KB.
    const realms = await getHuduKbMappingRealmsForDocuments(knex, tenant, [...ids]);
    for (const [documentId, mappedRealm] of realms) {
      if (mappedRealm !== null && mappedRealm !== undefined && mappedRealm !== realm) {
        ids.delete(documentId);
        ownedElsewhere += 1;
      }
    }
  }

  if (ids.size === 0) return { documents: [], ownedElsewhere, clientOwned };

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
  return {
    documents: (documents as Array<Omit<AlgaDocumentRow, 'block_data'>>)
      .filter((document) => blockByDocument.has(String(document.document_id)))
      .map((document) => ({
        ...document,
        block_data: blockByDocument.get(String(document.document_id)) ?? null,
      })),
    ownedElsewhere,
    clientOwned,
  };
}

/**
 * How a NEW import arrives: the configured status and audience, and — for a
 * company realm — RESTRICTED to the one AlgaPSA client that company is mapped
 * to, so switching it to the client audience later exposes it to that client
 * and nobody else. A central-KB article belongs to no client and is
 * unrestricted. A Hudu DRAFT always arrives as a draft whatever the setting
 * says: Hudu's own authors have not finished it.
 */
function newArticleDefaults(
  settings: HuduKbSyncSettings,
  clientId: string | null,
  huduDraft: boolean
): { status: 'draft' | 'published'; audience: 'internal' | 'client'; clientScope: 'all' | 'restricted'; clientIds: string[] } {
  return {
    status: huduDraft ? 'draft' : settings.new_article_status,
    audience: settings.new_article_audience,
    clientScope: clientId ? 'restricted' : 'all',
    clientIds: clientId ? [clientId] : [],
  };
}

/**
 * Create the KB ARTICLE — document, body and `kb_articles` row — in ONE
 * transaction, through the shared model.
 *
 * One transaction is the point. `reconcileOrphanedKBDocuments` inserts a
 * default (unrestricted, internal, draft) article for any `/Knowledge Base`
 * document that has none, and it runs on every KB list load: a two-step import
 * would race it and lose the client restriction to whichever ran first.
 */
/**
 * The documents of the KB articles that belong to this realm, by the §11 rule.
 *
 * A company realm asks for an article restricted to EXACTLY that one client: a
 * restriction naming several clients is not that company's article, and an
 * unrestricted one is everybody's. The central realm asks for an unrestricted
 * article; its document still has to belong to no client, which the caller's
 * ownership sweep decides.
 */
async function listRealmArticleDocumentIds(
  knex: Knex,
  tenant: string,
  clientId: string | null,
  includeDrafts: boolean
): Promise<string[]> {
  const db = tenantDb(knex, tenant);
  const query = db.table('kb_articles as ka').select('ka.document_id', 'ka.article_id');
  if (!includeDrafts) query.whereNot('ka.status', 'draft');
  // An archived article is not documentation anybody is maintaining.
  query.whereNot('ka.status', 'archived');

  if (clientId) {
    query.where('ka.client_scope', 'restricted');
  } else {
    query.whereRaw('?? is distinct from ?', ['ka.client_scope', 'restricted']);
  }

  const rows = (await query) as Array<{ document_id: string; article_id: string }>;
  if (rows.length === 0 || !clientId) {
    return rows.map((row) => String(row.document_id));
  }

  // Exactly one client, and it is this realm's.
  const restrictions = await db.table('kb_article_clients')
    .whereIn('article_id', rows.map((row) => row.article_id))
    .select<Array<{ article_id: string; client_id: string }>>('article_id', 'client_id');
  const clientsByArticle = new Map<string, Set<string>>();
  for (const row of restrictions) {
    const set = clientsByArticle.get(String(row.article_id)) ?? new Set<string>();
    set.add(String(row.client_id));
    clientsByArticle.set(String(row.article_id), set);
  }
  return rows
    .filter((row) => {
      const clients = clientsByArticle.get(String(row.article_id));
      return clients?.size === 1 && clients.has(clientId);
    })
    .map((row) => String(row.document_id));
}

async function createArticleFromHuduArticle(
  knex: Knex,
  tenant: string,
  actorUserId: string,
  clientId: string | null,
  name: string,
  blocks: unknown,
  defaults: ReturnType<typeof newArticleDefaults>
): Promise<{ documentId: string; articleId: string; associationId: string | null }> {
  const created = await withTransaction(knex, async (trx) => {
    const article = await createKbArticle(trx, { tenant, userId: actorUserId }, {
      title: name,
      content: blocks,
      status: defaults.status,
      audience: defaults.audience,
      clientScope: defaults.clientScope,
      clientIds: defaults.clientIds,
    });

    let associationId: string | null = null;
    if (clientId) {
      const association = await DocumentAssociation.create(trx, {
        document_id: article.document_id,
        entity_id: clientId,
        entity_type: 'client',
        tenant,
      });
      associationId = association.association_id;
    }

    return { article, associationId };
  });

  // Announced after the transaction commits, never from inside it.
  await publishKbArticleCreated(tenant, created.article, actorUserId);

  return {
    documentId: created.article.document_id,
    articleId: created.article.article_id,
    associationId: created.associationId,
  };
}

/**
 * Give an ALREADY imported document the KB article row it should have had.
 *
 * Idempotent (a document that already has an article is left alone) and
 * content-free: the body, the mapping row, the fingerprints and any user edits
 * stay exactly as they are, so a conversion is not an AlgaPSA edit and neither
 * pushes to Hudu nor parks a conflict. The folder path is left alone too —
 * moving a document a tenant may have filed somewhere is not ours to do.
 */
async function convertDocumentToKbArticle(
  knex: Knex,
  tenant: string,
  actorUserId: string,
  document: { document_id: string; document_name: string },
  defaults: ReturnType<typeof newArticleDefaults>
): Promise<boolean> {
  const existing = await tenantDb(knex, tenant).table('kb_articles')
    .where({ document_id: document.document_id })
    .first('article_id');
  if (existing) return false;

  const article = await withTransaction(knex, (trx) =>
    createKbArticleForDocument(trx, { tenant, userId: actorUserId }, document.document_id, {
      title: String(document.document_name ?? '').trim() || 'Untitled',
      status: defaults.status,
      audience: defaults.audience,
      clientScope: defaults.clientScope,
      clientIds: defaults.clientIds,
    })
  );

  await publishKbArticleCreated(
    tenant,
    { ...article, document_id: document.document_id } as never,
    actorUserId
  );
  return true;
}

/**
 * Announce the client association, exactly as every other writer of
 * `document_associations` does. Workflows and automations subscribe to
 * DOCUMENT_ASSOCIATED, so an import that creates the row silently is invisible
 * to them. Best-effort: a failed publish must never fail the sync.
 */
async function publishDocumentAssociated(
  tenant: string,
  documentId: string,
  clientId: string,
  associationId: string,
  actorUserId: string
): Promise<void> {
  try {
    const occurredAt = new Date().toISOString();
    await publishWorkflowEvent({
      eventType: 'DOCUMENT_ASSOCIATED',
      payload: buildDocumentAssociatedPayload({
        documentId,
        entityType: 'client',
        entityId: clientId,
        associatedByUserId: actorUserId,
        associatedAt: occurredAt,
      }),
      ctx: {
        tenantId: tenant,
        occurredAt,
        actor: { actorType: 'USER', actorUserId },
      },
      idempotencyKey: `document_associated:${associationId}`,
    });
  } catch (error) {
    logger.warn('[HuduKbSyncCore] DOCUMENT_ASSOCIATED event failed', {
      tenant,
      documentId,
      error: toErrorMessage(error),
    });
  }
}

/**
 * Drop the document's cached preview. The preview is rendered from the block
 * content, so a pull that rewrites the body leaves a stale thumbnail behind —
 * the same invalidation updateBlockContent and the collab persistence do.
 */
async function invalidatePreview(tenant: string, documentId: string): Promise<void> {
  try {
    await CacheFactory.getPreviewCache(tenant).delete(documentId);
  } catch (error) {
    logger.warn('[HuduKbSyncCore] preview cache invalidation failed', {
      tenant,
      documentId,
      error: toErrorMessage(error),
    });
  }
}

/**
 * Keep the search index in step with the import. Document.insert and the
 * block-content writes below fire no events of their own, so without this a
 * pulled article stays unsearchable until the nightly search:reconcile run
 * (the same gap clientNoteActions/contactNoteActions close for notes).
 * Best-effort: a failed publish must never fail the sync.
 */
async function publishDocumentUpdated(
  tenant: string,
  documentId: string,
  actorUserId: string,
  changedFields: string[]
): Promise<void> {
  try {
    const occurredAt = new Date().toISOString();
    await publishEvent({
      eventType: 'DOCUMENT_UPDATED',
      payload: {
        tenantId: tenant,
        occurredAt,
        documentId,
        updatedByUserId: actorUserId,
        updatedAt: occurredAt,
        changedFields,
      },
    });
  } catch (error) {
    logger.warn('[HuduKbSyncCore] DOCUMENT_UPDATED search event failed', {
      tenant,
      documentId,
      error: toErrorMessage(error),
    });
  }
}

/**
 * Keep the ARTICLE's search row in step too. The pull rewrites the title and
 * body of a real KB article now, and the kb_article index row keys on the
 * article, not the document, so DOCUMENT_UPDATED alone leaves the article's
 * title stale in search until the nightly reconcile. Best-effort: a failed
 * publish must never fail the sync.
 */
async function publishKbArticleUpdated(
  knex: Knex,
  tenant: string,
  documentId: string,
  actorUserId: string
): Promise<void> {
  try {
    const article = await tenantDb(knex, tenant).table('kb_articles')
      .where({ document_id: documentId })
      .first('article_id', 'status');
    if (!article) return;
    await publishEvent({
      eventType: 'KB_ARTICLE_UPDATED',
      payload: {
        tenantId: tenant,
        occurredAt: new Date().toISOString(),
        articleId: article.article_id,
        documentId,
        userId: actorUserId,
        changedFields: ['document_name', 'content'],
        status: article.status,
      },
    });
  } catch (error) {
    logger.warn('[HuduKbSyncCore] KB_ARTICLE_UPDATED search event failed', {
      tenant,
      documentId,
      error: toErrorMessage(error),
    });
  }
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

/** PULL fingerprint: the Hudu article body as Hudu reports it. */
function articlePullHash(name: string, content: string | null | undefined): string {
  return huduPayloadHash({ name, content: content ?? '' });
}

/** PUSH fingerprint: the HTML our blocks serialize to, lossy round trip included. */
function documentPushHash(name: string, blocks: unknown): string {
  return huduPayloadHash({ name, content: blocksToHuduHtml(blocks) });
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export { HUDU_KB_GLOBAL_REALM };
