/** Integrations compatibility entry point for the shared outbound policy. */
export {
  assertSafeOutboundHost,
  assertSafeOutboundUrl,
  postValidatedOutboundForm,
  validateOutboundHost,
  validateOutboundUrl,
  createPinnedImapTransportOptions,
  isBlockedOutboundAddress,
  normalizeOutboundHostname,
  UnsafeOutboundAddressError,
  UnsafeOutboundUrlError,
} from '@alga-psa/shared/services/net/outboundAddressPolicy';

// Compatibility APIs used by integrations added on main.
export { postSafeOutboundForm } from '@alga-psa/core/net/safeFetch';
export async function resolveSafeOutboundUrl(rawUrl: string): Promise<{ url: URL; addresses: string[] }> {
  const { assertPublicHttpsUrl } = await import('@alga-psa/core/net/safeFetch');
  const target = await assertPublicHttpsUrl(rawUrl);
  return { url: target.url, addresses: [target.address] };
}
