import { authorizeRecordCreate } from '@alga-psa/authorization/recordCreateAuthorization';
import { runWithTenant } from '@alga-psa/db';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import { hasPermission } from '../../auth/rbac';

interface PermissionSubjectContext {
  tenant: string;
  /** The verified effective user id. When set it wins over whatever the loaded user object says. */
  userId?: string;
  user?: unknown;
  apiKeyId?: string;
  viaPrincipalUserId?: string | null;
}

type PermissionSubject = Parameters<typeof hasPermission>[0] & Record<string, unknown>;

/**
 * The subject whose roles are read: the loaded user object with its id taken from the verified
 * `userId` when present. Service-level callers may attach a partial user while still carrying the
 * verified id; that id must decide which roles are read, so the roles query never receives an
 * `undefined` `user_roles.user_id` binding.
 *
 * Returns `null` when the context carries no usable id at all: such a subject can hold no role.
 */
function permissionSubject(context: PermissionSubjectContext): PermissionSubject | null {
  const loaded = (context.user ?? {}) as Record<string, unknown>;
  const verifiedUserId =
    typeof context.userId === 'string' && context.userId.length > 0 ? context.userId : undefined;
  const loadedUserId = typeof loaded.user_id === 'string' && loaded.user_id.length > 0 ? loaded.user_id : undefined;
  const userId = verifiedUserId ?? loadedUserId;
  if (!userId) return null;
  return { ...loaded, user_id: userId } as PermissionSubject;
}

/**
 * Permission check for an authenticated API context. When the request was made
 * on behalf of a user through a principal (`viaPrincipalUserId` set), BOTH the
 * effective user and the principal must hold the permission, so neither can
 * borrow the other's access (PRD R5.2). Without a via principal this is exactly
 * `hasPermission(context.user, ...)`.
 *
 * The roles are read in the context's tenant. The API context is authoritative for its tenant, so
 * the answer does not depend on whether the caller also put the tenant on the user object or ran
 * the call inside an ambient tenant scope. Opt in to bundle and built-in scope
 * evaluation for tenant-wide decisions that have no individual record.
 */
export async function hasApiContextPermission(
  context: PermissionSubjectContext,
  resource: string,
  action: string,
  knex?: Parameters<typeof hasPermission>[3],
  options?: { enforceScope: boolean },
): Promise<boolean> {
  // Preserve the documented rule that a context with no user sees nothing, even if it carries an id.
  if (!context.user) return false;
  const subject = permissionSubject(context);
  if (!subject) return false;
  return runWithTenant(context.tenant, async () => {
    const holds = async (user: Parameters<typeof hasPermission>[0], apiKeyId?: string): Promise<boolean> => {
      if (!(await hasPermission(user, resource, action, knex))) return false;
      if (!options?.enforceScope) return true;
      if (!knex) throw new Error('A database connection is required to evaluate API permission scope');

      const decision = await authorizeRecordCreate(knex, {
        tenant: context.tenant,
        user: { ...user, ...(apiKeyId ? { apiKeyId } : {}) },
        resourceType: resource,
        record: {},
      }, action);
      return decision.allowed;
    };

    if (!(await holds(subject, context.apiKeyId))) return false;
    if (!context.viaPrincipalUserId) return true;

    // Resolve the delegating principal separately so its role and scope also apply.
    // The authenticated key's scope has already been evaluated with the effective user.
    const principal = await findUserByIdForApi(context.viaPrincipalUserId, context.tenant);
    return principal ? holds(principal as Parameters<typeof hasPermission>[0]) : false;
  });
}
