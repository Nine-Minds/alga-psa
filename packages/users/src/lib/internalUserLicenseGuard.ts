import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import {
  admitCoManagedSeatTechnician, assertCoManagedSeatAdmission, countLicensedInternalUsers, countLicensedPendingInvitations,
} from '@alga-psa/licensing';

/**
 * Why an internal-user seat was refused. `SEAT_ARRANGEMENT_REFUSED` is a seat
 * technician refused by its arrangement (ended, pool lapsed, allocation full):
 * the MSP's own licence played no part, so it is never reported as
 * `LICENSE_LIMIT_REACHED`, which tells an administrator to buy MSP licences.
 */
export type InternalUserLicenseLimitCode = 'SOLO_PLAN_LIMIT' | 'LICENSE_LIMIT_REACHED' | 'SEAT_ARRANGEMENT_REFUSED';

export type InternalUserLicenseLimitResult =
  | {
      ok: true;
      coManaged?: boolean;
      /** Admitted against a seat arrangement's allocation: the MSP's licensed seat limit was not consulted. */
      seatTechnician?: boolean;
      invitation?: { invitation_id: string; role_id: string; email: string; email_normalized: string; initialAdministrator: boolean };
    }
  | { ok: false; code: InternalUserLicenseLimitCode; error: string };

// ee/server typechecks this package's sources with strictNullChecks off, where
// boolean-discriminant narrowing (`if (!result.ok)`) does not apply — a
// type-predicate guard narrows correctly under both strict and non-strict
// modes. See reference_ee_server_strict_false_narrowing.
export function isInternalUserLicenseLimitRejected(
  result: InternalUserLicenseLimitResult
): result is { ok: false; code: InternalUserLicenseLimitCode; error: string } {
  return result.ok === false;
}

/**
 * Pending email invitations, which reserve a seat until they are accepted
 * (`used_at` set — the invitee then counts as an active user, never both) or
 * expire. The one definition of "pending": sendUserInvitation reserves it and
 * the onboarding wizard reports it. `excludeEmail` leaves out the invitee being
 * (re)invited so a resend never blocks itself.
 *
 * A seat technician's invitation is not one of these: it holds a seat of its
 * arrangement, not one of the MSP's (`countLicensedPendingInvitations`).
 */
export async function countPendingInvitationSeats(
  trx: Knex.Transaction | Knex,
  tenant: string,
  options?: { excludeEmail?: string }
): Promise<number> {
  return countLicensedPendingInvitations(trx, tenant, options);
}

/**
 * Per-tenant transaction-scoped seat lock. Keep the established two-int4
 * identity so applications deployed before this repair still contend on it.
 * Advisory locks serialize seat consumers without joining the tenant-row lock
 * graph used by co-managed
 * admission (entitlement, sponsor tenant, operation, relationship, customer
 * tenant, then user). PostgreSQL releases this lock at commit or rollback.
 */
export const INTERNAL_USER_SEAT_LOCK_NAMESPACE = 'internal_user_seats';

export async function lockTenantSeatState(trx: Knex.Transaction, tenant: string): Promise<void> {
  assertTransaction(trx, 'lockTenantSeatState');
  // Historical production protocol (831cc4494e): hash the namespace and
  // tenant text independently into the two int4 advisory-lock keys. The
  // one-key overload is a different lock identity and cannot coordinate with
  // already-deployed seat consumers during a rolling deployment.
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [
    INTERNAL_USER_SEAT_LOCK_NAMESPACE,
    String(tenant),
  ]);
}

/** @deprecated Use lockTenantSeatState; retained for existing seat-admission callers. */
export async function lockInternalUserSeats(trx: Knex.Transaction, tenant: string): Promise<void> {
  await lockTenantSeatState(trx, tenant);
}

function assertTransaction(trx: Knex.Transaction | Knex, caller: string): asserts trx is Knex.Transaction {
  // knex sets `isTransaction = true` on every transaction object (and on
  // nested/savepoint transactions); a plain Knex instance has it undefined.
  if (!(trx as { isTransaction?: boolean }).isTransaction) {
    throw new Error(`${caller} must run inside a transaction: the seat lock is transaction-scoped`);
  }
}

async function evaluateSeatLimits(
  trx: Knex.Transaction,
  tenant: string,
  tenantRow: { licensed_user_count: number | null; plan: string | null | undefined },
  used: number
): Promise<InternalUserLicenseLimitResult> {
  const limit = tenantRow.licensed_user_count as number | null;
  const plan = tenantRow.plan as string | null | undefined;

  if (plan === 'solo' && used >= 1) {
    return {
      ok: false,
      code: 'SOLO_PLAN_LIMIT',
      error: 'Solo plan is limited to 1 user. Upgrade to Pro to add more users.',
    };
  }

  if (limit !== null && limit !== undefined && used >= limit) {
    return {
      ok: false,
      code: 'LICENSE_LIMIT_REACHED',
      error: "You've reached your MSP user license limit.",
    };
  }

  // Appliance license seat limit — Enterprise Edition only. Resolves to a
  // no-op stub on CE (`@enterprise` → packages/ee/src), so no appliance
  // licensing concept ships in or runs on Community Edition.
  const seatLimit = await (async () => {
    try {
      const { checkApplianceLicenseSeatLimit } = await import('@enterprise/lib/license/userSeatGuard');
      return await checkApplianceLicenseSeatLimit(used, tenant);
    } catch {
      return null;
    }
  })();
  if (seatLimit) {
    return {
      ok: false,
      code: 'LICENSE_LIMIT_REACHED',
      error: `You've reached the seat limit (${seatLimit.seats}) of your Alga appliance license. Add seats at nineminds.com/portal, then use "Refresh license now" on the License page.`,
    };
  }

  return { ok: true };
}

