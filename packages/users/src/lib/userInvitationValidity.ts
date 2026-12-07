/**
 * How long an internal (MSP) team invitation stays usable, as whole days.
 *
 * The value lives in `tenant_settings.settings.userInvitations.invitationValidityDays`
 * (a JSON blob, so there is nothing to migrate) and every reader goes through
 * this resolver: an unset, malformed or out-of-range value answers with a
 * usable number rather than letting a tenant mail links that die in an hour or
 * never expire. The portal twin lives in
 * `@alga-psa/portal-shared/lib/portalInvitationValidity`; the two settings are
 * separate so an MSP can hold its own staff to a shorter window than its
 * clients, and they share the default and the range.
 */

/**
 * A rollout runs over a working week, so a week is the floor an MSP can rely on.
 *
 * The cost of the move from the previous fixed 24 hours, named here because it
 * is the one thing a longer window buys: an unaccepted invitation reserves a
 * licensed internal-user seat until it is accepted or expires
 * (`countPendingInvitationSeats`), so the default holds a seat for seven days
 * rather than one, and a tenant near its seat limit may see a send refused that
 * a day's window would have let through. A tenant that would rather keep its
 * seats free sets the validity back to 1 in Settings -> Users; the admin-facing
 * copy for the setting says so.
 */
export const DEFAULT_USER_INVITATION_VALIDITY_DAYS = 7;
export const MIN_USER_INVITATION_VALIDITY_DAYS = 1;
export const MAX_USER_INVITATION_VALIDITY_DAYS = 30;

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  return value as Record<string, unknown>;
}

/**
 * Whole days inside the allowed range, or the default when the input is not a
 * number at all. A number outside the range is clamped rather than rejected:
 * the stored setting is a hint, and the nearest allowed validity is what the
 * admin meant.
 */
export function clampUserInvitationValidityDays(value: unknown): number {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;

  if (!Number.isFinite(numeric)) {
    return DEFAULT_USER_INVITATION_VALIDITY_DAYS;
  }

  return Math.min(
    MAX_USER_INVITATION_VALIDITY_DAYS,
    Math.max(MIN_USER_INVITATION_VALIDITY_DAYS, Math.round(numeric))
  );
}

/**
 * Resolve the tenant's team-invitation validity from its `tenant_settings.settings`
 * blob, which Postgres may hand back as an object or as a JSON string.
 */
export function resolveUserInvitationValidityDays(settings: unknown): number {
  const parsed = typeof settings === 'string'
    ? (() => {
      try {
        return asRecord(JSON.parse(settings));
      } catch {
        return {};
      }
    })()
    : asRecord(settings);

  const userInvitations = asRecord(parsed.userInvitations);
  const configured = userInvitations.invitationValidityDays;

  if (configured === undefined || configured === null) {
    return DEFAULT_USER_INVITATION_VALIDITY_DAYS;
  }

  return clampUserInvitationValidityDays(configured);
}
