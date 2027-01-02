import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import {
  CLIENT_BILLING_COLUMNS,
  omitClientBillingColumns,
  type ClientBillingColumn,
} from '@alga-psa/authorization/clientBillingColumns';
import { hasPermission } from './rbac';

export {
  CLIENT_BILLING_COLUMNS,
  NEW_CLIENT_BILLING_DEFAULTS,
  billingValuesSuppliedOnCreate,
  gateClientBillingOnCreate,
  omitClientBillingColumns,
  partitionClientBillingWrite,
  type ClientBillingColumn,
} from '@alga-psa/authorization/clientBillingColumns';

/**
 * The permission that lets a subject see a client's billing columns, in its own scope. Exported so a
 * hot path that already loads the subject's roles can evaluate it in the same
 * `checkMultiplePermissions` call and then apply `omitClientBillingColumns` itself.
 */
export const CLIENT_BILLING_PERMISSION = { resource: 'billing', action: 'read' } as const;

/**
 * The permission that lets a subject write a client's billing columns. Kept separate from
 * `billing:read` so a caller may be allowed to change billing settings without being allowed to see
 * them (and vice versa).
 */
export const CLIENT_BILLING_WRITE_PERMISSION = { resource: 'billing', action: 'update' } as const;

/**
 * The billing columns present in a write payload: every `CLIENT_BILLING_COLUMNS` key whose value is
 * not `undefined`. An explicit `null` counts as present because clearing a stored value is a write.
 *
 * Pure: it reads `data` and returns a new list. Callers intersecting this with a table's persisted
 * columns must do that themselves; `credit_balance` is derived, so it is never writable.
 */
export function billingColumnsPresent(data: Record<string, unknown>): ClientBillingColumn[] {
  return CLIENT_BILLING_COLUMNS.filter((column) => data[column] !== undefined);
}

/** The subject may see a client's billing columns when it holds `billing:read` in its own scope. */
export async function canReadClientBilling(
  user: IUser,
  knexConnection?: Knex | Knex.Transaction,
): Promise<boolean> {
  return hasPermission(user, CLIENT_BILLING_PERMISSION.resource, CLIENT_BILLING_PERMISSION.action, knexConnection);
}

/**
 * Client rows leave the server through this projection: a subject without billing permission gets
 * them without the billing columns; a permitted subject gets the same objects back untouched.
 *
 * Returns the input type. The type does not model the missing keys, because `IClient` declares
 * some of them required and every reader already treats them as absent-able on a client row.
 */
export async function projectClientForSubject<T extends object>(
  user: IUser,
  client: T,
  knexConnection?: Knex | Knex.Transaction,
): Promise<T>;
export async function projectClientForSubject<T extends object>(
  user: IUser,
  client: T | null,
  knexConnection?: Knex | Knex.Transaction,
): Promise<T | null>;
export async function projectClientForSubject<T extends object>(
  user: IUser,
  client: T | null,
  knexConnection?: Knex | Knex.Transaction,
): Promise<T | null> {
  if (!client) return client;
  if (await canReadClientBilling(user, knexConnection)) return client;
  return omitClientBillingColumns(client);
}

/** `projectClientForSubject` for a list: one permission lookup for the whole list. */
export async function projectClientsForSubject<T extends object>(
  user: IUser,
  clients: readonly T[],
  knexConnection?: Knex | Knex.Transaction,
): Promise<T[]> {
  if (clients.length === 0) return clients as T[];
  if (await canReadClientBilling(user, knexConnection)) return clients as T[];
  return clients.map(omitClientBillingColumns);
}

/** The subject may change a client's billing columns when it holds `billing:update` in its own scope. */
export async function canWriteClientBilling(
  user: IUser,
  knexConnection?: Knex | Knex.Transaction,
): Promise<boolean> {
  return hasPermission(user, CLIENT_BILLING_WRITE_PERMISSION.resource, CLIENT_BILLING_WRITE_PERMISSION.action, knexConnection);
}
