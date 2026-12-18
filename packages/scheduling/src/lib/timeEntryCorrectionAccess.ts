import { checkMultiplePermissions } from '@alga-psa/auth';
import { isMspPrincipalUserType, type IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import { isSeatTimePrincipal } from './seatTimeAccess';
import type { TimeEntryCorrectionSurface } from './timeEntryCorrection';

export async function canEditOtherTimeEntries(
  db: Knex,
  tenant: string,
  user: IUser,
  surface: TimeEntryCorrectionSurface['kind'],
): Promise<boolean> {
  if (!isMspPrincipalUserType(user.user_type)) return false;
  const permissions = await checkMultiplePermissions(user, [
    { resource: 'time_entry', action: 'edit_others' },
    { resource: 'time_entry', action: 'update' },
    { resource: 'time_entry', action: 'read' },
    { resource: 'time_sheet', action: 'read' },
    { resource: 'time_sheet', action: 'approve' },
    ...(surface === 'ticket' ? [
      { resource: 'time_sheet', action: 'manage' },
      { resource: 'ticket', action: 'read' },
    ] : []),
  ], db);
  const granted = new Set(permissions.filter((permission) => permission.granted)
    .map(({ resource, action }) => `${resource}:${action}`));
  const hasSurfaceAccess = surface === 'ticket'
    ? granted.has('ticket:read') && (granted.has('time_sheet:approve') || granted.has('time_sheet:manage'))
    : granted.has('time_sheet:approve');
  return hasSurfaceAccess && ['time_entry:edit_others', 'time_entry:update', 'time_entry:read', 'time_sheet:read']
    .every((permission) => granted.has(permission))
    && !await isSeatTimePrincipal(db, tenant, user.user_id);
}
