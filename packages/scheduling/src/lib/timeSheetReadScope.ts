import type { Knex } from 'knex';
import type { IUser } from '@alga-psa/types';
import type { ServiceContext } from '@alga-psa/db';
import { runWithTenant } from '@alga-psa/db';
import { subjectFromServiceContext } from '@alga-psa/authorization/rest/serviceContextSubject';
import { assertCanActOnBehalf, resolveManagedSubjectUserIds } from '../actions/timeEntryDelegationAuth';
import type { TimeSheetReadScope } from './timeSource/timeSource';

/**
 * Whose time sheets the caller may read: their own, those they may act on as an approver, or all with `read_all`.
 * The REST service and the background export share it. The RBAC check is the caller's own.
 */
export async function resolveTimeSheetReadScope(
  knex: Knex | Knex.Transaction,
  context: ServiceContext,
  hasPermission: (user: IUser, resource: string, action: string, knex: Knex | Knex.Transaction) => Promise<boolean>,
): Promise<TimeSheetReadScope> {
  if (context.user && context.user.user_id === context.userId &&
      await hasPermission(context.user, 'time_sheet', 'read_all', knex)) {
    return Object.freeze({ tenant: context.tenant, actorUserId: context.userId, subjectUserIds: null });
  }

  const ownerIds = new Set<string>([context.userId]);
  if (context.user && context.user.user_id === context.userId &&
      await hasPermission(context.user, 'time_sheet', 'approve', knex)) {
    const managedIds = await runWithTenant(context.tenant, () => resolveManagedSubjectUserIds(knex, context.tenant, subjectFromServiceContext(context) as any));
    const authorizedManagedIds = await runWithTenant(context.tenant, () => Promise.all(managedIds.map(async (userId) => {
      try {
        await assertCanActOnBehalf(subjectFromServiceContext(context) as any, context.tenant, userId, knex);
        return userId;
      } catch {
        return null;
      }
    })));
    for (const userId of authorizedManagedIds) {
      if (userId) ownerIds.add(userId);
    }
  }

  return Object.freeze({
    tenant: context.tenant,
    actorUserId: context.userId,
    subjectUserIds: Object.freeze(Array.from(ownerIds)),
  });
}
