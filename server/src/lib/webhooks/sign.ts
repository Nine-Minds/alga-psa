import crypto from 'node:crypto';

export const WEBHOOK_SIGNATURE_HEADER = 'X-Alga-Signature';

export const STANDARD_WEBHOOK_ID_HEADER = 'webhook-id';
export const STANDARD_WEBHOOK_TIMESTAMP_HEADER = 'webhook-timestamp';
export const STANDARD_WEBHOOK_SIGNATURE_HEADER = 'webhook-signature';
const STANDARD_WEBHOOK_SECRET = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

interface ParsedWebhookSignature {
  timestamp: string;
  signature: string;
}

function buildSignedPayload(timestamp: string, body: string): string {
  return `${timestamp}.${body}`;
}

function computeSignature(secret: string, body: string, timestamp: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(buildSignedPayload(timestamp, body), 'utf8')
    .digest('hex');
}

export function signRequest(
  secret: string,
  body: string,
  timestamp: number | string,
): string {
  const normalizedTimestamp = String(timestamp);
  const signature = computeSignature(secret, body, normalizedTimestamp);
  return `t=${normalizedTimestamp},v1=${signature}`;
}

export function parseWebhookSignature(
  signatureHeader: string,
): ParsedWebhookSignature | null {
  const parts = signatureHeader.split(',').map((part) => part.trim());
  const timestamp = parts.find((part) => part.startsWith('t='))?.slice(2);
  const signature = parts.find((part) => part.startsWith('v1='))?.slice(3);

  if (!timestamp || !signature) {
    return null;
  }

  return { timestamp, signature };
}

export function verifyWebhookSignature(
  signatureHeader: string,
  body: string,
  secret: string,
): boolean {
  const parsed = parseWebhookSignature(signatureHeader);
  if (!parsed) {
    return false;
  }

  const expectedSignature = computeSignature(secret, body, parsed.timestamp);
  const providedBuffer = Buffer.from(parsed.signature, 'utf8');
  const expectedBuffer = Buffer.from(expectedSignature, 'utf8');

  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

/** Message id for `webhook-id`: random, so it can never be derived from the event id. */
export function createWebhookMessageId(): string {
  return `msg_${crypto.randomBytes(24).toString('base64url')}`;
}

/** Key bytes of a `whsec_` secret; throws when it is not one. */
export function decodeStandardWebhookSecret(secret: string): Buffer {
  const key = Buffer.from(STANDARD_WEBHOOK_SECRET.exec(secret)?.[1] ?? '', 'base64');
  if (key.length < 24 || key.length > 64) {
    throw new Error('Webhook secret must be whsec_ followed by base64 of 24 to 64 bytes');
  }
  return key;
}

/** Standard Webhooks signature header: one space-separated `v1,<base64>` per secret. */
export function signStandardWebhook(
  secrets: string[],
  messageId: string,
  timestamp: number | string,
  body: string,
): string {
  if (secrets.length === 0) {
    throw new Error('At least one webhook secret is required');
  }
  return secrets
    .map((secret) => {
      const signature = crypto
        .createHmac('sha256', decodeStandardWebhookSecret(secret))
        .update(`${messageId}.${timestamp}.${body}`, 'utf8')
        .digest('base64');
      return `v1,${signature}`;
    })
    .join(' ');
}
