/** `external_link` on the *.external_link.* events, as the event describes the link: on a removal the row is gone. */
export type WebhookExternalLinkPayload = {
  link_id: string;
  entity_type: string;
  entity_id: string;
  system: string;
  external_id: string;
  external_parent_id: string | null;
  realm: string | null;
  url: string | null;
  title: string | null;
  relationship: string;
  external_status: string | null;
  external_updated_at: string | null;
};

export function buildWebhookExternalLink(
  eventType: string,
  payload: Record<string, unknown>,
): WebhookExternalLinkPayload | undefined {
  if (!eventType.includes('_EXTERNAL_LINK_')) return undefined;
  const orNull = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : null);
  return {
    link_id: String(payload.linkId),
    entity_type: String(payload.entityType),
    entity_id: String(payload.entityId),
    system: String(payload.system),
    external_id: String(payload.externalId),
    external_parent_id: orNull(payload.externalParentId),
    realm: orNull(payload.realm),
    url: orNull(payload.url),
    title: orNull(payload.title),
    relationship: String(payload.relationship),
    external_status: orNull(payload.externalStatus),
    external_updated_at: orNull(payload.externalUpdatedAt),
  };
}
