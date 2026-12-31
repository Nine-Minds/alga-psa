import type { Knex } from 'knex';

import { createTenantScopedIndexerQuery } from '../tenantScopedIndexerQuery';

/**
 * The outside keys ("OPS-42") each record is known by, joined for display. Only links that say what the record is
 * (`origin`, `mirror`); a `reference` merely mentions something else.
 *
 * An indexer puts the value last in the subtitle and in `metadata.externalIdentifier`, so that
 * `restrictProjectLinkSearch` can take it out again for a reader who may not see links.
 */
export async function loadExternalIdentifiers(
  knex: Knex,
  tenant: string,
  entityType: 'project' | 'project_task',
  entityIds: string[],
): Promise<Map<string, string>> {
  const identifiers = new Map<string, string>();
  if (entityIds.length === 0) return identifiers;
  const links = await createTenantScopedIndexerQuery<{ entity_id: string; external_id: string }>(
    knex, 'external_entity_links as eel', 'eel', tenant,
  )
    .select('eel.entity_id', 'eel.external_id')
    .where('eel.entity_type', entityType)
    .whereIn('eel.relationship', ['origin', 'mirror'])
    .whereIn('eel.entity_id', entityIds)
    // 'origin' first.
    .orderBy([{ column: 'eel.relationship', order: 'desc' }, { column: 'eel.created_at' }, { column: 'eel.link_id' }]);
  for (const { entity_id: entityId, external_id: externalId } of links) {
    const known = identifiers.get(entityId);
    identifiers.set(entityId, known ? `${known} | ${externalId.trim()}` : externalId.trim());
  }
  return identifiers;
}
