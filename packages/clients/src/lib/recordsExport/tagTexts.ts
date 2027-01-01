import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { resolveTagReadScope } from '@alga-psa/tags/lib/tagReadScope';
import TagMapping from '@alga-psa/tags/models/tagMapping';
import type { IUserWithRoles, TaggedEntityType } from '@alga-psa/types';

/** The tags of records as one cell each, by record. Empty for a reader who may not read tags. */
export async function createTagTextReader(trx: Knex.Transaction, tenant: string, user: IUserWithRoles, type: TaggedEntityType) {
  const allowed = await hasPermission(user, 'tag', 'read', trx);
  const scope = allowed ? await resolveTagReadScope(trx, tenant, user) : null;
  return async (ids: string[]): Promise<Map<string, string>> => {
    if (!allowed) return new Map();
    const tags = await TagMapping.getByEntities(trx, tenant, ids, type, (query: Knex.QueryBuilder) => scope?.applyToMappings(query, 'tm'));
    const texts = new Map<string, string[]>();
    for (const { tagged_id, tag_text } of tags) texts.set(tagged_id, [...(texts.get(tagged_id) ?? []), tag_text]);
    return new Map([...texts].map(([id, values]) => [id, values.sort((a, b) => a.localeCompare(b)).join(', ')]));
  };
}
