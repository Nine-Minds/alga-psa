import {
  deliverySignatureHeaders, SENSITIVE_HEADER_NAMES, scrubHeaderFields,
} from '../../../migrations/utils/inboundDeliveryHeaderPolicy.cjs';

export { deliverySignatureHeaders };

export type PersistableHeaders = Record<string, string | string[]>;
type DeliveryPathProvenance = 'ingress' | 'legacy' | 'scrubbed';

export function filterInboundWebhookHeaders(headers: Headers | Record<string, string | string[] | undefined>): PersistableHeaders {
  const entries =
    headers instanceof Headers
      ? [...headers.entries()].map(([key, value]) => [key, value] as const)
      : Object.entries(headers);

  const filtered: PersistableHeaders = {};

  for (const [name, value] of entries) {
    if (!value || SENSITIVE_HEADER_NAMES.has(name.toLowerCase())) {
      continue;
    }

    filtered[name.toLowerCase()] = value;
  }

  return filtered;
}

export interface DeliveryAuthConfig {
  auth_type: string;
  auth_config: Record<string, unknown> | null;
}

type DeliveryHeaders = Headers | Record<string, string | string[] | undefined>;

function headerEntries(headers: DeliveryHeaders) {
  return headers instanceof Headers ? headers.entries() : Object.entries(headers);
}

export function scrubDeliveryIdempotencyKey(
  key: string | null | undefined,
  headers: DeliveryHeaders,
  webhook?: DeliveryAuthConfig | null,
): string | null {
  return scrubHeaderFields(headerEntries(headers), key, undefined, deliverySignatureHeaders(webhook), !webhook)
    .idempotencyKey ?? null;
}

export function scrubDeliveryCredentials(
  requestPath: string,
  requestHeaders: DeliveryHeaders,
  webhook?: DeliveryAuthConfig | null,
  pathProvenance: DeliveryPathProvenance = 'ingress',
): { requestPath: string; requestHeaders: PersistableHeaders } {
  const scrubbed = scrubDeliveryResponse({ requestPath, requestHeaders }, webhook, pathProvenance);
  return { requestPath: scrubbed.requestPath, requestHeaders: scrubbed.requestHeaders };
}

function scrubDeliveryPath(
  requestPath: string, webhook: DeliveryAuthConfig | null | undefined,
  pathProvenance: DeliveryPathProvenance, authStatus?: string,
): string {
  const config = webhook?.auth_config;
  const queryStart = requestPath.indexOf('?');
  if (queryStart !== -1) {
    const pathname = requestPath.slice(0, queryStart);
    if ((authStatus !== undefined && authStatus !== 'verified') || pathProvenance === 'legacy') {
      // A rejected request or old record can carry a token under any key.
      requestPath = pathname;
    } else if (!webhook && pathProvenance === 'ingress') {
      // The former authentication configuration is unavailable.
      requestPath = pathname;
    } else if (webhook?.auth_type === 'path_token') {
      const query = new URLSearchParams(requestPath.slice(queryStart + 1));
      const tokenName = String(config?.query_param ?? config?.queryParam ?? 'token');
      const tokens = new Set(query.getAll(tokenName));
      const safeQuery = new URLSearchParams();
      for (const [key, value] of query) {
        if (key !== tokenName && !tokens.has(value) && !tokens.has(key)) safeQuery.append(key, value);
      }
      requestPath = safeQuery.size ? `${pathname}?${safeQuery}` : pathname;
    }
  }

  return requestPath;
}

export function scrubDeliveryResponse<T extends {
  requestPath: string;
  requestHeaders: Parameters<typeof scrubDeliveryCredentials>[1];
  idempotencyKey?: string | null;
  userAgent?: string | null;
  authStatus?: string;
}>(
  delivery: T,
  webhook?: DeliveryAuthConfig | null,
  pathProvenance: DeliveryPathProvenance = 'legacy',
  capturedSignatureHeaders?: readonly string[] | null,
  signatureAliasesScrubbed = false,
) {
  const headers = deliverySignatureHeaders(webhook, capturedSignatureHeaders);
  // Capture policy identifies configured names. Older writers could leave copies under other names.
  const rejected = delivery.authStatus !== undefined && delivery.authStatus !== 'verified';
  const unresolved = rejected ||
    (capturedSignatureHeaders == null && (pathProvenance !== 'ingress' || !webhook?.auth_config));
  const scrubbed = scrubHeaderFields(
    headerEntries(delivery.requestHeaders), delivery.idempotencyKey, delivery.userAgent, headers, unresolved,
    !signatureAliasesScrubbed && pathProvenance !== 'ingress',
  );
  return {
    ...delivery,
    ...scrubbed,
    idempotencyKey: scrubbed.idempotencyKey ?? null,
    userAgent: scrubbed.userAgent ?? null,
    requestPath: scrubDeliveryPath(delivery.requestPath, webhook, pathProvenance, delivery.authStatus),
  };
}
