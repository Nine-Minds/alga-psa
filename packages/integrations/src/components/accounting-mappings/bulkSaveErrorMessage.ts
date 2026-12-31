import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';

/** What `fetch` throws when a request gets no response: Chrome, Firefox, Safari. */
const FETCH_FAILURE_MESSAGES = new Set([
  'Failed to fetch',
  'NetworkError when attempting to fetch resource.',
  'Load failed'
]);

/** What Next.js throws when a server action is answered by something else, such as a gateway's HTML 502/503/504 page. */
const UNEXPECTED_RESPONSE_MESSAGE = 'An unexpected response was received from the server.';

/** Whether a request failed without the server reporting an outcome. */
export function isConnectionLostError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === UNEXPECTED_RESPONSE_MESSAGE ||
    (error instanceof TypeError && FETCH_FAILURE_MESSAGES.has(error.message))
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
