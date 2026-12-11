/**
 * Hudu KB-sync configuration (client-safe, Phase 3).
 *
 * The `hudu_integrations.settings.kb_sync` jsonb contract and its pure
 * normalize/parse. Same client-safe discipline as contactFieldMap.ts: no knex
 * import, so the settings UI can use the constants directly. The knex-level
 * get/set live in `./syncSettings`.
 */

import { isHuduSyncDirection, type HuduSyncDirection } from './contactFieldMap';

export const HUDU_KB_SYNC_KEY = 'kb_sync' as const;

/**
 * Folder path the FIRST cut of this sync filed imported articles under.
 *
 * New imports are real KB articles and live where KB articles live
 * (`/Knowledge Base`), so this path is only still read to find the documents
 * that landed here before articles existed and convert them in place
 * (DECISIONS §11). It stays ROOTED, like every other folder path in the
 * documents system (`/Contracts`, `/Assets/<id>`): the folder tree is built by
 * splitting on `/` and re-joining with a leading slash, and the document list
 * filters on `folder_path = '<path>' OR folder_path LIKE '<path>/%'`.
 */
export const HUDU_KB_FOLDER_PATH = '/Hudu KB' as const;

/** The status a NEWLY imported article arrives with. A Hudu draft is always a draft. */
export const HUDU_KB_ARTICLE_STATUSES = ['draft', 'published'] as const;

export type HuduKbArticleStatus = (typeof HUDU_KB_ARTICLE_STATUSES)[number];

/** The audience a NEWLY imported article arrives with. */
export const HUDU_KB_ARTICLE_AUDIENCES = ['internal', 'client'] as const;

export type HuduKbArticleAudience = (typeof HUDU_KB_ARTICLE_AUDIENCES)[number];

export interface HuduKbSyncSettings {
  enabled: boolean;
  direction: HuduSyncDirection;
  /** Also sync Hudu's central (no-company) KB as tenant-level articles. */
  include_central: boolean;
  /** Pull Hudu draft articles too, and allow pushing AlgaPSA drafts. */
  include_drafts: boolean;
  /** Push KB articles that belong to this realm and have no Hudu mapping yet. */
  push_unmapped: boolean;
  /**
   * How a NEW import arrives. Both affect new imports only: a later sync
   * updates the title and body and never touches status, audience, the client
   * restriction, the category or the slug.
   */
  new_article_status: HuduKbArticleStatus;
  new_article_audience: HuduKbArticleAudience;
}

/** KB defaults to pull: Hudu is the authoring surface, AlgaPSA the reading one. */
export const DEFAULT_HUDU_KB_SYNC: HuduKbSyncSettings = {
  enabled: false,
  direction: 'pull',
  include_central: false,
  include_drafts: false,
  push_unmapped: false,
  // An import arrives as an internal draft: somebody decides it is ready for a
  // client, the sync does not.
  new_article_status: 'draft',
  new_article_audience: 'internal',
};

export function isHuduKbArticleStatus(value: unknown): value is HuduKbArticleStatus {
  return typeof value === 'string' && (HUDU_KB_ARTICLE_STATUSES as readonly string[]).includes(value);
}

export function isHuduKbArticleAudience(value: unknown): value is HuduKbArticleAudience {
  return typeof value === 'string' && (HUDU_KB_ARTICLE_AUDIENCES as readonly string[]).includes(value);
}

/** Coerce an arbitrary jsonb value into a complete, valid settings object. */
export function normalizeHuduKbSync(value: unknown): HuduKbSyncSettings {
  const raw = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<
    string,
    unknown
  >;
  return {
    enabled: raw.enabled === true,
    direction: isHuduSyncDirection(raw.direction) ? raw.direction : DEFAULT_HUDU_KB_SYNC.direction,
    include_central: raw.include_central === true,
    include_drafts: raw.include_drafts === true,
    push_unmapped: raw.push_unmapped === true,
    new_article_status: isHuduKbArticleStatus(raw.new_article_status)
      ? raw.new_article_status
      : DEFAULT_HUDU_KB_SYNC.new_article_status,
    new_article_audience: isHuduKbArticleAudience(raw.new_article_audience)
      ? raw.new_article_audience
      : DEFAULT_HUDU_KB_SYNC.new_article_audience,
  };
}

/** Read + shape-check kb_sync out of a hudu_integrations.settings blob. */
export function parseHuduKbSync(
  settings: Record<string, unknown> | null | undefined
): HuduKbSyncSettings {
  return normalizeHuduKbSync(settings?.[HUDU_KB_SYNC_KEY]);
}
