import crypto from 'node:crypto';

/**
 * The Webhook Event Push signature, in a module with no other imports: both
 * the route handler and the emulator (which is bundled for Node and must not
 * drag the ingestion graph in) compute it from here, so the two can never
 * drift apart.
 *
 * `X-Signature` is Base64(HMAC-SHA256(raw body, signing secret)). The raw body
 * must be the bytes as delivered — re-serialized JSON hashes differently.
 */
export function yeastarSignature(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('base64');
}

export function verifyYeastarSignature(
  rawBody: string,
  signature: string | null | undefined,
  secret: string | null | undefined,
): boolean {
  if (!signature || !secret) return false;
  const expected = Buffer.from(yeastarSignature(rawBody, secret));
  const received = Buffer.from(signature.trim());
  if (expected.length !== received.length) return false;
  return crypto.timingSafeEqual(expected, received);
}
