/**
 * Hudu KB-sync configuration (client-safe, Phase 3).
 *
 * The `hudu_integrations.settings.kb_sync` jsonb contract and its pure
 * normalize/parse. Same client-safe discipline as contactFieldMap.ts: no knex
 * import, so the settings UI can use the constants directly. The knex-level
 * get/set live in `./syncSettings`.
 */

import {
  DEFAULT_HUDU_CONTACT_SYNC,
  HUDU_CONFLICT_WINNERS,
  isHuduSyncDirection,
  type HuduConflictWinner,
  type HuduSyncDirection,
} from './contactFieldMap';

export const HUDU_KB_SYNC_KEY = 'kb_sync' as const;

/**
 * Folder path the pull files imported articles under (and the push reads back).
 *
 * ROOTED, like every other folder path in the documents system (`/Contracts`,
 * `/Assets/<id>`): the folder tree is built by splitting on `/` and re-joining
 * with a leading slash, and the document list filters on
 * `folder_path = '<path>' OR folder_path LIKE '<path>/%'`. An unrooted value
 * therefore produced a `/Hudu KB` folder in the tree that matched none of the
 * documents actually stored in it — a folder that always read "0 documents"
 * and showed nothing when opened.
 */
export const HUDU_KB_FOLDER_PATH = '/Hudu KB' as const;

export interface HuduKbSyncSettings {
  enabled: boolean;
  direction: HuduSyncDirection;
  /** Also sync Hudu's central (no-company) KB as tenant-level documents. */
  include_central: boolean;
  /** Pull Hudu draft articles too (they arrive as ordinary documents). */
  include_drafts: boolean;
  /** Push documents in the Hudu KB folder that have no Hudu mapping yet. */
  push_unmapped: boolean;
  conflict_winner: HuduConflictWinner;
}

/** KB defaults to pull: Hudu is the authoring surface, AlgaPSA the reading one. */
export const DEFAULT_HUDU_KB_SYNC: HuduKbSyncSettings = {
  enabled: false,
  direction: 'pull',
  include_central: false,
  include_drafts: false,
  push_unmapped: false,
  conflict_winner: 'alga',
};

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
    conflict_winner: (HUDU_CONFLICT_WINNERS as readonly string[]).includes(raw.conflict_winner as string)
      ? (raw.conflict_winner as HuduConflictWinner)
      : DEFAULT_HUDU_CONTACT_SYNC.conflict_winner,
  };
}

/** Read + shape-check kb_sync out of a hudu_integrations.settings blob. */
export function parseHuduKbSync(
  settings: Record<string, unknown> | null | undefined
): HuduKbSyncSettings {
  return normalizeHuduKbSync(settings?.[HUDU_KB_SYNC_KEY]);
}
