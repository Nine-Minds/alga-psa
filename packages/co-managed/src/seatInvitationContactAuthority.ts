import type { Knex } from 'knex';

/**
 * Context passed to read-only contact-authority admission guards inside
 * `inviteCoManagedSeatTechnician`, immediately after step (5) acquires
 * `contacts FOR SHARE` and validates basic contact eligibility.
 */
export interface CoManagedSeatInvitationContactAuthorityContext {
  readonly sponsorTenant: string;
  readonly arrangementId: string;
  readonly clientId: string;
  readonly contactId: string;
  readonly email: string;
}

/**
 * Read-only contact-authority admission guard for co-managed seat invitations.
 *
 * Lock-order invariant: MUST execute only plain read-only `SELECT`s (`ACCESS SHARE`
 * only — NEVER `FOR UPDATE` or `FOR SHARE`) so it can never invert another subsystem's
 * lock order after `inviteCoManagedSeatTechnician` holds `contacts FOR SHARE`.
 *
 * Return `false` to refuse admission (`CONTACT_AUTHORITY_ENDED`).
 */
export type CoManagedSeatContactAuthorityGuard = (
  trx: Knex.Transaction,
  context: CoManagedSeatInvitationContactAuthorityContext,
) => Promise<boolean | void>;

const GUARD_REGISTRY_SYMBOL = Symbol.for(
  'alga.coManaged.seatInvitationContactAuthorityGuards',
);

function getContactAuthorityGuardMap(): Map<string, CoManagedSeatContactAuthorityGuard> {
  const holder = globalThis as Record<
    symbol,
    Map<string, CoManagedSeatContactAuthorityGuard> | undefined
  >;
  let map = holder[GUARD_REGISTRY_SYMBOL];
  if (!map) {
    map = new Map<string, CoManagedSeatContactAuthorityGuard>();
    holder[GUARD_REGISTRY_SYMBOL] = map;
  }
  return map;
}

/**
 * Idempotently registers a named contact-authority guard. Returns an unregister
 * callback; with no guards registered (CE default), seat invitations proceed
 * using base contact checks alone.
 */
export function registerCoManagedSeatContactAuthorityGuard(
  name: string,
  guard: CoManagedSeatContactAuthorityGuard,
): () => void {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) {
    throw new Error('Co-managed contact authority guard name must be non-empty.');
  }
  const map = getContactAuthorityGuardMap();
  map.set(trimmed, guard);
  return () => {
    if (map.get(trimmed) === guard) {
      map.delete(trimmed);
    }
  };
}

export function unregisterCoManagedSeatContactAuthorityGuard(name: string): boolean {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) {
    return false;
  }
  return getContactAuthorityGuardMap().delete(trimmed);
}

export function getCoManagedSeatContactAuthorityGuard(
  name: string,
): CoManagedSeatContactAuthorityGuard | undefined {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) {
    return undefined;
  }
  return getContactAuthorityGuardMap().get(trimmed);
}

export function listCoManagedSeatContactAuthorityGuards(): string[] {
  return Array.from(getContactAuthorityGuardMap().keys()).sort((a, b) => a.localeCompare(b));
}

export async function evaluateCoManagedSeatContactAuthorityGuards(
  trx: Knex.Transaction,
  context: CoManagedSeatInvitationContactAuthorityContext,
): Promise<boolean> {
  const map = getContactAuthorityGuardMap();
  if (map.size === 0) {
    return true;
  }
  for (const name of listCoManagedSeatContactAuthorityGuards()) {
    const guard = map.get(name);
    if (!guard) {
      continue;
    }
    const admitted = await guard(trx, context);
    if (admitted === false) {
      return false;
    }
  }
  return true;
}
