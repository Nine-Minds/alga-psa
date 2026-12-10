import { getMicrosoftGraphBaseUrl } from './microsoftGraphEndpoints';

/**
 * Resolve the public base URL for inbound email webhook endpoints.
 *
 * Appliances supply a public callback origin separately from the worker's
 * internal APPLICATION_URL. Other deployments can use their application URL.
 */
export function getEmailWebhookBaseUrl(): string {
  const isDevelopment = process.env.NODE_ENV === 'development' || process.env.APP_ENV === 'development';
  const envApplicationUrl = (isDevelopment ? process.env.NGROK_URL : undefined)
    || process.env.PUBLIC_WEBHOOK_BASE_URL
    || process.env.APPLICATION_URL
    || process.env.NEXT_PUBLIC_BASE_URL
    || process.env.NEXTAUTH_URL;

  if (!envApplicationUrl) {
    return 'https://algapsa.com';
  }

  const withScheme = /^https?:\/\//i.test(envApplicationUrl)
    ? envApplicationUrl
    : `https://${envApplicationUrl}`;

  // Graph does not follow redirects during the subscription validation
  // handshake, and www.algapsa.com 301s to the apex, so a www value fails
  // every registration with 400 ValidationError and degrades the provider to
  // polling. Only normalize the host we own — a self-hosted www. domain may
  // legitimately be canonical.
  return withScheme
    .replace(/\/+$/, '')
    .replace(/^(https:\/\/)www\.algapsa\.com\b/i, '$1algapsa.com');
}

const MICROSOFT_CLOUD_GRAPH_HOSTS = new Set([
  'graph.microsoft.com',
  'graph.microsoft.us',
  'dod-graph.microsoft.us',
  'microsoftgraph.chinacloudapi.cn',
]);

function isUsingCustomMicrosoftGraphEndpoint(): boolean {
  const configured = (process.env.MICROSOFT_GRAPH_BASE_URL || '').trim();
  if (!configured) {
    return false;
  }
  try {
    const host = new URL(getMicrosoftGraphBaseUrl()).hostname.toLowerCase().replace(/\.+$/, '');
    return !MICROSOFT_CLOUD_GRAPH_HOSTS.has(host);
  } catch {
    return false;
  }
}

const NON_PUBLIC_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.lan',
  '.home',
  '.localhost',
  '.invalid',
] as const;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return null;
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function getNonPublicIpv4Reason(
  octets: [number, number, number, number],
  allowPrivateNetwork: boolean
): string | null {
  const [a, b] = octets;
  if (a === 127) {
    return 'Webhook notification URL targets a loopback IP address';
  }
  if (a === 0) {
    return 'Webhook notification URL targets an unspecified IP address';
  }
  if (allowPrivateNetwork) {
    return null;
  }
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'Webhook notification URL targets a private IP address';
  }
  if (a === 169 && b === 254) {
    return 'Webhook notification URL targets a link-local IP address';
  }
  return null;
}

function parseIpv6Groups(raw: string): number[] | null {
  const withoutZone = raw.split('%')[0];
  let normalized = withoutZone;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = normalized.split('::');
  if (parts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const values: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      values.push(parseInt(token, 16));
    }
    return values;
  };

  if (parts.length === 1) {
    const groups = parseSide(parts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(parts[0]);
  const right = parseSide(parts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function getNonPublicIpv6Reason(host: string, allowPrivateNetwork: boolean): string | null {
  const groups = parseIpv6Groups(host);
  if (!groups) {
    return 'Webhook notification URL has an invalid IPv6 host';
  }
  const allZeroExceptLast = groups.slice(0, 7).every((g) => g === 0);
  if (allZeroExceptLast && groups[7] === 1) {
    return 'Webhook notification URL targets a loopback IPv6 address';
  }
  if (allZeroExceptLast && groups[7] === 0) {
    return 'Webhook notification URL targets an unspecified IPv6 address';
  }
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const octets: [number, number, number, number] = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
    return getNonPublicIpv4Reason(octets, allowPrivateNetwork);
  }
  if (allowPrivateNetwork) {
    return null;
  }
  if ((groups[0] & 0xfe00) === 0xfc00) {
    return 'Webhook notification URL targets a private IPv6 ULA address';
  }
  if ((groups[0] & 0xffc0) === 0xfe80) {
    return 'Webhook notification URL targets a link-local IPv6 address';
  }
  return null;
}

/**
 * Returns a concise human-readable reason when a webhook notification URL is
 * not eligible for Microsoft Graph push delivery (missing, malformed,
 * non-HTTPS, localhost/loopback, private/link-local/ULA IP, or non-public
 * hostname). Returns null for valid public HTTPS URLs.
 *
 * When MICROSOFT_GRAPH_BASE_URL points at a custom/local Graph emulator instead
 * of Microsoft's public Graph cloud, private-network and single-label HTTPS
 * callback hosts (e.g., https://calendar-callback:3443) remain eligible while
 * missing, malformed, non-HTTPS, and localhost/loopback URLs are still rejected.
 */
export function getNonPublicWebhookUrlReason(url: string | undefined): string | null {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed) {
    return 'Webhook notification URL is missing';
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'Webhook notification URL is malformed';
  }

  if (parsed.protocol.toLowerCase() !== 'https:') {
    return 'Webhook notification URL must use HTTPS';
  }

  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const host = rawHost.replace(/\.+$/, '');
  if (!host) {
    return 'Webhook notification URL is missing a host';
  }

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return 'Webhook notification URL targets localhost';
  }

  const allowPrivateNetwork = isUsingCustomMicrosoftGraphEndpoint();

  if (host.includes(':')) {
    return getNonPublicIpv6Reason(host, allowPrivateNetwork);
  }

  const ipv4Octets = parseIpv4Octets(host);
  if (ipv4Octets) {
    return getNonPublicIpv4Reason(ipv4Octets, allowPrivateNetwork);
  }

  if (allowPrivateNetwork) {
    return null;
  }

  if (!host.includes('.')) {
    return 'Webhook notification URL uses a non-public single-label hostname';
  }

  if (NON_PUBLIC_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return 'Webhook notification URL uses a non-public hostname';
  }

  return null;
}
