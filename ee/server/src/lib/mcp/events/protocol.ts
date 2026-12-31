import crypto from 'node:crypto';
import { z } from 'zod';
import { WEBHOOK_EVENT_REGISTRY, type WebhookEventDefinition } from '@/lib/webhooks/eventRegistry';
import { decodeStandardWebhookSecret } from '@/lib/webhooks/sign';
import { assertSafeWebhookUrl } from '@/lib/webhooks/ssrf';
import type { Dialect } from './dialects';
import type { McpEventsOwner } from './owner';

const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;
const RPC_NOT_FOUND = -32023;
const RPC_RESOURCE_EXHAUSTED = -32025;
const RPC_UNSUPPORTED = -32026;

export const COMMENT_EVENT = 'ticket.comment.added';
export const UNASSIGNED_EVENT = 'ticket.unassigned';
const LINK_EVENT_PREFIX = 'ticket.external_link.';
const TTL_MIN_MS = 60_000;
const MAX_URL_LENGTH = 2048;

/** A refusal the client may see: the message and data never carry the URL, the secret or an argument value. */
export class EventsRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: Record<string, unknown>) {
    super(message);
    this.name = 'EventsRpcError';
  }
}

/** What a server that offers no events answers; also the answer while the tenant switch is off. */
export const methodNotFound = (method: string) =>
  new EventsRpcError(RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
export const invalidParams = (message: string) => new EventsRpcError(RPC_INVALID_PARAMS, message);
export const forbidden = (dialect: Dialect) =>
  new EventsRpcError(dialect.codes.forbidden, 'Not permitted for this event and arguments');
export const resourceExhausted = (limit: string, data: Record<string, unknown> = {}) =>
  new EventsRpcError(RPC_RESOURCE_EXHAUSTED, `Limit reached: ${limit}`, { limit, ...data });

/** Lower-cased because event filters compare ids as strings. */
const id = z.guid().transform((value) => value.toLowerCase());
const ticketArguments = z.object({
  board_id: id,
  ticket_id: id.optional(),
  client_id: id.optional(),
  status_id: id.optional(),
  priority_id: id.optional(),
  assigned_to: id.optional(),
}).strict();

const COMMENT_AUTHOR_TYPES = ['client', 'internal', 'unknown'] as const;
const commentArguments = ticketArguments.extend({
  comment_author_type: z.enum(COMMENT_AUTHOR_TYPES).optional(),
  comment_is_internal: z.boolean().optional(),
}).strict();

export type EventArguments = z.infer<typeof commentArguments>;

const DESCRIPTIONS: Record<string, string> = {
  'ticket.created': 'A ticket was created on the board.',
  'ticket.updated': 'A ticket on the board was changed.',
  'ticket.assigned': 'A ticket on the board was assigned.',
  'ticket.status_changed': 'A ticket on the board changed status.',
  'ticket.closed': 'A ticket on the board was closed.',
  [COMMENT_EVENT]:
    'A comment was added to a ticket on the board. Without a comment argument only public customer replies are sent.',
  'ticket.response_state_changed': 'A ticket on the board changed who it is waiting for.',
  'ticket.priority_changed':
    'A ticket on the board changed priority. Not sent for a change made from the User Activities list.',
  [UNASSIGNED_EVENT]:
    'The assigned user was removed from a ticket on the board and nobody replaced them. Not sent when the user was deactivated.',
  'ticket.reopened':
    'A closed ticket on the board was reopened. A reopen by an email reply may send only ticket.status_changed.',
  'ticket.sla_stage_breached':
    'A ticket on the board was closed after its SLA resolution deadline. Not sent while the ticket is still open.',
  'ticket.external_link.added': 'A ticket on the board, or one of its comments, was linked to a record in another system.',
  'ticket.external_link.updated': 'A link from a ticket on the board to a record in another system was changed.',
  'ticket.external_link.removed':
    'A link from a ticket on the board to a record in another system was removed. Not sent when the ticket is deleted.',
};

const TICKET_EVENTS: WebhookEventDefinition[] = WEBHOOK_EVENT_REGISTRY.filter((event) => event.entity === 'ticket');
const EVENT_NAMES = new Set(TICKET_EVENTS.map((event) => event.name));

const uuidSchema = (description: string) => ({ type: 'string', format: 'uuid', description });

export function listEventDefinitions() {
  return TICKET_EVENTS.map(({ name }) => {
    const isComment = name === COMMENT_EVENT;
    const isLink = name.startsWith(LINK_EVENT_PREFIX);
    return {
      name,
      description: DESCRIPTIONS[name] ?? `The ${name} event on a ticket of the board.`,
      delivery: ['webhook'],
      inputSchema: {
        type: 'object',
        properties: {
          board_id: uuidSchema('Board to watch.'),
          ticket_id: uuidSchema('Only this ticket.'),
          client_id: uuidSchema('Only tickets of this client.'),
          status_id: uuidSchema('Only tickets in this status.'),
          priority_id: uuidSchema('Only tickets with this priority.'),
          assigned_to: uuidSchema(name === UNASSIGNED_EVENT
            ? 'Only tickets this user was removed from.'
            : 'Only tickets assigned to this user.'),
          ...(isComment ? {
            comment_author_type: {
              type: 'string',
              enum: COMMENT_AUTHOR_TYPES,
              description: 'Only comments by this kind of author: client is a customer, internal is staff.',
            },
            comment_is_internal: { type: 'boolean', description: 'true for internal notes, false for public comments.' },
          } : {}),
        },
        required: ['board_id'],
        additionalProperties: false,
      },
      payloadSchema: {
        type: 'object',
        properties: {
          ticket_id: uuidSchema('Ticket the event is about.'),
          board_id: uuidSchema('Board of the ticket.'),
          ...(isComment ? { comment_id: uuidSchema('Comment that was added.') } : {}),
          ...(isLink ? { link_id: uuidSchema('External link the event is about.') } : {}),
        },
        required: ['ticket_id', 'board_id', ...(isComment ? ['comment_id'] : []), ...(isLink ? ['link_id'] : [])],
      },
    };
  });
}

const request = z.object({
  name: z.string(),
  delivery: z.object({ mode: z.string().optional(), url: z.string(), secret: z.unknown().optional() }),
  ttlMs: z.number().nullish(),
});

function parse<T extends z.ZodType>(schema: T, value: unknown, prefix: string[] = []): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success === false) {
    // Paths only: a zod message can quote what was sent.
    const paths = parsed.error.issues.map((issue) => [...prefix, ...issue.path].join('.') || 'params');
    throw invalidParams(`Invalid params: ${[...new Set(paths)].join(', ')}`);
  }
  return parsed.data;
}

