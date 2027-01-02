import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { tenantDb, User } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';

export interface RosterScope {
  scope: 'all' | 'self' | 'managed';
  userIds: string[] | null;
}

export async function resolveRosterScope(user: IUserWithRoles, knex: Knex): Promise<RosterScope> {
  if (!(await hasPermission(user, 'time_sheet', 'approve', knex))) {
    return { scope: 'self', userIds: [user.user_id] };
  }
  if (await hasPermission(user, 'time_sheet', 'read_all', knex)) {
    return { scope: 'all', userIds: null };
  }
  const db = tenantDb(knex, user.tenant);
  const teamQuery = db.table('teams').where({ 'teams.manager_id': user.user_id });
  db.tenantJoin(teamQuery, 'team_members', 'teams.team_id', 'team_members.team_id');
  const teamRows = await teamQuery.select<{ user_id: string }[]>('team_members.user_id');
  const subordinates = await User.getReportsToSubordinateIds(knex, user.user_id);
  const userIds = [...new Set([user.user_id, ...teamRows.map(row => row.user_id), ...subordinates])];
  return { scope: userIds.length === 1 ? 'self' : 'managed', userIds };
}
