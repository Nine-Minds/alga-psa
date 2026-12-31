import type { WebhookDeliveryErrorType } from './delivery';
import {
  STANDARD_WEBHOOK_ID_HEADER,
  STANDARD_WEBHOOK_SIGNATURE_HEADER,
  STANDARD_WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  createWebhookMessageId,
  signRequest,
  signStandardWebhook,
} from './sign';
import type { WebhookDeliveryJob } from './WebhookDeliveryQueue';
import type { WebhookDeliveryProfileName, WebhookRecord } from './webhookModel';

const WEBHOOK_ID_HEADER = 'X-Alga-Webhook-Id';
const EVENT_ID_HEADER = 'X-Alga-Event-Id';
const EVENT_TYPE_HEADER = 'X-Alga-Event-Type';
const DELIVERY_ID_HEADER = 'X-Alga-Delivery-Id';
const DELIVERY_ATTEMPT_HEADER = 'X-Alga-Delivery-Attempt';
const MCP_SUBSCRIPTION_ID_HEADER = 'X-MCP-Subscription-Id';

const ALGA_MAX_ATTEMPTS = 5;
// SEP-3415: 3 to 5 attempts within 10 to 15 minutes. computeBackoff puts three at 0, 1 and 6 minutes.
const MCP_MAX_ATTEMPTS = 3;
const MCP_MAX_BODY_BYTES = 256 * 1024;
const HTTP_GONE = 410;
const HTTP_CONTENT_TOO_LARGE = 413;

type WebhookRequestDescriptor<TPayload> = {
  webhookId: string;
  eventId: string;
  eventType: string;
  occurredAt: string;
  payload: TPayload;
  attempt: number;
};

export type WebhookEnvelope<TPayload = WebhookDeliveryJob['payload']> = {
  event_id: string;
  event_type: string;
  occurred_at: string;
  tenant_id: string;
  data: TPayload;
};

export interface SignHeadersInput {
  job: WebhookDeliveryJob;
  webhook: WebhookRecord;
  /** Per-attempt id, also the `webhook_deliveries` key. */
  deliveryId: string;
  body: string;
  /** Current secret first; more than one only inside a rotation grace window. */
  secrets: string[];
  timestampSeconds: number;
}

export interface DeliveryProfile {
  readonly maxBodyBytes: number | null;
  /** `strictCallback` sends POST over verified HTTPS with no redirects or private targets. */
  readonly transportMode: 'default' | 'strictCallback';
  buildBody(job: WebhookDeliveryJob, webhook: WebhookRecord): { envelope: unknown; body: string };
  signHeaders(input: SignHeadersInput): Record<string, string>;
  shouldRetry(
    status: number | undefined,
    errorType: WebhookDeliveryErrorType | undefined,
    attempt: number,
  ): boolean;
  /** False when the failure is about this one delivery and must not count against the subscription. */
  affectsWebhookHealth(status: number | undefined): boolean;
}

export function buildWebhookEnvelope<TPayload>(
  tenantId: string,
  request: WebhookRequestDescriptor<TPayload>,
): WebhookEnvelope<TPayload> {
  return {
    event_id: request.eventId,
    event_type: request.eventType,
    occurred_at: request.occurredAt,
    tenant_id: tenantId,
    data: request.payload,
  };
}

export function buildSignedWebhookRequestHeaders(input: {
  deliveryId: string;
  request: WebhookRequestDescriptor<unknown>;
  signature: string;
  customHeaders: Record<string, string> | null;
}): Record<string, string> {
  return {
    ...(input.customHeaders ?? {}),
    'content-type': 'application/json',
    [WEBHOOK_SIGNATURE_HEADER]: input.signature,
    [WEBHOOK_ID_HEADER]: input.request.webhookId,
    [EVENT_ID_HEADER]: input.request.eventId,
    [EVENT_TYPE_HEADER]: input.request.eventType,
    [DELIVERY_ID_HEADER]: input.deliveryId,
    [DELIVERY_ATTEMPT_HEADER]: String(input.request.attempt),
  };
}

export const algaProfile: DeliveryProfile = {
  maxBodyBytes: null,
  transportMode: 'default',
  buildBody(job) {
    const envelope = buildWebhookEnvelope(job.tenantId, job);
    return { envelope, body: JSON.stringify(envelope) };
  },
  signHeaders({ job, webhook, deliveryId, body, secrets, timestampSeconds }) {
    return buildSignedWebhookRequestHeaders({
      deliveryId,
      request: job,
      signature: signRequest(secrets[0], body, timestampSeconds),
      customHeaders: webhook.customHeaders,
    });
  },
  shouldRetry: (_status, errorType, attempt) => errorType !== 'ssrf' && attempt < ALGA_MAX_ATTEMPTS,
  affectsWebhookHealth: () => true,
};

/** Wire format of the MCP events extension (SEP-3415), webhook mode. */
export const mcpEventsProfile: DeliveryProfile = {
  maxBodyBytes: MCP_MAX_BODY_BYTES,
  transportMode: 'strictCallback',
  buildBody(job, webhook) {
    const envelope = {
      eventId: job.eventId,
      name: webhook.subscriptionMeta?.event_name ?? job.eventType,
      timestamp: job.occurredAt,
      data: job.payload,
      // These event types have no replay, so there is never a cursor to resume from.
      cursor: null,
    };
    return { envelope, body: JSON.stringify(envelope) };
  },
  signHeaders({ job, webhook, body, secrets, timestampSeconds }) {
    const messageId = webhook.subscriptionMeta?.dialect === 'chatgpt'
      ? job.eventId
      : job.messageId ?? createWebhookMessageId();
    return {
      'content-type': 'application/json',
      [STANDARD_WEBHOOK_ID_HEADER]: messageId,
      [STANDARD_WEBHOOK_TIMESTAMP_HEADER]: String(timestampSeconds),
      [STANDARD_WEBHOOK_SIGNATURE_HEADER]: signStandardWebhook(secrets, messageId, timestampSeconds, body),
      [MCP_SUBSCRIPTION_ID_HEADER]: webhook.subscriptionKey ?? webhook.webhookId,
    };
  },
  shouldRetry: (status, errorType, attempt) =>
    errorType !== 'ssrf'
    && status !== HTTP_GONE
    && status !== HTTP_CONTENT_TOO_LARGE
    && attempt < MCP_MAX_ATTEMPTS,
  affectsWebhookHealth: (status) => status !== HTTP_GONE,
};

const PROFILES: Record<WebhookDeliveryProfileName, DeliveryProfile> = {
  alga: algaProfile,
  mcp_events: mcpEventsProfile,
};

export function resolveDeliveryProfile(name: WebhookDeliveryProfileName | undefined): DeliveryProfile {
  return PROFILES[name ?? 'alga'];
}
