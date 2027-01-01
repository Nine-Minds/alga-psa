import { isIP } from 'node:net';
import { TokenBucketRateLimiter, type BucketConfig } from './TokenBucketRateLimiter';

export const UNKNOWN_CLIENT_IP = 'unknown';

// The last non-empty entry must be appended by the sole trusted ingress hop.
// The application listener must be reachable only through that ingress.
export function getTrustedClientIp(headers: Pick<Headers, 'get'>): string {
  const hops = headers.get('x-forwarded-for')?.split(',') ?? [];
  let rightmost: string | undefined;
  while (hops.length && !rightmost) rightmost = hops.pop()?.trim();
  if (!rightmost || rightmost.includes('%')) return UNKNOWN_CLIENT_IP;
  const version = isIP(rightmost);
  if (version === 4) return rightmost;
  if (version === 6) return new URL(`http://[${rightmost}]`).hostname.slice(1, -1);
  return UNKNOWN_CLIENT_IP;
}

export class IngressBodyTooLarge extends Error {}

export async function readBoundedBody(request: Request, maxBytes: number): Promise<Buffer> {
  if (Number(request.headers.get('content-length')) > maxBytes) {
    throw new IngressBodyTooLarge();
  }

  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  let buffer = Buffer.alloc(0);
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const nextLength = bytes + value.byteLength;
      if (nextLength > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new IngressBodyTooLarge();
      }
      if (nextLength > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(nextLength, buffer.length * 2, 4096)));
        buffer.copy(grown, 0, 0, bytes);
        buffer = grown;
      }
      buffer.set(value, bytes);
      bytes = nextLength;
    }
    return buffer.subarray(0, bytes);
  } finally {
    reader.releaseLock();
  }
}

export async function limitPublicIngress(
  request: Request,
  namespace: string,
  config?: BucketConfig,
): Promise<number | null> {
  const result = await TokenBucketRateLimiter.getInstance().tryConsumeAtomic(
    namespace, 'global', getTrustedClientIp(request.headers), 1, config,
  );
  return result.allowed && result.remaining >= 0 ? null : Math.max(1, Math.ceil((result.retryAfterMs || 1000) / 1000));
}
