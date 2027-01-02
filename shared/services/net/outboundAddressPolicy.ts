import { isBlockedOutboundAddress as isBlockedSharedTargetAddress } from '../../lib/net/outboundTarget';
import { assertSafeImapHost } from '../email/imapOutboundTarget';
import dns from 'node:dns/promises';
import { BlockList, isIP, type LookupFunction } from 'node:net';

// LEVERAGE: pattern outbound-url-policy — preserve this email/OAuth compatibility
// policy and its deployment-specific exceptions while those callers use this API.

export class UnsafeOutboundAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeOutboundAddressError';
  }
}
export class UnsafeOutboundUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeOutboundUrlError';
  }
}

const blocked = new BlockList();
const v4: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
];
for (const [network, prefix] of v4) blocked.addSubnet(network, prefix, 'ipv4');
blocked.addAddress('::', 'ipv6');
blocked.addAddress('::1', 'ipv6');
blocked.addSubnet('fc00::', 7, 'ipv6');
blocked.addSubnet('fe80::', 10, 'ipv6');
blocked.addSubnet('ff00::', 8, 'ipv6');
blocked.addSubnet('64:ff9b::', 96, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');

export function isBlockedOutboundAddress(address: string): boolean {
  if (isBlockedSharedTargetAddress(address)) return true;
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const mapped = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
    if (mapped) return blocked.check(mapped[1]!, 'ipv4');
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (hex) {
      const hi = parseInt(hex[1]!, 16);
      const lo = parseInt(hex[2]!, 16);
      return blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
    }
    return blocked.check(address, 'ipv6');
  }
  return true;
}

export function normalizeOutboundHostname(rawHost: string): string {
  return rawHost.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '').toLowerCase();
}

/** Exact host/IP exceptions for controlled email fixtures; never active in production. */
function developmentDestinations(): Map<string, Set<string>> {
  const destinations = new Map<string, Set<string>>();
  if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') return destinations;
  const raw = process.env.ALGA_EMAIL_DEV_DESTINATIONS;
  if (!raw) return destinations;

  const invalid = () => new UnsafeOutboundAddressError('ALGA_EMAIL_DEV_DESTINATIONS must map exact hostnames to nonempty arrays of literal IP addresses');
  let entries: unknown;
  try { entries = JSON.parse(raw); } catch { throw invalid(); }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw invalid();
  for (const [rawHost, addresses] of Object.entries(entries)) {
    const host = normalizeOutboundHostname(rawHost);
    if (!host || host.includes('%') || rawHost !== rawHost.trim() || (!isIP(host) && !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(host))
      || !Array.isArray(addresses) || addresses.length === 0
      || addresses.some((address) => typeof address !== 'string' || !isIP(address) || address.includes('%'))) throw invalid();
    if (destinations.has(host)) throw invalid();
    destinations.set(host, new Set(addresses.map((address: string) => canonicalAddress(address))));
  }
  return destinations;
}

function canonicalAddress(address: string): string {
  return isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address;
}

export interface ValidatedOutboundDestination {
  /** The original hostname, retained for protocol and TLS identity checks. */
  hostname: string;
  /** The complete address set accepted by outbound policy. */
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

export async function validateOutboundHost(rawHost: string, port?: number): Promise<ValidatedOutboundDestination> {
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new UnsafeOutboundAddressError('IMAP target port is invalid');
  if (port !== undefined && process.env.EMAIL_PROVIDER_IMAP_PRIVATE_TARGET_ALLOWLIST) {
    try {
      const target = await assertSafeImapHost(rawHost, port);
      return { hostname: normalizeOutboundHostname(rawHost), addresses: [{ address: target.pin.address, family: target.pin.family as 4 | 6 }] };
    } catch { /* Apply the stricter public policy or exact development fixture exception below. */ }
  }
  return validateOutboundHostWithResolver(rawHost, async (hostname) =>
    dns.lookup(hostname, { all: true, verbatim: true }));
}

export async function validateOutboundHostWithResolver(
  rawHost: string,
  lookup: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<ValidatedOutboundDestination> {
  if (!rawHost.trim() || /[\/\\?#@%\s]/.test(rawHost.trim())) {
    throw new UnsafeOutboundAddressError('IMAP target host is invalid');
  }
  const host = normalizeOutboundHostname(rawHost.trim());
  const allowedAddresses = developmentDestinations().get(host);
  if (!host || (!allowedAddresses && (host === 'localhost' || host.endsWith('.localhost')))) {
    throw new UnsafeOutboundAddressError('Host is not permitted');
  }
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host)).map(({ address }) => address);
    } catch {
      throw new UnsafeOutboundAddressError(`Host ${host} could not be resolved`);
    }
  }
  if (addresses.length === 0) throw new UnsafeOutboundAddressError(`Host ${host} could not be resolved`);
  if (addresses.some(isBlockedOutboundAddress)
    && !addresses.every((address) => allowedAddresses?.has(canonicalAddress(address)))) {
    throw new UnsafeOutboundAddressError('Host resolves to a non-public address');
  }
  return {
    hostname: normalizeOutboundHostname(rawHost.trim()),
    addresses: addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 })),
  };
}

