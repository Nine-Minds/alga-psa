'use server';


import User from '@alga-psa/db/models/user';
import {
  isInteractiveUserType, isMspPrincipalUserType, USER_RESPONSE_FIELD_NAMES, USER_RESPONSE_COLUMNS,
  projectUserForPicker, sanitizeUserFields, sanitizeUserForResponse,
  type IUser, type IRole, type PublicUser, type PublicUserWithRoles, type IRoleWithPermissions,
} from '@alga-psa/types';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import UserPreferences from '@alga-psa/db/models/userPreferences';
import { getUserAvatarUrl } from '../lib/avatarUtils';
import { hasPermission } from '../lib/permissions';
import { projectedPeopleAsUsers, projectedPeopleForCaller } from '../lib/seatPeople';
import logger from '@alga-psa/core/logger';
import { getCurrentUser as getAuthenticatedUser, withAuth, withOptionalAuth } from '@alga-psa/auth';
import { projectCurrentUserForClient } from '../lib/currentUserProjection';
import { loadAllUserPreferences } from '../lib/renderUserPreferences';

/** Return only public session fields, after explicitly dropping credential material. */
export async function getCurrentUser(): Promise<PublicUserWithRoles | null> {
  const user = await getAuthenticatedUser();
  return user ? sanitizeUserForResponse(projectCurrentUserForClient(user)) : null;
}

function isPermissionDeniedError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Permission denied:');
}

function isInvalidUserQueryReference(error: unknown): boolean {
  const dbError = error as { code?: string };
  return dbError?.code === '22P02' || dbError?.code === '23503';
}

function isExpectedUserQueryError(error: unknown): boolean {
  return isPermissionDeniedError(error) || isInvalidUserQueryReference(error);
}

/**
 * Portal user management uses dedicated, company-scoped actions. Keep the
 * existing non-client restriction in addition to projecting public fields.
 */
function assertNotClientPortalCaller(currentUser: { user_type?: string }, action: string): void {
  if (currentUser.user_type === 'client') {
    throw new Error(`Permission denied: Cannot ${action}`);
  }
}

export const findUserById = withAuth(async (
  currentUser,
  _ctx,
  id: string
): Promise<PublicUserWithRoles | null> => {
  try {
    const {knex} = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      if (!await hasPermission(currentUser, 'user', 'read', trx)) {
        throw new Error('Permission denied: Cannot read user');
      }
      assertNotClientPortalCaller(currentUser, 'read user');

      const user = await User.getUserWithRoles(trx, id);
      // Non-interactive principals are not managed through user management.
      return user && isInteractiveUserType(user.user_type) ? sanitizeUserForResponse(user) : null;
    });
  } catch (error) {
    logger.error(`Failed to find user with id ${id}:`, error);
    if (isExpectedUserQueryError(error)) {
      return null;
    }
    throw error;
  }
});

/**
 * Get all users without roles - more efficient for components that only need basic user info
 * (e.g., UserPicker, dropdowns, assignments)
 */
