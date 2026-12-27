import { fetchBoundedResponse, UrlFetchError } from './safeFetch';

const MIB = 1024 * 1024;
// A 16 MiB guest payload leaves headroom over the 10 MB gateway request limit.
const DEFAULT_BODY_BYTES = 16 * MIB;
const DEFAULT_TIMEOUT_MS = 30_000;

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2 ** 31 - 1 ? parsed : fallback;
}

export function runnerTimeoutMs(): number {
  return positiveInteger(process.env.EXT_GATEWAY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
}

function maxGuestBodyBytes(): number {
  return positiveInteger(process.env.EXT_RUNNER_MAX_GUEST_BODY_BYTES, DEFAULT_BODY_BYTES);
}

export async function fetchRunnerResponse(
  url: string,
  init: RequestInit,
  options: { timeoutMs?: number; scheduled?: boolean } = {},
) {
  const maxWireBytes = options.scheduled
    ? positiveInteger(process.env.EXT_RUNNER_MAX_RESPONSE_BYTES, 256 * 1024)
    : positiveInteger(process.env.EXT_GATEWAY_MAX_RESPONSE_BYTES, Math.ceil(maxGuestBodyBytes() / 3) * 4 + MIB);
  return fetchBoundedResponse(
    (signal) => fetch(url, { ...init, signal, cache: 'no-store' }),
    { maxBytes: maxWireBytes, timeoutMs: options.timeoutMs ?? runnerTimeoutMs() },
  );
}

export function decodeRunnerBody(body: unknown): Buffer<ArrayBuffer> | undefined {
  if (body == null || body === '') return undefined;
  if (typeof body !== 'string') throw new Error('Invalid runner response body');
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  const decodedBytes = Math.floor((body.length - padding) * 3 / 4);
  if (decodedBytes > maxGuestBodyBytes()) {
    throw new UrlFetchError('too_large', 'Runner guest response body exceeded the configured byte limit');
  }
  return Buffer.from(body, 'base64');
}
