import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { ITag, IUserWithRoles, TaggedEntityType } from '@alga-psa/types';
import { resolveTagReadScope } from './tagReadScope';
import { applyUsableDefinitionScope, isTagWriteGoverned } from './tagWriteScope';
import { hasPermissionAsync } from './authHelpers';
import { readableProjectIdsForTags, readableProjectTaskIdsForTags } from './projectFamilyTagReadability';

/**
 * Distinct tag definitions of one entity type that the user may see: the body of the
 * `findAllTagsByType` action, shared with the batched reference-list loader so both narrow the
 * list identically (`resolveTagReadScope`). Not a server action; the caller supplies the
 * authenticated user and tenant. Throws on failure; the action maps expected failures.
 */
export async function loadTagsByType(
  db: Knex,
  tenant: string,
  user: IUserWithRoles,
  entityType: TaggedEntityType
): Promise<ITag[]> {
  return await withTransaction(db, async (trx: Knex.Transaction) => {
    // Get tag definitions that have at least one mapping or reference (filter out orphans)
    // Use DISTINCT ON for deduplication by tag_text (PostgreSQL-specific but works with Citus)
    const scopedDb = tenantDb(trx, tenant);
    const tagMappingsQuery = scopedDb.table('tag_mappings as tm')
      .select(trx.raw('1'))
      .whereRaw('?? = ??', ['tm.tag_id', 'td.tag_id']);
    scopedDb.tenantWhereColumn(tagMappingsQuery, 'tm.tenant', 'td.tenant');

    // A definition something refers to is listed even with no mappings, so a referrer's tag can
    // still be picked in filters and settings.
    const tagReferencesQuery = scopedDb.table('tag_references as tr')
      .select(trx.raw('1'))
      .whereRaw('?? = ??', ['tr.tag_id', 'td.tag_id']);
    scopedDb.tenantWhereColumn(tagReferencesQuery, 'tr.tenant', 'td.tenant');

    // A narrowed subject is offered only tags attached to records it may read (see resolveTagReadScope).
    const readScope = await resolveTagReadScope(trx, tenant, user);
    // A resolver-governed seat is offered every definition it can see, including one whose last use it removed: it
    // cannot recreate a definition, so a tag the MSP defined must stay pickable. Everyone else keeps the list as is.
    const seatChoices = Boolean(readScope) && await isTagWriteGoverned(trx, { tenant, user });
    const isProjectFamily = entityType === 'project' || entityType === 'project_task';
    if (isProjectFamily && (!await hasPermissionAsync(user, 'tag', 'read', trx)
      || !await hasPermissionAsync(user, 'project', 'read', trx))) return [];
    const definitions = await scopedDb.table('tag_definitions as td')
      .modify((query) => { if (!isProjectFamily) query.distinctOn('td.tag_text'); })
      .select('td.*')
      .where('td.tagged_type', entityType)
      .modify((query) => {
        if (seatChoices && readScope) {
          applyUsableDefinitionScope(trx, tenant, readScope, query, 'td', true);
          return;
        }
        query.where((builder) => builder.whereExists(tagMappingsQuery).orWhereExists(tagReferencesQuery));
        readScope?.applyToDefinitions(query, 'td');
      })
      .orderBy('td.tag_text', 'asc')
      .orderBy('td.created_at', 'asc');

    let visibleDefinitions = definitions;
    if (isProjectFamily && definitions.length > 0) {
      const definitionIds = definitions.map((definition: { tag_id: string }) => definition.tag_id);
      const allMappings = scopedDb.table('tag_mappings as tm').whereIn('tm.tag_id', definitionIds);
      const mappings = await allMappings.clone()
        .where('tm.tagged_type', entityType)
        .modify((query) => readScope?.applyToMappings(query, 'tm'))
        .select<Array<{ tag_id: string; tagged_id: string }>>('tm.tag_id', 'tm.tagged_id');
      const readableIds = entityType === 'project'
        ? await readableProjectIdsForTags(trx, tenant, user, mappings.map((mapping) => mapping.tagged_id))
        : await readableProjectTaskIdsForTags(trx, tenant, user, mappings.map((mapping) => mapping.tagged_id));
      const visibleDefinitionIds = new Set(mappings
        .filter((mapping) => readableIds.has(mapping.tagged_id))
        .map((mapping) => mapping.tag_id));

      // References independently qualify definitions for callers with tenant-wide tag read.
      // A narrowed reader still needs a readable mapping, or the governed unmapped allowance.
      const referencedDefinitionIds = new Set(readScope ? [] : await scopedDb.table('tag_references')
        .whereIn('tag_id', definitionIds)
        .distinct()
        .pluck<string[]>('tag_id'));
      const mappedDefinitionIds = new Set(seatChoices ? await allMappings.distinct().pluck<string[]>('tm.tag_id') : []);
      const visibleTexts = new Set<string>();
      visibleDefinitions = definitions.filter((definition: { tag_id: string; tag_text: string }) => {
        const visible = visibleDefinitionIds.has(definition.tag_id)
          || referencedDefinitionIds.has(definition.tag_id)
          || (seatChoices && !mappedDefinitionIds.has(definition.tag_id));
        if (!visible || visibleTexts.has(definition.tag_text)) return false;
        visibleTexts.add(definition.tag_text);
        return true;
      });
    }

    // Convert to ITag format (use definition ID as tag_id since these are unique)
    return visibleDefinitions.map((def: any) => ({
      tag_id: def.tag_id,
      tenant,
      board_id: def.board_id || undefined,
      tag_text: def.tag_text,
      tagged_id: '', // No specific entity for unique tags
      tagged_type: def.tagged_type,
      background_color: def.background_color,
      text_color: def.text_color
    }));
  });
}
