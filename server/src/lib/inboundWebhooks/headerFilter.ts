const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
]);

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

export function looksLikeWebhookSignature(value: string | string[] | null | undefined): boolean {
  return (Array.isArray(value) ? value : [value])
    .some((item) => typeof item === 'string' && /(?:^|[\s,])(?:sha256=)?[a-f0-9]{64}(?:$|[\s,])/i.test(item));
}

export function scrubDeliveryCredentials(
  requestPath: string,
  requestHeaders: Headers | Record<string, string | string[] | undefined>,
  webhook?: DeliveryAuthConfig | null,
  pathProvenance: DeliveryPathProvenance = 'ingress',
): { requestPath: string; requestHeaders: PersistableHeaders } {
  const headers = filterInboundWebhookHeaders(requestHeaders);
  const config = webhook?.auth_config;
  delete headers['x-alga-signature'];
  if (webhook?.auth_type === 'hmac_sha256') {
    delete headers[String(config?.signature_header ?? config?.signatureHeader ?? 'X-Alga-Signature').toLowerCase()];
  }
  for (const [name, value] of Object.entries(headers)) {
    if (looksLikeWebhookSignature(value)) delete headers[name];
  }

  const queryStart = requestPath.indexOf('?');
  if (queryStart !== -1) {
    const pathname = requestPath.slice(0, queryStart);
    if (pathProvenance === 'legacy') {
      // Older deliveries can contain an earlier credential parameter name.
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

  return { requestPath, requestHeaders: headers };
}

export function scrubDeliveryResponse<T extends {
  requestPath: string;
  requestHeaders: Parameters<typeof scrubDeliveryCredentials>[1];
  idempotencyKey?: string | null;
  userAgent?: string | null;
}>(delivery: T, webhook?: DeliveryAuthConfig | null, pathProvenance: DeliveryPathProvenance = 'legacy') {
  return {
    ...delivery,
    ...scrubDeliveryCredentials(delivery.requestPath, delivery.requestHeaders, webhook, pathProvenance),
    ...(pathProvenance !== 'ingress' && looksLikeWebhookSignature(delivery.idempotencyKey) ? { idempotencyKey: null } : {}),
    ...(looksLikeWebhookSignature(delivery.userAgent) ||
        (webhook?.auth_type === 'hmac_sha256' &&
          String(webhook?.auth_config?.signature_header ?? webhook?.auth_config?.signatureHeader ?? '')
            .toLowerCase() === 'user-agent') ? { userAgent: null } : {}),
  };
}
