/**
 * Whether a stored/submitted `event_filter` can match anything for a given set
 * of subscribed event types.
 *
 * One rule, two consumers: the REST API turns a reason into a 400 at
 * create/update (WebhookService), and the settings UI - which can neither show
 * nor edit `conditions`/`tags`/`entity_types`, only preserve them - logs it
 * when an admin's event-type change leaves a preserved filter unable to match,
 * so "my webhook went quiet" has a trail instead of being silent.
 */
import { conditionFieldRootsForEntities, type WebhookEventFilter } from './eventFilter';
import { isTaggableWebhookEntity, WEBHOOK_TAGGABLE_ENTITIES } from './entityTags';
import { webhookEntityForEventType } from './payloadFields';

export function unevaluableEventFilterReason(
  filter: WebhookEventFilter | Record<string, unknown> | null | undefined,
  eventTypes: readonly string[],
): string | null {
  if (!filter) return null;

  const eventFilter = filter as WebhookEventFilter;
  const entities = [...new Set(eventTypes.map(webhookEntityForEventType))];

  const entityTypes = eventFilter.entity_types;
  if (Array.isArray(entityTypes) && entityTypes.length > 0) {
    const unsubscribed = entityTypes.filter(
      (entityType) => typeof entityType !== 'string' || !entities.includes(entityType),
    );
    if (unsubscribed.length > 0) {
      return `event_filter.entity_types ${JSON.stringify(unsubscribed)} is not produced by any subscribed `
        + `event type. Subscribed entities: ${[...entities].sort().join(', ')}`;
    }
  }

  const conditions = eventFilter.conditions;
  if (Array.isArray(conditions) && conditions.length > 0) {
    const roots = conditionFieldRootsForEntities(entities);
    for (const condition of conditions) {
      const field = (condition as { field?: unknown } | null)?.field;
      if (typeof field !== 'string' || field.length === 0) {
        return 'event_filter.conditions[].field is required';
      }
      if (!roots.has(field.split('.')[0])) {
        return `Unknown event_filter condition field "${field}" for the subscribed event types. `
          + `Supported top-level fields: ${[...roots].sort().join(', ')}`;
      }
    }
  }

  const tags = eventFilter.tags;
  if (Array.isArray(tags) && tags.length > 0 && !entities.some(isTaggableWebhookEntity)) {
    return 'event_filter.tags requires at least one subscribed taggable entity '
      + `(${WEBHOOK_TAGGABLE_ENTITIES.join(', ')})`;
  }

  return null;
}
