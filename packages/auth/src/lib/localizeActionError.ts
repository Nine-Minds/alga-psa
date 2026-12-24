/**
 * Localization boundary for server-action errors.
 *
 * `actionError('…', 'msp/clients:errors.duplicateName')` stays synchronous and returns
 * English. This runs once on the way out of `withAuth` / `withOptionalAuth` and rewrites
 * the message to the caller's locale, so no render site changes and no call site grows
 * an `await`.
 *
 * Two properties worth keeping:
 *  - **No-op without a key.** Payloads that carry no `messageKey` — every un-migrated
 *    action — are returned untouched, so enabling this changes nothing until the first
 *    key is passed.
 *  - **Idempotent.** `messageKey` stays on the payload after translating, so a wrapped
 *    action calling another wrapped action translates once per key rather than trying to
 *    translate an already-translated string.
 *
 * Outside a request scope (workflow workers, pg-boss jobs) `getServerTranslation` falls
 * back to the default locale rather than throwing, so the payload degrades to English.
 *
 * Three payload shapes are rewritten: `{ actionError }`, `{ permissionError }`, and the
 * older `{ success: false, error }` channel most password/avatar actions still return.
 */

import {
  getActionErrorMessageKey,
  getActionErrorMessageParams,
  isActionMessageError,
  isActionMessageParamTranslation,
  isActionPermissionError,
  isActionResultError,
  type ActionMessageParams,
} from '@alga-psa/ui/lib/errorHandling';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

const DEFAULT_NAMESPACE = 'common';

/** Splits `'msp/clients:errors.x'` into its namespace and key. */
function splitNamespacedKey(messageKey: string): { namespace: string; key: string } {
  const separator = messageKey.lastIndexOf(':');
  if (separator === -1) {
    return { namespace: DEFAULT_NAMESPACE, key: messageKey };
  }
  return { namespace: messageKey.slice(0, separator), key: messageKey.slice(separator + 1) };
}

export type MessageTranslator = (
  messageKey: string,
  fallback: string,
  params?: Record<string, string | number>,
) => Promise<string>;

/**
 * A translator for many messages of one request. Each namespace is loaded, and the caller's locale resolved,
 * once per translator: React's `cache()` does not do that inside a server action. Do not keep one across requests.
 */
export function createMessageTranslator(): MessageTranslator {
  const namespaces = new Map<string, ReturnType<typeof getServerTranslation>>();
  return async (messageKey, fallback, params) => {
    const { namespace, key } = splitNamespacedKey(messageKey);
    try {
      let translation = namespaces.get(namespace);
      if (!translation) {
        translation = getServerTranslation(undefined, namespace);
        namespaces.set(namespace, translation);
      }
      const { t } = await translation;
      const translated = t(key, { defaultValue: fallback, ...(params ?? {}) });
      return typeof translated === 'string' && translated ? translated : fallback;
    } catch {
      // Never let a missing locale file turn a business-rule error into a crash.
      return fallback;
    }
  };
}

/**
 * Resolves `{ messageKey, defaultValue }` label params to translated scalars.
 *
 * The resolved bag goes back onto the payload, because a returned action error
 * crosses to the browser and several screens re-translate it there with
 * `t(messageKey, { ...messageParams })` (ContractLines, BoardsSettings,
 * CategoriesSettings …). i18next interpolates whatever it is handed, so a nested
 * param left on the payload renders as `[object Object]` on those screens. Only
 * this boundary can resolve it — the client has no server translator — so it
 * hands on scalars and nothing downstream has to know the nested shape exists.
 *
 * Idempotent: a scalar resolves to itself, so a second pass reproduces the same
 * bag and the same message.
 */
async function localizeMessageParams(
  params: ActionMessageParams | undefined,
  translate: MessageTranslator,
): Promise<Record<string, string | number> | undefined> {
  if (!params) {
    return undefined;
  }
  const resolved: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(params)) {
    resolved[name] = isActionMessageParamTranslation(value)
      ? await translate(value.messageKey, value.defaultValue)
      : value;
  }
  return resolved;
}

/**
 * Rewrites an action-error payload's message into the caller's locale.
 * Anything that is not a keyed action error is returned as-is.
 */
export async function localizeActionError<T>(result: T): Promise<T> {
  const messageKey = getActionErrorMessageKey(result);
  if (!messageKey) {
    return result;
  }
  const translate = createMessageTranslator();
  const messageParams = await localizeMessageParams(getActionErrorMessageParams(result), translate);
  // Written back only when there were params, so a keyed payload without them
  // does not grow an empty bag.
  const resolvedParams = messageParams ? { messageParams } : {};

  if (isActionMessageError(result)) {
    return { ...result, ...resolvedParams, actionError: await translate(messageKey, result.actionError, messageParams) } as T;
  }

  if (isActionPermissionError(result)) {
    return { ...result, ...resolvedParams, permissionError: await translate(messageKey, result.permissionError, messageParams) } as T;
  }

  // The `{ success: false, error }` channel. Same contract as above: keyless payloads
  // never reach here, and the key survives so a re-wrap translates once.
  if (isActionResultError(result)) {
    return { ...result, ...resolvedParams, error: await translate(messageKey, result.error, messageParams) } as T;
  }

  return result;
}
