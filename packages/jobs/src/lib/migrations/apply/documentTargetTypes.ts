import { AMP_LINK_TARGETS, type AmpEntityType } from '@alga-psa/migration-spec';

/**
 * Every tenant is seeded with folder rules for content AMP has no entity for.
 * The rule is still the tenant's own filing convention, so its kind travels
 * under this namespace: a reader can tell a producer's native vocabulary from
 * an AMP entity name, and an importer restores the native value instead of
 * refusing a record it cannot classify.
 */
export const NATIVE_FOLDER_RULE_KIND_PREFIX = 'native:';

/** The native entity type a namespaced folder-rule kind carries, or null when the kind is AMP's own. */
export function nativeFolderRuleKind(kind: unknown): string | null {
  const value = String(kind ?? '');
  if (!value.startsWith(NATIVE_FOLDER_RULE_KIND_PREFIX)) return null;
  return value.slice(NATIVE_FOLDER_RULE_KIND_PREFIX.length) || null;
}

/**
 * The native `document_default_folders.entity_type` a folder-rule record files
 * for: the producer's own value when the kind is namespaced, otherwise the
 * native kind behind an AMP entity name. Null for a kind that is neither, which
 * the applier refuses rather than guesses at.
 */
export function folderRuleEntityType(kind: unknown): string | null {
  return (
    nativeFolderRuleKind(kind) ??
    Object.entries(DOCUMENT_TARGET_TYPES)
      .reverse()
      .find(([, entity]) => entity === kind)?.[0] ??
    null
  );
}

export const DOCUMENT_TARGET_TYPES: Record<string, AmpEntityType> = {
  ...Object.fromEntries(AMP_LINK_TARGETS.map(entity => [entity, entity])),
  team: 'teams',
  tenant: 'workspaces', ticket: 'tickets', client: 'organizations', contact: 'contacts', asset: 'assets', user: 'people',
  project: 'projects', project_task: 'work_items', document: 'documents', interaction: 'interactions',
  schedule_entry: 'calendar_entries', kb_article: 'knowledge_articles',
};
