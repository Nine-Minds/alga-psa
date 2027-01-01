import { AMP_LIMITS } from '@alga-psa/migration-spec';

export function jsonDepth(value: unknown): number {
  if (Array.isArray(value)) return 1 + value.reduce<number>((deepest, item) => Math.max(deepest, jsonDepth(item)), 0);
  if (value !== null && typeof value === 'object') {
    return 1 + Object.values(value as Record<string, unknown>).reduce<number>((deepest, item) => Math.max(deepest, jsonDepth(item)), 0);
  }
  return 0;
}

/**
 * Whether an authored content value fits what the format carries. A field it
 * cannot carry is dropped from its record rather than failing the whole export:
 * one oversized editor document must not cost a tenant its transfer, and the
 * package declares what was left behind.
 */
export function contentFieldTravels(value: string, json: boolean): boolean {
  if (Buffer.byteLength(value, 'utf8') > AMP_LIMITS.contentBytes) return false;
  if (!json) return true;
  try {
    return jsonDepth(JSON.parse(value)) <= AMP_LIMITS.contentJsonDepth;
  } catch {
    return false;
  }
}
