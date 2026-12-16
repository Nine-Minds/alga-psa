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
    resolveTenantSlug: async () => 'tenant', checkRateLimit: async () => true,
    secret: async () => 'webhook', activeAccount: vi.fn(), enqueue,
  });
  expect(await response.json()).toEqual({
    plainToken: 'validate', encryptedToken: 'b905c748b692212b0bd5dcce3280e9822f7d4c6f729519d59dfc4871e1d0ad7f',
  });
  expect(enqueue).not.toHaveBeenCalled();
});
