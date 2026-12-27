import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { TagModel } from '@alga-psa/shared/models/tagModel.js';
import TagDefinition from '@alga-psa/tags/models/tagDefinition';
import { deleteTagReferences, replaceTagReferences } from '@alga-psa/tags/lib/tagReferences';
import type { WebhookEventFilter } from './eventFilter';

const REFERRER = 'webhook_tag_filter';

export function publicWebhookEventFilter(filter: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!filter) return null;
  const { tag_bindings: _bindings, ...publicFilter } = filter;
  return publicFilter;
}

/** Task event payloads have entity "project", but carry tags mapped to the task. */
export function webhookTaggedType(eventType: string | undefined) {
  if (!eventType) return undefined;
  if (eventType.startsWith('project.task.')) return 'project_task';
  const entity = eventType.split('.')[0];
  if (entity === 'ticket' || entity === 'project' || entity === 'client' || entity === 'contact') return entity;
}

export async function persistWebhookTagFilter(
  trx: Knex.Transaction,
  tenant: string,
  webhookId: string,
  eventTypes: readonly string[],
  filter: Record<string, unknown> | null,
  previousFilter: WebhookEventFilter | null,
  creator?: string,
): Promise<Record<string, unknown> | null> {
  const publicFilter = publicWebhookEventFilter(filter);
  const tags = Array.isArray(publicFilter?.tags)
    ? [...new Set(publicFilter.tags.filter((value): value is string => typeof value === 'string' && value.length > 0)
      .map((text) => text.toLowerCase()))]
    : [];
  const scope = Array.isArray(publicFilter?.entity_types) ? publicFilter.entity_types : [];
  const types = [...new Set(eventTypes
    .filter((event) => !scope.length || scope.includes(event.split('.')[0]))
    .map(webhookTaggedType))].sort();

  const tag_bindings: NonNullable<WebhookEventFilter['tag_bindings']> = {};
  const ids: string[] = [];
  for (const type of types) {
    if (!type || !tags.length) continue;
    const existing = await TagDefinition.getAllByType(trx, tenant, type);
    const byName = new Map<string, string[]>();
    for (const text of tags) {
      const key = JSON.stringify([type, text]);
      const old = previousFilter?.tag_bindings?.[key];
      const matching = existing.filter((tag) => tag.tag_text.toLowerCase() === text).map((tag) => tag.tag_id);
      // Keep the documented exact (apart from case) whitespace semantics.
      const resolved = old ?? (matching.length || text.trim() !== text
        ? matching
        : [(await TagModel.getOrCreateTagDefinition(text, type, tenant, trx, { created_by: creator })).tag_id]);
      byName.set(key, resolved);
    }
    const scopedIds = [...byName.values()].flat();
    await TagModel.getDefinitionsByIds(trx, tenant, type, scopedIds, true);
    for (const [key, values] of byName) tag_bindings[key] = values;
    ids.push(...scopedIds);
  }

  const previous = await tenantDb(trx, tenant).table('tag_references')
    .where({ referrer_type: REFERRER, referrer_id: webhookId }).pluck<string>('tag_id');
  if (filter) await replaceTagReferences(trx, tenant, REFERRER, webhookId, ids);
  else await deleteTagReferences(trx, tenant, REFERRER, webhookId);
  await TagDefinition.deleteOrphaned(trx, tenant, previous.filter((id) => !ids.includes(id)));
  return tags.length ? { ...publicFilter, tag_bindings } : publicFilter;
}
