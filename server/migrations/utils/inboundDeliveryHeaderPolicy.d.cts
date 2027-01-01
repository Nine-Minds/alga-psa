type HeaderValue = string | string[];

export const SENSITIVE_HEADER_NAMES: ReadonlySet<string>;
export function deliverySignatureHeaders(webhook?: {
  auth_type: string;
  auth_config: Record<string, unknown> | null;
} | null, captured?: readonly string[] | null): string[];
export function idempotencyFingerprint(key: string): string;
export function scrubHeaderFields(
  entries: Iterable<readonly [string, HeaderValue | undefined]>,
  idempotencyKey: string | null | undefined,
  userAgent: string | null | undefined,
  signatureHeaders: readonly string[],
  unresolved: boolean,
  missingAuthenticator?: boolean,
): {
  requestHeaders: Record<string, HeaderValue>;
  idempotencyKey: string | null | undefined;
  userAgent: string | null | undefined;
};
