const { createHash } = require('node:crypto');

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization', 'cookie', 'set-cookie', 'proxy-authorization', 'x-api-key',
]);

const SIGNATURE_FORMAT = /^(?:sha256=)?[a-f0-9]{64}$/i;
const DIAGNOSTIC_HEADERS = new Set([
  'idempotency-key', 'x-idempotency-key', 'correlation-id', 'x-correlation-id', 'request-id', 'x-request-id',
]);

function deliverySignatureHeaders(webhook, captured) {
  const names = new Set(['x-alga-signature']);
  if (captured != null) return [...new Set([...names, ...captured])];
  const config = webhook?.auth_config;
  if (webhook?.auth_type === 'hmac_sha256') {
    names.add(String(config?.signature_header ?? config?.signatureHeader ?? 'X-Alga-Signature').toLowerCase());
  }
  return [...names];
}

function idempotencyFingerprint(key) {
  return 'legacy-sha256:' + createHash('sha256').update('inbound-webhook-diagnostic\0').update(key).digest('hex');
}

function signatureParts(value) {
  return typeof value === 'string' ? value.split(',').map(part => part.trim()) : [];
}

function signatureLike(value) {
  return signatureParts(value).some(part => SIGNATURE_FORMAT.test(part));
}

function scrubHeaderFields(entries, idempotencyKey, userAgent, signatureHeaders, unresolved) {
  const names = new Set(signatureHeaders);
  const headers = [];
  let copiedSignature = false;
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    if (names.has(key)) {
      copiedSignature ||= Boolean(idempotencyKey && [].concat(value).some(item =>
        typeof item === 'string' && (item.trim() === idempotencyKey || signatureParts(item).includes(idempotencyKey))));
      continue;
    }
    if (!value || SENSITIVE_HEADER_NAMES.has(key)) continue;
    if (!unresolved || ![].concat(value).some(signatureLike)) {
      headers.push([key, value]);
    } else if (DIAGNOSTIC_HEADERS.has(key)) {
      // A historical signature could have used even a diagnostic header name.
      // Keep correlation possible without returning the ambiguous wire value.
      const protect = item => signatureLike(item) ? idempotencyFingerprint(item.trim()) : item;
      headers.push([key, Array.isArray(value) ? value.map(protect) : protect(value)]);
    }
  }

  return {
    requestHeaders: Object.fromEntries(headers),
    idempotencyKey: copiedSignature
      ? null
      : unresolved && signatureLike(idempotencyKey) ? idempotencyFingerprint(idempotencyKey.trim()) : idempotencyKey,
    userAgent: names.has('user-agent') || (unresolved && signatureLike(userAgent)) ? null : userAgent,
  };
}

module.exports = { SENSITIVE_HEADER_NAMES, deliverySignatureHeaders, idempotencyFingerprint, scrubHeaderFields };
