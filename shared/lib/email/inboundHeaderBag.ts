import type { InboundSenderAuthEvidence } from '../../interfaces/inbound-email.interfaces';
import { parseEmailAddress, type ParsedEmailAddress } from './addressUtils';
import {
  computeListRewriteSender,
  type HeaderBag,
  type ListRewriteResolution,
} from './listRewriteSender';

const ENV_FLAG = 'INBOUND_RESOLVE_LIST_ORIGINAL_SENDER';

function isFeatureEnabled(): boolean {
  return (process.env[ENV_FLAG] || 'true').toLowerCase() !== 'false';
}

const AUTH_HEADERS = new Set([
  'authentication-results', 'arc-authentication-results', 'arc-seal', 'arc-message-signature',
]);

function isExcludedHeader(name: string): boolean {
  return AUTH_HEADERS.has(name) || name.startsWith('x-resolved-') || name.startsWith('x-list-');
}

export function buildProviderHeaderBag(
  headers: ReadonlyArray<{ name?: string; value?: string }>,
): Record<string, string> {
  const grouped = new Map<string, string>();
  for (const header of headers) {
    const name = header.name?.toLowerCase();
    if (!name || isExcludedHeader(name)) continue;
    const value = header.value ?? '';
    grouped.set(name, grouped.has(name) ? `${grouped.get(name)}\n${value}` : value);
  }
  return Object.fromEntries(grouped);
}

/**
 * Downstream bag from the mailparser `parsed.headers` Map. String values are
 * kept as-is, string[] values (repeated headers) are `\n`-joined in wire order,
 * structured values (from/to/...) are dropped.
 */
export function buildInboundHeaderBag(parsed: any): Record<string, string> {
  const bag: Record<string, string> = {};
  const parsedHeaders = parsed?.headers;
  if (parsedHeaders?.forEach) {
    parsedHeaders.forEach((value: unknown, key: string) => {
      const headerName = key.toLowerCase();
      if (isExcludedHeader(headerName)) {
        return;
      }
      if (typeof value === 'string') {
        bag[headerName] = value;
      } else if (Array.isArray(value)) {
        bag[headerName] = value.filter((item): item is string => typeof item === 'string').join('\n');
      }
    });
  }
  return bag;
}

/** Keep the first occurrence of each list metadata header. */
export function buildTopmostHeaderBag(parsed: any): HeaderBag {
  const bag: HeaderBag = {};

  const lines: Array<{ key?: string; line?: string }> | undefined = parsed?.headerLines;
  if (Array.isArray(lines)) {
    for (const entry of lines) {
      const key = typeof entry?.key === 'string' ? entry.key.toLowerCase() : '';
      const line = typeof entry?.line === 'string' ? entry.line : '';
      if (!key || key in bag || isExcludedHeader(key)) {
        continue;
      }
      const colon = line.indexOf(':');
      bag[key] = colon >= 0 ? line.slice(colon + 1).trim() : '';
    }
    return bag;
  }

  const map: Map<string, unknown> | undefined = parsed?.headers;
  if (map && typeof map.forEach === 'function') {
    map.forEach((value: unknown, key: string) => {
      const lower = key.toLowerCase();
      if (isExcludedHeader(lower)) {
        return;
      }
      if (typeof value === 'string') {
        bag[lower] = value;
      } else if (value && typeof value === 'object' && 'text' in (value as any)) {
        bag[lower] = String((value as any).text ?? '');
      } else if (value != null) {
        bag[lower] = String(value);
      }
    });
  }

  return bag;
}

/**
 * Resolve the original sender from a mailparser `ParsedMail`, honouring the
 * feature flag. Returns null when disabled, when the message is not a list
 * rewrite, or when the recovered sender cannot be trusted.
 */
export function resolveListRewriteSender(parsed: any, evidence?: InboundSenderAuthEvidence): ListRewriteResolution | null {
  if (!isFeatureEnabled()) {
    return null;
  }

  const fromValue = parsed?.from?.value?.[0];
  const from: ParsedEmailAddress | null = fromValue?.address
    ? { email: String(fromValue.address).toLowerCase(), name: fromValue.name || undefined }
    : parseEmailAddress(parsed?.from?.text);

  return computeListRewriteSender(buildTopmostHeaderBag(parsed), from, evidence);
}

export interface ResolvedInboundHeaders {
  /** Lower-cased downstream bag; `undefined` when empty. */
  headers: Record<string, string> | undefined;
  /** Non-null when a trusted mailing-list rewrite was recovered. */
  listRewrite: ListRewriteResolution | null;
  /** Recovered author when a trusted list rewrite was found, else the parsed From. */
  from: { email: string; name?: string };
}

/**
 * Build the downstream header bag and recover a trusted list-rewrite sender.
 * Call once per message and reuse the result for both
 * `EmailMessageDetails.headers` and `.from`.
 */
export function resolveInboundHeaders(parsed: any, evidence?: InboundSenderAuthEvidence): ResolvedInboundHeaders {
  const originalFrom = parsed?.from?.value?.[0];
  const listRewrite = resolveListRewriteSender(parsed, evidence);

  const headers = buildInboundHeaderBag(parsed);
  if (listRewrite) {
    headers['x-list-address'] = listRewrite.listAddress;
    headers['x-resolved-original-sender'] = listRewrite.sender.email;
    headers['x-resolved-original-sender-via'] = listRewrite.via;
  }

  return {
    headers: Object.keys(headers).length ? headers : undefined,
    listRewrite,
    from: {
      email: listRewrite ? listRewrite.sender.email : (originalFrom?.address || ''),
      name: listRewrite
        ? (listRewrite.sender.name || originalFrom?.name || undefined)
        : (originalFrom?.name || undefined),
    },
  };
}
