import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

/**
 * Whether a returned error is the report catalog refusing, rather than the report failing.
 *
 * The two read alike at the call site and have to be told apart, because they want opposite treatment:
 * a refusal is a boundary and belongs on screen in place of the report, while a failure — an unparseable
 * window, a stale row — is transient and belongs in a toast *over* the report, where the controls that
 * caused it are still within reach. Answering a bad date range with a full-pane notice would take the
 * date pickers away from the person who has to fix it.
 *
 * Two shapes count, which is what `reportingActionErrorFrom` produces: an access refusal (internal-only,
 * product, plan, permission) arrives as a permission error, and a client-scope refusal as a message error
 * carrying its catalogued key.
 *
 * Client-safe: no database, no server-only import, so the components that mount reports can use it.
 */
const CLIENT_SCOPE_REFUSAL_KEY = 'msp/reports:errors.report.clientScopeRefused.';

export function isReportAccessRefusal(value: unknown): boolean {
  if (isActionPermissionError(value)) return true;
  if (!isActionMessageError(value)) return false;
  const key = (value as { messageKey?: unknown }).messageKey;
  return typeof key === 'string' && key.startsWith(CLIENT_SCOPE_REFUSAL_KEY);
}
