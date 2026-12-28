import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { hasPermission } from './rbac';

export class SecuritySettingsPermissionError extends Error {}

/** Require the requested permission for security settings and audit data. */
export async function assertSecuritySettingsPermission(
  user: IUserWithRoles,
  action: 'create' | 'read' | 'update' | 'delete',
  knexConnection?: Knex | Knex.Transaction,
): Promise<void> {
  const allowed = await hasPermission(user, 'security_settings', action, knexConnection);
  if (!allowed) {
    throw new SecuritySettingsPermissionError('Permission denied: You do not have permission to manage roles and permissions.');
  }
}