/**
 * The one admission primitive for activating an internal (licensed) user seat:
 * direct creation, API creation, invitation acceptance and reactivation all go
 * through it, inside the same transaction as the user insert/update.
 *
 * A co-managed customer tenant is admitted by its sponsor-backed allocation
 * (`assertCoManagedSeatAdmission`) alone: that result is final and the static
 * `licensed_user_count` check is skipped, because the count is a one-time copy
 * of the allocation that goes stale once the sponsor's entitlement changes.
 *
 * A seat technician (an existing user holding a live seat assignment, or the
 * holder of a seat invitation) is admitted against the arrangement's
 * allocation (`admitCoManagedSeatTechnician`) and that result is final too:
 * the MSP's own limits are never consulted for them.
 *
 * Every other subject falls through to the ordinary / solo / appliance limit.
 *
 * Co-managed refusals throw `CoManagedAdmissionError` (rolling the caller's
 * transaction back); limit refusals are returned as `{ ok: false }`. The row
 * locks taken by the co-managed gate are held until `trx` ends, so the caller
 * must write the user row and roles in the same `trx`.
 */
export async function admitInternalUserSeat(
  trx: Knex.Transaction,
  tenant: string,
  options: {
    email?: string;
    kind?: 'user' | 'invitation';
    existingUserId?: string;
    invitationToken?: string;
    reservedSeats?: number;
  } = {}
): Promise<InternalUserLicenseLimitResult> {
  const { reservedSeats, ...coManagedInput } = options;
  // Seat lock first, before the co-managed gate's row locks, so every seat
  // consumer takes locks in the same order. Re-taking it in the check below is a no-op.
  assertTransaction(trx, 'admitInternalUserSeat');
  await lockInternalUserSeats(trx, tenant);
  const admission = await assertCoManagedSeatAdmission(trx, tenant, coManagedInput);
  if (admission.managed) {
    return { ok: true, coManaged: true, ...(admission.invitation ? { invitation: admission.invitation } : {}) };
  }
  // Takes the entitlement, allocation and arrangement row locks only for a seat
  // technician, after the seat lock above: the order seat invitation uses.
  const seat = await admitCoManagedSeatTechnician(trx, tenant, coManagedInput);
  if (seat.seatTechnician) {
    return seat.ok === true
      ? { ok: true, seatTechnician: true }
      : { ok: false, code: 'SEAT_ARRANGEMENT_REFUSED', error: seat.error };
  }
  return checkInternalUserLicenseLimit(trx, tenant, { reservedSeats });
}

/**
 * Enforce the internal-user seat limits (solo-plan, licensed_user_count, and
 * the EE appliance/signed seat claim) for any path that can occupy a seat:
 * direct creation, reactivation, invitation send (reservation) and acceptance.
 *
 * REQUIRES a transaction. The first statement locks the tenant seat state
 * before any admission read, and the lock is held until the caller's
 * transaction ends — so the caller MUST perform the
 * seat-consuming write in that same transaction, and concurrent checks for the
 * same tenant are serialized end to end. Passing a non-transaction throws.
 *
 * `reservedSeats` counts toward the limit on top of existing users — the
 * invite-send path passes its count of other pending invitations so an admin
 * can't send more invites than there are seats left. Acceptance passes
 * nothing: the accepting invitation is itself pending and must not block
 * itself (or race other pending invites — last seat stays first-come,
 * first-served at accept time).
 */
export async function checkInternalUserLicenseLimit(
  trx: Knex.Transaction | Knex,
  tenant: string,
  options?: { reservedSeats?: number; deferCoManaged?: boolean }
): Promise<InternalUserLicenseLimitResult> {
  assertTransaction(trx, 'checkInternalUserLicenseLimit');
  await lockInternalUserSeats(trx, tenant);

  const tenantRow = await tenantDb(trx, tenant).table('tenants')
    .first('licensed_user_count', 'plan', 'product_code');

  if (!tenantRow) {
    throw new Error(`Tenant not found: ${tenant}`);
  }
  if (options?.deferCoManaged && tenantRow.product_code === 'co_managed') return { ok: true, coManaged: true };

  const used = (await countLicensedInternalUsers(trx, tenant)) + (options?.reservedSeats ?? 0);
  return evaluateSeatLimits(trx, tenant, tenantRow, used);
}

