import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleZoomWebhook, verifyZoomSignature } from './webhook';

const body = '{"event":"endpoint.url_validation","payload":{"plainToken":"validate"}}';
const headers = new Headers({
  'x-zm-request-timestamp': '1700000000',
  'x-zm-signature': 'v0=7426b62106796380438ea03c019b8bbcb2cc24a5a72a03fe912e967103893079',
});
beforeEach(() => { vi.useFakeTimers().setSystemTime(1700000000000); });
afterEach(() => { vi.useRealTimers(); });

it('T001 verifies the exact body, both headers, secret and timestamp', () => {
  expect(verifyZoomSignature('webhook', headers, body)).toBe(true);
  expect(verifyZoomSignature('webhook', headers, body + ' ')).toBe(false);
  expect(verifyZoomSignature('other', headers, body)).toBe(false);
  for (const name of headers.keys()) {
    const missing = new Headers(headers);
    missing.delete(name);
    expect(verifyZoomSignature('webhook', missing, body)).toBe(false);
  }
  vi.advanceTimersByTime(301000);
  expect(verifyZoomSignature('webhook', headers, body)).toBe(false);
});

it('T002 answers the challenge directly without running the job', async () => {
  const enqueue = vi.fn();
  const response = await handleZoomWebhook(new Request('https://tenant.test', { method: 'POST', headers, body }), 'tenant', {
    resolveTenantSlug: async () => 'tenant', checkRateLimit: async () => ({ allowed: true }),
    secret: async () => 'webhook', activeAccount: vi.fn(), enqueue,
  });
  expect(await response.json()).toEqual({
    plainToken: 'validate', encryptedToken: 'b905c748b692212b0bd5dcce3280e9822f7d4c6f729519d59dfc4871e1d0ad7f',
  });
  expect(enqueue).not.toHaveBeenCalled();
});

it('limits only verified events, and asks Zoom to retry them', async () => {
  // Every unverified token is spent; verified ones run out later.
  let verifiedLeft = 1;
  const checkRateLimit = vi.fn(async (_tenant: string, verified: boolean) =>
    verified && verifiedLeft-- > 0 ? { allowed: true } : { allowed: false, retryAfterMs: 1500 });
  const deps = {
    resolveTenantSlug: async () => 'tenant', checkRateLimit, secret: vi.fn(async () => 'webhook'),
    activeAccount: vi.fn(), enqueue: vi.fn(),
  };
  const post = (init: RequestInit) =>
    handleZoomWebhook(new Request('https://tenant.test', { method: 'POST', body, ...init }), 'tenant', deps);

  expect((await post({})).status).toBe(429);
  expect(deps.secret).not.toHaveBeenCalled();
  expect((await post({ headers, body: body + ' ' })).status).toBe(429);
  expect(checkRateLimit.mock.calls.map(([, verified]) => verified)).toEqual([false, false]);

  expect((await post({ headers })).status).toBe(200);
  const limited = await post({ headers });
  expect(limited.status).toBe(503);
  expect(limited.headers.get('retry-after')).toBe('2');
  expect(deps.enqueue).not.toHaveBeenCalled();

  checkRateLimit.mockResolvedValue({ allowed: true });
  expect((await post({})).status).toBe(401);
});
