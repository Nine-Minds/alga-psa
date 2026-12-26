import { StripeWireError, type StripeCustomer, type StripeEvent, type StripeEventObject } from './core';

/** An object plus the account that owns it (`null` is the platform). The account is never serialized. */
export interface Owned<T> {
  account: string | null;
  object: T;
}

/** What the object stores borrow from the core. */
export interface StoreDeps {
  newId(prefix: string): string;
  nowUnix(): number;
  emitEvent(
    type: string,
    object: StripeEventObject,
    options?: { account?: string; previous_attributes?: Record<string, unknown> },
  ): StripeEvent;
  /** Throws unless the account is the platform or a known connected account. */
  assertKnownAccount(account: string | null): void;
  /** The customer, when it exists and belongs to the account. */
  findCustomer(id: string, account: string | null): StripeCustomer | undefined;
}

export function resourceMissing(label: string, id: string): StripeWireError {
  return new StripeWireError(404, `No such ${label}: '${id}'`, 'invalid_request_error', 'resource_missing', 'id');
}

/** A missing object and another account's object answer the same way. */
export function requireOwned<R extends Owned<unknown>>(
  records: Map<string, R>,
  id: string,
  account: string | null,
  label: string,
): R {
  const record = records.get(id);
  if (!record || record.account !== account) {
    throw resourceMissing(label, id);
  }
  return record;
}

/** For controls, which name an object without naming its account. */
export function requireRecord<R>(records: Map<string, R>, id: string, label: string): R {
  const record = records.get(id);
  if (!record) {
    throw resourceMissing(label, id);
  }
  return record;
}

export function invalidRequest(message: string, param?: string, code?: string): StripeWireError {
  return new StripeWireError(400, message, 'invalid_request_error', code, param);
}

/** State-view rows: the public object and who owns it. */
export function ownedRows<T extends object>(records: Map<string, Owned<T>>): Array<T & { owningAccount: string | null }> {
  return [...records.values()].map(({ account, object }) => ({ ...structuredClone(object), owningAccount: account }));
}
