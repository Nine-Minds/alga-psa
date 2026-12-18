/**
 * Geolocation Service
 *
 * Provides IP-to-location lookup using free third-party APIs.
 * Supports multiple providers for failover:
 * 1. ipinfo.io (requires API token, 50k requests/month free)
 * 2. ip-api.com (45 requests/minute free, no token required)
 * ip2location.io is tried first when IP2LOCATION_API_KEY is set (50k requests/month free).
 */

export interface LocationData {
  city?: string;
  country?: string;
  countryCode?: string;
  timezone?: string;
  latitude?: number;
  longitude?: number;
}

async function lookupIp2Location(ip: string, key: string): Promise<LocationData | null> {
  try {
    const response = await fetch(
      `https://api.ip2location.io/?key=${encodeURIComponent(key)}&ip=${encodeURIComponent(ip)}&format=json`
    );
    const data = await response.json();

    // An invalid key or a quota error comes back as { error: { ... } }
    if (!response.ok || data.error || !data.country_code) {
      return null;
    }

    return {
      city: data.city_name,
      country: data.country_name,
      countryCode: data.country_code,
      timezone: data.time_zone,
      latitude: data.latitude,
      longitude: data.longitude,
    };
  } catch (error) {
    console.error('[geolocation] ip2location.io lookup failed:', error);
    return null;
  }
}

/**
 * Get approximate location from IP address
 * Options:
 * ip2location.io API (requires IP2LOCATION_API_KEY env var, 50k requests/month free) is tried first; if the lookup fails, the providers below are tried.
 * 1. ipinfo.io API (requires IPINFO_API_TOKEN env var, 50k requests/month free)
 * 2. ip-api.com (45 requests/minute free, no token required)
 *
 * @param ip - IP address to look up
 * @returns Location data or null if lookup fails
 */
export async function getLocationFromIp(ip: string): Promise<LocationData | null> {
  // Skip for invalid IPs
  if (ip === 'unknown' || ip === '127.0.0.1' || ip === '::1') {
    return null;
  }

  try {
    // ip2location.io is tried first when IP2LOCATION_API_KEY is set
    const ip2locationKey = process.env.IP2LOCATION_API_KEY;
    if (ip2locationKey) {
      const location = await lookupIp2Location(ip, ip2locationKey);
      if (location) {
        return location;
      }
    }

    // Option 1: Use ipinfo.io (requires API token)
    const token = process.env.IPINFO_API_TOKEN;
    if (token) {
      const response = await fetch(`https://ipinfo.io/${ip}?token=${token}`);
      const data = await response.json();

      return {
        city: data.city,
        country: data.country,
        countryCode: data.country,
        timezone: data.timezone,
      };
    }

    // Option 2: Use ip-api.com (free, no token)
    const response = await fetch(`http://ip-api.com/json/${ip}`);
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
