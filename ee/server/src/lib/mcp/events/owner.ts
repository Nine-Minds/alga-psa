import type { WebhookOwnerKind } from '@/lib/webhooks/ownerGuard';

/** The durable identity behind an MCP credential: OAuth grant, agent or API key, never a session key. */
export interface McpEventsOwner {
  tenant: string;
  ownerKind: Exclude<WebhookOwnerKind, 'tenant'>;
  ownerUserId: string;
  ownerConnectionId: string;
}
