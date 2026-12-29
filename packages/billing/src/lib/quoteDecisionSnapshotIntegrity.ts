import { createHash } from 'node:crypto';

/**
 * The hash contract of a quote decision snapshot: the signing transaction writes it, every reader
 * verifies it, and a workspace transfer verifies it before it writes one for the restored copy.
 */
export const QUOTE_DECISION_SNAPSHOT_VERSION = 1;

/**
 * Canonical JSON: object keys sorted recursively, so equal content always serialises
 * identically. Values with a toJSON (Date, and anything alike) serialise through it
 * first; any other non-plain object (Map, Set, class instance, ...) throws rather than
 * silently hashing as '{}', so a new column type can never be dropped from the signed content.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`canonicalJson: unsupported non-plain object ${(value as object).constructor?.name ?? 'unknown'}`);
    }
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
  }
  return JSON.stringify(value);
}

/** Hash of the content as PostgreSQL returns it, that is, after a JSON round trip. */
export function hashQuoteDecisionSnapshot(content: unknown): string {
  return createHash('sha256').update(canonicalJson(content)).digest('hex');
}

export function isQuoteDecisionSnapshotIntact(version: unknown, content: unknown, hash: unknown): boolean {
  return Number(version) === QUOTE_DECISION_SNAPSHOT_VERSION && content !== null && typeof content === 'object'
    && hashQuoteDecisionSnapshot(content) === hash;
}
