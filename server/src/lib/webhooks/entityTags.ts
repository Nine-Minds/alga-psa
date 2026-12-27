/**
 * Tag lookup for `event_filter.tags`.
 *
 * Only entities that `tag_mappings` can address are taggable; a `tags` filter on
 * a webhook that subscribes to nothing taggable is rejected at create/update
 * time rather than silently never delivering.
 */
import type { Knex } from 'knex';
import type { TaggedEntityType } from '@alga-psa/types';
import TagMapping from '@alga-psa/tags/models/tagMapping';
import type { WebhookEntity } from './eventRegistry';

/** Webhook payload entity -> `tag_mappings.tagged_type`. Absent = not taggable. */
export const WEBHOOK_TAGGED_TYPE_BY_ENTITY = {
  ticket: 'ticket',
  project: 'project',
  client: 'client',
  contact: 'contact',
} as const satisfies Partial<Record<WebhookEntity, TaggedEntityType>>;

export const WEBHOOK_TAGGABLE_ENTITIES = Object.keys(WEBHOOK_TAGGED_TYPE_BY_ENTITY);

export function isTaggableWebhookEntity(entity: string): boolean {
  return Object.prototype.hasOwnProperty.call(WEBHOOK_TAGGED_TYPE_BY_ENTITY, entity);
}

/** Tenant-scoped tag texts for one record; empty when it carries no tags. */
export async function fetchTagTextsForEntity(
  knex: Knex,
  tenantId: string,
  taggedId: string,
  taggedType: TaggedEntityType,
): Promise<string[]> {
  const tags = await TagMapping.getByEntity(knex, tenantId, taggedId, taggedType);
  return tags.map((tag) => tag.tag_text).filter((text): text is string => Boolean(text));
}

/** Current definition IDs carried by the entity. */
export async function fetchTagIdsForEntity(
  knex: Knex,
  tenantId: string,
  taggedId: string,
  taggedType: TaggedEntityType,
): Promise<string[]> {
  const tags = await TagMapping.getByEntity(knex, tenantId, taggedId, taggedType);
  return tags.map((tag) => tag.tag_id);
}
