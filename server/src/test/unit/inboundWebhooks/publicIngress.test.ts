/** @vitest-environment node */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  getTrustedClientIp, readBoundedBody, IngressBodyTooLarge, TokenBucketRateLimiter, limitPublicIngress,
} from '@alga-psa/core/rateLimit';
import { getClientIp } from '@/lib/marketing/publicEndpoints';

afterEach(() => vi.restoreAllMocks());

describe('public ingress', () => {
  it.each([
    [{ 'x-forwarded-for': '203.0.113.8, 198.51.100.9,  ' }, '198.51.100.9'],
    [{ 'x-forwarded-for': '203.0.113.8, unparseable' }, 'unknown'],
    [{ 'x-real-ip': '203.0.113.8', 'cf-connecting-ip': '198.51.100.9' }, 'unknown'],
    [{ 'x-forwarded-for': '2001:0DB8:0:0::3' }, '2001:db8::3'],
    [{ 'x-forwarded-for': '192.0.2.1:421' }, 'unknown'],
  ])('T001 selects only a valid peer from the last hop', (headers, expected) => {
    const request = new NextRequest('https://example.test', { headers: new Headers(headers as Record<string, string>) });
    expect(getClientIp(request)).toBe(expected);
    expect(getTrustedClientIp(request.headers)).toBe(expected);
  });

  it('T002 accepts the exact cap and rejects a declared overflow without reading', async () => {
    const small = new Request('https://example.test', { method: 'POST', body: 'éx' });
    expect(await readBoundedBody(small, 3)).toEqual(Buffer.from('éx'));
    const oversized = new Request('https://example.test', { method: 'POST', body: 'éx', headers: { 'content-length': '4' } });
    await expect(readBoundedBody(oversized, 3)).rejects.toBeInstanceOf(IngressBodyTooLarge);
    expect(oversized.bodyUsed).toBe(false);
  });

  it('T002 cancels a streamed body upon exceeding its actual byte cap', async () => {
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => controller.enqueue(new Uint8Array(2)));
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const request = new Request('https://example.test', { method: 'POST', body, duplex: 'half' } as RequestInit);
    await expect(readBoundedBody(request, 3)).rejects.toBeInstanceOf(IngressBodyTooLarge);
    expect(pull).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('limits by the trusted address and refuses requests when the limiter is unavailable', async () => {
    const consume = vi.fn().mockResolvedValueOnce({ allowed: true, remaining: 1 })
      .mockResolvedValueOnce({ allowed: true, remaining: -1 });
    vi.spyOn(TokenBucketRateLimiter, 'getInstance').mockReturnValue({ tryConsumeAtomic: consume } as any);
    for (const [first, expected] of [['192.0.2.4', null], ['192.0.2.5', 1]] as const) {
      const request = new Request('https://example.test', { headers: { 'x-forwarded-for': `${first}, 198.51.100.2` } });
      expect(await limitPublicIngress(request, 'test')).toBe(expected);
    }
    expect(consume.mock.calls.map(call => call[2])).toEqual(['198.51.100.2', '198.51.100.2']);
  });
});
