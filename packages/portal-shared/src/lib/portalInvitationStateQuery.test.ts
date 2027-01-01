import { describe, expect, it } from 'vitest';
import {
  classifyPortalInvitationState,
  invitationMatchesMainEmail,
  invitationRefusedAtUseTime,
  invitationStateHaving,
  LATEST_INVITATION_EXPIRES_AT_SQL,
  LATEST_INVITATION_STATE_SQL,
} from './portalInvitationStateQuery';

/**
 * The invitation state of a contact is the state of its LATEST invitation, and
 * the set a batch acts on is selected by the very same expression the column is
 * read from.
 */
describe('classifyPortalInvitationState', () => {
  it('lets a live portal user outrank any invitation', () => {
    expect(classifyPortalInvitationState({
      has_portal_user: true,
      has_active_portal_user: true,
      invitation_state: 'pending',
    })).toBe('active_user');
  });

  it('does not pass a deactivated portal user off as an active one', () => {
    expect(classifyPortalInvitationState({
      has_portal_user: true,
      has_active_portal_user: false,
      invitation_state: 'none',
    })).toBe('inactive_user');
  });

  it('reports the latest invitation\'s own state', () => {
    expect(classifyPortalInvitationState({ invitation_state: 'pending' })).toBe('pending');
    expect(classifyPortalInvitationState({ invitation_state: 'expired' })).toBe('expired');
    expect(classifyPortalInvitationState({ invitation_state: 'none' })).toBe('none');
  });

  it('treats a used or revoked latest invitation as nothing outstanding', () => {
    // The SQL answers 'none' for a latest row with used_at set, which covers
    // both an accepted and a revoked invitation: older lapsed rows underneath
    // it must not resurrect the contact as "expired".
    expect(classifyPortalInvitationState({ invitation_state: null })).toBe('none');
    expect(classifyPortalInvitationState({})).toBe('none');
  });
});

describe('invitationStateHaving', () => {
  it('selects with the same expression the column is read from', () => {
    const having = invitationStateHaving(['expired']);

    expect(having.bindings).toEqual(['expired']);
    expect(having.sql).toBe(`(${LATEST_INVITATION_STATE_SQL}) in (?)`);
  });

  it('binds each asked-for state once', () => {
    const having = invitationStateHaving(['expired', 'pending', 'expired']);

    expect(having.bindings).toEqual(['expired', 'pending']);
    expect(having.sql.endsWith('in (?, ?)')).toBe(true);
  });

  it('classifies the latest row only, in database time', () => {
    // Ordering by created_at desc is what makes it the latest row; `now()` is
    // what keeps the comparison in the database's clock, like the write.
    expect(LATEST_INVITATION_STATE_SQL).toContain('order by pi.created_at desc');
    expect(LATEST_INVITATION_STATE_SQL).toContain(`${LATEST_INVITATION_EXPIRES_AT_SQL} <= now()`);
    expect(LATEST_INVITATION_STATE_SQL).toContain('pi.used_at');
    expect(LATEST_INVITATION_STATE_SQL).not.toContain('bool_or');
  });

  it('compares the delivery address with the current main email', () => {
    expect(LATEST_INVITATION_STATE_SQL).toMatch(/is distinct from min\(nullif\(btrim\(lower\(c\.email\)/);
    expect(LATEST_INVITATION_STATE_SQL).not.toContain('cea.');
    expect(LATEST_INVITATION_STATE_SQL).toContain('"revoked_reason":"email_changed"');
  });
});

describe('invitationRefusedAtUseTime', () => {
  it('passes a live invitation whose address is still the contact\'s own', () => {
    expect(invitationRefusedAtUseTime({
      contactInactive: false,
      contactEmail: 'ada@acme.test',
      invitationEmail: 'ada@acme.test',
    })).toBeNull();
  });

  it('ignores case and surrounding space, like the verify query does', () => {
    expect(invitationRefusedAtUseTime({
      contactEmail: ' Ada@Acme.test ',
      invitationEmail: 'ada@acme.TEST',
    })).toBeNull();
  });

  it('refuses a link mailed to an address that differs from the main email', () => {
    expect(invitationRefusedAtUseTime({
      contactEmail: 'ada@acme.test',
      invitationEmail: 'ada@old.test',
    })).toBe('email_changed');
  });

  it('refuses a deactivated contact before anything else', () => {
    // The contact cannot sign in at all, so the address is beside the point.
    expect(invitationRefusedAtUseTime({
      contactInactive: true,
      contactEmail: 'ada@acme.test',
      invitationEmail: 'ada@acme.test',
    })).toBe('contact_inactive');
  });

  it('refuses an invitation with no address on either side', () => {
    // A blank address is no address: the SQL normalizes both sides to NULL and
    // refuses them, and so does this.
    expect(invitationRefusedAtUseTime({ contactEmail: null, invitationEmail: 'ada@acme.test' }))
      .toBe('email_changed');
    expect(invitationRefusedAtUseTime({ contactEmail: 'ada@acme.test', invitationEmail: null }))
      .toBe('email_changed');
    expect(invitationRefusedAtUseTime({ contactEmail: undefined, invitationEmail: 'ada@acme.test' }))
      .toBe('email_changed');
    expect(invitationRefusedAtUseTime({})).toBe('email_changed');
  });
});

describe('invitationMatchesMainEmail', () => {
  it('matches case and surrounding whitespace variants of the main email', () => {
    expect(invitationMatchesMainEmail(' ADA@acme.test ', 'ada@ACME.TEST')).toBe(true);
  });

  it('rejects a different address and empty addresses', () => {
    expect(invitationMatchesMainEmail('old@acme.test', 'ada@acme.test')).toBe(false);
    expect(invitationMatchesMainEmail(null, 'ada@acme.test')).toBe(false);
    expect(invitationMatchesMainEmail('  ', '  ')).toBe(false);
    expect(invitationMatchesMainEmail('ada@acme.test', undefined)).toBe(false);
  });
});
