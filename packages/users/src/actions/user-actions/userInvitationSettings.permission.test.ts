/**
 * The team-invitation validity lives in the tenant's settings blob, so both of its actions are held
 * to settings permissions: `settings:read` to be told the tenant's configuration and
 * `settings:update` to change it. A refused write leaves the blob untouched, and an allowed one
 * keeps every other top-level setting and clamps the value on the way in and out.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

const perms = vi.hoisted(() => ({ read: true, update: true }));
const rows = vi.hoisted(() => ({ settings: undefined as unknown, writes: [] as Array<Record<string, unknown>> }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {}, tenant: 'tenant-1' }),
  tenantDb: () => ({
    table: (_name: string) => {
      const query: any = {
        select: () => query,
        first: async () => (rows.settings === undefined ? undefined : { settings: rows.settings }),
        insert: (values: Record<string, unknown>) => {
          rows.writes.push(values);
          return { onConflict: () => ({ merge: async (merged: Record<string, unknown>) => { rows.writes.push(merged); return 1; } }) };
        },
      };
      return query;
    },
  }),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'actor-1', tenant: 'tenant-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/user-composition/lib/permissions', () => ({
  hasPermission: async (_user: any, resource: string, action: string) =>
    resource === 'settings' && (action === 'read' ? perms.read : action === 'update' ? perms.update : false),
}));

import { getUserInvitationSettings, updateUserInvitationSettings } from './userInvitationSettingsActions';

const storedSettings = () => JSON.parse(String(rows.writes.at(-1)?.settings));

beforeEach(() => {
  perms.read = true;
  perms.update = true;
  rows.settings = undefined;
  rows.writes.length = 0;
});

describe('team invitation validity settings', () => {
  it('refuses the read without settings:read', async () => {
    perms.read = false;
    rows.settings = { userInvitations: { invitationValidityDays: 14 } };
    const result = await getUserInvitationSettings();
    expect(isActionPermissionError(result)).toBe(true);
    expect((result as any).messageKey).toBe('msp/settings:errors.users.settingsReadPermission');
  });

  it('answers the read with the stored validity, clamped to the allowed range', async () => {
    rows.settings = { userInvitations: { invitationValidityDays: 45 } };
    expect(await getUserInvitationSettings()).toEqual({ invitationValidityDays: 30 });
  });

  it('answers the read with the default when nothing is stored', async () => {
    expect(await getUserInvitationSettings()).toEqual({ invitationValidityDays: 7 });
  });

  it('refuses the write without settings:update and leaves the blob untouched', async () => {
    perms.update = false;
    const result = await updateUserInvitationSettings({ invitationValidityDays: 3 });
    expect(isActionPermissionError(result)).toBe(true);
    expect((result as any).messageKey).toBe('msp/settings:errors.users.settingsUpdatePermission');
    expect(rows.writes).toEqual([]);
  });

  it('clamps the written validity and keeps the other settings', async () => {
    rows.settings = { clientPortal: { appointmentsEnabled: true }, userInvitations: { somethingElse: 'kept' } };
    const result = await updateUserInvitationSettings({ invitationValidityDays: 60 });
    expect(result).toEqual({ invitationValidityDays: 30 });
    expect(storedSettings()).toEqual({
      clientPortal: { appointmentsEnabled: true },
      userInvitations: { somethingElse: 'kept', invitationValidityDays: 30 },
    });
  });
});
