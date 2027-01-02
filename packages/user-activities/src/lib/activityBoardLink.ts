/**
 * Deep link to an item on the user-activities board:
 * `/msp/user-activities?activity=<type>:<id>`. The value is the same `${type}:${id}` key the
 * grouped view uses for its rows.
 *
 * Also handles accounting sync exception drilldown links:
 * `/msp/user-activities?scope=accounting-exceptions&provider=<quickbooks_online|xero>&realm=<targetRealm>`.
 */
import {
  ACCOUNTING_EXCEPTIONS_URL_SCOPE,
  buildAccountingExceptionsActivitiesHref,
  isAccountingExceptionProvider,
  type AccountingExceptionProvider,
} from '@alga-psa/shared/workflow/persistence/accountingExceptionLinks';

export const ACTIVITY_BOARD_PATH = '/msp/user-activities';
export const ACTIVITY_BOARD_PARAM = 'activity';
export const ACCOUNTING_EXCEPTION_SCOPE_PARAM = 'scope';
export const ACCOUNTING_EXCEPTION_PROVIDER_PARAM = 'provider';
export const ACCOUNTING_EXCEPTION_REALM_PARAM = 'realm';
export const ACCOUNTING_EXCEPTION_LINK_PARAMS = [
  ACCOUNTING_EXCEPTION_SCOPE_PARAM,
  ACCOUNTING_EXCEPTION_PROVIDER_PARAM,
  ACCOUNTING_EXCEPTION_REALM_PARAM,
] as const;

export interface ParsedActivityKey {
  type: string;
  id: string;
}

export interface AccountingExceptionAddressTarget {
  provider: AccountingExceptionProvider;
  realm: string;
}

/** `${type}:${id}` — the key used for rows in the grouped view. */
export function buildActivityKey(type: string, id: string): string {
  return `${type}:${id}`;
}

export function buildActivityBoardHref(type: string, id: string): string {
  const params = new URLSearchParams({ [ACTIVITY_BOARD_PARAM]: buildActivityKey(type, id) });
  return `${ACTIVITY_BOARD_PATH}?${params.toString()}`;
}

/**
 * Split an activity key at the first ':' (types never contain one; ids may). Returns null
 * for anything that isn't a non-empty `type:id`.
 */
export function parseActivityKey(key: string | null | undefined): ParsedActivityKey | null {
  if (!key) return null;
  const idx = key.indexOf(':');
  if (idx <= 0 || idx === key.length - 1) return null;
  return { type: key.slice(0, idx), id: key.slice(idx + 1) };
}

export function buildAccountingExceptionsUrl(params: {
  adapterType?: string | null;
  targetRealm?: string | null;
}): string {
  return buildAccountingExceptionsActivitiesHref(params);
}

export function parseAccountingExceptionAddress(
  searchParams: URLSearchParams | null | undefined,
): AccountingExceptionAddressTarget | null {
  if (!searchParams) return null;
  if (searchParams.get(ACCOUNTING_EXCEPTION_SCOPE_PARAM) !== ACCOUNTING_EXCEPTIONS_URL_SCOPE) {
    return null;
  }
  const provider = searchParams.get(ACCOUNTING_EXCEPTION_PROVIDER_PARAM);
  const realm = searchParams.get(ACCOUNTING_EXCEPTION_REALM_PARAM)?.trim() ?? '';
  if (!isAccountingExceptionProvider(provider) || !realm) {
    return null;
  }
  return { provider, realm };
}
