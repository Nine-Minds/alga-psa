import { parseOutboundUrl, type OutboundPolicy } from '@alga-psa/core/net/safeFetch';

export function huduOutboundPolicy(): OutboundPolicy {
  const development = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
  const flag = process.env.HUDU_ALLOW_INSECURE_URL?.trim().toLowerCase();
  const insecure = development && (flag === 'true' || flag === '1' || flag === 'yes');
  return { allowHttp: insecure, allowUnsafeAddresses: insecure };
}

/** Keep the instance path for subpath installs, and normalize the API suffix once. */
export function buildHuduApiBaseUrl(baseUrl: string): string {
  const url = parseOutboundUrl(baseUrl.trim(), huduOutboundPolicy());
  if (url.search || url.hash) throw new Error('The Hudu base URL must not contain a query or fragment.');
  const apiSuffix = /\/api(?:\/v1)?$/;
  const prefix = url.pathname.replace(/\/+$/, '').replace(apiSuffix, '');
  // The stored instance URL has no API suffix. Refuse a path that would be
  // normalized again when read from the envelope or passed to the client.
  if (prefix.endsWith('/') || apiSuffix.test(prefix)) {
    throw new Error('Enter an unambiguous Hudu instance URL with a single API suffix.');
  }
  return url.origin + prefix + '/api/v1';
}
