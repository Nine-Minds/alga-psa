import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID, createHmac } from 'node:crypto';
import { definitions, parseSubscription, signedRequest, verify } from '../../lib/mcp/events/protocol';
import { sendWithValidatedRedirects } from '@/lib/webhooks/transport';

vi.mock('@/lib/webhooks/transport', async (importOriginal: () => Promise<typeof import('@/lib/webhooks/transport')>) => ({
  ...await importOriginal(),
  sendWithValidatedRedirects: vi.fn(),
}));
const owner = { tenant: randomUUID(), userId: randomUUID(), kind: 'oauth' as const, connectionId: randomUUID() };
const board_id = randomUUID();
const ticket_id = randomUUID();
const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const url = 'https://example.org/delivery';
const input = {
  name: 'ticket.comment.added', arguments: { board_id, ticket_id },
  delivery: { url, secret, mode: 'webhook' },
};
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });
describe('MCP Events protocol', () => {
  it('advertises webhook-only delivery and explicitly scoped schemas', () => {
    expect(definitions).toHaveLength(10);
    for (const event of definitions) {
      expect(event.delivery).toEqual(['webhook']);
      expect(event.inputSchema.required).toContain('board_id');
      expect(event.payloadSchema.additionalProperties).toBe(false);
    }
  });
  it('scopes stable IDs to the owner, independent of key, argument order or TTL', () => {
    const initial = parseSubscription(owner, input, false);
    const retry = parseSubscription(owner, { ...input, ttlMs: 5000, arguments: { ticket_id, board_id } }, false);
    expect(retry.id).toBe(initial.id);
    expect(retry.ttl).toBe(5000);
    expect(parseSubscription(owner, { ...input, delivery: { url, mode: 'webhook' } }, true).id).toBe(initial.id);
    for (const key of Object.keys(owner)) {
      expect(parseSubscription({ ...owner, [key]: randomUUID() }, input, false).id).not.toBe(initial.id);
    }
  });
  it.each(['http://example.org', 'https://localhost', 'https://127.0.0.1', 'https://[::1]', 'https://example.org/#fragment', 'https://user@example.org'])('rejects %s even under a private-target override', url => {
    vi.stubEnv('WEBHOOK_SSRF_ALLOW_PRIVATE', 'true');
    expect(() => parseSubscription(owner, { ...input, delivery: { ...input.delivery, url } }, false)).toThrow();
  });
  it.each([{ arguments: {} }, { arguments: { board_id, unexpected: true } }, { name: 'anything' },
    { delivery: { ...input.delivery, secret: 'whsec_YWJj' } }, { delivery: { ...input.delivery, mode: 'poll' } }])('rejects invalid subscription fields', patch => {
    expect(() => parseSubscription(owner, { ...input, ...patch }, false)).toThrow();
  });
  it('signs the exact bytes and includes both keys only during rotation', () => {
    const target = { url, secret, previous: 'whsec_' + Buffer.alloc(32, 9).toString('base64'), rotateUntil: 2000 };
    const request = signedRequest(target, 'ev', 'sub', { a: '🚀' }, 1234);
    const expected = createHmac('sha256', Buffer.alloc(32, 7)).update('ev.1.{"a":"🚀"}').digest('base64');
    expect(request.headers['webhook-signature'].split(' ')).toEqual(['v1,' + expected, expect.stringMatching(/^v1,/)]);
    expect(signedRequest(target, 'ev', 'sub', {}, 2001).headers['webhook-signature']).not.toContain(' ');
    expect(() => signedRequest(target, 'ev', 'sub', 'a'.repeat(262144))).toThrow();
  });
  it('requires an exact signed challenge echo and uses strict transport', async () => {
    const send = vi.mocked(sendWithValidatedRedirects);
    send.mockResolvedValueOnce({ ok: true, status: 200, headers: {}, text: '{"challenge":"wrong"}' });
    await expect(verify({ url, secret }, 'sub')).rejects.toMatchObject({ code: -32015, reason: 'challenge_failed' });
    send.mockImplementationOnce(async r => ({ ok: true, status: 200, headers: {}, text: r.body! }));
    await verify({ url, secret }, 'sub');
    const [first, second] = send.mock.calls;
    expect(first[0]).toMatchObject({ method: 'POST', verifySsl: true, strictCallback: true });
    expect(second[0].body).not.toBe(first[0].body);
    expect(second[0].headers['X-MCP-Subscription-Id']).toBe('sub');
  });
});