export const getAllUsersBasic = withAuth(async (
  currentUser,
  { tenant },
  includeInactive: boolean = true,
  userType?: string,
  includeNonInteractive: boolean = false
): Promise<PublicUser[]> => {
  try {
    const {knex} = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      // A seat technician sees the people projection (their grant for it), whatever `user:read` says.
      const projected = await projectedPeopleForCaller(trx, tenant, currentUser);
      if (projected) return projectedPeopleAsUsers(projected, tenant, { userType });

      if (!await hasPermission(currentUser, 'user', 'read', trx)) {
        throw new Error('Permission denied: Cannot read users');
      }
      assertNotClientPortalCaller(currentUser, 'read users');

      const users = await User.getAll(trx, includeInactive, { includeNonInteractive });

      // Filter by tenant and optionally by user_type
      return users.filter(user =>
        user.tenant === tenant &&
        (userType ? user.user_type === userType : true)
      ).map((user) => projectUserForPicker(sanitizeUserFields(user) as unknown as Record<string, unknown>));
    });
  } catch (error) {
    logger.error('Failed to fetch users:', error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

export const getAllUsers = withAuth(async (
  currentUser,
  { tenant },
  includeInactive: boolean = true,
  userType?: string,
  includeNonInteractive: boolean = false
): Promise<PublicUserWithRoles[]> => {
  try {
    const {knex} = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      // A seat technician sees the people projection (their grant for it), whatever `user:read` says.
      const projected = await projectedPeopleForCaller(trx, tenant, currentUser);
      if (projected) return projectedPeopleAsUsers(projected, tenant, { userType });

      if (!await hasPermission(currentUser, 'user', 'read', trx)) {
        throw new Error('Permission denied: Cannot read users');
      }
      assertNotClientPortalCaller(currentUser, 'read users');

      const users = await User.getAll(trx, includeInactive, { includeNonInteractive });

      // Filter by tenant and optionally by user_type first to reduce role fetching
      const filteredUsers = users.filter(user =>
        user.tenant === tenant &&
        (userType ? user.user_type === userType : true)
      );

      // Fetch all roles in a single query (avoids N+1)
      const userIds = filteredUsers.map(u => u.user_id);
      const rolesByUser = await User.getUserRolesBulk(trx, userIds);

      return filteredUsers.map((user): PublicUserWithRoles => sanitizeUserForResponse({
        ...user,
        roles: rolesByUser.get(user.user_id) || []
      }));
    });
  } catch (error) {
    logger.error('Failed to fetch users:', error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

export const getReportsToSubordinates = withAuth(async (
  currentUser,
  { tenant },
  managerUserId?: string
): Promise<PublicUser[]> => {
  try {
    const { knex } = await createTenantKnex();
    return await withTransaction(knex, async (trx) => {
      const targetManagerId = managerUserId || currentUser.user_id;
      const canReadUsers = await hasPermission(currentUser, 'user', 'read', trx);

      if (targetManagerId !== currentUser.user_id && !canReadUsers) {
        throw new Error('Permission denied: Cannot read other users reporting chains');
      }
      assertNotClientPortalCaller(currentUser, 'read user reporting chains');

      const subordinateIds = await User.getReportsToSubordinateIds(trx, targetManagerId);
      if (subordinateIds.length === 0) {
        return [] as PublicUser[];
      }

      const rows = await tenantDb(trx, tenant)
        .table('users')
        .whereIn('user_id', subordinateIds)
        .select(...USER_RESPONSE_FIELD_NAMES);

      return rows.map(sanitizeUserFields);
    });
  } catch (error) {
    logger.error('Failed to fetch reports_to subordinates:', error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

export const getUserRoles = withAuth(async (
  user,
  _ctx,
  userId: string
): Promise<IRole[]> => {
  // Client-portal callers may read only their own roles here.
  if (!isMspPrincipalUserType(user.user_type) && userId !== user.user_id) return [];
  try {
    const { knex } = await createTenantKnex();
    return await User.getUserRoles(knex, userId);
  } catch (error) {
    logger.error(`Failed to fetch roles for user with id ${userId}:`, error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

export const getAllRoles = withAuth(async (_user, { tenant }): Promise<IRole[]> => {
  try {
    const {knex: db} = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const roles = await tenantDb(trx, tenant)
        .table<IRole>('roles')
        // A capability-owned role is never a manual choice.
        .whereNull('managed_by')
        .select('*');
      return roles;
    });
  } catch (error) {
    logger.error('Failed to fetch all roles:', error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

/**
 * Get MSP roles only (roles with msp flag = true)
 */
export const getMSPRoles = withAuth(async (_user, { tenant }): Promise<IRole[]> => {
  try {
    const {knex: db} = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const roles = await tenantDb(trx, tenant)
        .table<IRole>('roles')
        .where({
          msp: true
        })
        .select('*');
      return roles;
    });
  } catch (error) {
    logger.error('Failed to fetch MSP roles:', error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

/**
 * Get Client Portal roles only (roles with client flag = true)
 */
export const getClientPortalRoles = withAuth(async (_user, { tenant }): Promise<IRole[]> => {
  try {
    const {knex: db} = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const roles = await tenantDb(trx, tenant)
        .table<IRole>('roles')
        .where({
          client: true
        })
        .select('*');
      return roles;
    });
  } catch (error) {
    logger.error('Failed to fetch client portal roles:', error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

export const getUserRolesWithPermissions = withAuth(async (
  currentUser,
  _ctx,
  userId: string,
  knexConnection?: Knex | Knex.Transaction
): Promise<IRoleWithPermissions[]> => {
  try {
    let knex: Knex | Knex.Transaction;
    if (knexConnection) {
      knex = knexConnection;
      // If we have a connection passed in, check permissions directly
      if (currentUser.user_id !== userId && !await hasPermission(currentUser, 'user', 'read', knex)) {
        throw new Error('Permission denied: Cannot read user roles with permissions');
      }
      const rolesWithPermissions = await User.getUserRolesWithPermissions(knex, userId);
      return rolesWithPermissions;
    } else {
      const result = await createTenantKnex();
      knex = result.knex;

      return await withTransaction(knex, async (trx: Knex.Transaction) => {
        if (currentUser.user_id !== userId && !await hasPermission(currentUser, 'user', 'read', trx)) {
          throw new Error('Permission denied: Cannot read user roles with permissions');
        }

        const rolesWithPermissions = await User.getUserRolesWithPermissions(trx, userId);
        return rolesWithPermissions;
      });
    }
  } catch (error) {
    logger.error(`Failed to fetch roles with permissions for user with id ${userId}:`, error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

/**
 * Retrieves a flattened list of unique permission strings for the current user.
 * @returns Promise<string[]> A promise that resolves to an array of unique permission strings.
 */
export const getCurrentUserPermissions = withOptionalAuth(async (
  currentUser,
  _ctx
): Promise<string[]> => {
  try {
    if (!currentUser) {
      logger.debug('No current user found, returning empty permissions.');
      return [];
    }

    // The caller's own roles: the outer wrapper already authenticated them, so read directly instead of
    // authenticating a second time through getUserRolesWithPermissions (whose same-user path has no
    // further permission check either). A read failure is expected-or-rethrown exactly as there.
    let rolesWithPermissions: IRoleWithPermissions[];
    try {
      const { knex } = await createTenantKnex();
      // One SELECT: no transaction needed around it.
      rolesWithPermissions = await User.getUserRolesWithPermissions(knex, currentUser.user_id);
    } catch (error) {
      logger.error(`Failed to fetch roles with permissions for user with id ${currentUser.user_id}:`, error);
      if (!isExpectedUserQueryError(error)) throw error;
      rolesWithPermissions = [];
    }

    // Flatten permissions from all roles and make them unique
    const allPermissions = rolesWithPermissions.reduce((acc, role) => {
      if (role.permissions) {
        role.permissions.forEach(permission => {
          const permissionString = `${permission.resource}:${permission.action}`;
          acc.add(permissionString);
        });
      }
      return acc;
    }, new Set<string>());

    logger.debug(`User ${currentUser.user_id} has permissions: ${Array.from(allPermissions).join(', ')}`);
    return Array.from(allPermissions);
  } catch (error) {
    logger.error('Failed to get current user permissions:', error);
    // Depending on requirements, you might want to return empty array or re-throw
    // Returning empty array for now to avoid breaking flows that might expect an array
    return [];
  }
});

export const getUserWithRoles = withAuth(async (
  currentUser,
  _ctx,
  userId: string
): Promise<PublicUserWithRoles | null> => {
  try {
    const {knex} = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      if (!await hasPermission(currentUser, 'user', 'read', trx)) {
        throw new Error('Permission denied: Cannot read user with roles');
      }
      assertNotClientPortalCaller(currentUser, 'read user with roles');

      const user = await User.getUserWithRoles(trx, userId);
      // Non-interactive principals are not managed through user management.
      return user && isInteractiveUserType(user.user_type) ? sanitizeUserForResponse(user) : null;
    });
  } catch (error) {
    logger.error(`Failed to fetch user with roles for id ${userId}:`, error);
    if (isExpectedUserQueryError(error)) {
      return null;
    }
    throw error;
  }
});

export const getMultipleUsersWithRoles = withAuth(async (
  currentUser,
  { tenant },
  userIds: string[]
): Promise<PublicUserWithRoles[]> => {
  try {
    const {knex} = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      // A seat technician is answered from the people projection: only requested ids they may see, no roles.
      const projected = await projectedPeopleForCaller(trx, tenant, currentUser);
      if (projected) {
        const requested = new Set(userIds);
        return projectedPeopleAsUsers(projected.filter((person) => person.userId !== null && requested.has(person.userId)), tenant);
      }

      if (!await hasPermission(currentUser, 'user', 'read', trx)) {
        throw new Error('Permission denied: Cannot read multiple users with roles');
      }
      assertNotClientPortalCaller(currentUser, 'read multiple users with roles');

      const users = await Promise.all(userIds.map((id: string): Promise<PublicUserWithRoles | undefined> => User.getUserWithRoles(trx, id)));
      return users.filter((user): user is PublicUserWithRoles => user !== undefined && isInteractiveUserType(user.user_type)).map(sanitizeUserForResponse);
    });
  } catch (error) {
    logger.error('Failed to fetch multiple users with roles:', error);
    if (isExpectedUserQueryError(error)) {
      return [];
    }
    throw error;
  }
});

// User Preferences Actions
async function readUserPreference(userId: string, settingName: string): Promise<any> {
  try {
    const {tenant} = await createTenantKnex();
    const preference = (await loadAllUserPreferences(tenant, userId)).find((pref) => pref.setting_name === settingName);
    if (!preference?.setting_value) return null;

    try {
      // Try to parse the JSON value
      return JSON.parse(preference.setting_value);
    } catch (e) {
      // If parsing fails, return the raw value
      return preference.setting_value;
    }
  } catch (error) {
    logger.error('Failed to get user preference:', error);
    if (isExpectedUserQueryError(error)) {
      return null;
    }
    throw error;
  }
}

async function readUserPreferencesBatch(userId: string, settingNames: string[]): Promise<Record<string, any>> {
  try {
    const {tenant} = await createTenantKnex();
    const allPrefs = await loadAllUserPreferences(tenant, userId);
    const result: Record<string, any> = {};
    const nameSet = new Set(settingNames);
    for (const pref of allPrefs) {
      if (nameSet.has(pref.setting_name)) {
        if (pref.setting_value) {
          try {
            result[pref.setting_name] = JSON.parse(pref.setting_value);
          } catch {
            result[pref.setting_name] = pref.setting_value;
          }
        }
      }
    }
    return result;
  } catch (error) {
    logger.error('Failed to get user preferences batch:', error);
    if (isExpectedUserQueryError(error)) {
      return {};
    }
    throw error;
  }
}

export const getUserPreference = withAuth(async (
  _user,
  _ctx,
  userId: string,
  settingName: string
): Promise<any> => readUserPreference(userId, settingName));

export const getUserPreferencesBatch = withAuth(async (
  _user,
  _ctx,
  userId: string,
  settingNames: string[]
): Promise<Record<string, any>> => readUserPreferencesBatch(userId, settingNames));

// The caller's own preferences. The user comes from the authenticated action itself, so a page
// bootstrap can start this read alongside its own user lookup instead of after it.
// LEVERAGE: friction current-user-preference — getUserPreference* take a userId that every page caller resolves first, and it is always their own
export const getCurrentUserPreference = withAuth(async (
  user,
  _ctx,
  settingName: string
): Promise<any> => readUserPreference(user.user_id, settingName));

export const getCurrentUserPreferencesBatch = withAuth(async (
  user,
  _ctx,
  settingNames: string[]
): Promise<Record<string, any>> => readUserPreferencesBatch(user.user_id, settingNames));

export const setUserPreference = withAuth(async (
  _user,
  _ctx,
  userId: string,
  settingName: string,
  settingValue: any
): Promise<void> => {
  try {
    // Convert the value to a JSON string
    const jsonValue = JSON.stringify(settingValue);

    const {knex} = await createTenantKnex();
    await UserPreferences.upsert(knex, {
      user_id: userId,
      setting_name: settingName,
      setting_value: jsonValue,
      updated_at: new Date()
    });
  } catch (error) {
    logger.error('Failed to set user preference:', error);
    throw error;
  }
});

export const getUserClientId = withAuth(async (
  currentUser,
  { tenant },
  userId: string
): Promise<string | null> => {
  try {
    const { knex: db } = await createTenantKnex();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // For client users accessing their own client ID, no permission check needed
      // For other users, check user:read permission
      if (currentUser.user_id !== userId && !await hasPermission(currentUser, 'user', 'read', trx)) {
        throw new Error('Permission denied: Cannot read user client ID');
      }

      const user = await User.get(trx, userId); // Use User.get which includes tenant context
      if (!user) return null;

      // First try to get client ID from contact if user is contact-based
      if (user.contact_id) {
        const contact = await tenantDb(trx, tenant)
          .table('contacts')
          .where({
            contact_name_id: user.contact_id,
          })
          .select('client_id')
          .first();

        if (contact?.client_id) {
          return contact.client_id;
        }
      }

      // Email suffix functionality removed for security
      return null;
    });
  } catch (error) {
    logger.error('Error getting user client ID:', error);
    if (isExpectedUserQueryError(error)) {
      return null;
    }
    throw error;
  }
});

/**
 * Gets the contact_id for a user, which is needed for fetching contact avatars
 * @param userId The user ID to get the contact_id for
 * @returns The contact_id if found, null otherwise
 */
export const getUserContactId = withAuth(async (
  currentUser,
  { tenant },
  userId: string
): Promise<string | null> => {
  try {
    const { knex: db } = await createTenantKnex();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(currentUser, 'user', 'read', trx)) {
        throw new Error('Permission denied: Cannot read user contact ID');
      }

      const user = await tenantDb(trx, tenant)
        .table('users')
        .where({
          user_id: userId,
        })
        .select('contact_id')
        .first();

      return user?.contact_id || null;
    });
  } catch (error) {
    logger.error('Error getting user contact ID:', error);
    if (isExpectedUserQueryError(error)) {
      return null;
    }
    throw error;
  }
});

export const getClientUsersForClient = withAuth(async (
  currentUser,
  { tenant },
  clientId: string
): Promise<PublicUser[]> => {
  try {
    const { knex } = await createTenantKnex();

    // Get all users associated with the client
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      // A seat technician sees the portal users of their own client's contacts, and no other client's.
      const projected = await projectedPeopleForCaller(trx, tenant, currentUser, { kinds: ['contact'] });
      if (projected) {
        return projectedPeopleAsUsers(projected.filter((person) => person.clientId === clientId), tenant, { userType: 'client' });
      }

      if (!await hasPermission(currentUser, 'user', 'read', trx)) {
        throw new Error('Permission denied: Cannot read client users for client');
      }

      const db = tenantDb(trx, tenant);
      const usersQuery = db.table<IUser>('users');
      db.tenantJoin(usersQuery, 'contacts', 'users.contact_id', 'contacts.contact_name_id');

      let query = usersQuery
        .where('contacts.client_id', clientId)
        .where('users.user_type', 'client');

      if (currentUser.user_type === 'client') {
        // Client-portal callers (the portal user-management screen) may only
        // list users of their own company, and must never receive credential
        // columns — the base query would otherwise return `users.*`,
        // including hashed_password and two_factor_secret.
        if (!currentUser.contact_id) {
          throw new Error('Permission denied: Cannot read client users for client');
        }
        const actorContact = await db.table('contacts')
          .where({ contact_name_id: currentUser.contact_id })
          .select('client_id')
          .first();
        if (!actorContact?.client_id || actorContact.client_id !== clientId) {
          throw new Error('Permission denied: Cannot read client users for another client');
        }
        query = query.select<IUser[]>(
          'users.user_id',
          'users.tenant',
          'users.username',
          'users.email',
          'users.first_name',
          'users.last_name',
          'users.contact_id',
          'users.user_type',
          'users.is_inactive',
          'users.last_login_at',
          'users.last_login_method',
          'users.created_at',
          'users.updated_at'
        );
      } else {
        query = query.select<IUser[]>(...USER_RESPONSE_COLUMNS);
      }

      return (await query).map(sanitizeUserFields);
    });
  } catch (error) {
    logger.error('Error getting client users:', error);
    throw error;
  }
});

// Alias for compatibility
export const getUserById = findUserById;

/**
 * Get the current user's avatar URL (server action for client components)
 */
export const getCurrentUserAvatarUrl = withOptionalAuth(async (
  user,
  ctx
): Promise<string | null> => {
  try {
    if (!user || !ctx) {
      return null;
    }

    return await getUserAvatarUrl(user.user_id, ctx.tenant);
  } catch (error) {
    logger.error('Error getting current user avatar URL:', error);
    return null;
  }
});
