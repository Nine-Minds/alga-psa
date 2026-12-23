import { describe, expect, it } from 'vitest';

import { createWebhookMessageId, signRequest, signStandardWebhook, verifyWebhookSignature } from '../sign';

const SECRET = 'shh';
const BODY = '{"a":1}';
const TIMESTAMP = 1700000000;
// Golden vector — HMAC-SHA256 over `${ts}.${body}` with secret 'shh'.
const EXPECTED_SIGNATURE_HEX =
  'be310eac0f84daf469d630347a950258de768b365563ab68f29f2f783473d547';

describe('webhook signing (T023)', () => {
  it('signRequest emits the documented `t=<ts>,v1=<hex>` header (golden vector)', () => {
    const header = signRequest(SECRET, BODY, TIMESTAMP);
    expect(header).toBe(`t=${TIMESTAMP},v1=${EXPECTED_SIGNATURE_HEX}`);
  });

  it('verifyWebhookSignature returns true for an unmodified signature/body/secret triple', () => {
    const header = signRequest(SECRET, BODY, TIMESTAMP);
    expect(verifyWebhookSignature(header, BODY, SECRET)).toBe(true);
  });

  it('verifyWebhookSignature returns false when a single body byte changes', () => {
    const header = signRequest(SECRET, BODY, TIMESTAMP);
    const tamperedBody = '{"a":2}';
    expect(verifyWebhookSignature(header, tamperedBody, SECRET)).toBe(false);
  });

  it('verifyWebhookSignature returns false when the timestamp is skewed by ±1', () => {
    const header = signRequest(SECRET, BODY, TIMESTAMP);

    // Re-sign with the same secret/body but a skewed timestamp; substituting
    // only the `t=` portion must invalidate the v1 signature.
    const skewedHeaderPlus = signRequest(SECRET, BODY, TIMESTAMP + 1).replace(
      `t=${TIMESTAMP + 1}`,
      `t=${TIMESTAMP}`,
    );
    const skewedHeaderMinus = signRequest(SECRET, BODY, TIMESTAMP - 1).replace(
      `t=${TIMESTAMP - 1}`,
      `t=${TIMESTAMP}`,
    );

    expect(verifyWebhookSignature(skewedHeaderPlus, BODY, SECRET)).toBe(false);
    expect(verifyWebhookSignature(skewedHeaderMinus, BODY, SECRET)).toBe(false);
  });
});

describe('Standard Webhooks signing', () => {
  // Published vector: https://github.com/standard-webhooks/standard-webhooks
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const id = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const timestamp = 1614265330;
  const body = '{"test": 2432232314}';
  const published = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';
  const secretOf = (bytes: number, fill = 7) => `whsec_${Buffer.alloc(bytes, fill).toString('base64')}`;

  it('reproduces the published vector', () => {
    expect(signStandardWebhook([secret], id, timestamp, body)).toBe(published);
  });

  it('covers the id, the timestamp and the body', () => {
    expect(signStandardWebhook([secret], `${id}x`, timestamp, body)).not.toBe(published);
    expect(signStandardWebhook([secret], id, timestamp + 1, body)).not.toBe(published);
    expect(signStandardWebhook([secret], id, timestamp, `${body} `)).not.toBe(published);
  });

  it('emits one space-separated signature per secret, in order', () => {
    const other = secretOf(32);
    expect(signStandardWebhook([secret, other], id, timestamp, body)).toBe(
      `${published} ${signStandardWebhook([other], id, timestamp, body)}`,
    );
  });

  it('accepts 24 to 64 byte keys and refuses anything else', () => {
    for (const ok of [secretOf(24), secretOf(64)]) {
      expect(signStandardWebhook([ok], id, timestamp, body)).toMatch(/^v1,/);
    }
    for (const bad of [secretOf(23), secretOf(65), 'whsec_', 'whsec_not base64!', secret.slice(6)]) {
      expect(() => signStandardWebhook([bad], id, timestamp, body)).toThrow('whsec_');
    }
    expect(() => signStandardWebhook([], id, timestamp, body)).toThrow();
  });

  it('generates distinct message ids from the allowed alphabet', () => {
    const a = createWebhookMessageId();
    expect(a).toMatch(/^msg_[A-Za-z0-9_-]{32}$/);
    expect(createWebhookMessageId()).not.toBe(a);
  });
});