/**
 * A connect-time lookup that can return only addresses in a prior policy result.
 * The original hostname is used for SNI, certificate checks, and HTTP Host.
 */
export function createOutboundPinnedLookup(destination: ValidatedOutboundDestination): LookupFunction {
  if (!destination.addresses.length || destination.addresses.some(({ address }) => isIP(address) === 0)) {
    throw new UnsafeOutboundAddressError('Validated destination has no usable IP addresses');
  }
  const host = normalizeOutboundHostname(destination.hostname);
  const addresses = destination.addresses.map(({ address, family }) => ({ address, family }));
  return ((hostname: string, options: { family?: number | string; all?: boolean }, callback: Function) => {
    if (normalizeOutboundHostname(hostname) !== host) {
      const error = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
      callback(error);
      return;
    }
    const requestedFamily = options?.family === 'IPv4' ? 4 : options?.family === 'IPv6' ? 6 : Number(options?.family ?? 0);
    const usable = requestedFamily === 4 || requestedFamily === 6
      ? addresses.filter(({ family }) => family === requestedFamily)
      : addresses;
    if (!usable.length) {
      callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }));
    } else if (options?.all) {
      callback(null, usable);
    } else {
      callback(null, usable[0]!.address, usable[0]!.family);
    }
  }) as unknown as LookupFunction;
}

/** Construct ImapFlow options with the validated lookup on both TCP and TLS paths. */
export function createPinnedImapTransportOptions<T extends Record<string, any>>(
  options: T,
  destination: ValidatedOutboundDestination,
): T {
  if (!Number.isInteger(Number(options.port)) || Number(options.port) < 1 || Number(options.port) > 65535) throw new UnsafeOutboundAddressError('IMAP target port is invalid');
  if (options.proxy) throw new UnsafeOutboundAddressError('IMAP proxies cannot guarantee a policy-bound destination');
  const lookup = createOutboundPinnedLookup(destination);
  const tls = options.tls && typeof options.tls === 'object' ? options.tls : {};
  return {
    ...options,
    host: destination.hostname,
    servername: destination.hostname,
    lookup,
    tls: { ...tls, lookup },
  };
}

export async function assertSafeOutboundHost(rawHost: string): Promise<void> {
  await validateOutboundHost(rawHost);
}

export async function validateOutboundUrl(rawUrl: string): Promise<ValidatedOutboundDestination> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeOutboundUrlError('URL is invalid');
  }
  if (url.protocol !== 'https:') {
    throw new UnsafeOutboundUrlError('URL must use https');
  }
  if (url.port && url.port !== '443' && !developmentDestinations().has(normalizeOutboundHostname(url.hostname))) {
    throw new UnsafeOutboundUrlError('OAuth endpoint port is not allowed');
  }
  if (url.username || url.password) throw new UnsafeOutboundUrlError('URL must not contain credentials');
  try {
    return await validateOutboundHost(url.hostname);
  } catch (error) {
    if (error instanceof UnsafeOutboundAddressError) throw new UnsafeOutboundUrlError(error.message);
    throw error;
  }
}

export async function assertSafeOutboundUrl(rawUrl: string): Promise<void> {
  await validateOutboundUrl(rawUrl);
}

export async function postValidatedOutboundForm(rawUrl: string, body: string | URLSearchParams) {
  const destination = await validateOutboundUrl(rawUrl);
  const { default: axios } = await import('axios');
  return axios.post(rawUrl, body, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    maxRedirects: 0,
    lookup: createOutboundPinnedLookup(destination) as any,
    proxy: false,
    timeout: 5000,
    maxContentLength: 5 * 1024 * 1024,
  });
}
