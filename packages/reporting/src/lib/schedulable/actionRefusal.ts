import {
  getActionErrorMessageKey,
  getActionErrorMessageParams,
  isActionMessageError,
  isActionPermissionError,
  isActionResultError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ReportRunRefusal } from './runtime';

/**
 * A refusal returned by one of the report actions, or null when the payload is a
 * report.
 *
 * The report actions answer in the repo's returned-payload shapes —
 * `{ actionError }` and `{ permissionError }` (a `ReportingActionError`), plus
 * the older `{ success: false, error }` channel — never a bare success flag.
 * Reading the wrong shape here is not a cosmetic miss: the refusal payload would
 * be used as report data and the first field access would throw
 * "Cannot read properties of undefined", which is what the owner would then see
 * as their last error instead of the real reason.
 *
 * `withAuth` has already localized the message and resolved its params by the
 * time a payload reaches here, so the key is carried on only so the handler can
 * re-translate it into the tenant's own language.
 */
export function reportActionRefusal(value: unknown): ReportRunRefusal | null {
  const reason = isActionPermissionError(value)
    ? value.permissionError
    : isActionMessageError(value)
      ? value.actionError
      : isActionResultError(value)
        ? value.error
        : null;
  if (reason === null) return null;

  const messageKey = getActionErrorMessageKey(value);
  const params = getActionErrorMessageParams(value);
  const messageParams = params
    ? Object.fromEntries(
        Object.entries(params).filter(
          ([, param]) => typeof param === 'string' || typeof param === 'number',
        ) as Array<[string, string | number]>,
      )
    : undefined;
  return {
    reason,
    ...(messageKey ? { messageKey } : {}),
    ...(messageParams && Object.keys(messageParams).length > 0 ? { messageParams } : {}),
  };
}
