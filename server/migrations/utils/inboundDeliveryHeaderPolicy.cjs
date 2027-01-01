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
  if (captured != null) return [...new Set([...names, ...captured.map(name => name.toLowerCase())])];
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

function scrubHeaderFields(entries, idempotencyKey, userAgent, signatureHeaders, unresolved, missingAuthenticator = false) {
  const names = new Set(signatureHeaders);
  const fields = [...entries];
  const authenticators = new Set(fields.flatMap(([name, value]) =>
    names.has(name.toLowerCase()) ? [].concat(value).flatMap(signatureParts) : []));
  const signatures = [...new Set([...authenticators].filter(part => SIGNATURE_FORMAT.test(part))
    .map(part => part.toLowerCase().replace(/^sha256=/, '')))];
  const containsSignature = value => {
    if (typeof value !== 'string') return false;
    const lower = value.toLowerCase();
    return signatures.some(signature => lower.includes(signature));
  };

  // A previous writer could have stripped the configured header and kept its aliases.
  // The configured name is last in the capture policy; the default may be a decoy
  // when a different header was configured at capture time.
  const configuredHeader = signatureHeaders.at(-1);
  unresolved ||= missingAuthenticator && !fields.some(([name, value]) =>
    name.toLowerCase() === configuredHeader && [].concat(value).some(signatureLike));
  const headers = [];
  for (const [name, value] of fields) {
    const key = name.toLowerCase();
    if (!value || names.has(key) || SENSITIVE_HEADER_NAMES.has(key)) continue;

    const items = [].concat(value).flatMap(item => {
      const safe = containsSignature(item)
        ? signatureParts(item).filter(part => !containsSignature(part)).join(', ')
        : item;
      if (!safe) return [];
      if (!unresolved || !signatureLike(safe)) return [safe];
      // Preserve correlation without returning an ambiguous historical wire value.
      return DIAGNOSTIC_HEADERS.has(key) ? [idempotencyFingerprint(safe.trim())] : [];
    });
    if (items.length) headers.push([key, Array.isArray(value) ? items : items[0]]);
  }

  return {
    requestHeaders: Object.fromEntries(headers),
    idempotencyKey: containsSignature(idempotencyKey) || (idempotencyKey && authenticators.has(idempotencyKey.trim()))
      ? null
      : unresolved && signatureLike(idempotencyKey) ? idempotencyFingerprint(idempotencyKey.trim()) : idempotencyKey,
    userAgent: names.has('user-agent') || containsSignature(userAgent) || (unresolved && signatureLike(userAgent))
      ? null : userAgent,
  };
}

module.exports = { SENSITIVE_HEADER_NAMES, deliverySignatureHeaders, idempotencyFingerprint, scrubHeaderFields };
