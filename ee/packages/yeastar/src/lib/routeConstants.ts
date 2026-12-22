/**
 * Single source of truth for the Yeastar HTTP surface. The route handler, the
 * settings card (which shows the admin the URL to paste into Webhook Event
 * Push) and the emulator all import these, so a route rename moves the
 * emulator and the card instead of silently breaking the PBX's push target.
 */

export const YEASTAR_API_BASE = '/api/telephony/yeastar';

export const YEASTAR_ROUTE_SEGMENTS = {
  events: 'events',
} as const;

export type YeastarRouteKey = keyof typeof YEASTAR_ROUTE_SEGMENTS;

/** The signature header the PBX sends on every Webhook Event Push delivery. */
export const YEASTAR_SIGNATURE_HEADER = 'x-signature';

/** Builds the tenant-scoped path for one route segment (no baseUrl). */
export function yeastarRoutePath(tenantSlug: string, segment: string): string {
  return `${YEASTAR_API_BASE}/${tenantSlug}/${segment}`;
}

/** Builds the absolute URL for one route segment. */
export function yeastarRouteUrl(baseUrl: string, tenantSlug: string, segment: string): string {
  return `${baseUrl.replace(/\/$/, '')}${yeastarRoutePath(tenantSlug, segment)}`;
}
