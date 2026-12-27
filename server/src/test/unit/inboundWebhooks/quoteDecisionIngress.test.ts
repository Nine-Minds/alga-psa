/** @vitest-environment node */
import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';

const submit = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/billing/services', () => ({ submitQuoteLinkDecision: submit }));
vi.mock('@/lib/jobs/handlers/finalizeLinkAcceptedQuoteHandler', () => ({ enqueueLinkAcceptanceFinalization: vi.fn() }));

import { POST } from '@/app/api/quote/[token]/decision/route';
const context = { params: Promise.resolve({ token: 'quote-fixture' }) };

beforeEach(() => {
  vi.restoreAllMocks();
  submit.mockReset().mockResolvedValue({ status: 'accepted' });
});

it('T024 passes the trusted hop to the decision audit and shares a limiter bucket across forged prefixes', async () => {
  const consume = vi.fn()
    .mockResolvedValueOnce({ allowed: true, remaining: 1 })
    .mockResolvedValueOnce({ allowed: false, remaining: 0, retryAfterMs: 1000 });
  vi.spyOn(TokenBucketRateLimiter, 'getInstance').mockReturnValue({ tryConsumeAtomic: consume } as any);
  const send = (prefix: string) => POST(new NextRequest('https://example.test/decision', {
    method: 'POST', body: '{"action":"accept"}', headers: { 'x-forwarded-for': `${prefix}, 192.0.2.20` },
  }), context);
  expect((await send('203.0.113.1')).status).toBe(200);
  expect((await send('203.0.113.2')).status).toBe(404);
  expect(consume.mock.calls.map(call => call[2])).toEqual(['192.0.2.20', '192.0.2.20']);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0][2]).toMatchObject({ ip: '192.0.2.20' });
});

it('T025 rejects declared and streamed overflow before decision work', async () => {
  vi.spyOn(TokenBucketRateLimiter, 'getInstance').mockReturnValue({
    tryConsumeAtomic: async () => ({ allowed: true, remaining: 1 }),
  } as any);
  for (const headers of [{ 'content-length': String(64 * 1024 + 1) }, undefined]) {
    const response = await POST(new NextRequest('https://example.test/decision', {
      method: 'POST', body: 'z'.repeat(64 * 1024 + 1), headers,
    }), context);
    expect(response.status).toBe(413);
  }
  expect(submit).not.toHaveBeenCalled();
});
