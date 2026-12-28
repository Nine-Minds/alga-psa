/**
 * @alga-psa/db - Origin of a write
 *
 * Which door a change came through, carried beside the tenant for the length of a request, run or
 * job. Each entry point sets it once; the event bus reads it when it publishes, so call sites in
 * between never pass it on. Who made the change is the event's actor, which is a separate question.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

// Repeated as a zod enum in @alga-psa/event-schemas (writeOriginSchema), which cannot be imported here.
export const WRITE_ORIGIN_KINDS = [
  'ui',
  'api_key',
  'service_principal',
  'workflow',
  'inbound_webhook',
  'inbound_email',
  'integration',
  'system',
] as const;

export type WriteOriginKind = (typeof WRITE_ORIGIN_KINDS)[number];

export type WriteOrigin = {
  kind: WriteOriginKind;
  /** The API key, principal, workflow, webhook, mailbox or integration connection, where one applies. */
  id?: string;
};

// One store per process however many copies of this module are loaded, like the tenant context.
const writeOriginContext: AsyncLocalStorage<WriteOrigin | undefined> = (() => {
  const globalAny = globalThis as unknown as {
    __ALGA_PSA_WRITE_ORIGIN_CONTEXT__?: AsyncLocalStorage<WriteOrigin | undefined>;
  };
  return (globalAny.__ALGA_PSA_WRITE_ORIGIN_CONTEXT__ ??= new AsyncLocalStorage<WriteOrigin | undefined>());
})();

export function getWriteOrigin(): WriteOrigin | undefined {
  return writeOriginContext.getStore();
}

/** Runs `fn` with this origin, whatever origin the caller had. */
export function runWithWriteOrigin<T>(origin: WriteOrigin, fn: () => T): T {
  return writeOriginContext.run(origin, fn);
}

/** Runs `fn` with this origin unless an outer entry point already set one. */
export function runWithDefaultWriteOrigin<T>(origin: WriteOrigin, fn: () => T): T {
  return getWriteOrigin() ? fn() : runWithWriteOrigin(origin, fn);
}

/** Adds the current origin to an event payload. One the payload already carries wins: it was recorded with the write. */
export function withCurrentWriteOrigin<P extends object>(payload: P): P {
  const origin = getWriteOrigin();
  if (!origin || (payload as { origin?: unknown }).origin) return payload;
  return { ...payload, origin };
}