export interface InternalUserSeatAvailability {
  /** The refusal a direct creation or reactivation would get now, or null. */
  createRefusal: InternalUserLicenseLimitCode | null;
  /** The refusal a new invitation would get now: pending invitations hold seats too. */
  inviteRefusal: InternalUserLicenseLimitCode | null;
  /** Pending invitations holding one of the MSP's seats (unused, unexpired, not revoked). */
  pendingInvitations: number;
}

/**
 * What the seat checks would answer right now, read through the same
 * `checkInternalUserLicenseLimit` that refuses a creation and an invitation send,
 * so a screen that shows it can never disagree with the refusal. Co-managed
 * tenants are admitted by their allocation, not these limits, and read as open.
 */
export async function readInternalUserSeatAvailability(
  trx: Knex.Transaction,
  tenant: string
): Promise<InternalUserSeatAvailability> {
  const refusal = (result: InternalUserLicenseLimitResult) =>
    isInternalUserLicenseLimitRejected(result) ? result.code : null;
  const createRefusal = refusal(await checkInternalUserLicenseLimit(trx, tenant, { deferCoManaged: true }));
  const pendingInvitations = await countPendingInvitationSeats(trx, tenant);
  const inviteRefusal = refusal(
    await checkInternalUserLicenseLimit(trx, tenant, { reservedSeats: pendingInvitations, deferCoManaged: true })
  );
  return { createRefusal, inviteRefusal, pendingInvitations };
}

export class InternalUserSeatOverflowError extends Error {
  readonly name = 'InternalUserSeatOverflowError';
  readonly statusCode = 403;
  constructor(message: string, readonly code: InternalUserLicenseLimitCode) {
    super(message);
  }
}

/**
 * Post-write tripwire. Call in the same transaction AFTER the user row is
 * written (insert or reactivation). Recounts active internal users; if the
 * write left the tenant over its limits, throws so the transaction rolls back.
 * A backstop for the lock (e.g. a path that forgot it), not the mechanism.
 * Do not call for co-managed seat admissions, which have their own accounting.
 *
 * Pass the admission the write was made under: a seat technician took no
 * licensed seat, so there is nothing of the MSP's to recount.
 */
export async function assertInternalUserSeatsWithinLimit(
  trx: Knex.Transaction | Knex,
  tenant: string,
  admission?: InternalUserLicenseLimitResult | null
): Promise<void> {
  assertTransaction(trx, 'assertInternalUserSeatsWithinLimit');
  if (admission?.ok === true && admission.seatTechnician) return;
  const tenantRow = await tenantDb(trx, tenant).table('tenants')
    .first('licensed_user_count', 'plan', 'product_code');
  if (!tenantRow) {
    throw new Error(`Tenant not found: ${tenant}`);
  }
  // Co-managed seats are admitted by their sponsor-backed allocation; the static
  // licensed_user_count is a stale copy, so it is not a valid tripwire for them.
  if (tenantRow.product_code === 'co_managed') return;
  // The new seat is already in the count; the check asks "was there room for
  // it", i.e. whether the seats held by everyone else already hit a limit.
  const others = Math.max((await countLicensedInternalUsers(trx, tenant)) - 1, 0);
  const verdict = await evaluateSeatLimits(trx, tenant, tenantRow, others);
  if (isInternalUserLicenseLimitRejected(verdict)) {
    throw new InternalUserSeatOverflowError(verdict.error, verdict.code);
  }
}

/**
 * MSP seat admission for converting a co-managed seat technician into an ordinary MSP user
 * (`convertCoManagedSeatTechnicianToMspUser` in `@alga-psa/co-managed`, which is a horizontal
 * package and so receives this rather than importing it).
 *
 * While the technician's assignment is live they are excluded from the licensed count
 * (`countLicensedInternalUsers`), so the count the check reads is the seats held by everyone
 * else: exactly the "others" an arriving user is admitted against. Two traps follow:
 *
 * - `admit` takes no `existingUserId`. With it, admission would find the live assignment, treat the
 *   user as a seat technician and answer from the arrangement's allocation, which is always
 *   "yes" for someone who already holds the seat: the conversion would be admitted at any limit.
 * - `admit` adds nothing to the count (no `reservedSeats`). The arriving user is not in it yet, and
 *   the limit test is `used >= limit`; adding one would refuse a conversion that fits.
 *
 * The caller runs `admit` before it ends the assignment, and `assertWithinLimit` after the user
 * has become a licensed user: the recount then includes them and asks whether the others already
 * filled the limit, the same tripwire every seat-taking write ends with.
 */
export const mspSeatAdmissionForConversion = {
  admit: (trx: Knex.Transaction, tenant: string): Promise<InternalUserLicenseLimitResult> =>
    admitInternalUserSeat(trx, tenant),
  assertWithinLimit: (trx: Knex.Transaction, tenant: string, admitted: InternalUserLicenseLimitResult): Promise<void> =>
    assertInternalUserSeatsWithinLimit(trx, tenant, admitted),
};
