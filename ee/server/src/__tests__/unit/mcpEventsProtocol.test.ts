import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { discoverResult, serverCapabilities } from '../../lib/mcp/events/capabilities';
import { DIALECTS, signalledDialect } from '../../lib/mcp/events/dialects';
import { toEventFilter } from '../../lib/mcp/events/filters';
import type { McpEventsOwner } from '../../lib/mcp/events/owner';
import {
  assertCallbackUrl,
  forbidden,
  grantTtlMs,
  listEventDefinitions,
  parseSecret,
  parseTarget,
  subscriptionKey,
} from '../../lib/mcp/events/protocol';

const [BOARD, TICKET, CLIENT] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const DAY = 86_400_000;
const owner: McpEventsOwner = {
  tenant: crypto.randomUUID(), ownerKind: 'mcp_user', ownerUserId: crypto.randomUUID(), ownerConnectionId: crypto.randomUUID(),
};
const whsec = (bytes: number) => `whsec_${Buffer.alloc(bytes, 7).toString('base64')}`;
const params = (over: Record<string, unknown> = {}, delivery: Record<string, unknown> = {}) => ({
  name: 'ticket.created',
  arguments: { board_id: BOARD },
  delivery: { mode: 'webhook', url: 'https://client.example.org/cb', secret: whsec(32), ...delivery },
  ...over,
});
const codeOf = (call: () => unknown) => {
  try {
    call();
  } catch (error) {
    return (error as { code: number }).code;
  }
  return null;
};

describe('capabilities', () => {
  it('advertises both keys with the switch on and neither with it off', () => {
    expect(serverCapabilities(false)).toEqual({ tools: {} });
    expect(serverCapabilities(true)).toEqual({
      tools: {}, events: {}, extensions: { 'io.modelcontextprotocol/events': {} },
    });
  });

  it('gives server/discover the same capabilities', () => {
    expect(discoverResult({ name: 'alga-psa', version: '1' }, 'hello')).toEqual({
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      capabilities: serverCapabilities(true),
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'alga-psa', version: '1' } },
      instructions: 'hello',
      ttlMs: 300_000,
      cacheScope: 'private',
    });
  });
});

describe('dialects', () => {
  const withCapabilities = (capabilities: unknown) =>
    ({ _meta: { 'io.modelcontextprotocol/clientCapabilities': capabilities } });

  it('differ in the callback error code and the webhook-id source', () => {
    expect(DIALECTS.spec).toMatchObject({ codes: { callbackEndpoint: -32027, forbidden: -32024 }, webhookIdSource: 'message' });
    expect(DIALECTS.chatgpt).toMatchObject({ codes: { callbackEndpoint: -32015, forbidden: -32024 }, webhookIdSource: 'event' });
    expect(codeOf(() => { throw forbidden(DIALECTS.chatgpt); })).toBe(-32024);
  });

  it.each([
    ['the extension', withCapabilities({ extensions: { 'io.modelcontextprotocol/events': {} } }), 'spec'],
    ['both keys', withCapabilities({ events: {}, extensions: { 'io.modelcontextprotocol/events': {} } }), 'spec'],
    ['the legacy key alone', withCapabilities({ events: {} }), 'chatgpt'],
    ['other capabilities', withCapabilities({ roots: {} }), null],
    ['no metadata', {}, null],
    ['a client name only', { _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'ChatGPT' } } }, null],
    ['malformed metadata', { _meta: 'x' }, null],
    ['no params', undefined, null],
  ])('reads %s', (_label, value, expected) => {
    expect(signalledDialect(value)).toBe(expected);
  });

  it.each([DIALECTS.spec, DIALECTS.chatgpt])('clamps the lifetime ($name)', (dialect) => {
    expect(grantTtlMs(params(), dialect)).toBe(7 * DAY);
    expect(grantTtlMs(params({ ttlMs: null }), dialect)).toBe(30 * DAY);
    expect(grantTtlMs(params({ ttlMs: 365 * DAY }), dialect)).toBe(30 * DAY);
    expect(grantTtlMs(params({ ttlMs: 3_600_000 }), dialect)).toBe(3_600_000);
    expect(grantTtlMs(params({ ttlMs: -1 }), dialect)).toBe(60_000);
  });
});

describe('events/list', () => {
  it('lists the ticket events of the registry, webhook only', () => {
    const events = listEventDefinitions();
    expect(events.map((event) => event.name).sort()).toEqual([
      'ticket.assigned', 'ticket.closed', 'ticket.comment.added', 'ticket.created',
      'ticket.external_link.added', 'ticket.external_link.removed', 'ticket.external_link.updated',
      'ticket.priority_changed', 'ticket.reopened', 'ticket.response_state_changed', 'ticket.sla_stage_breached',
      'ticket.status_changed', 'ticket.unassigned', 'ticket.updated',
    ]);
    for (const event of events) {
      expect(event.delivery).toEqual(['webhook']);
      expect(event.inputSchema.required).toEqual(['board_id']);
    }
  });

  it('adds the comment fields to the comment event only', () => {
    const byName = Object.fromEntries(listEventDefinitions().map((event) => [event.name, event]));
    const common = ['board_id', 'ticket_id', 'client_id', 'status_id', 'priority_id', 'assigned_to'];
    expect(Object.keys(byName['ticket.created'].inputSchema.properties)).toEqual(common);
    expect(Object.keys(byName['ticket.comment.added'].inputSchema.properties))
      .toEqual([...common, 'comment_author_type', 'comment_is_internal']);
    expect(byName['ticket.created'].payloadSchema.required).toEqual(['ticket_id', 'board_id']);
    expect(byName['ticket.comment.added'].payloadSchema.required).toEqual(['ticket_id', 'board_id', 'comment_id']);
    expect(byName['ticket.external_link.added'].payloadSchema.required).toEqual(['ticket_id', 'board_id', 'link_id']);
  });
});

