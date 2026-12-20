import type { Knex } from 'knex';
import { isMspPrincipalUserType, type IUser } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/user-composition/lib/permissions';

export async function getInvitationPermissionDenial(
  actor: IUser,
  db: Knex | Knex.Transaction,
): Promise<string | undefined> {
  if (!isMspPrincipalUserType(actor.user_type) || !await hasPermission(actor, 'user', 'invite', db)) return 'Permission denied: Cannot invite users';
  if (!await hasPermission(actor, 'user', 'create', db)) return 'Permission denied: Cannot create user accounts';
  if (!await hasPermission(actor, 'user', 'update', db)) return 'Permission denied: Cannot assign user roles';
}
