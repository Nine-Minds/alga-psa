/** Who a `webhooks` row belongs to. Anything but `tenant` is an MCP event subscription. */
export type WebhookOwnerKind = 'tenant' | 'mcp_user' | 'mcp_agent' | 'mcp_api_key';

export type WebhookOperation = 'update' | 'set_active' | 'delete' | 'test' | 'retry';

const EXTERNALLY_MANAGED_OPERATIONS: ReadonlySet<WebhookOperation> = new Set(['set_active', 'delete']);

/** Duck-typed for handleApiError, which honours `statusCode` and `code`. */
export class WebhookManagedExternallyError extends Error {
  readonly statusCode = 409;
  readonly code = 'WEBHOOK_MANAGED_BY_MCP';

  constructor() {
    super('This webhook is managed by an MCP client. It can only be paused, resumed or deleted.');
    this.name = 'WebhookManagedExternallyError';
  }
}

export function isTenantOwnedWebhook(webhook: { ownerKind?: WebhookOwnerKind | null }): boolean {
  return (webhook.ownerKind ?? 'tenant') === 'tenant';
}

export function assertWebhookOperationAllowed(
  webhook: { ownerKind?: WebhookOwnerKind | null },
  operation: WebhookOperation,
): void {
  if (!isTenantOwnedWebhook(webhook) && !EXTERNALLY_MANAGED_OPERATIONS.has(operation)) {
    throw new WebhookManagedExternallyError();
  }
}
