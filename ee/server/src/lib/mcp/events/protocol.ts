import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { assertSafeWebhookUrl, UnsafeWebhookTargetError } from '@/lib/webhooks/ssrf';
import { sendWithValidatedRedirects, WebhookRedirectError } from '@/lib/webhooks/transport';

export type Owner = { tenant: string; userId: string; kind: 'oauth' | 'agent' | 'api_key'; connectionId: string };
export type Destination = { url: string; secret: string; previous?: string; rotateUntil?: number };
export const DAY = 86_400_000;
export const catalog = {
  TICKET_CREATED: ['ticket.created', 'A ticket was created.'],
  TICKET_ASSIGNED: ['ticket.assigned', 'A ticket was assigned.'],
  TICKET_REOPENED: ['ticket.reopened', 'A closed ticket was reopened.'],
  TICKET_UNASSIGNED: ['ticket.unassigned', 'An assignee was removed from a ticket.'],
  TICKET_PRIORITY_CHANGED: ['ticket.priority_changed', 'A ticket changed priority.'],
  TICKET_SLA_STAGE_BREACHED: ['ticket.sla_stage_breached', 'A ticket breached an SLA stage.'],
  TICKET_STATUS_CHANGED: ['ticket.status_changed', 'A ticket changed status.'],
  TICKET_CLOSED: ['ticket.closed', 'A ticket was closed.'],
  TICKET_COMMENT_ADDED: ['ticket.comment.added', 'A customer posted a public ticket reply. Excludes staff and internal notes.'],
  TICKET_RESPONSE_STATE_CHANGED: ['ticket.response_state_changed', 'A ticket changed who it is waiting on.'],
} as const;

const filters = z.object({
  board_id: z.string().guid(),
  ticket_id: z.string().guid().optional(),
  priority_id: z.string().guid().optional(),
  status_id: z.string().guid().optional(),
  assigned_to: z.string().guid().optional(),
  client_id: z.string().guid().optional(),
}).strict();
export type Filters = z.infer<typeof filters>;
const uuid = { type: 'string', format: 'uuid' };
export const definitions = Object.values(catalog).map(([name, description]) => ({
  name, description, delivery: ['webhook'],
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['board_id'],
    properties: Object.fromEntries(Object.keys(filters.shape).map(k => [k, k === 'board_id'
      ? { ...uuid, description: 'Board UUID from GET /api/v1/boards.' } : uuid])),
  },
  payloadSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      ticket_id: uuid, subscription_id: { type: 'string' },
      ...(name === 'ticket.comment.added' ? { comment_id: uuid } : {}),
    },
    required: ['ticket_id', 'subscription_id', ...(name === 'ticket.comment.added' ? ['comment_id'] : [])],
  },
}));

export class EventError extends Error {
  constructor(public code: number, message: string, public reason?: string) { super(message); }
}
export function denied(): never { throw new EventError(-32003, 'Event access denied'); }

const subscription = z.object({
  name: z.string().refine(name => definitions.some(d => d.name === name)),
  arguments: filters,
  delivery: z.object({ mode: z.literal('webhook'), url: z.string().url().max(4096), secret: z.string().optional() }),
  ttlMs: z.number().int().positive().nullish(),
  cursor: z.null().optional(),
});
export function parseSubscription(owner: Owner, params: unknown, stop: boolean) {
  const parsed = subscription.safeParse(params);
  if (!parsed.success) throw new EventError(-32602, 'Invalid event name, filters or webhook delivery');
  const { name, arguments: args, delivery, ttlMs } = parsed.data;
  const { url, secret } = delivery;
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password || url.includes('#')) {
    throw new EventError(-32602, 'A public HTTPS callback is required');
  }
  if (!stop) {
    try { assertSafeWebhookUrl(target); } catch { throw new EventError(-32015, 'Callback refused', 'invalid_url'); }
    const key = secret?.startsWith('whsec_') ? secret.slice(6) : '';
    const bytes = Buffer.from(key, 'base64');
    if (bytes.length < 24 || bytes.length > 64 || bytes.toString('base64') !== key) {
      throw new EventError(-32602, 'Invalid webhook secret');
    }
  }
  const identity = JSON.stringify([owner.tenant, owner.userId, owner.kind, owner.connectionId, name, url, Object.entries(args).sort()]);
  const id = 'sub_' + createHash('sha256').update(identity).digest('hex');
  return { id, name, filters: args, url, secret, ttl: Math.min(ttlMs ?? 7 * DAY, 30 * DAY) };
}

export function signedRequest(destination: Destination, id: string, subscriptionId: string, payload: unknown, now = Date.now()) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 262144) throw new EventError(-32602, 'Event too large');
  const timestamp = String(Math.floor(now / 1000));
  const keys = [destination.secret];
  if (destination.previous && (destination.rotateUntil ?? 0) > now) keys.push(destination.previous);
  const signature = keys.map(key => 'v1,' + createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
    .update([id, timestamp, body].join('.')).digest('base64')).join(' ');
  return {
    url: destination.url, method: 'POST', verifySsl: true, strictCallback: true, body,
    headers: {
      'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp,
      'webhook-signature': signature, 'X-MCP-Subscription-Id': subscriptionId,
    },
  };
}

export async function post(destination: Destination, id: string, subscriptionId: string, payload: unknown) {
  const signal = AbortSignal.timeout(8000);
  try {
    return await sendWithValidatedRedirects({ ...signedRequest(destination, id, subscriptionId, payload), signal });
  } catch (error) {
    const reason = error instanceof UnsafeWebhookTargetError || error instanceof WebhookRedirectError
      ? 'invalid_url' : signal.aborted ? 'timeout' : 'connection_failed';
    throw new EventError(-32015, 'Callback unavailable', reason);
  }
}

export async function verify(destination: Destination, subscriptionId: string) {
  const challenge = randomBytes(32).toString('base64url');
  const result = await post(destination, 'verify_' + randomBytes(16).toString('hex'), subscriptionId, {
    type: 'verification', challenge,
  });
  let echo: unknown;
  try { echo = JSON.parse(result.text)?.challenge; } catch { /* invalid response */ }
  if (!result.ok || typeof echo !== 'string' || Buffer.byteLength(echo) !== challenge.length ||
      !timingSafeEqual(Buffer.from(echo), Buffer.from(challenge))) {
    throw new EventError(-32015, 'Callback verification failed', 'challenge_failed');
  }
}
