'use server';

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/user-composition/lib/permissions';
import {
  permissionError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  clampUserInvitationValidityDays,
  resolveUserInvitationValidityDays,
} from '../../lib/userInvitationValidity';

export interface UserInvitationSettings {
  /** Whole days a team invitation stays usable. */
  invitationValidityDays: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  return value as Record<string, unknown>;
}

function normalizeTenantSettings(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }

  return asRecord(value);
}

export const getUserInvitationSettings = withAuth(async (
  user,
  { tenant },
): Promise<UserInvitationSettings | ActionPermissionError> => {
  const { knex } = await createTenantKnex();

  // Reading the tenant's settings blob is a settings read, held to the same
  // permission as every other settings screen; the screen hides the control
  // rather than offering one its viewer may not use.
  if (!(await hasPermission(user, 'settings', 'read', knex))) {
    return permissionError('Permission denied: settings:read required', 'msp/settings:errors.users.settingsReadPermission');
  }

  const existing = await tenantDb(knex, tenant)
    .table('tenant_settings')
    .first('settings') as { settings?: unknown } | undefined;

  // One resolver owns the validity, so the send path and this card cannot
  // disagree about how long a tenant's invitations last.
  return { invitationValidityDays: resolveUserInvitationValidityDays(existing?.settings) };
});

export const updateUserInvitationSettings = withAuth(async (
  user,
  { tenant },
  updated: Partial<UserInvitationSettings>,
): Promise<UserInvitationSettings | ActionPermissionError> => {
  const { knex } = await createTenantKnex();

  if (!(await hasPermission(user, 'settings', 'update', knex))) {
    return permissionError('Permission denied: settings:update required', 'msp/settings:errors.users.settingsUpdatePermission');
  }

  const scopedDb = tenantDb(knex, tenant);
  const existing = await scopedDb
    .table('tenant_settings')
    .select('settings')
    .first();
  const settings = normalizeTenantSettings(existing?.settings);
  const currentUserInvitations = normalizeTenantSettings(settings.userInvitations);
  const nextUserInvitations = {
    ...currentUserInvitations,
    // Clamped on the way in as well as on the way out, so a stray value from a
    // future caller never reaches the invitations the tenant sends.
    ...(updated.invitationValidityDays === undefined
      ? {}
      : { invitationValidityDays: clampUserInvitationValidityDays(updated.invitationValidityDays) }),
  };
  const nextSettings = {
    ...settings,
    userInvitations: nextUserInvitations,
  };
  const now = new Date();

  await scopedDb
    .table('tenant_settings')
    .insert({
      tenant,
      settings: JSON.stringify(nextSettings),
      updated_at: now,
    })
    .onConflict('tenant')
    .merge({
      settings: JSON.stringify(nextSettings),
      updated_at: now,
    });

  return { invitationValidityDays: resolveUserInvitationValidityDays(nextSettings) };
});
