import type {
  InvitationUseTimeRefusal,
  PortalInvitationState,
  PortalInvitationStateTarget,
} from '../types';

/**
 * One rule for a contact's invitation standing, shared by the state the MSP
 * reads on the client's contact list and by the set a batch is aimed at.
 *
 * The state of a contact is the state of its LATEST invitation, never a mix of
 * every row it ever had: lapsed rows are now retained for 90 days, so a contact
 * can easily hold an old expired invitation under a newer one that was revoked
 * or used. Aggregating over "any unused row" would report such a contact as
 * expired and sweep them into "resend expired" — re-inviting someone the MSP
 * deliberately revoked.
 *
 * `used_at` carries both "the invitation was accepted" and "it was revoked"
 * (PortalInvitationService.revokeInvitation stamps it), so a latest row with
 * `used_at` set means there is nothing outstanding unless a main-email change
 * revoked the link and staff can send a replacement.
 *
 * The expiry is compared in database time, like it is written.
 */
const LATEST_INVITATION_ORDER = 'order by pi.created_at desc, pi.invitation_id desc';

/** The latest invitation's value for one column, or NULL when there is none. */
function latestInvitation(column: string): string {
  return `(array_agg(${column} ${LATEST_INVITATION_ORDER}))[1]`;
}

/** Match the whitespace trimmed by normalizePortalInvitationAddress. */
function normalizedInvitationAddressSql(expression: string): string {
  const whitespace = String.raw`U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'`;
  return `nullif(btrim(lower(${expression}), ${whitespace}), '')`;
}

/** When the latest invitation lapses — only meaningful while it is pending. */
export const LATEST_INVITATION_EXPIRES_AT_SQL = latestInvitation('pi.expires_at');

/** The address the latest invitation was mailed to. */
const LATEST_INVITATION_ADDRESS_SQL = normalizedInvitationAddressSql(latestInvitation('pi.email'));

const CONTACT_MAIN_EMAIL_SQL = `min(${normalizedInvitationAddressSql('c.email')})`;

const MAIN_EMAIL_CHANGED = 'email_changed';

/** A main-email revocation is shown as expired so staff can send a fresh link. */
export function invitationRevokedForMainEmailChange(metadata?: Record<string, unknown> | null): boolean {
  return metadata?.revoked === true && metadata.revoked_reason === MAIN_EMAIL_CHANGED;
}

/** The latest invitation's state for both the contact list and expired resend. */
export const LATEST_INVITATION_STATE_SQL = `case
    when count(pi.invitation_id) = 0 then 'none'
    when ${latestInvitation('pi.used_at')} is not null then
      case when ${latestInvitation('pi.metadata')} @> '{"revoked":true,"revoked_reason":"${MAIN_EMAIL_CHANGED}"}'::jsonb
        then 'expired' else 'none' end
    when ${LATEST_INVITATION_EXPIRES_AT_SQL} <= now() then 'expired'
    when ${LATEST_INVITATION_ADDRESS_SQL} is null then 'expired'
    when ${LATEST_INVITATION_ADDRESS_SQL} is distinct from ${CONTACT_MAIN_EMAIL_SQL} then 'expired'
    else 'pending'
  end`;

/**
 * The HAVING predicate that selects the asked-for invitation states, built from
 * the same expression the column is read from — so a batch can never act on a
 * wider set than the one the MSP sees.
 */
export function invitationStateHaving(
  states: readonly PortalInvitationStateTarget[]
): { sql: string; bindings: string[] } {
  const wanted = Array.from(new Set(states));
  return {
    sql: `(${LATEST_INVITATION_STATE_SQL}) in (${wanted.map(() => '?').join(', ')})`,
    bindings: wanted,
  };
}

/**
 * One address, normalized the way every comparison here normalizes it: case and
 * surrounding space are the same mailbox, and a blank address is `null` — no
 * address at all, which can never match.
 */
export function normalizePortalInvitationAddress(
  value: string | null | undefined
): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized ? normalized : null;
}

/** Invitations authorize setup only for the contact's current main email. */
export function invitationMatchesMainEmail(
  invitationEmail: string | null | undefined,
  mainEmail: string | null | undefined
): boolean {
  const mailedTo = normalizePortalInvitationAddress(invitationEmail);
  return mailedTo !== null && mailedTo === normalizePortalInvitationAddress(mainEmail);
}

/** Current contact eligibility shared by verification and staff views. */
export function invitationRefusedAtUseTime(row: {
  contactInactive?: boolean | null;
  contactEmail?: string | null;
  invitationEmail?: string | null;
}): InvitationUseTimeRefusal | null {
  if (row.contactInactive) {
    return 'contact_inactive';
  }
  if (!invitationMatchesMainEmail(row.invitationEmail, row.contactEmail)) {
    return MAIN_EMAIL_CHANGED;
  }
  return null;
}

/**
 * A row of the state query turned into the state the UI shows. A live portal
 * user outranks any invitation; a portal user that was deactivated says so
 * rather than passing for an active one.
 */
export function classifyPortalInvitationState(row: {
  has_portal_user?: boolean | null;
  has_active_portal_user?: boolean | null;
  invitation_state?: string | null;
}): PortalInvitationState {
  if (row.has_active_portal_user) {
    return 'active_user';
  }
  if (row.has_portal_user) {
    return 'inactive_user';
  }
  return row.invitation_state === 'pending' || row.invitation_state === 'expired'
    ? row.invitation_state
    : 'none';
}