describe('argument translation', () => {
  it('turns the ticket into entity_ids and everything else, the board included, into conditions', () => {
    expect(toEventFilter('ticket.updated', { board_id: BOARD, ticket_id: TICKET, client_id: CLIENT })).toEqual({
      entity_ids: [TICKET],
      conditions: [
        { field: 'board_id', operator: 'equals', value: BOARD },
        { field: 'client_id', operator: 'equals', value: CLIENT },
      ],
    });
    expect(toEventFilter('ticket.updated', { board_id: BOARD })).not.toHaveProperty('entity_ids');
  });

  it('reads assigned_to as the removed user on ticket.unassigned', () => {
    const fieldsFor = (name: string) =>
      toEventFilter(name, { board_id: BOARD, assigned_to: CLIENT }).conditions?.map(({ field }) => field);
    expect(fieldsFor('ticket.unassigned')).toEqual(['board_id', 'previous_assigned_to']);
    expect(fieldsFor('ticket.assigned')).toEqual(['board_id', 'assigned_to']);
  });

  it('defaults comment events to public customer replies', () => {
    expect(toEventFilter('ticket.comment.added', { board_id: BOARD }).conditions).toEqual([
      { field: 'board_id', operator: 'equals', value: BOARD },
      { field: 'comment.is_internal', operator: 'equals', value: false },
      { field: 'comment.author_type', operator: 'in', value: ['client', 'contact'] },
    ]);
  });

  it('drops the default as soon as one comment argument is given', () => {
    expect(toEventFilter('ticket.comment.added', { board_id: BOARD, comment_is_internal: false }).conditions).toEqual([
      { field: 'board_id', operator: 'equals', value: BOARD },
      { field: 'comment.is_internal', operator: 'equals', value: false },
    ]);
  });
});

describe('request validation', () => {
  it.each([
    ['an unknown event', params({ name: 'project.created' }), -32023],
    ['another delivery mode', params({}, { mode: 'push' }), -32026],
    ['no arguments', params({ arguments: undefined }), -32602],
    ['no board', params({ arguments: { ticket_id: TICKET } }), -32602],
    ['an id that is not a uuid', params({ arguments: { board_id: '1' } }), -32602],
    ['an unknown argument', params({ arguments: { board_id: BOARD, subject: 'x' } }), -32602],
    ['a comment argument on another event', params({ arguments: { board_id: BOARD, comment_is_internal: true } }), -32602],
    ['no params', undefined, -32602],
  ])('refuses %s', (_label, value, code) => {
    expect(codeOf(() => parseTarget(value))).toBe(code);
  });

  it('needs neither mode nor secret to name a subscription', () => {
    expect(parseTarget({ ...params(), delivery: { url: 'https://client.example.org/cb' } }).name).toBe('ticket.created');
  });

  it('lower-cases ids, because filters compare strings', () => {
    expect(parseTarget(params({ arguments: { board_id: BOARD.toUpperCase() } })).args.board_id).toBe(BOARD);
  });

  it.each([
    'http://client.example.org/cb', 'https://user:pass@client.example.org/cb', 'https://client.example.org/cb#x',
    'https://client.example.org/cb#', 'https://localhost/cb', 'https://10.0.0.1/cb', 'https://[::1]/cb', 'not a url',
    `https://client.example.org/${'a'.repeat(2048)}`,
  ])('refuses the callback URL %s', (url) => {
    expect(codeOf(() => assertCallbackUrl(url))).toBe(-32602);
  });

  it('accepts a public https callback', () => {
    expect(codeOf(() => assertCallbackUrl('https://client.example.org/cb?k=1'))).toBeNull();
  });

  it.each([
    ['no prefix', Buffer.alloc(32).toString('base64')],
    ['23 bytes', whsec(23)],
    ['65 bytes', whsec(65)],
    ['non-canonical base64', `${whsec(32).slice(0, -2)}d=`],
    ['missing padding', whsec(32).replace('=', '')],
    ['nothing', undefined],
    ['a number', 5],
  ])('refuses a secret with %s, without echoing it', (_label, secret) => {
    expect(() => parseSecret(params({}, { secret }))).toThrow('delivery.secret must be whsec_');
  });

  it.each([24, 32, 64])('accepts a secret of %i bytes', (bytes) => {
    expect(parseSecret(params({}, { secret: whsec(bytes) }))).toBe(whsec(bytes));
  });
});

describe('subscription key', () => {
  const target = (args: Record<string, unknown>, url = 'https://client.example.org/cb') =>
    parseTarget(params({ arguments: args }, { url }));

  it('ignores argument order and depends on everything else', () => {
    const key = subscriptionKey(owner, target({ board_id: BOARD, client_id: CLIENT }));
    expect(key).toMatch(/^sub_[0-9a-f]{64}$/);
    expect(subscriptionKey(owner, target({ client_id: CLIENT, board_id: BOARD }))).toBe(key);
    const others = [
      subscriptionKey(owner, target({ board_id: BOARD })),
      subscriptionKey(owner, target({ board_id: BOARD, client_id: CLIENT }, 'https://client.example.org/other')),
      subscriptionKey({ ...owner, tenant: crypto.randomUUID() }, target({ board_id: BOARD, client_id: CLIENT })),
      subscriptionKey({ ...owner, ownerConnectionId: crypto.randomUUID() }, target({ board_id: BOARD, client_id: CLIENT })),
      subscriptionKey(owner, { ...target({ board_id: BOARD, client_id: CLIENT }), name: 'ticket.closed' }),
    ];
    expect(new Set([key, ...others]).size).toBe(6);
  });
});
