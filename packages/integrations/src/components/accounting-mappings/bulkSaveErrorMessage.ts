import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';

/** What `fetch` throws when a request gets no response: Chrome, Firefox, Safari. */
const FETCH_FAILURE_MESSAGES = new Set([
  'Failed to fetch',
  'NetworkError when attempting to fetch resource.',
  'Load failed'
]);

/** What Next.js throws when a server action is answered by something else, such as a gateway's HTML 502/503/504 page. */
const UNEXPECTED_RESPONSE_MESSAGE = 'An unexpected response was received from the server.';

/**
 * For a `text/plain` response of 400 or above, Next.js throws the whole body instead, without the status.
 * These match the trimmed bodies of gateway failures. Keep them anchored, so that an application error
 * which only mentions a status or a timeout keeps its own message.
 */
const GATEWAY_BODY_PATTERNS = [
  // An empty body would otherwise leave the row's error blank.
  /^$/,
  // Envoy. The connect or reset body ends in a variable reason, so only its start is matched.
  /^upstream connect error or disconnect\/reset before headers\b/i,
  /^upstream_reset_before_response_started\b/i,
  /^(?:upstream request timeout|no healthy upstream|stream timeout)$/i,
  // Generic 502, 503 and 504 bodies.
  /^(?:50[234] )?(?:bad gateway|service unavailable|gateway time-?out)$/i,
  // Cloudflare, including its own 52x connection and timeout codes.
  /^error code: (?:50[234]|52[0-7])$/i
];

/** Whether a request failed without the server reporting an outcome. */
export function isConnectionLostError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const body = error.message.trim();
  return (
    error.message === UNEXPECTED_RESPONSE_MESSAGE ||
    (error instanceof TypeError && FETCH_FAILURE_MESSAGES.has(error.message)) ||
    GATEWAY_BODY_PATTERNS.some((pattern) => pattern.test(body))
  );
}

/** The row error for a bulk save that rejected. */
export function bulkSaveErrorMessage(
  error: unknown,
  t: (key: string, options: { defaultValue: string }) => string
): string {
  if (!isConnectionLostError(error)) return getErrorMessage(error);
  return t('integrations.accounting.bulk.status.connectionLost', {
    defaultValue:
      'The connection was lost or timed out before this row was confirmed. Wait a minute, then save again. Rows already saved will show as mapped.'
  });
}