export const isKnownEventName = (name: unknown): name is string => typeof name === 'string' && EVENT_NAMES.has(name);

export interface SubscriptionTarget {
  name: string;
  args: EventArguments;
  url: string;
}

/** What identifies a subscription; the same for subscribe and unsubscribe. */
export function parseTarget(params: unknown): SubscriptionTarget {
  const { name, delivery } = parse(request, params);
  if (!isKnownEventName(name)) throw new EventsRpcError(RPC_NOT_FOUND, 'Unknown event', { kind: 'event' });
  if (delivery.mode !== undefined && delivery.mode !== 'webhook') {
    throw new EventsRpcError(RPC_UNSUPPORTED, 'Only webhook delivery is supported', { feature: 'deliveryMode' });
  }
  const args = parse(
    name === COMMENT_EVENT ? commentArguments : ticketArguments,
    (params as { arguments?: unknown }).arguments,
    ['arguments'],
  );
  return { name, args, url: delivery.url };
}

/** The URL rules that need no connection; the transport checks the resolved address on every request. */
export function assertCallbackUrl(value: string): void {
  let valid = value.length <= MAX_URL_LENGTH;
  try {
    const url = assertSafeWebhookUrl(value);
    valid = valid && url.protocol === 'https:' && !url.username && !url.password && !value.includes('#');
  } catch {
    valid = false;
  }
  if (!valid) throw invalidParams('Invalid params: delivery.url must be a public https URL without credentials or fragment');
}

export function parseSecret(params: unknown): string {
  const secret = parse(request, params).delivery.secret;
  try {
    // Buffer skips malformed base64, so the round trip is what rejects it.
    if (typeof secret === 'string' && `whsec_${decodeStandardWebhookSecret(secret).toString('base64')}` === secret) {
      return secret;
    }
  } catch {
    // Reported below without the value.
  }
  throw invalidParams('Invalid params: delivery.secret must be whsec_ followed by base64 of 24 to 64 bytes');
}

/** SEP-3415: a lifetime is never refused, only clamped; `null` asks for no expiry and gets the maximum. */
export function grantTtlMs(params: unknown, dialect: Dialect): number {
  const { ttlMs } = parse(request, params);
  if (ttlMs === undefined) return dialect.ttlDefaultMs;
  if (ttlMs === null) return dialect.ttlMaxMs;
  return Math.min(Math.max(ttlMs, TTL_MIN_MS), dialect.ttlMaxMs);
}

/** Deterministic over owner, URL, event name and arguments; also the id the client matches deliveries by. */
export function subscriptionKey(owner: McpEventsOwner, { name, args, url }: SubscriptionTarget): string {
  const sortedArguments = Object.entries(args)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const identity = [owner.tenant, owner.ownerKind, owner.ownerUserId, owner.ownerConnectionId, url, name, sortedArguments];
  return `sub_${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}
