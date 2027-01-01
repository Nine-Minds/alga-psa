// @ts-nocheck
// TODO: Missing local types from controllers/types and schemas/userSchemas
/**
 * User Service
 * Comprehensive service layer for user-related operations
 * Provides business logic integration with existing user server actions and database operations
 */

import { Knex } from 'knex';
import { authorizeRoleAssignment, revokeRememberDeviceTokens, addUserRoles, assertSeatTechnicianWrite, assertUserRoleFloor, BaseService, lockClientPortalMutations, checkClientPortalContactAvailability, ServiceContext, ListResult, isUserRoleFloorRejected, removeUserRoles, setUserRoles, syncContactClientAdminFlagsForUserLinkChange, tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import type { UserRoleFloorChange, UserRoleFloorViolation } from '@alga-psa/db';
import {
  IUser, IUserWithRoles, IRole, IRoleWithPermissions, ITeam,
  INTERACTIVE_USER_TYPES,
  getRoleAssignmentViolation,
  isClientUserType,
  isInteractiveUserType,
  isLicensedUserType,
} from '@alga-psa/types';
import { ListOptions } from '../controllers/types';
import { 
  CreateUserData, 
  UpdateUserData, 
  UserFilterData,
  UserSearchData,
  UserImportData,
  UserExportQuery,
  ChangePasswordData,
  RegisterUserData,
  RegisterClientUserData,
  UserPreferenceData,
  UserActivityLog,
  UserStatsResponse,
  UserPermissionsResponse
} from '../schemas/userSchemas';
import { hashPassword, verifyPassword } from '@alga-psa/core/encryption';
import { verifyAuthenticator } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/user-composition/lib/permissions';
import { validateSystemContext } from '@alga-psa/db';
import { uploadEntityImage, deleteEntityImage } from '@alga-psa/storage';
import { getUserAvatarUrl } from '@alga-psa/formatting/avatarUtils';
import User from '@alga-psa/db/models/user';
import { getAdminConnection } from '@alga-psa/db/admin';
import Team from '@alga-psa/teams/models/team';
import UserPreferences from '@alga-psa/db/models/userPreferences';
import { logger } from '@alga-psa/core';
import { isActiveInAnotherTenant } from '../lib/activeInAnotherTenant';
import { admitInternalUserSeat, assertInternalUserSeatsWithinLimit, isInternalUserLicenseLimitRejected, lockTenantSeatState } from '../lib/internalUserLicenseGuard';
import { assertCoManagedSeatCapacity } from '@alga-psa/licensing';
import type { InternalUserLicenseLimitResult } from '../lib/internalUserLicenseGuard';
import { sanitizeUserForResponse, USER_RESPONSE_COLUMNS, USER_RESPONSE_FIELD_NAMES } from './userResponseSanitizer';

const USER_TENANT_DISCOVERY = 'tenant-discovery';

// Stubs for missing imports that are still in server
const generateResourceLinks = (...args: any[]) => ({}) as any;

// Carry the API error contract without importing server middleware into a package.
class NotFoundError extends Error {
  readonly name = 'NotFoundError';
  readonly statusCode = 404;
  readonly code = 'NOT_FOUND';
}
const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000000';

class ForbiddenError extends Error {
  readonly name = 'ForbiddenError';
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN';
}
// Seat-limit rejection from user creation. Surfaced as 403 with the same
// code addUser reports (LICENSE_LIMIT_REACHED | SOLO_PLAN_LIMIT).
class LicenseLimitError extends Error {
  readonly name = 'LicenseLimitError';
  readonly statusCode = 403;
  constructor(message: string, readonly code: string) {
    super(message);
  }
}
class ValidationError extends Error {
  readonly name = 'ValidationError';
  readonly statusCode = 400;
  readonly code = 'VALIDATION_ERROR';
}
class ConflictError extends Error {
  readonly name = 'ConflictError';
  readonly statusCode = 409;
  readonly code = 'CONFLICT';
}

async function enforceClientPortalContactOwnership(
  trx: Knex.Transaction,
  tenant: string,
  userType: string,
  contactId: string | null | undefined,
  currentUserId?: string,
): Promise<void> {
  if (!isClientUserType(userType) || !contactId) return;
  const availability = await checkClientPortalContactAvailability(trx, tenant, contactId, currentUserId);
  if (availability === 'not_found') throw new NotFoundError('Contact not found');
  if (availability === 'occupied') {
    throw new ConflictError('This contact already has a client portal user. Choose another contact.');
  }
}

/**
 * Both role floors, in the one place the API service reports them: a last-role
 * refusal is a 400 the caller can fix by assigning another role first, a
 * last-admin refusal is a 409 on the tenant's state.
 */
function throwOnUserRoleFloor(violation: UserRoleFloorViolation, message: string): never {
  if (violation === 'last_msp_admin') {
    throw new ConflictError(message);
  }
  throw new ValidationError(message);
}

async function enforceUserRoleFloor(
  trx: Knex.Transaction,
  tenant: string,
  change: UserRoleFloorChange,
  options?: { alsoAffectedUserIds?: readonly string[] }
): Promise<void> {
  const floor = await assertUserRoleFloor(trx, tenant, change, options);
  if (isUserRoleFloorRejected(floor)) {
    throwOnUserRoleFloor(floor.violation, floor.message);
  }
}

function toSafeBulkErrorData(userData: Partial<CreateUserData>): Pick<CreateUserData, 'email'> & {
  username?: string;
  user_type?: CreateUserData['user_type'];
} {
  return {
    email: userData.email,
    username: userData.username,
    user_type: userData.user_type
  };
}

// Extended interfaces for service operations
export interface UserWithFullDetails extends IUserWithRoles {
  teams?: ITeam[];
  preferences?: Record<string, any>;
  permissions?: string[];
  stats?: {
    lastLogin?: Date;
    loginCount?: number;
    activeSessions?: number;
    lastActivity?: Date;
  };
  avatarUrl?: string | null;
  logoUrl?: string | null;
  _links?: Record<string, { href: string; method: string; rel: string }>;
}

export interface UserBulkOperationResult {
  total_processed: number;
  successful: number;
  failed: number;
  errors: Array<{
    index: number;
    error: string;
    data: any;
  }>;
  results: any[];
}

export interface UserActivityFilter {
  user_id?: string;
  activity_type?: string[];
  from_date?: Date;
  to_date?: Date;
  ip_address?: string;
}

export class UserService extends BaseService<IUser> {
  constructor() {
    super({
      tableName: 'users',
      primaryKey: 'user_id',
      tenantColumn: 'tenant',
      searchableFields: ['username', 'first_name', 'last_name', 'email', 'phone'],
      defaultSort: 'created_at',
      defaultOrder: 'desc',
      softDelete: false, // Users table doesn't have deleted_at column
      auditFields: {
        createdBy: 'created_by',
        updatedBy: 'updated_by',
        createdAt: 'created_at',
        updatedAt: 'updated_at'
      }
    });
  }

  /**
   * ====================================
   * CORE CRUD OPERATIONS
   * ====================================
   */

  /**
   * List users with enhanced filtering, roles, and teams
   */
  async list(options: ListOptions, context: ServiceContext): Promise<ListResult<UserWithFullDetails>> {
    await this.ensurePermission(context, 'user', 'read');
    
    const { knex } = await this.getKnex();
    const {
      page = 1,
      limit = 25,
      filters = {} as UserFilterData,
      sort,
      order
    } = options;
    const includeNonInteractive = (options as { includeNonInteractive?: boolean }).includeNonInteractive === true;

    // Build base query with user type filtering
    let dataQuery = this.buildEnhancedUserQuery(knex, context);
    let countQuery = this.buildBaseQuery(knex, context);
    dataQuery = this.restrictToInteractiveUsers(dataQuery, includeNonInteractive);
    countQuery = this.restrictToInteractiveUsers(countQuery, includeNonInteractive);

    // Apply filters
    dataQuery = this.applyUserFilters(knex, dataQuery, filters, context);
    countQuery = this.applyUserFilters(knex, countQuery, filters, context);

    // Apply sorting and pagination
    dataQuery = this.applySorting(dataQuery, sort, order);
    dataQuery = this.applyPagination(dataQuery, page, limit);

    // Execute queries
    const [users, [{ count }]] = await Promise.all([
      dataQuery,
      countQuery.count('* as count')
    ]);

    // Enhance users with additional data
    const enhancedUsers = await this.enhanceUsersWithDetails(users, context, {
      includeRoles: true,
      includeTeams: filters.include_teams,
      includeAvatar: true,
      includePermissions: filters.include_permissions,
      includeHateoas: true
    });

    return {
      data: enhancedUsers,
      total: parseInt(count as string)
    };
  }

  /**
   * Get user by ID with comprehensive details
   */
  async getById(
    id: string, 
    context: ServiceContext,
    options: {
      includeRoles?: boolean;
      includeTeams?: boolean;
      includePermissions?: boolean;
      includePreferences?: boolean;
      includeStats?: boolean;
      includeHateoas?: boolean;
    } = {}
  ): Promise<UserWithFullDetails | null> {
    await this.ensurePermission(context, 'user', 'read');
    
    const { knex } = await this.getKnex();

    const user = await this.buildTenantScopedQuery(knex, context)
      .where({ user_id: id })
      .select(USER_RESPONSE_COLUMNS)
      .first();

    // Non-interactive principals are not exposed through user management.
    if (!user || !isInteractiveUserType(user.user_type)) {
      return null;
    }

    // Enhance user with requested details
    const [enhancedUser] = await this.enhanceUsersWithDetails([user], context, {
      includeRoles: options.includeRoles !== false,
      includeTeams: options.includeTeams || false,
      includePermissions: options.includePermissions || false,
      includePreferences: options.includePreferences || false,
      includeStats: options.includeStats || false,
      includeAvatar: true,
      includeHateoas: options.includeHateoas !== false
    });

    return enhancedUser;
  }

  /**
   * Create new user with validation and role assignment
   * Overloads align with BaseService signature while supporting rich DTO
   */
  async create(data: Partial<IUser>, context: ServiceContext): Promise<IUser>;
  async create(data: CreateUserData, context: ServiceContext): Promise<UserWithFullDetails>;
  async create(data: any, context: ServiceContext): Promise<IUser> {
    await this.ensurePermission(context, 'user', 'create');
    
    const { knex } = await this.getKnex();

    return withTransaction(knex, async trx => (await this.createUsingTransaction(data, context, trx)).user);
  }

  /**
   * Invitation signup: admission, account, roles and (for co-managed tenants)
   * token consumption share `trx`, so the seat lock is held through all of them.
   * `coManaged` tells the caller whether the token was consumed here or still
   * needs marking used.
   */
  async createFromInvitation(data: any, context: ServiceContext, trx: Knex.Transaction, token: string): Promise<{ user: IUser; coManaged: boolean }> {
    await this.ensurePermission(context, 'user', 'create');
    const { user, admission } = await this.createUsingTransaction(data, context, trx, { invitationToken: token });
    if (admission?.coManaged) {
      if (!admission.invitation || admission.invitation.role_id !== data.role_ids?.[0]) {
        throw new Error('Invalid or changed invitation');
      }
      await tenantDb(trx, context.tenant).table('user_invitations')
        .where({ email_normalized: admission.invitation.email_normalized, used_at: null })
        .whereNull('invited_user_id')
        .update({ invited_user_id: user.user_id });
      const updated = await tenantDb(trx, context.tenant).table('user_invitations')
        .where({ invitation_id: admission.invitation.invitation_id, token, used_at: null }).update({ used_at: trx.fn.now() });
      if (updated !== 1) throw new Error('Invitation already consumed');
    }
    return { user, coManaged: admission?.coManaged === true };
  }

  private async createUsingTransaction(
    data: any,
    context: ServiceContext,
    trx: Knex.Transaction,
    admissionOptions: { invitationToken?: string } = {}
  ): Promise<{ user: IUser; admission: InternalUserLicenseLimitResult | null }> {
      const knex = trx;
      // Only interactive person types can be created here; 'internal' is the
      // default when no type is supplied. Anything else (including 'service')
      // is rejected rather than mapped to a person type.
      const requestedUserType: unknown = data.user_type ?? 'internal';
      if (requestedUserType !== 'internal' && requestedUserType !== 'client') {
        throw new ValidationError('user_type must be "internal" or "client"');
      }
      const targetUserType: 'internal' | 'client' = requestedUserType;
      // Membership sync takes the role-floor lock; take it before seat admission too.
      await lockClientPortalMutations(trx, context.tenant);

      // Seat admission for licensed (internal) users, in the same transaction as the insert.
      let admission: InternalUserLicenseLimitResult | null = null;
      if (isLicensedUserType(targetUserType)) {
        admission = await admitInternalUserSeat(trx, context.tenant, { email: data.email, kind: 'user', ...admissionOptions });
        if (isInternalUserLicenseLimitRejected(admission)) {
          throw new LicenseLimitError(admission.error, admission.code);
        }
      }

      // Validate email uniqueness per tenant + user_type (allow same email across different types)
      const existingUserByEmail = await this.buildTenantScopedQuery(trx, context)
        .andWhere('email', data.email.toLowerCase())
        .andWhere('user_type', targetUserType)
        .select('user_id')
        .first();

      if (existingUserByEmail) {
        throw new Error('A user with this email address already exists');
      }

      // The same email may not exist for this user type in another tenant
      // either, as userActions.addUser already enforces. Sign-in and password
      // reset find an account by email + user type alone, so a second tenant's
      // copy would leave the new user's welcome/reset link acting on whichever
      // account that lookup returns first.
      if (await this.emailExistsInAnotherTenant(data.email, targetUserType, context.tenant)) {
        throw new Error('A user with this email address already exists');
      }

      // Validate username uniqueness within tenant + user_type (allow same username across different types)
      const existingUserByUsername = await this.buildTenantScopedQuery(trx, context)
        .andWhere('username', data.username.toLowerCase())
        .andWhere('user_type', targetUserType)
        .select('user_id')
        .first();

      if (existingUserByUsername) {
        throw new Error('A user with this username already exists for this user type');
      }

      // There is no "no roles" state: a user is created with at least one role
      // (belt for callers that bypass createUserSchema).
      if (!data.role_ids || data.role_ids.length === 0) {
        throw new ValidationError('At least one role is required');
      }

      // Validate role IDs if provided
      if (data.role_ids && data.role_ids.length > 0) {
        const roles = await tenantDb(trx, context.tenant).table('roles')
          .whereIn('role_id', data.role_ids)
          .select('*');

        if (roles.length !== data.role_ids.length) {
          throw new Error('One or more invalid role IDs provided');
        }

        // Shared role-assignment policy (mechanism D) on the context-aware subject (mechanism E):
        // the effective user and the act-as principal must each be allowed to grant these roles.
        // Explicit carve-outs for flows with no human actor: the system context, and invitation
        // acceptance (the invitation itself fixed the role, and the invitee holds no permissions yet).
        const skipRoleAuthorization =
          context.userId === SYSTEM_USER_ID || admissionOptions.invitationToken !== undefined;
        if (!skipRoleAuthorization) {
          const decision = await authorizeRoleAssignment(
            trx,
            context.tenant,
            { userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null },
            data.role_ids,
          );
          if (!decision.allowed) {
            throw new ForbiddenError('Permission denied: Cannot assign a role with more access than the caller holds');
          }
        }

        // A role has to belong to the portal the new user lives in; existing
        // role_ids are not enough, or a client user could be created holding
        // only MSP roles and see nothing in its own portal.
        // LEVERAGE: pattern role-assignment-user-type — same decision in policyActions.assignRoleToUser, users roleActions.assignRoleToUser and userActions.addUser (inline)
        for (const role of roles) {
          const roleViolation = getRoleAssignmentViolation(targetUserType, role);
          if (roleViolation === 'portal_role_on_msp_user') {
            throw new ValidationError('Cannot assign a client portal role to an MSP user.');
          }
          if (roleViolation === 'msp_role_on_portal_user') {
            throw new ValidationError('Cannot assign an MSP role to a client portal user.');
          }
        }
      }

      // Prepare user data
      const userData = {
        user_id: knex.raw('gen_random_uuid()'),
        username: data.username.toLowerCase(),
        first_name: data.first_name || null,
        last_name: data.last_name || null,
        email: data.email.toLowerCase(),
        hashed_password: await hashPassword(data.password),
        phone: data.phone || null,
        timezone: data.timezone || null,
        user_type: targetUserType,
        contact_id: data.contact_id || null,
        two_factor_enabled: data.two_factor_enabled || false,
        is_google_user: data.is_google_user || false,
        is_inactive: data.is_inactive || false,
        tenant: context.tenant,
        created_at: knex.raw('now()'),
        updated_at: knex.raw('now()')
      };

      await enforceClientPortalContactOwnership(trx, context.tenant, targetUserType, userData.contact_id);

      // Insert user
      const [createdUser] = await tenantDb(trx, context.tenant).table('users')
        .insert(userData)
        .returning(USER_RESPONSE_FIELD_NAMES);

      // Tripwire: roll back if the insert left the tenant over its seat limits.
      if (isLicensedUserType(targetUserType) && !userData.is_inactive) {
        await assertInternalUserSeatsWithinLimit(trx, context.tenant, admission);
      }

      // Assign roles. For a client-portal user the roles decide
      // contacts.is_client_admin from here on: the flag the contact carried was
      // only the invitation pre-seed.
      // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
      if (data.role_ids && data.role_ids.length > 0) {
        await addUserRoles(trx, context.tenant, createdUser.user_id, data.role_ids);
      }

      // Create default user preferences
      await this.createDefaultUserPreferences(createdUser.user_id, context, trx);

      // Log user creation activity
      await this.logUserActivity({
        user_id: createdUser.user_id,
        activity_type: 'user_created',
        metadata: { created_by: context.userId }
      }, context, trx);

      // Return enhanced user
      const [enhancedUser] = await this.enhanceUsersWithDetails([createdUser], context, {
        includeRoles: true,
        includeTeams: false,
        includeAvatar: true,
        includeHateoas: true
      }, trx);

      return { user: enhancedUser as unknown as IUser, admission };
  }

  /**
   * Whether `email` already belongs to a `userType` user of another tenant.
   * Reads on the admin connection, outside the caller's transaction: the
   * same-tenant case is checked in that transaction by the caller.
   */
  private async emailExistsInAnotherTenant(
    email: string,
    userType: 'internal' | 'client',
    tenant: string
  ): Promise<boolean> {
    const db = await getAdminConnection();
    const existing = await tenantDb(db, USER_TENANT_DISCOVERY)
      .unscoped('users', 'global identity email uniqueness check before tenant selection')
      .where({ email: email.toLowerCase(), user_type: userType })
      .whereNot('tenant', tenant)
      .first('user_id');
    return Boolean(existing);
  }

  /**
   * Update user with comprehensive validation
   */
  async update(id: string, data: UpdateUserData, context: ServiceContext): Promise<UserWithFullDetails> {
    await this.ensurePermission(context, 'user', 'update');
    
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Match creation: portal/role-floor lock, then seat lock, then user row.
      // Taking the seat lock first would deadlock with a creator holding the
      // role-floor lock while waiting for seat admission.
      await lockClientPortalMutations(trx, context.tenant);
      // Every update that can change seat occupancy joins the shared tenant
      // seat lock before taking the target user's row lock. This makes partial
      // updates compose against the latest committed state. Email changes also
      // join the lock because co-managed seat identity is bound to email.
      const patchesSeatState = data.user_type !== undefined || data.is_inactive !== undefined;
      if (patchesSeatState || data.email !== undefined) await lockTenantSeatState(trx, context.tenant);
      // Verify user exists and belongs to tenant
      const existingUser = await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: id })
        .select('user_id', 'email', 'user_type', 'is_inactive', 'contact_id')
        .forUpdate()
        .first();

      // Non-interactive principals are not managed through user management;
      // fail closed as if the user does not exist.
      if (!existingUser || !isInteractiveUserType(existingUser.user_type)) {
        throw new NotFoundError('User not found');
      }

      // user_type is immutable here except the existing internal <-> client
      // change; 'service' can never be assigned to or removed from a user, and
      // a no-op write of the same value is fine.
      if (data.user_type !== undefined && data.user_type !== existingUser.user_type) {
        if (!isInteractiveUserType(data.user_type)) {
          throw new ValidationError('user_type can only be changed between "internal" and "client"');
        }
      }

      // Validate email uniqueness per user_type if changing email
      if (data.email && data.email.toLowerCase() !== existingUser.email) {
        const userTypeToCheck = data.user_type ?? existingUser.user_type;
        const emailExists = await this.buildTenantScopedQuery(trx, context)
          .where('email', data.email.toLowerCase())
          .andWhere('user_type', userTypeToCheck)
          .whereNot('user_id', id)
          .select('user_id')
          .first();

        if (emailExists) {
          throw new Error('A user with this email address already exists');
        }
      }

      // Prepare update data
      const updateData = {
        ...data,
        email: data.email ? data.email.toLowerCase() : undefined,
        username: data.username ? data.username.toLowerCase() : undefined,
        updated_at: knex.raw('now()')
      };

      // Remove undefined values
      Object.keys(updateData).forEach(key => {
        if ((updateData as any)[key] === undefined) {
          delete (updateData as any)[key];
        }
      });

      // A change that newly occupies an internal seat (reactivation, or
      // client -> internal) is admitted like a new user: the guard takes the
      // per-tenant seat lock and it is held through the write below.
      const occupiesSeatNow = existingUser.user_type === 'internal' && existingUser.is_inactive === false;
      const occupiesSeatAfter =
        (data.user_type ?? existingUser.user_type) === 'internal'
        && ((data as { is_inactive?: boolean }).is_inactive ?? existingUser.is_inactive) === false;
      const takesNewSeat = occupiesSeatAfter && !occupiesSeatNow;
      // The mirror image: a change that gives up an active internal seat must
      // not take the tenant's last admin with it.
      if (occupiesSeatNow && !occupiesSeatAfter) {
        await enforceUserRoleFloor(trx, context.tenant, { kind: 'deactivate_user', userId: id });
      }
      let licenseCheck: InternalUserLicenseLimitResult | null = null;
      if (takesNewSeat) {
        if (await isActiveInAnotherTenant(context.tenant, data.email ?? existingUser.email)) {
          throw new ConflictError('A user with this email address already exists');
        }
        licenseCheck = await admitInternalUserSeat(trx, context.tenant, { email: existingUser.email, kind: 'user', existingUserId: id });
        if (isInternalUserLicenseLimitRejected(licenseCheck)) {
          throw new LicenseLimitError(licenseCheck.error, licenseCheck.code);
        }
      }

      await enforceClientPortalContactOwnership(
        trx,
        context.tenant,
        data.user_type ?? existingUser.user_type,
        data.contact_id !== undefined ? data.contact_id : existingUser.contact_id,
        id
      );

      // Compare the pre-image too: concurrent updates of this same account
      // must not combine a user_type from one request with an unchecked link
      // from another. A conflict rolls back without moving roles or flags.
      // The shared mutation lock also serializes role writes with this link change.
      // Update user
      const [updatedUser] = await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: id })
        .where({ user_type: existingUser.user_type, contact_id: existingUser.contact_id ?? null })
        .update(updateData)
        .returning(USER_RESPONSE_FIELD_NAMES);

      if (!updatedUser) {
        throw new ConflictError('The user contact or type changed during this update. Please retry.');
      }

      if (takesNewSeat) {
        await assertInternalUserSeatsWithinLimit(trx, context.tenant, licenseCheck);
      }
      if (existingUser.user_type === 'internal' && existingUser.is_inactive === false &&
          data.email !== undefined && data.email.toLowerCase() !== existingUser.email) {
        await assertCoManagedSeatCapacity(trx, context.tenant);
      }

      // PUT /api/v1/users/{id} accepts contact_id and user_type, and neither
      // writes a role — but both change what the user's existing roles mean for
      // a contact. Re-derive the flag of the contact the user now points at and
      // of the one it left, in this transaction, so a 'User'-role account
      // pointed at a pre-marked contact cannot keep that contact's
      // company-wide portal scope (alga-2026-0003347).
      if ('contact_id' in updateData || 'user_type' in updateData) {
        await syncContactClientAdminFlagsForUserLinkChange(
          trx,
          context.tenant,
          id,
          existingUser.contact_id ?? null
        );
      }

      // Log user update activity
      await this.logUserActivity({
        user_id: id,
        activity_type: 'profile_update',
        metadata: { 
          updated_by: context.userId,
          fields_updated: Object.keys(updateData)
        }
      }, context, trx);

      // Return enhanced user
      const [enhancedUser] = await this.enhanceUsersWithDetails([updatedUser], context, {
        includeRoles: true,
        includeTeams: false,
        includeAvatar: true,
        includeHateoas: true
      }, trx);

      return enhancedUser;
    });
  }

  /**
   * Delete user with proper cleanup of related data
   */
  async delete(id: string, context: ServiceContext): Promise<void> {
    await this.ensurePermission(context, 'user', 'delete');
    
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Verify user exists and belongs to tenant
      const existingUser = await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: id })
        .select('user_id', 'user_type')
        .first();

      if (!existingUser || !isInteractiveUserType(existingUser.user_type)) {
        throw new NotFoundError('User not found');
      }

      await enforceUserRoleFloor(trx, context.tenant, { kind: 'delete_user', userId: id });

      // Delete related data in correct order to avoid foreign key constraints
      // 1. Delete user preferences
      await tenantDb(trx, context.tenant).table('user_preferences')
        .where({ user_id: id })
        .delete();

      // 2. Delete user roles
      await tenantDb(trx, context.tenant).table('user_roles')
        .where({ user_id: id })
        .delete();

      // 3. Delete API keys
      await tenantDb(trx, context.tenant).table('api_keys')
        .where({ user_id: id })
        .delete();

      // 4. Set audit columns to NULL for tables with foreign keys to users
      // This is needed because Citus doesn't support ON DELETE SET NULL with distribution key
      const auditTablesToUpdate = [
        'service_categories',
        // Add other tables here as they get audit columns with FKs to users
      ];

      for (const tableName of auditTablesToUpdate) {
        // Check if table exists and has the columns
        const hasTable = await trx.schema.hasTable(tableName);
        if (hasTable) {
          const [hasCreatedBy, hasUpdatedBy] = await Promise.all([
            trx.schema.hasColumn(tableName, 'created_by'),
            trx.schema.hasColumn(tableName, 'updated_by')
          ]);

          if (hasCreatedBy || hasUpdatedBy) {
            const updates: Record<string, null> = {};
            if (hasCreatedBy) updates.created_by = null;
            if (hasUpdatedBy) updates.updated_by = null;

            await tenantDb(trx, context.tenant).table(tableName)
              .where(function() {
                if (hasCreatedBy) this.orWhere('created_by', id);
                if (hasUpdatedBy) this.orWhere('updated_by', id);
              })
              .update(updates);
          }
        }
      }

      // 5. Finally delete the user
      await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: id })
        .delete();
    });
  }

  /**
   * ====================================
   * USER AUTHENTICATION & SECURITY
   * ====================================
   */

  /**
   * Change user password with validation
   */
  async changePassword(
    data: ChangePasswordData, 
    context: ServiceContext
  ): Promise<{ success: boolean; message: string }> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const targetUserId = data.user_id || context.userId;

      // Permission check
      if (targetUserId !== context.userId) {
        await this.ensurePermission(context, 'user', 'update', trx);
      }

      // Get user
      const user = await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: targetUserId })
        .select('user_id', 'user_type', 'hashed_password')
        .first();

      // Password writes never target a non-interactive principal; fail closed.
      if (!user || !isInteractiveUserType(user.user_type)) {
        throw new NotFoundError('User not found');
      }

      // Verify current password
      if (targetUserId === context.userId) {
        // User changing their own password - current password is required
        if (!data.current_password) {
          throw new ValidationError('Current password is required');
        }
        const isValidPassword = await verifyPassword(data.current_password, user.hashed_password);
        if (!isValidPassword) {
          throw new ValidationError('Current password is incorrect');
        }
      } else {
        // Admin changing another user's password - must have admin permission
        // Context-aware: the effective user AND any act-as principal must hold user:admin.
        const hasAdminAccess = await this.hasContextPermission(context, 'user', 'admin', trx);
        if (!hasAdminAccess) {
          throw new ForbiddenError('Only administrators can change other users\' passwords');
        }
      }

      // Hash new password
      const hashedPassword = await hashPassword(data.new_password);

      // Update password
      await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: targetUserId })
        .update({ 
          hashed_password: hashedPassword,
          updated_at: knex.raw('now()')
        });
      await revokeRememberDeviceTokens(trx, { tenant: context.tenant, userId: targetUserId });

      // Log password change activity
      await this.logUserActivity({
        user_id: targetUserId,
        activity_type: 'password_change',
        metadata: { changed_by: context.userId }
      }, context, trx);

      return { success: true, message: 'Password updated successfully' };
    });
  }

  /**
   * Enable 2FA for user
   */
  async enable2FA(
    userId: string,
    secret: string,
    token: string,
    context: ServiceContext
  ): Promise<{ success: boolean; message: string }> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Permission check
      if (userId !== context.userId) {
        await this.ensurePermission(context, 'user', 'update');
      }

      if (!verifyAuthenticator(token, secret)) {
        throw new ValidationError('Invalid two-factor authentication token');
      }

      // Update user 2FA settings
      await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: userId })
        .update({
          two_factor_enabled: true,
          two_factor_secret: secret,
          updated_at: knex.raw('now()')
        });
      await revokeRememberDeviceTokens(trx, { tenant: context.tenant, userId });

      // Log 2FA enable activity
      await this.logUserActivity({
        user_id: userId,
        activity_type: '2fa_enabled',
        metadata: { enabled_by: context.userId }
      }, context, trx);

      return { success: true, message: '2FA enabled successfully' };
    });
  }

  /**
   * Disable 2FA for user
   */
  async disable2FA(userId: string, context: ServiceContext): Promise<{ success: boolean; message: string }> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Permission check
      if (userId !== context.userId) {
        await this.ensurePermission(context, 'user', 'update');
      }

      // Update user 2FA settings
      await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: userId })
        .update({
          two_factor_enabled: false,
          two_factor_secret: null,
          updated_at: knex.raw('now()')
        });
      await revokeRememberDeviceTokens(trx, { tenant: context.tenant, userId });

      // Log 2FA disable activity
      await this.logUserActivity({
        user_id: userId,
        activity_type: '2fa_disabled',
        metadata: { disabled_by: context.userId }
      }, context, trx);

      return { success: true, message: '2FA disabled successfully' };
    });
  }

  /**
   * ====================================
   * ROLE MANAGEMENT
   * ====================================
   */

  /**
   * Get user roles with permissions
   */
  async getUserRoles(userId: string, context: ServiceContext): Promise<IRoleWithPermissions[]> {
    await this.ensurePermission(context, 'user', 'read');
    
    const { knex } = await this.getKnex();
    return User.getUserRolesWithPermissions(knex, userId);
  }

  /**
   * Assign roles to user
   */
  async assignRoles(
    userId: string, 
    roleIds: string[], 
    context: ServiceContext
  ): Promise<{ success: boolean; message: string }> {
    await this.ensurePermission(context, 'user', 'update');
    
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Verify user exists
      const user = await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: userId })
        .select('user_id')
        .first();

      if (!user) {
        throw new Error('User not found');
      }

      // Verify all roles exist
      const roles = await tenantDb(trx, context.tenant).table('roles')
        .whereIn('role_id', roleIds)
        .select('*');

      if (roles.length !== roleIds.length) {
        throw new Error('One or more invalid role IDs provided');
      }

      // Shared role-assignment policy (mechanism D) on the context-aware subject (mechanism E):
      // the effective user and the act-as principal must each be allowed. Only roles the target
      // does not already hold are new grants. The system context is internal and bypasses it.
      if (context.userId !== SYSTEM_USER_ID) {
        const heldRoleIds: string[] = await tenantDb(trx, context.tenant)
          .table('user_roles')
          .where({ user_id: userId })
          .pluck('role_id');
        const decision = await authorizeRoleAssignment(
          trx,
          context.tenant,
          { userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null },
          roleIds.filter((id) => !heldRoleIds.includes(id)),
        );
        if (!decision.allowed) {
          throw new ForbiddenError('Permission denied: Cannot assign a role with more access than the caller holds');
        }
      }

      // Assignment replaces the role set, so the floors are decided on the
      // final set: Admin -> Admin+other passes, Admin -> other on the last
      // admin does not, and an empty list never does.
      await enforceUserRoleFloor(trx, context.tenant, { kind: 'set_roles', userId, roleIds });
      // A live seat technician holds the seat role and no other.
      await assertSeatTechnicianWrite(trx, context.tenant, [userId], { roleIds });

      // Replace the role set, re-deriving contacts.is_client_admin from it.
      // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
      await setUserRoles(trx, context.tenant, userId, roleIds);

      // Log role change activity
      await this.logUserActivity({
        user_id: userId,
        activity_type: 'role_change',
        metadata: { 
          assigned_by: context.userId,
          role_ids: roleIds,
          role_names: roles.map(r => r.role_name)
        }
      }, context, trx);

      return { success: true, message: 'Roles assigned successfully' };
    });
  }

  /**
   * Remove roles from user
   */
  async removeRoles(
    userId: string, 
    roleIds: string[], 
    context: ServiceContext
  ): Promise<{ success: boolean; message: string }> {
    await this.ensurePermission(context, 'user', 'update');
    
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Verify user exists
      const user = await this.buildTenantScopedQuery(trx, context)
        .where({ user_id: userId })
        .select('user_id')
        .first();

      if (!user) {
        throw new NotFoundError('User not found');
      }

      await enforceUserRoleFloor(trx, context.tenant, { kind: 'remove_roles', userId, roleIds });

      // Remove specified roles, re-deriving contacts.is_client_admin from what is left.
      // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
      await removeUserRoles(trx, context.tenant, userId, roleIds);

      // Log role removal activity
      await this.logUserActivity({
        user_id: userId,
        activity_type: 'role_change',
        metadata: { 
          removed_by: context.userId,
          removed_role_ids: roleIds
        }
      }, context, trx);

      return { success: true, message: 'Roles removed successfully' };
    });
  }

  /**
   * ====================================
   * TEAM MEMBERSHIPS
   * ====================================
   */

  /**
   * Get user team memberships
   */
  async getUserTeams(userId: string, context: ServiceContext): Promise<ITeam[]> {
    await this.ensurePermission(context, 'user', 'read');
    
    const { knex } = await this.getKnex();

    const db = tenantDb(knex, context.tenant);
    const teamsQuery = db.table('teams as t');
    db.tenantJoin(teamsQuery, 'team_members as tm', 't.team_id', 'tm.team_id');

    const teams = await teamsQuery
      .where({ 'tm.user_id': userId })
      .select('t.*', knex.raw('tm.user_id = t.manager_id as is_manager'))
      .orderBy('t.team_name');

    return teams;
  }

  /**
   * Add user to team
   */
  async addToTeam(
    userId: string, 
    teamId: string, 
    context: ServiceContext
  ): Promise<{ success: boolean; message: string }> {
    await this.ensurePermission(context, 'user', 'update');
    
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Use existing Team model method
      await Team.addMember(trx, teamId, userId);

      // Log team join activity
      await this.logUserActivity({
        user_id: userId,
        activity_type: 'team_join',
        metadata: { 
          team_id: teamId,
          added_by: context.userId
        }
      }, context, trx);

      return { success: true, message: 'User added to team successfully' };
    });
  }

  /**
   * Remove user from team
   */
  async removeFromTeam(
    userId: string, 
    teamId: string, 
    context: ServiceContext
  ): Promise<{ success: boolean; message: string }> {
    await this.ensurePermission(context, 'user', 'update');
    
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Use existing Team model method
      await Team.removeMember(trx, teamId, userId);

      // Log team leave activity
      await this.logUserActivity({
        user_id: userId,
        activity_type: 'team_leave',
        metadata: { 
          team_id: teamId,
          removed_by: context.userId
        }
      }, context, trx);

      return { success: true, message: 'User removed from team successfully' };
    });
  }

  /**
   * ====================================
   * USER PREFERENCES
   * ====================================
   */

  /**
   * Get user preferences
   */
  async getUserPreferences(userId: string, context: ServiceContext): Promise<Record<string, any>> {
    await this.ensurePermission(context, 'user', 'read');
    
    const { knex } = await this.getKnex();

    const preferences = await tenantDb(knex, context.tenant).table('user_preferences')
      .where({ user_id: userId })
      .select('setting_name', 'setting_value');

    const result: Record<string, any> = {};
    preferences.forEach(pref => {
      try {
        result[pref.setting_name] = JSON.parse(pref.setting_value);
      } catch {
        result[pref.setting_name] = pref.setting_value;
      }
    });

    return result;
  }

  /**
   * Update user preferences
   */
  async updateUserPreferences(
    userId: string, 
    preferences: Record<string, any>, 
    context: ServiceContext
  ): Promise<{ success: boolean; message: string }> {
    // Users can update their own preferences, or admins can update any
    if (userId !== context.userId) {
      await this.ensurePermission(context, 'user', 'update');
    }
    
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      for (const [settingName, settingValue] of Object.entries(preferences)) {
        await UserPreferences.upsert(trx, {
          user_id: userId,
          setting_name: settingName,
          setting_value: JSON.stringify(settingValue),
          updated_at: new Date()
        });
      }

      return { success: true, message: 'Preferences updated successfully' };
    });
  }

  /**
   * ====================================
   * SEARCH & FILTERING
   * ====================================
   */

  /**
   * Search users with advanced filtering
   */
  async searchUsers(
    searchData: UserSearchData, 
    context: ServiceContext,
    options: { includeNonInteractive?: boolean } = {}
  ): Promise<UserWithFullDetails[]> {
    await this.ensurePermission(context, 'user', 'read');
    
    const { knex } = await this.getKnex();

    let query = this.buildEnhancedUserQuery(knex, context);
    query = this.restrictToInteractiveUsers(query, options.includeNonInteractive === true);
    const db = tenantDb(knex, context.tenant);

    // Apply search across specified fields
    if (searchData.query) {
      const searchFields = searchData.fields || this.searchableFields;
      query = query.where(subQuery => {
        searchFields.forEach((field, index) => {
          const tableField = field.includes('.') ? field : `users.${field}`;
          if (index === 0) {
            subQuery.whereILike(tableField, `%${searchData.query}%`);
          } else {
            subQuery.orWhereILike(tableField, `%${searchData.query}%`);
          }
        });
      });
    }

    // Apply additional filters
    if (searchData.user_type) {
      query = query.where('user_type', searchData.user_type);
    }

    if (searchData.role_id) {
      db.tenantJoin(query, 'user_roles as ur_search', 'users.user_id', 'ur_search.user_id');
      query = query.where('ur_search.role_id', searchData.role_id);
    }

    if (searchData.team_id) {
      db.tenantJoin(query, 'team_members as tm_search', 'users.user_id', 'tm_search.user_id');
      query = query.where('tm_search.team_id', searchData.team_id);
    }

    if (!searchData.include_inactive) {
      query = query.where('is_inactive', false);
    }

    // Apply limit
    query = query.limit(searchData.limit || 25);

    const users = await query;

    // Enhance users with details
    return this.enhanceUsersWithDetails(users, context, {
      includeRoles: true,
      includeAvatar: true,
      includeHateoas: true
    });
  }

  /**
   * ====================================
   * BULK OPERATIONS
   * ====================================
   */

  /**
   * Bulk create users
   */
  async bulkCreateUsers(
    users: CreateUserData[],
    context: ServiceContext,
    options: {
      send_welcome_email?: boolean;
      force_password_reset?: boolean;
      skip_invalid?: boolean;
      dry_run?: boolean;
    } = {}
  ): Promise<UserBulkOperationResult> {
    await this.ensurePermission(context, 'user', 'create');
    
    if (options.dry_run) {
      // Validate all users without creating them
      const errors: any[] = [];
      users.forEach((userData, index) => {
        try {
          this.validateUserData(userData);
        } catch (error: any) {
          errors.push({
            index,
            error: error.message,
            data: toSafeBulkErrorData(userData)
          });
        }
      });

      return {
        total_processed: users.length,
        successful: users.length - errors.length,
        failed: errors.length,
        errors,
        results: []
      };
    }

    const { knex } = await this.getKnex();
    const results: any[] = [];
    const errors: any[] = [];

    const summary = await withTransaction(knex, async (trx) => {
      for (let i = 0; i < users.length; i++) {
        const userData = users[i];
        try {
          // Each user gets its own savepoint inside the batch transaction: a
          // rejected user rolls back only its own rows and leaves the outer
          // transaction usable for the users that follow (skip_invalid), while
          // a rethrow below still rolls the whole batch back.
          const createdUser = await withSavepoint(
            trx,
            async (userTrx) => (await this.createUsingTransaction(userData, context, userTrx)).user
          );
          // Same pair an admin-initiated password reset records. Nothing reads
          // must_change_password at sign-in yet, so send_welcome_email is what
          // actually gets the owner off the password the importer chose.
          if (options.force_password_reset) {
            await UserPreferences.upsert(trx, {
              user_id: createdUser.user_id,
              setting_name: 'must_change_password',
              setting_value: true,
              updated_at: new Date()
            });
            await UserPreferences.upsert(trx, {
              user_id: createdUser.user_id,
              setting_name: 'has_reset_password',
              setting_value: false,
              updated_at: new Date()
            });
          }
          results.push(createdUser);
        } catch (error: any) {
          errors.push({
            index: i,
            error: error.message,
            data: toSafeBulkErrorData(userData)
          });

          if (!options.skip_invalid) {
            throw error;
          }
        }
      }

      return {
        total_processed: users.length,
        successful: results.length,
        failed: errors.length,
        errors,
        results
      };
    });

    // After the batch commits: an outbound send must never be held open by a
    // transaction, and a mail failure must not undo a created account.
    if (options.send_welcome_email) {
      await this.sendBulkWelcomeEmails(results);
    }

    return summary;
  }

  /**
   * Welcome mail for bulk-created accounts. Reuses the internal account email
   * flow (recoverPassword), so the new user receives a link to set their own
   * password rather than being told the one the importer chose. Best effort:
   * the account exists either way.
   */
  private async sendBulkWelcomeEmails(createdUsers: any[]): Promise<void> {
    if (createdUsers.length === 0) return;

    const { recoverPassword } = await import('@alga-psa/auth/actions');
    for (const createdUser of createdUsers) {
      const email = createdUser?.email;
      if (!email) continue;
      try {
        await recoverPassword(email, createdUser.user_type === 'client' ? 'client' : 'msp');
      } catch (error) {
        logger.warn('Bulk user create: welcome email could not be sent', {
          user_id: createdUser.user_id,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  /**
   * Bulk deactivate/activate users
   */
  async bulkDeactivateUsers(
    userIds: string[],
    deactivate: boolean,
    context: ServiceContext
  ): Promise<UserBulkOperationResult> {
    await this.ensurePermission(context, 'user', 'update');
    
    const { knex } = await this.getKnex();
    let changedUserIds: string[] = [];

    const summary = await withTransaction(knex, async (trx) => {
      // The users whose state this call actually flips, read before any write:
      // these are the ones that get the board cleanup and the USER_UPDATED event.
      const changed: Array<{ user_id: string }> = await this.restrictToInteractiveUsers(
        this.buildTenantScopedQuery(trx, context), false
      )
        .whereIn('user_id', userIds)
        .where({ is_inactive: !deactivate })
        .select('user_id');
      changedUserIds = changed.map((row) => row.user_id);

      // Reactivating internal users occupies seats: admit them one at a time
      // under the seat lock (each check sees the previous activation);
      // an over-limit request fails the whole operation (the transaction rolls back).
      if (!deactivate) {
        const candidates = await this.restrictToInteractiveUsers(this.buildTenantScopedQuery(trx, context), false)
          .whereIn('user_id', userIds)
          .where({ user_type: 'internal', is_inactive: true })
          .select('user_id', 'email');
        for (const candidate of candidates) {
          if (await isActiveInAnotherTenant(context.tenant, candidate.email)) {
            throw new ConflictError('A user with this email address already exists');
          }
          const licenseCheck = await admitInternalUserSeat(trx, context.tenant, { kind: 'user', existingUserId: candidate.user_id });
          if (isInternalUserLicenseLimitRejected(licenseCheck)) {
            throw new LicenseLimitError(licenseCheck.error, licenseCheck.code);
          }
          await this.buildTenantScopedQuery(trx, context)
            .where({ user_id: candidate.user_id })
            .update({ is_inactive: false, updated_at: knex.raw('now()') });
          await assertInternalUserSeatsWithinLimit(trx, context.tenant, licenseCheck);
        }
      }

      // Deactivation is checked over the whole set: each target is told about
      // the others, so a request that deactivates every admin at once is
      // refused as surely as one that deactivates the last remaining admin.
      if (deactivate) {
        const targets: Array<{ user_id: string }> = await this.restrictToInteractiveUsers(
          this.buildTenantScopedQuery(trx, context), false
        )
          .whereIn('user_id', userIds)
          .select('user_id');
        const targetIds = targets.map((target) => target.user_id);
        for (const targetId of targetIds) {
          await enforceUserRoleFloor(
            trx,
            context.tenant,
            { kind: 'deactivate_user', userId: targetId },
            { alsoAffectedUserIds: targetIds.filter((other) => other !== targetId) }
          );
        }
      }

      // Only interactive users are managed here; non-interactive ids are skipped.
      const result = await this.restrictToInteractiveUsers(this.buildTenantScopedQuery(trx, context), false)
        .whereIn('user_id', userIds)
        .update({ 
          is_inactive: deactivate,
          updated_at: knex.raw('now()')
        });

      // Same cleanup the settings UI's deactivate does: an inactive user must
      // not stay a board's default assignee, or new tickets keep landing on them.
      if (deactivate && changedUserIds.length > 0) {
        await tenantDb(trx, context.tenant).table('boards')
          .whereIn('default_assigned_to', changedUserIds)
          .update({ default_assigned_to: null });
      }

      // Log bulk activity
      for (const userId of userIds) {
        await this.logUserActivity({
          user_id: userId,
          activity_type: deactivate ? 'user_deactivated' : 'user_activated',
          metadata: { 
            changed_by: context.userId,
            bulk_operation: true
          }
        }, context, trx);
      }

      return {
        total_processed: userIds.length,
        successful: result,
        failed: userIds.length - result,
        errors: [],
        results: []
      };
    });

    // After commit, one USER_UPDATED per user whose state changed, as the
    // settings UI's deactivate publishes. Best effort: the change is committed.
    await this.publishBulkActivationEvents(changedUserIds, context);

    return summary;
  }

  private async publishBulkActivationEvents(userIds: string[], context: ServiceContext): Promise<void> {
    if (userIds.length === 0) return;

    const { publishNonCatalogWorkflowEvent } = await import('@alga-psa/event-bus/publishers');
    const actor = context.userId ? { actorType: 'USER' as const, actorUserId: context.userId } : undefined;
    for (const userId of userIds) {
      const occurredAt = new Date().toISOString();
      try {
        await publishNonCatalogWorkflowEvent({
          eventType: 'USER_UPDATED',
          payload: {
            userId,
            changedFields: ['is_inactive'],
            actorUserId: context.userId,
            updatedAt: occurredAt,
          },
          ctx: { tenantId: context.tenant, occurredAt, actor },
          idempotencyKey: `user_bulk_activation:${userId}:${occurredAt}`,
        });
      } catch (error) {
        logger.error('Bulk user (de)activation: USER_UPDATED event could not be published', {
          user_id: userId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  }

  /**
   * ====================================
   * ANALYTICS & REPORTING
   * ====================================
   */

  /**
   * Get user statistics
   */
  async getUserStats(
    context: ServiceContext,
    options: { includeNonInteractive?: boolean } = {}
  ): Promise<UserStatsResponse> {
    await this.ensurePermission(context, 'user', 'read');
    
    const { knex } = await this.getKnex();

    const includeNonInteractive = options.includeNonInteractive === true;
    const db = tenantDb(knex, context.tenant);
    const usersByRoleQuery = this.restrictToInteractiveUsers(db.table('users as u'), includeNonInteractive, 'u.user_type');
    db.tenantJoin(usersByRoleQuery, 'user_roles as ur', 'u.user_id', 'ur.user_id');
    db.tenantJoin(usersByRoleQuery, 'roles as r', 'ur.role_id', 'r.role_id');

    const [
      totalStats,
      typeStats,
      roleStats,
      securityStats,
      activityStats
    ] = await Promise.all([
      // Total and active/inactive counts
      this.restrictToInteractiveUsers(this.buildTenantScopedQuery(knex, context), includeNonInteractive)
        .select(
          knex.raw('COUNT(*) as total_users'),
          knex.raw('COUNT(CASE WHEN is_inactive = false THEN 1 END) as active_users'),
          knex.raw('COUNT(CASE WHEN is_inactive = true THEN 1 END) as inactive_users')
        )
        .first(),

      // Users by type
      this.restrictToInteractiveUsers(this.buildTenantScopedQuery(knex, context), includeNonInteractive)
        .groupBy('user_type')
        .select('user_type', knex.raw('COUNT(*) as count')),

      // Users by role
      usersByRoleQuery
        .groupBy('r.role_name')
        .select('r.role_name', knex.raw('COUNT(DISTINCT u.user_id) as count')),

      // Security stats
      this.restrictToInteractiveUsers(this.buildTenantScopedQuery(knex, context), includeNonInteractive)
        .select(
          knex.raw('COUNT(CASE WHEN two_factor_enabled = true THEN 1 END) as users_with_2fa'),
          knex.raw('COUNT(*) as users_without_avatar') // Stub for now since image column might not exist
        )
        .first(),

      // Activity stats (last 30 days) - stub for now
      Promise.resolve({
        recent_logins: 0,
        total_logins: 0
      })
    ]);

    // Calculate users who never logged in - stub for now
    const neverLoggedIn = parseInt(totalStats.total_users) - (activityStats?.recent_logins || 0);

    return {
      total_users: parseInt(totalStats.total_users as string),
      active_users: parseInt(totalStats.active_users as string),
      inactive_users: parseInt(totalStats.inactive_users as string),
      users_by_type: typeStats.reduce((acc: any, row: any) => {
        acc[row.user_type] = parseInt(row.count);
        return acc;
      }, {}),
      users_by_role: roleStats.reduce((acc: any, row: any) => {
        acc[row.role_name] = parseInt(row.count);
        return acc;
      }, {}),
      users_with_2fa: parseInt(securityStats.users_with_2fa as string),
      users_without_avatar: parseInt(securityStats.users_without_avatar as string),
      recent_logins: typeof activityStats?.recent_logins === 'number' ? activityStats.recent_logins : parseInt(activityStats?.recent_logins as string || '0'),
      never_logged_in: neverLoggedIn
    };
  }

  /**
   * Get user activity logs
   */
  async getUserActivityLogs(
    filters: UserActivityFilter,
    context: ServiceContext,
    page: number = 1,
    limit: number = 25
  ): Promise<ListResult<UserActivityLog>> {
    await this.ensurePermission(context, 'user', 'read');
    
    // TODO: Implement when user_activity_logs table is created
    // For now, return empty results
    return {
      data: [],
      total: 0
    };
  }

  /**
   * Get user permissions (method alias for controller)
   */
  async getUserPermissions(userId: string, context: ServiceContext): Promise<string[]> {
    await this.ensurePermission(context, 'user', 'read');
    
    const user = await this.getById(userId, context, {
      includePermissions: true,
      includeRoles: true
    });

    if (!user) {
      throw new NotFoundError('User not found');
    }

    return user.permissions || [];
  }

  /**
   * Get user activity (method alias for getUserActivityLogs)
   */
  async getUserActivity(
    filters: UserActivityFilter,
    context: ServiceContext,
    page: number = 1,
    limit: number = 25
  ): Promise<ListResult<UserActivityLog>> {
    return this.getUserActivityLogs(filters, context, page, limit);
  }

  /**
   * ====================================
   * AVATAR MANAGEMENT
   * ====================================
   */

  /**
   * Upload user avatar
   */
  async uploadAvatar(
    userId: string,
    file: File,
    context: ServiceContext
  ): Promise<{ success: boolean; message: string; avatarUrl?: string }> {
    // Users can upload their own avatar, or admins can upload for any user
    if (userId !== context.userId) {
      await this.ensurePermission(context, 'user', 'update');
    }

    const uploadResult = await uploadEntityImage(
      'user',
      userId,
      file,
      context.userId,
      context.tenant,
      'user_avatar',
      true
    );

    if (!uploadResult.success) {
      return { 
        success: false, 
        message: uploadResult.message || 'Failed to upload avatar' 
      };
    }

    return {
      success: true,
      message: 'Avatar uploaded successfully',
      avatarUrl: uploadResult.imageUrl || undefined
    };
  }

  /**
   * Delete user avatar
   */
  async deleteAvatar(
    userId: string,
    context: ServiceContext
  ): Promise<{ success: boolean; message: string }> {
    // Users can delete their own avatar, or admins can delete for any user
    if (userId !== context.userId) {
      await this.ensurePermission(context, 'user', 'update');
    }

    const deleteResult = await deleteEntityImage(
      'user',
      userId,
      context.userId,
      context.tenant
    );

    return {
      success: deleteResult.success,
      message: deleteResult.message || (deleteResult.success ? 'Avatar deleted successfully' : 'Failed to delete avatar')
    };
  }

  /**
   * ====================================
   * HELPER METHODS
   * ====================================
   */

  /**
   * Non-interactive principals (e.g. service) are excluded from every user
   * listing, search and statistic unless the caller opts in with
   * includeNonInteractive. An explicit user_type filter is AND-ed with this, so
   * a 'service' filter only matches when includeNonInteractive is set.
   */
  private restrictToInteractiveUsers(
    query: Knex.QueryBuilder,
    includeNonInteractive: boolean,
    column: string = 'user_type'
  ): Knex.QueryBuilder {
    return includeNonInteractive ? query : query.whereIn(column, [...INTERACTIVE_USER_TYPES]);
  }

  /**
   * Enhanced user query with joins for roles and other data
   */
  private buildEnhancedUserQuery(knex: Knex, context: ServiceContext): Knex.QueryBuilder {
    return this.buildTenantScopedQuery(knex, context)
      .select(USER_RESPONSE_COLUMNS);
  }

  /**
   * Apply user-specific filters
   */
  private applyUserFilters(
    knex: Knex,
    query: Knex.QueryBuilder,
    filters: UserFilterData,
    context: ServiceContext
  ): Knex.QueryBuilder {
    const db = tenantDb(knex, context.tenant);

    Object.entries(filters).forEach(([key, value]) => {
      if (value === undefined || value === null) return;

      switch (key) {
        case 'username':
          query.whereILike('username', `%${value}%`);
          break;
        case 'first_name':
          query.whereILike('first_name', `%${value}%`);
          break;
        case 'last_name':
          query.whereILike('last_name', `%${value}%`);
          break;
        case 'email':
          query.whereILike('email', `%${value}%`);
          break;
        case 'phone':
          query.whereILike('phone', `%${value}%`);
          break;
        case 'user_type':
          query.where('user_type', value);
          break;
        case 'is_inactive':
          query.where('is_inactive', value);
          break;
        case 'two_factor_enabled':
          query.where('two_factor_enabled', value);
          break;
        case 'is_google_user':
          query.where('is_google_user', value);
          break;
        case 'has_avatar':
          if (value) {
            query.whereNotNull('icon');
          } else {
            query.whereNull('icon');
          }
          break;
        case 'timezone':
          query.where('timezone', value);
          break;
        case 'contact_id':
          query.where('contact_id', value);
          break;
        case 'client_id':
          db.tenantJoin(query, 'contacts', 'users.contact_id', 'contacts.contact_name_id');
          query.where('contacts.client_id', value);
          break;
        case 'role_id':
          db.tenantJoin(query, 'user_roles', 'users.user_id', 'user_roles.user_id');
          query.where('user_roles.role_id', value);
          break;
        case 'role_name':
          db.tenantJoin(query, 'user_roles', 'users.user_id', 'user_roles.user_id');
          db.tenantJoin(query, 'roles', 'user_roles.role_id', 'roles.role_id');
          query.where('roles.role_name', value);
          break;
        case 'team_id':
          db.tenantJoin(query, 'team_members', 'users.user_id', 'team_members.user_id');
          query.where('team_members.team_id', value);
          break;
        case 'search':
          query.where(subQuery => {
            this.searchableFields.forEach((field, index) => {
              if (index === 0) {
                subQuery.whereILike(field, `%${value}%`);
              } else {
                subQuery.orWhereILike(field, `%${value}%`);
              }
            });
          });
          break;
        case 'created_from':
          query.where('created_at', '>=', value);
          break;
        case 'created_to':
          query.where('created_at', '<=', value);
          break;
        case 'updated_from':
          query.where('updated_at', '>=', value);
          break;
        case 'updated_to':
          query.where('updated_at', '<=', value);
          break;
      }
    });

    return query;
  }

  /**
   * Enhance users with additional details
   */
  private async enhanceUsersWithDetails(
    users: IUser[],
    context: ServiceContext,
    options: {
      includeRoles?: boolean;
      includeTeams?: boolean;
      includePermissions?: boolean;
      includePreferences?: boolean;
      includeStats?: boolean;
      includeAvatar?: boolean;
      includeHateoas?: boolean;
    } = {},
    trx?: Knex.Transaction
  ): Promise<UserWithFullDetails[]> {
    const db = trx ?? (await this.getKnex()).knex;

    const enhancedUsers: UserWithFullDetails[] = [];

    for (const user of users) {
      let enhancedUser: UserWithFullDetails = { ...sanitizeUserForResponse(user), roles: [] };

      // Include roles
      if (options.includeRoles) {
        try {
          enhancedUser.roles = await User.getUserRoles(db, user.user_id);
        } catch (error) {
          logger.error(`Error fetching roles for user ${user.user_id}:`, error);
          enhancedUser.roles = [];
        }
      }

      // Include teams
      if (options.includeTeams) {
        try {
          enhancedUser.teams = await this.getUserTeams(user.user_id, context);
        } catch (error) {
          logger.error(`Error fetching teams for user ${user.user_id}:`, error);
          enhancedUser.teams = [];
        }
      }

      // Include permissions
      if (options.includePermissions) {
        try {
          const rolesWithPermissions = await User.getUserRolesWithPermissions(db, user.user_id);
          const permissions = new Set<string>();
          
          rolesWithPermissions.forEach(role => {
            role.permissions?.forEach(permission => {
              permissions.add(`${permission.resource}:${permission.action}`);
            });
          });
          
          enhancedUser.permissions = Array.from(permissions);
        } catch (error) {
          logger.error(`Error fetching permissions for user ${user.user_id}:`, error);
          enhancedUser.permissions = [];
        }
      }

      // Include preferences
      if (options.includePreferences) {
        try {
          enhancedUser.preferences = await this.getUserPreferences(user.user_id, context);
        } catch (error) {
          logger.error(`Error fetching preferences for user ${user.user_id}:`, error);
          enhancedUser.preferences = {};
        }
      }

      // Include avatar
      if (options.includeAvatar) {
        try {
          enhancedUser.avatarUrl = await getUserAvatarUrl(user.user_id, context.tenant);
        } catch (error) {
          logger.error(`Error fetching avatar for user ${user.user_id}:`, error);
          enhancedUser.avatarUrl = null;
        }
      }

      // Include HATEOAS links
      if (options.includeHateoas) {
        const baseUrl = '/api/v1';
        const links = generateResourceLinks('users', user.user_id, baseUrl, ['read', 'update', 'delete']);
        
        // Add specific user action links
        links.roles = { href: `${baseUrl}/users/${user.user_id}/roles`, method: 'GET', rel: 'related' };
        links.teams = { href: `${baseUrl}/users/${user.user_id}/teams`, method: 'GET', rel: 'related' };
        links.preferences = { href: `${baseUrl}/users/${user.user_id}/preferences`, method: 'GET', rel: 'related' };
        links.avatar = { href: `${baseUrl}/users/${user.user_id}/avatar`, method: 'GET', rel: 'related' };
        links.permissions = { href: `${baseUrl}/users/${user.user_id}/permissions`, method: 'GET', rel: 'related' };
        
        enhancedUser._links = links;
      }

      enhancedUsers.push(enhancedUser);
    }

    return enhancedUsers;
  }

  /**
   * Ensure user has required permission
   */
  private async ensurePermission(
    context: ServiceContext,
    resource: string,
    action: string,
    trx?: Knex.Transaction
  ): Promise<void> {
    // Validate system context if using zero UUID
    try {
      validateSystemContext(context);
    } catch (error) {
      logger.error('Invalid system context detected', { 
        error, 
        userId: context.userId,
        resource,
        action 
      });
      throw new ForbiddenError('Invalid system context');
    }

    // If validated as system context, bypass permission checks
    if (context.userId === '00000000-0000-0000-0000-000000000000') {
      return;
    }

    const { knex } = await this.getKnex();
    const db = trx || knex;
    
    const hasPermissionResult = await this.hasContextPermission(context, resource, action, db);
    
    if (!hasPermissionResult) {
      throw new ForbiddenError(`Permission denied: Cannot ${action} ${resource}`);
    }
  }

  /**
   * Context-aware permission check (mechanism E): when the request acts on behalf of a user
   * through a principal (`viaPrincipalUserId`), BOTH the effective user and the principal must
   * hold the permission — the same intersection as hasApiContextPermission.
   */
  private async hasContextPermission(
    context: ServiceContext,
    resource: string,
    action: string,
    db: Knex | Knex.Transaction,
  ): Promise<boolean> {
    const effective = context.user || { user_id: context.userId, tenant: context.tenant };
    if (!(await hasPermission(effective, resource, action, db))) return false;
    if (!context.viaPrincipalUserId || context.viaPrincipalUserId === context.userId) return true;
    const principal = await tenantDb(db, context.tenant)
      .table('users')
      .where({ user_id: context.viaPrincipalUserId })
      .first();
    // An unknown or inactive principal holds nothing.
    if (!principal || principal.is_inactive) return false;
    return hasPermission(principal, resource, action, db);
  }

  /**
   * Validate user data
   */
  private validateUserData(userData: CreateUserData): void {
    if (!userData.username || userData.username.length < 3) {
      throw new Error('Username must be at least 3 characters long');
    }

    if (!userData.email || !userData.email.includes('@')) {
      throw new Error('Valid email is required');
    }

    if (!userData.password || userData.password.length < 8) {
      throw new Error('Password must be at least 8 characters long');
    }

    // Add more validation rules as needed
  }

  /**
   * Create default user preferences
   */
  private async createDefaultUserPreferences(
    userId: string,
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    const defaultPreferences = {
      theme: 'light',
      language: 'en',
      timezone: 'UTC',
      notifications_email: true,
      notifications_browser: true,
      dashboard_layout: 'default'
    };

    for (const [settingName, settingValue] of Object.entries(defaultPreferences)) {
      await tenantDb(trx, context.tenant).table('user_preferences').insert({
        user_id: userId,
        setting_name: settingName,
        setting_value: JSON.stringify(settingValue),
        tenant: context.tenant,
        updated_at: new Date()
      });
    }
  }

  /**
   * Log user activity
   */
  private async logUserActivity(
    activity: UserActivityLog,
    context: ServiceContext,
    trx?: Knex.Transaction
  ): Promise<void> {
    // TODO: Implement user activity logging when table is created
    // For now, just log to console
    logger.info('User activity:', activity);
  }
}
