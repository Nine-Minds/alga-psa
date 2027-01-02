import type { Knex } from 'knex';
import type { ProjectTaskTagPrincipal } from '@alga-psa/authorization/projectTaskTagAccess';
import type { IUserWithRoles } from '@alga-psa/types';
import { hasPermissionAsync } from './authHelpers';

/** The session or job user as the project task tag decision asks about them. */
export function projectTaskTagPrincipal(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
): ProjectTaskTagPrincipal {
  return { tenant, user, hasPermission: (resource, action) => hasPermissionAsync({ ...user, tenant }, resource, action, conn) };
}
