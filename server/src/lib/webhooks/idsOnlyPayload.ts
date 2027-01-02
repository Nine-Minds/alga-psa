import { getWebhookEventDefinition } from './eventRegistry';

/**
 * Payload for `payload_mode = 'ids_only'` rows: the entity ids the registry names for the event,
 * plus `board_id` for ticket events and `comment_id` when the event is about a comment. The comment
 * id comes from the bus event because a ticket's full payload does not carry it. A checklist event keeps
 * `checklist`, which is nothing but item ids, an external link event `link_id`, and a ticket or task event
 * its `origin`.
 */
export function buildIdsOnlyPayload(
  publicEventType: string,
  payload: Record<string, unknown>,
  commentId?: string,
): Record<string, unknown> {
  const definition = getWebhookEventDefinition(publicEventType);
  const keys = [
    ...(definition?.entityIdKeys ?? []),
    ...(definition?.entity === 'ticket' ? ['board_id'] : []),
  ];
  const ids: Record<string, unknown> = {};
  for (const key of keys) {
    if (payload[key] !== undefined) ids[key] = payload[key];
  }

  if (commentId) ids.comment_id = commentId;
  if (payload.checklist) ids.checklist = payload.checklist;
  const link = payload.external_link as { link_id: string } | undefined;
  if (link) ids.link_id = link.link_id;
  if (payload.origin !== undefined) ids.origin = payload.origin;

  return ids;
}
