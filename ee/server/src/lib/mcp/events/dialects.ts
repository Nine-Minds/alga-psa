import logger from '@alga-psa/core/logger';
import type { WebhookSubscriptionMeta } from '@/lib/webhooks/webhookModel';

export type DialectName = NonNullable<WebhookSubscriptionMeta['dialect']>;

export interface Dialect {
  readonly name: DialectName;
  readonly codes: { readonly callbackEndpoint: number; readonly forbidden: number };
  /** Applied at delivery by the `mcp_events` profile, which reads the dialect from the row. */
  readonly webhookIdSource: 'message' | 'event';
  readonly ttlDefaultMs: number;
  readonly ttlMaxMs: number;
}

export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const CLIENT_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const DAY_MS = 86_400_000;

/** `spec` is SEP-3415; `chatgpt` is what OpenAI documents for its MCP events client. */
export const DIALECTS: Record<DialectName, Dialect> = {
  spec: {
    name: 'spec',
    codes: { callbackEndpoint: -32027, forbidden: -32024 },
    webhookIdSource: 'message',
    ttlDefaultMs: 7 * DAY_MS,
    ttlMaxMs: 30 * DAY_MS,
  },
  chatgpt: {
    name: 'chatgpt',
    // OpenAI documents no forbidden code, so the SEP one stays.
    codes: { callbackEndpoint: -32015, forbidden: -32024 },
    webhookIdSource: 'event',
    ttlDefaultMs: 7 * DAY_MS,
    ttlMaxMs: 30 * DAY_MS,
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The dialect the request itself shows, or null when it shows none: a handshake-era client states its
 * capabilities only at `initialize`, and this server keeps no connection state. Never read from the
 * client's name.
 */
export function signalledDialect(params: unknown): DialectName | null {
  const meta = isRecord(params) && isRecord(params._meta) ? params._meta : {};
  const capabilities = meta[CLIENT_CAPABILITIES];
  if (!isRecord(capabilities)) return null;
  if (isRecord(capabilities.extensions) && EVENTS_EXTENSION in capabilities.extensions) return 'spec';
  return 'events' in capabilities ? 'chatgpt' : null;
}

/** Key names and versions only, to tune the rule above once real clients connect. */
export function logDialectSignals(
  method: string,
  params: unknown,
  protocolVersionHeader: string | null,
  chosen: DialectName | null,
): void {
  const meta = isRecord(params) && isRecord(params._meta) ? params._meta : {};
  const capabilities = isRecord(meta[CLIENT_CAPABILITIES]) ? meta[CLIENT_CAPABILITIES] : {};
  const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, 32) : null);
  const keys = (value: unknown) => (isRecord(value) ? Object.keys(value).slice(0, 20).map((key) => key.slice(0, 80)) : []);
  logger.info('[McpEvents] Client signals', {
    method,
    signalledDialect: chosen,
    protocolVersionHeader: text(protocolVersionHeader),
    protocolVersion: text(meta[CLIENT_PROTOCOL_VERSION]),
    capabilityKeys: keys(capabilities),
    extensionKeys: keys(capabilities.extensions),
  });
}
