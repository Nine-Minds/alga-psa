import { describe, expect, it } from 'vitest';
import {
  DEFAULT_USER_INVITATION_VALIDITY_DAYS,
  MAX_USER_INVITATION_VALIDITY_DAYS,
  MIN_USER_INVITATION_VALIDITY_DAYS,
  clampUserInvitationValidityDays,
  resolveUserInvitationValidityDays,
} from './userInvitationValidity';

describe('team invitation validity', () => {
  it('gives every tenant a week when nothing has been configured', () => {
    expect(resolveUserInvitationValidityDays(undefined)).toBe(DEFAULT_USER_INVITATION_VALIDITY_DAYS);
    expect(resolveUserInvitationValidityDays({})).toBe(7);
    expect(resolveUserInvitationValidityDays({ userInvitations: {} })).toBe(7);
    expect(resolveUserInvitationValidityDays({ userInvitations: { invitationValidityDays: null } })).toBe(7);
  });

  it('reads the tenant\'s own validity, from an object or a JSON string', () => {
    expect(resolveUserInvitationValidityDays({ userInvitations: { invitationValidityDays: 14 } })).toBe(14);
    expect(resolveUserInvitationValidityDays(
      JSON.stringify({ userInvitations: { invitationValidityDays: 3 } }),
    )).toBe(3);
  });

  it('keeps the team setting independent of the client portal one', () => {
    // Two settings, one default: an MSP can hold its own staff to a shorter
    // window than its clients without either reader borrowing the other's value.
    expect(resolveUserInvitationValidityDays({ clientPortal: { invitationValidityDays: 30 } })).toBe(7);
    expect(resolveUserInvitationValidityDays({
      clientPortal: { invitationValidityDays: 30 },
      userInvitations: { invitationValidityDays: 2 },
    })).toBe(2);
  });

  it('clamps a value outside the allowed range to the nearest allowed validity', () => {
    expect(resolveUserInvitationValidityDays({ userInvitations: { invitationValidityDays: 0 } }))
      .toBe(MIN_USER_INVITATION_VALIDITY_DAYS);
    expect(resolveUserInvitationValidityDays({ userInvitations: { invitationValidityDays: -5 } }))
      .toBe(MIN_USER_INVITATION_VALIDITY_DAYS);
    expect(resolveUserInvitationValidityDays({ userInvitations: { invitationValidityDays: 365 } }))
      .toBe(MAX_USER_INVITATION_VALIDITY_DAYS);
  });

  it('answers with whole days, and with the default for anything that is not a number', () => {
    expect(clampUserInvitationValidityDays(7.4)).toBe(7);
    expect(clampUserInvitationValidityDays('14')).toBe(14);
    expect(resolveUserInvitationValidityDays({ userInvitations: { invitationValidityDays: 'forever' } })).toBe(7);
    expect(resolveUserInvitationValidityDays({ userInvitations: { invitationValidityDays: {} } })).toBe(7);
    expect(resolveUserInvitationValidityDays({ userInvitations: { invitationValidityDays: Number.NaN } })).toBe(7);
    expect(resolveUserInvitationValidityDays('{not-json')).toBe(7);
    expect(resolveUserInvitationValidityDays([{ invitationValidityDays: 2 }])).toBe(7);
  });
});
