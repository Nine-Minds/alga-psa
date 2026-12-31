/**
 * Geolocation Service
 *
 * Provides IP-to-location lookup using free third-party APIs.
 * Supports multiple providers for failover:
 * 1. ipinfo.io (requires API token, 50k requests/month free)
 * 2. ip-api.com (45 requests/minute free, no token required)
 */

export { getLocationFromIp, isNonPublicIp, type LocationData } from '@alga-psa/auth/geolocation';
