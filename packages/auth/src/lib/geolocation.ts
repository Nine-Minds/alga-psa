/**
 * Geolocation Service
 *
 * Provides IP-to-location lookup using free third-party APIs.
 * Supports multiple providers for failover:
 * 1. ipinfo.io (requires API token, 50k requests/month free)
 * 2. ip-api.com (45 requests/minute free, no token required)
 */

export interface LocationData {
  city?: string;
  country?: string;
  countryCode?: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
}

const GEOLOCATION_FETCH_TIMEOUT_MS = 2500;

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number(part);
    if (num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }

  return octets as [number, number, number, number];
}

function isNonRoutableIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

/** Skip loopback, Docker bridge, link-local, CGNAT, and RFC1918 addresses so
 *  sign-in never stalls DNS or outbound sockets against external geo APIs. */
export function isNonPublicIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase();
  if (!ip || ip === 'unknown') {
    return true;
  }

  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }

  const zoneIndex = ip.indexOf('%');
  if (zoneIndex !== -1) {
    ip = ip.slice(0, zoneIndex);
  }

  const mappedPrefix = '::ffff:';
  if (ip.startsWith(mappedPrefix)) {
    const mapped = ip.slice(mappedPrefix.length);
    const mappedOctets = parseIpv4Octets(mapped);
    if (mappedOctets) {
      return isNonRoutableIpv4(mappedOctets);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isNonRoutableIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
  }

  const ipv4Octets = parseIpv4Octets(ip);
  if (ipv4Octets) {
    return isNonRoutableIpv4(ipv4Octets);
  }

  if (ip === '::' || ip === '::1') {
    return true;
  }

  const firstHextet = ip.split(':')[0];
  if (firstHextet && /^[0-9a-f]{1,4}$/.test(firstHextet)) {
    const value = parseInt(firstHextet, 16);
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    if ((value & 0xfe00) === 0xfc00 || (value & 0xffc0) === 0xfe80 || (value & 0xff00) === 0xff00) {
      return true;
    }
  }

  return false;
}

/**
 * Get approximate location from IP address
 * Options:
 * 1. ipinfo.io API (requires IPINFO_API_TOKEN env var, 50k requests/month free)
 * 2. ip-api.com (45 requests/minute free, no token required)
 *
 * @param ip - IP address to look up
 * @returns Location data or null if lookup fails
 */
export async function getLocationFromIp(ip: string): Promise<LocationData | null> {
  if (isNonPublicIp(ip)) {
    return null;
  }

  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(GEOLOCATION_FETCH_TIMEOUT_MS)
      : undefined;
  const init: RequestInit | undefined = signal ? { signal } : undefined;

  try {
    // Option 1: Use ipinfo.io (requires API token)
    const token = process.env.IPINFO_API_TOKEN;
    if (token) {
      const response = await fetch(`https://ipinfo.io/${ip}?token=${token}`, init);
      const data = await response.json();

      return {
        city: data.city,
        country: data.country,
        countryCode: data.country,
        timezone: data.timezone,
      };
    }

    // Option 2: Use ip-api.com (free, no token)
    const response = await fetch(`http://ip-api.com/json/${ip}`, init);
    const data = await response.json();

    if (data.status === 'success') {
      return {
        city: data.city,
        country: data.country,
        countryCode: data.countryCode,
        timezone: data.timezone,
        latitude: data.lat,
        longitude: data.lon,
      };
    }

    return null;
  } catch (error) {
    console.error('[geolocation] Failed to fetch location:', error);
    return null;
  }
}
