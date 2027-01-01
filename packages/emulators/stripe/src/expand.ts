import { StripeWireError } from './core';

/**
 * Reads `expand[]`, `expand[0]` and repeated `expand` from parsed queries or
 * bodies. Express's simple query parser keeps the bracketed forms as literal
 * keys; form bodies are parsed into arrays.
 */
export function expandPaths(params: unknown, allowed: readonly string[]): Set<string> {
  const paths = new Set<string>();
  for (const [key, value] of Object.entries((params ?? {}) as Record<string, unknown>)) {
    if (key !== 'expand' && !/^expand\[\d*\]$/.test(key)) continue;
    const values = value && typeof value === 'object' ? Object.values(value) : [value];
    for (const path of values.map(String)) {
      if (!allowed.includes(path)) {
        throw new StripeWireError(400, `This property cannot be expanded (${path}).`, 'invalid_request_error', undefined, 'expand');
      }
      paths.add(path);
    }
  }
  return paths;
}
