'use server';

import User from '@alga-psa/db/models/user';
import {
  DeletionValidationResult,
  IUser,
  isClientUserType,
  isInteractiveUserType,
  isLicensedUserType,
  isManagedRoleOwnershipError,
  isMspPrincipalUserType,
} from '@alga-psa/types';
import { revalidatePath } from 'next/cache';
import { assertClientPortalContactAvailable, authorizeRoleAssignment, lockClientPortalMutations, addUserRoles, assertSeatTechnicianWrite, assertUserRoleFloor, createTenantKnex, isSeatTechnicianGuardError, isUserRoleFloorError, isUserRoleFloorRejected, recordTicketAssigneeChange, resolveInitialPortalRoleId, setUserRoles, tenantDb, UserRoleFloorError, type UserRoleFloorViolation } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';
import { withAdminTransaction, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { isEnterprise } from '@alga-psa/core';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { hashPassword } from '@alga-psa/core/encryption';
import UserPreferences from '@alga-psa/db/models/userPreferences';
import { ListViewModel } from '@alga-psa/list-views/models/listViewModel';
import { getUserAvatarUrl } from '@alga-psa/user-composition/lib/avatarUtils';
import { uploadEntityImage, deleteEntityImage } from '@alga-psa/storage';
import { isActiveInAnotherTenant } from '../../lib/activeInAnotherTenant';
import { hasPermission, throwPermissionError } from '@alga-psa/user-composition/lib/permissions';
import { getUserRoles } from '@alga-psa/user-composition/actions/userQueryActions';
import logger from '@alga-psa/core/logger';
import { validateStorableTimeZone } from '@alga-psa/core/timeZones';
import { assertCoManagedSeatCapacity, CoManagedAdmissionError } from '@alga-psa/licensing';
import { admitInternalUserSeat, assertInternalUserSeatsWithinLimit, isInternalUserLicenseLimitRejected, lockInternalUserSeats, type InternalUserLicenseLimitResult, type InternalUserLicenseLimitCode } from '../../lib/internalUserLicenseGuard';
import { withAuth, withOptionalAuth } from '@alga-psa/auth';
import type { ActionResultMessageKey } from '@alga-psa/ui/lib/errorHandling';
import { publishNonCatalogWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { prepareTicketResourceReassignment } from "@alga-psa/db/reassignTicketResources";
import { applySystemTaskPatch } from '@alga-psa/shared/lib/projects/projectTaskWriteCore';
import { ticketStatusClockPatch } from '@alga-psa/shared/lib/ticketStatusClock';
import { dropTicketTeamOnUnassignment } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import {
  sanitizeUserForResponse,
  USER_RESPONSE_FIELD_NAMES,
  type SafeApiUser
} from '../../services/userResponseSanitizer';

const USER_TENANT_DISCOVERY = 'tenant-discovery';

interface ActionResult {
  success: boolean;
  message?: string;
  error?: string;
}

/** The i18n key each role-floor refusal reports; see assertUserRoleFloor. */
function userRoleFloorMessageKey(violation: UserRoleFloorViolation): string {
  return violation === 'last_msp_admin'
    ? 'msp/settings:errors.roles.lastMspAdmin'
    : 'msp/settings:errors.roles.lastRole';
}

/**
 * A password-change outcome. `messageKey` is the localization seam: `withAuth`
 * rewrites `error` into the caller's locale before the payload reaches the
 * client, so the three password forms keep rendering `result.error` unchanged.
 */
export type PasswordChangeResult = {
  success: boolean;
  error?: string;
} & ActionResultMessageKey;

export type AddUserErrorCode =
  | 'ROLE_REQUIRED'
  | 'INVALID_ROLE'
  | 'ROLE_MSP_NOT_ALLOWED_FOR_CLIENT'
  | 'ROLE_CLIENT_NOT_ALLOWED_FOR_MSP'
  | 'EMAIL_ALREADY_EXISTS'
  | InternalUserLicenseLimitCode
  | CoManagedAdmissionError['code']
  | 'PERMISSION_DENIED'
  | 'USER_CREATE_FAILED';

type AddUserResult =
  | { success: true; user: SafeApiUser }
  | { success: false; code: AddUserErrorCode; error: string };

export type UpdateUserErrorCode =
  | 'LAST_MSP_ADMIN'
  | 'EMAIL_ALREADY_EXISTS'
  | 'REPORTS_TO_SELF'
  | 'REPORTS_TO_CYCLE'
  | 'SCIM_MANAGED_INACTIVE'
  | 'INVALID_TIMEZONE'
  | 'INVALID_ACTIVE_STATE'
  | InternalUserLicenseLimitCode
  | CoManagedAdmissionError['code']
  | 'PERMISSION_DENIED'
  | 'USER_UPDATE_FAILED';

export type UpdateUserResult =
  | { success: true; user: SafeApiUser | null }
  | ({ success: false; code: UpdateUserErrorCode; error: string } & ActionResultMessageKey);

export type OpenWorkDisposition =
  | { action: "reassign"; assigneeId: string }
  | { action: "unassign" }
  | { action: "archive" };

export interface UserDeactivationDisposition {
  tickets: OpenWorkDisposition;
  projectTasks: OpenWorkDisposition;
}

export interface UserOpenWorkCounts {
  openTickets: number;
  openProjectTasks: number;
}

export type DeactivateUserWithDispositionResult =
  | { success: true; user: SafeApiUser | null }
  | ({
      success: false;
      code: "PERMISSION_DENIED" | "DEACTIVATION_FAILED";
      error: string;
    } & ActionResultMessageKey);

export type RegisterClientUserErrorCode =
  | 'CONTACT_NOT_FOUND'
  | 'CONTACT_INACTIVE'
  | 'EMAIL_ALREADY_EXISTS'
  | 'REGISTRATION_FAILED';

/**
 * Client portal registration result. UI consumers should map error codes to
 * translation keys under `client-portal:auth.clientRegistration.errors.*`:
 *   CONTACT_NOT_FOUND     → contactNotFound
 *   CONTACT_INACTIVE      → contactInactive
 *   EMAIL_ALREADY_EXISTS  → emailAlreadyExists
 *   REGISTRATION_FAILED   → registrationFailed
 * The English `error` field is provided as a defaultValue fallback only.
 */
export type RegisterClientUserResult =
  | { success: true }
  | { success: false; code: RegisterClientUserErrorCode; error: string };

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : '';

function maybeUserActor(currentUser: any) {
  const userId = currentUser?.user_id;
  if (typeof userId !== 'string' || !userId) return undefined;
  return { actorType: 'USER' as const, actorUserId: userId };
}

function openProjectTaskStatusMappings(
  trx: Knex.Transaction,
  tenant: string,
): Knex.QueryBuilder {
  const db = tenantDb(trx, tenant);
  const mappings = db.table("project_status_mappings as psm");
  db.tenantJoin(mappings, "statuses as s", "psm.status_id", "s.status_id", {
    type: "left",
  });
  db.tenantJoin(
    mappings,
    "standard_statuses as ss",
    "psm.standard_status_id",
    "ss.standard_status_id",
    { type: "left" },
  );
  return mappings.whereRaw(
    "COALESCE(s.is_closed, ss.is_closed, false) = false",
  );
}

async function getOpenWorkCounts(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
): Promise<UserOpenWorkCounts> {
  const db = tenantDb(trx, tenant);
  const [ticketCount, taskCount] = await Promise.all([
    db
      .table("tickets as t")
      .where("t.assigned_to", userId)
      .whereExists(
        db
          .table("statuses as s")
          .select("*")
          .whereRaw("s.status_id = t.status_id")
          .andWhere("s.is_closed", false),
      )
      .count<{ count: string }[]>("* as count")
      .first(),
    db
      .table("project_tasks as pt")
      .where("pt.assigned_to", userId)
      .whereExists(
        openProjectTaskStatusMappings(trx, tenant)
          .select("*")
          .whereRaw(
            "psm.project_status_mapping_id = pt.project_status_mapping_id",
          ),
      )
      .count<{ count: string }[]>("* as count")
      .first(),
  ]);

  return {
    openTickets: Number(ticketCount?.count ?? 0),
    openProjectTasks: Number(taskCount?.count ?? 0),
  };
}

/**
 * Mirrors prepareTicketResourceReassignment for project tasks. task_resources
 * has the same compound FK shape, so resources must be removed before the
 * primary assigned_to value changes and recreated under the replacement.
 */
async function prepareTaskResourceReassignment(
  trx: Knex.Transaction,
  tenant: string,
  taskId: string,
  currentAssignedTo: string | null,
  newAssignedTo: string | null,
): Promise<() => Promise<void>> {
  // A new query each time: a builder that ran a delete stays a delete.
  const resources = () => tenantDb(trx, tenant).table("task_resources");
  if (newAssignedTo) {
    await resources()
      .where({ task_id: taskId, additional_user_id: newAssignedTo })
      .delete();
  }

  if (!currentAssignedTo) {
    return async () => {};
  }

  const existingResources = await resources()
    .where({ task_id: taskId, assigned_to: currentAssignedTo })
    .select("*");
  if (existingResources.length === 0) {
    return async () => {};
  }

  const resourcesToRecreate = existingResources
    .filter(
      (resource: Record<string, unknown>) =>
        resource.additional_user_id !== newAssignedTo,
    )
    .map(
      ({
        assignment_id: _assignmentId,
        ...resource
      }: Record<string, unknown>) => resource,
    );

  await resources()
    .where({ task_id: taskId, assigned_to: currentAssignedTo })
    .delete();

  return async () => {
    if (!newAssignedTo || resourcesToRecreate.length === 0) {
      return;
    }
    await tenantDb(trx, tenant)
      .table("task_resources")
      .insert(
        resourcesToRecreate.map((resource: Record<string, unknown>) => ({
          ...resource,
          assigned_to: newAssignedTo,
        })),
      );
  };
}

async function requireActiveInternalAssignee(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  deactivatedUserId: string,
): Promise<void> {
  if (userId === deactivatedUserId) {
    throw new Error(
      "A user cannot be reassigned work that is being deactivated",
    );
  }

  const assignee = await tenantDb(trx, tenant)
    .table("users")
    .where({ user_id: userId, user_type: "internal", is_inactive: false })
    .first("user_id");
  if (!assignee) {
    throw new Error("The reassignment user must be an active internal user");
  }
}

async function getClosedTicketStatusId(
  trx: Knex.Transaction,
  tenant: string,
  boardId: string | null,
): Promise<string> {
  const status = await tenantDb(trx, tenant)
    .table("statuses")
    .where({ board_id: boardId, status_type: "ticket", is_closed: true })
    .orderBy("is_default", "desc")
    .orderBy("order_number", "asc")
    .first("status_id");
  if (!status?.status_id) {
    throw new Error(
      "Cannot archive ticket: its board has no closed ticket status",
    );
  }
  return status.status_id;
}

async function getClosedProjectTaskStatusMappingId(
  trx: Knex.Transaction,
  tenant: string,
  projectId: string,
  phaseId: string | null,
): Promise<string> {
  // A phase with its own mappings must stay within that mapping set. Falling
  // back to a project-default status would make the task disappear from its
  // phase board even though the foreign key itself permits the value.
  const phaseHasOwnMappings = phaseId
    ? Boolean(
        await tenantDb(trx, tenant)
          .table("project_status_mappings")
          .where({ project_id: projectId, phase_id: phaseId })
          .first("project_status_mapping_id"),
      )
    : false;
  const scopes = phaseId && phaseHasOwnMappings ? [phaseId] : [null];
  for (const scopedPhaseId of scopes) {
    const db = tenantDb(trx, tenant);
    const mappings = db
      .table("project_status_mappings as psm")
      .where("psm.project_id", projectId)
      .orderBy("psm.display_order", "asc");
    db.tenantJoin(mappings, "statuses as s", "psm.status_id", "s.status_id", {
      type: "left",
    });
    db.tenantJoin(
      mappings,
      "standard_statuses as ss",
      "psm.standard_status_id",
      "ss.standard_status_id",
      { type: "left" },
    );
    if (scopedPhaseId) {
      mappings.where("psm.phase_id", scopedPhaseId);
    } else {
      mappings.whereNull("psm.phase_id");
    }
    const status = await mappings
      .whereRaw("COALESCE(s.is_closed, ss.is_closed, false) = true")
      .first("psm.project_status_mapping_id");
    if (status?.project_status_mapping_id) {
      return status.project_status_mapping_id;
    }
  }
  throw new Error(
    "Cannot archive project task: its project has no closed task status",
  );
}

async function getSafeUserWithRoles(
  trx: Knex | Knex.Transaction,
  userId: string,
  tenant: string
): Promise<SafeApiUser | null> {
  if (!tenant) {
    throw new Error('Tenant context is required for safe user lookup');
  }

  const user = await tenantDb(trx, tenant).table('users')
    .where({ user_id: userId })
    .select(USER_RESPONSE_FIELD_NAMES)
    .first();

  if (!user) {
    return null;
  }

  const roles = await User.getUserRoles(trx, userId, tenant);
  return sanitizeUserForResponse({ ...user, roles });
}

async function findExistingUserByEmailGlobally(
  email: string,
  options?: { excludeUserId?: string; userType?: 'internal' | 'client' }
): Promise<Pick<IUser, 'user_id'> | undefined> {
  const db = await getAdminConnection();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    // Email uniqueness is scoped per user_type because the same person can
    // legitimately exist as an `internal` user in their MSP tenant *and* as a
    // `client` user in the master tenant (see tenant-provisioning flow).
    const criteria: Record<string, unknown> = { email: email.toLowerCase() };
    if (options?.userType) {
      criteria.user_type = options.userType;
    }

    let query = tenantDb(trx, USER_TENANT_DISCOVERY)
      .unscoped('users', 'global identity email uniqueness check before tenant selection')
      .where(criteria);

    if (options?.excludeUserId) {
      query = query.whereNot('user_id', options.excludeUserId);
    }

    return await query.first('user_id');
  });
}

/**
 * User management only ever acts on interactive users (internal | client).
 * Looks the target up under the tenant and throws 'User not found' for a missing
 * row or a non-interactive principal (e.g. service), failing closed.
 */
async function assertInteractiveUserTarget(
  tenant: string,
  knexOrTrx: Knex | Knex.Transaction,
  targetUserId: string
): Promise<void> {
  const target = await tenantDb(knexOrTrx, tenant).table('users')
    .where({ user_id: targetUserId })
    .first('user_type');
  // Fail closed: a missing row and a non-interactive principal look the same.
  if (!target || !isInteractiveUserType(target.user_type)) {
    throw new Error('User not found');
  }
}

/**
 * Client-portal callers may only manage client users of their own company
 * (mirrors assertCanManageClientUser in
 * packages/client-portal/src/actions/client-portal-actions/clientUserActions.ts).
 * `hasPermission(user, 'user', ...)` alone is not sufficient: the client
 * portal 'Admin' role holds client-flagged user management permissions, and
 * the MSP middleware user_type gate does not apply to server actions.
 * Internal callers are unaffected (RBAC-gated by the callers). Throws on
 * denial.
 */
async function assertPortalUserManagementScope(
  currentUser: IUser,
  tenant: string,
  knexOrTrx: Knex | Knex.Transaction,
  targetUserId: string
): Promise<void> {
  if (isMspPrincipalUserType(currentUser.user_type)) {
    return;
  }

  if (!currentUser.contact_id) {
    throw new Error('Permission denied: Client portal admin access is required');
  }

  const scopedDb = tenantDb(knexOrTrx, tenant);

  const targetUser = await scopedDb.table('users')
    .where({ user_id: targetUserId, user_type: 'client' })
    .select('contact_id')
    .first();

  if (!targetUser) {
    throw new Error('User not found');
  }

  const [actorContact, targetContact] = await Promise.all([
    scopedDb.table('contacts')
      .where({ contact_name_id: currentUser.contact_id })
      .select('client_id', 'is_client_admin')
      .first(),
    targetUser.contact_id
      ? scopedDb.table('contacts')
          .where({ contact_name_id: targetUser.contact_id })
          .select('client_id')
          .first()
      : Promise.resolve(undefined),
  ]);

  if (!actorContact?.is_client_admin || !actorContact.client_id) {
    throw new Error('Permission denied: Client portal admin access is required');
  }

  if (!targetContact?.client_id || targetContact.client_id !== actorContact.client_id) {
    throw new Error('Permission denied: Cannot manage users for another client');
  }
}

/**
 * Check if an email exists globally across all tenants. Optionally scope the
 * check to a specific user_type — internal/client users with the same email
 * are allowed by design (tenant provisioning creates both).
 */
export const checkEmailExistsGlobally = withAuth(async (
  user,
  _ctx,
  email: string,
  userType?: 'internal' | 'client'
): Promise<boolean | ActionResult> => {
  try {
    const db = await getAdminConnection();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'user', 'read', trx)) {
        throwPermissionError('check email existence');
      }

      const criteria: Record<string, unknown> = { email: email.toLowerCase() };
      if (userType) {
        criteria.user_type = userType;
      }

      const existingUser = await tenantDb(trx, USER_TENANT_DISCOVERY)
        .unscoped('users', 'global identity email uniqueness check before tenant selection')
        .where(criteria)
        .first('user_id');
      return !!existingUser;
    });
  } catch (error) {
    logger.error('Error checking email existence globally:', error);
    const message = getErrorMessage(error);
    if (message.startsWith('Permission denied:')) {
      return { success: false, error: message };
    }
    const dbError = error as { code?: string };
    if (dbError?.code === '22P02') {
      return { success: false, error: 'The selected user type or email check input is invalid. Please refresh and try again.' };
    }
    throw error;
  }
});

export const addUser = withAuth(async (
  user,
  { tenant },
  userData: {
    firstName: string;
    lastName: string;
    email: string;
    password: string;
    roleId?: string;
    userType?: 'internal' | 'client';
    contactId?: string;
    reportsTo?: string;
  }
): Promise<AddUserResult> => {
  try {
    const {knex: db} = await createTenantKnex();

    const result = await withTransaction(db, async (trx: Knex.Transaction): Promise<AddUserResult> => {
      if (!await hasPermission(user, 'user', 'create', trx)) {
        throwPermissionError('create user');
      }

      // Only interactive person types can be created here; 'internal' is the
      // backward-compatible default when no type is supplied. Anything else
      // (including 'service') is rejected rather than mapped to a person type.
      const requestedUserType: unknown = userData.userType ?? 'internal';
      if (requestedUserType !== 'internal' && requestedUserType !== 'client') {
        return { success: false, code: 'USER_CREATE_FAILED', error: 'Invalid user type' };
      }
      const newUserType: 'internal' | 'client' = requestedUserType;
      await lockClientPortalMutations(trx, tenant);

      if (!userData.roleId) {
        return { success: false, code: 'ROLE_REQUIRED', error: 'Role is required' };
      }

      // Validate that the role exists
      const role = await tenantDb(trx, tenant).table('roles')
        .where({ role_id: userData.roleId })
        .first();

      if (!role) {
        return { success: false, code: 'INVALID_ROLE', error: 'Invalid role' };
      }

      // Validate role matches user type
      const isClientUser = isClientUserType(newUserType);
      if (isClientUser && !role.client) {
        return {
          success: false,
          code: 'ROLE_MSP_NOT_ALLOWED_FOR_CLIENT',
          error: 'Cannot assign MSP role to client portal user',
        };
      }
      if (!isClientUser && !role.msp) {
        return {
          success: false,
          code: 'ROLE_CLIENT_NOT_ALLOWED_FOR_MSP',
          error: 'Cannot assign client portal role to MSP user',
        };
      }

      // Shared role-assignment policy: the creator may only grant a role they could assign to
      // an existing user (security_settings:update, or a delegated subset of their own access).
      // Every caller here is a signed-in user; the no-actor flows do not come through this action.
      const roleDecision = await authorizeRoleAssignment(trx, tenant, { userId: user.user_id }, [userData.roleId]);
      if (!roleDecision.allowed) {
        throwPermissionError('create user', 'You cannot assign a role with more access than you hold');
      }

      // Check if email already exists globally for this user_type. Internal
      // and client users may share an email by design.
      const emailExists = await findExistingUserByEmailGlobally(userData.email, {
        userType: newUserType,
      });
      if (emailExists) {
        return {
          success: false,
          code: 'EMAIL_ALREADY_EXISTS',
          error: 'A user with this email address already exists',
        };
      }

      // Admit the seat for MSP (internal) users: co-managed allocation gate or
      // the ordinary/solo/appliance limit, in the same transaction as the insert.
      let admission: InternalUserLicenseLimitResult | null = null;
      if (isLicensedUserType(newUserType)) {
        admission = await admitInternalUserSeat(trx, tenant, { email: userData.email, kind: 'user' });
        if (isInternalUserLicenseLimitRejected(admission)) {
          return { success: false, code: admission.code, error: admission.error };
        }
      }

      await assertClientPortalContactAvailable(trx, tenant, newUserType, userData.contactId);
      const [newUser] = await tenantDb(trx, tenant).table('users')
        .insert({
          first_name: userData.firstName,
          last_name: userData.lastName,
          email: userData.email.toLowerCase(), // Store email in lowercase for consistency
          username: userData.email.toLowerCase(),
          is_inactive: false,
          hashed_password: await hashPassword(userData.password),
          tenant: tenant || undefined,
          user_type: newUserType,
          contact_id: userData.contactId || undefined,
          reports_to: userData.reportsTo || undefined
        }).returning(USER_RESPONSE_FIELD_NAMES);

      if (isLicensedUserType(newUserType)) {
        await assertInternalUserSeatsWithinLimit(trx, tenant, admission);
      }

      // For a client-portal user the role decides contacts.is_client_admin from
      // here on; the flag the contact carried was only the invitation pre-seed.
      // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
      await addUserRoles(trx, tenant, newUser.user_id, [userData.roleId]);

      // Mark that the user hasn't reset their initial password
      await UserPreferences.upsert(trx, {
        user_id: newUser.user_id,
        setting_name: 'has_reset_password',
        setting_value: false,
        updated_at: new Date()
      });

      revalidatePath('/settings');
      const safeUser = await getSafeUserWithRoles(trx, newUser.user_id, tenant);
      return {
        success: true,
        user: safeUser || sanitizeUserForResponse({ ...newUser, roles: [] })
      };
    });

    if (result.success) {
      const occurredAt = new Date().toISOString();
      await publishNonCatalogWorkflowEvent({
        eventType: 'USER_CREATED',
        payload: {
          userId: result.user.user_id,
          userType: result.user.user_type,
          email: result.user.email,
          actorUserId: user.user_id,
          createdAt: occurredAt,
        },
        ctx: { tenantId: tenant, occurredAt, actor: maybeUserActor(user) },
        idempotencyKey: `user_created:${result.user.user_id}:${occurredAt}`,
      });
    }

    return result;
  } catch (error: unknown) {
    logger.error('Error adding user:', error);
    if (error instanceof CoManagedAdmissionError) {
      return { success: false, code: error.code, error: error.message };
    }
    const message = getErrorMessage(error);
    if (message.startsWith('Permission denied:')) {
      return { success: false, code: 'PERMISSION_DENIED', error: message };
    }
    if (message.startsWith('Tenant not found:')) {
      return {
        success: false,
        code: 'USER_CREATE_FAILED',
        error: 'Tenant not found. Please refresh and try again.',
      };
    }
    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '23505') {
      return {
        success: false,
        code: 'EMAIL_ALREADY_EXISTS',
        error: 'A user with this email address already exists',
      };
    }
    if (dbError?.code === '23503' || dbError?.code === '22P02') {
      return {
        success: false,
        code: 'USER_CREATE_FAILED',
        error: 'One of the selected user values is invalid or no longer exists. Please refresh and try again.',
      };
    }
    if (dbError?.code === '23502') {
      return {
        success: false,
        code: 'USER_CREATE_FAILED',
        error: `Missing required user field${dbError.column ? `: ${dbError.column}` : ''}.`,
      };
    }
    throw error;
  }
});

export const deleteUser = withAuth(async (
  user,
  { tenant },
  userId: string
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> => {
  try {
    const {knex: db} = await createTenantKnex();

    const assignedClient = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'user', 'delete', trx)) {
        throwPermissionError('delete user');
      }

      // Client-portal callers may only delete client users of their own
      // company; internal callers are gated by the RBAC check above.
      await assertPortalUserManagementScope(user, tenant, trx, userId);
      await assertInteractiveUserTarget(tenant, trx, userId);

      return await tenantDb(trx, tenant).table('clients')
        .where({ account_manager_id: userId })
        .first();
    });

    if (assignedClient) {
      return {
        success: false,
        canDelete: false,
        code: 'DEPENDENCIES_EXIST',
        message: 'Cannot delete user: Assigned as account manager to one or more clients. Please reassign first.',
        dependencies: [],
        alternatives: []
      };
    }

    if (user.user_id === userId) {
      return {
        success: false,
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: 'Users cannot delete themselves.',
        dependencies: [],
        alternatives: []
      };
    }

    const result = await deleteEntityWithValidation('user', userId, db, tenant, async (trx, tenantId) => {
      const actorId = user.user_id;
      const tenantScopedTable = (table: string) => tenantDb(trx, tenantId).table(table);

      // Deleting the last active MSP admin would leave the tenant unrepairable.
      // Runs in the deletion transaction, so the refusal rolls the delete back.
      const floor = await assertUserRoleFloor(trx, tenantId, { kind: 'delete_user', userId });
      if (isUserRoleFloorRejected(floor)) {
        throw new UserRoleFloorError(floor.message, floor.violation);
      }

      // Citus does not enforce ON DELETE SET NULL / CASCADE on distributed
      // tables, so every FK pointing at users(tenant, user_id) must be
      // cleared explicitly here regardless of what the migration declared.

      // ── Self-FK on users ──────────────────────────────────────────────
      await tenantDb(trx, tenantId).table('users')
        .where({ reports_to: userId })
        .update({ reports_to: null });

      // ── Audit / owner columns (nullable) → SET NULL ───────────────────
      const nullColumns: ReadonlyArray<readonly [string, string]> = [
        ['boards', 'default_assigned_to'],
        ['boards', 'manager_user_id'],
        ['workflow_tasks', 'completed_by'],
        ['comments', 'user_id'],
        ['client_contracts', 'assigned_to'],
        ['client_contracts', 'last_action_by'],
        ['contract_pricing_schedules', 'created_by'],
        ['contract_pricing_schedules', 'updated_by'],
        ['contract_template_pricing_schedules', 'created_by'],
        ['contract_template_pricing_schedules', 'updated_by'],
        ['contract_template_price_sets', 'created_by'],
        ['contract_template_price_sets', 'updated_by'],
        ['escalation_managers', 'manager_user_id'],
        ['external_files', 'deleted_by_id'],
        ['external_tax_imports', 'imported_by'],
        ['invoice_template_assignments', 'created_by'],
        ['project_tasks', 'assigned_to'],
        ['projects', 'assigned_to'],
        ['quote_activities', 'performed_by'],
        ['quote_decisions', 'actor_user_id'],
        ['quote_document_template_assignments', 'created_by'],
        ['quote_items', 'created_by'],
        ['quote_items', 'updated_by'],
        ['quotes', 'accepted_by'],
        ['quotes', 'created_by'],
        ['quotes', 'updated_by'],
        ['service_categories', 'created_by'],
        ['service_categories', 'updated_by'],
        ['sla_audit_log', 'triggered_by'],
        ['statuses', 'created_by'],
        ['tag_mappings', 'created_by'],
        ['task_resources', 'additional_user_id'],
        ['ticket_resources', 'additional_user_id'],
        ['time_entries', 'created_by'],
        ['time_entries', 'updated_by'],
        ['time_sheets', 'approved_by'],
        ['authorization_bundles', 'created_by'],
        ['authorization_bundles', 'updated_by'],
        ['authorization_bundle_revisions', 'created_by'],
        ['authorization_bundle_revisions', 'updated_by'],
        ['authorization_bundle_revisions', 'published_by'],
        ['authorization_bundle_assignments', 'created_by'],
        ['authorization_bundle_assignments', 'updated_by'],
        ['authorization_bundle_rules', 'created_by'],
        ['calendars', 'created_by'],
        ['calendar_shares', 'created_by'],
      ];
      for (const [table, column] of nullColumns) {
        await tenantScopedTable(table)
          .where({ [column]: userId })
          .update({ [column]: null });
      }

      // ── Audit columns (NOT NULL) → reassign to deleting actor ─────────
      // The row holds content other users still see (documents, lookups,
      // history). Reassigning preserves the row; the audit trail loses
      // some fidelity but no data is lost.
      const reassignColumns: ReadonlyArray<readonly [string, string]> = [
        ['asset_associations', 'created_by'],
        ['asset_document_associations', 'created_by'],
        ['asset_history', 'changed_by'],
        ['asset_maintenance_history', 'performed_by'],
        ['asset_maintenance_schedules', 'created_by'],
        ['asset_service_history', 'performed_by'],
        ['asset_ticket_associations', 'created_by'],
        ['categories', 'created_by'],
        ['document_content', 'created_by_id'],
        ['document_content', 'updated_by_id'],
        ['documents', 'created_by'],
        ['external_files', 'uploaded_by_id'],
        ['impacts', 'created_by'],
        ['priorities', 'created_by'],
        ['severities', 'created_by'],
        ['urgencies', 'created_by'],
        ['project_templates', 'created_by'],
        ['tenant_telemetry_settings', 'updated_by'],
      ];
      for (const [table, column] of reassignColumns) {
        await tenantScopedTable(table)
          .where({ [column]: userId })
          .update({ [column]: actorId });
      }

      // ── Named list views ──────────────────────────────────────────────
      // Private views go with the user; shared views pass to the deleting
      // admin so the team keeps them. owner_user_id is NOT NULL, so this
      // must run before the user row goes.
      await ListViewModel.handOverForDeletedUser(trx, tenantId, userId, actorId);

      // ── User-scoped rows → DELETE ─────────────────────────────────────
      // Rows that have no meaning without the user.
      const deleteByUserId = [
        'sessions',
        'password_reset_tokens',
        'user_notification_preferences',
        'user_internal_notification_preferences',
        'internal_notifications',
        'notification_logs',
        'mobile_push_tokens',
        'portal_domain_session_otts',
        'telemetry_consent_log',
        'calendar_providers',
        'team_members',
        'board_notification_rule_recipients',
        'board_default_watchers',
        'schedule_entry_assignees',
        'comment_reactions',
        'project_task_comment_reactions',
        'project_task_comments',
        'project_template_task_resources',
        'time_sheet_comments',
        'user_roles',
        'user_preferences',
      ];
      for (const table of deleteByUserId) {
        await tenantScopedTable(table).where({ user_id: userId }).del();
      }

      // Shared calendars: shares held by the user (polymorphic grantee, no FK),
      // then the user's personal calendar and its shares.
      await tenantScopedTable('calendar_shares')
        .where({ grantee_type: 'user', grantee_id: userId })
        .del();
      const personalCalendarIds = tenantScopedTable('calendars')
        .select('calendar_id')
        .where({ calendar_type: 'personal', owner_user_id: userId });
      await tenantScopedTable('calendar_shares')
        .whereIn('calendar_id', personalCalendarIds)
        .del();
      await tenantScopedTable('calendars')
        .where({ calendar_type: 'personal', owner_user_id: userId })
        .del();

      // import_jobs uses created_by, not user_id
      await tenantScopedTable('import_jobs').where({ created_by: userId }).del();

      // Pending invites created by this user live only in metadata JSONB
      // (no FK), so drop them explicitly — otherwise a departed admin's
      // outstanding invitations stay acceptable for up to 24h.
      await tenantScopedTable('user_invitations')
        .whereRaw("metadata->>'created_by' = ?", [userId])
        .whereNull('used_at')
        .del();

      // Activity group items must precede groups (items.group_id → groups).
      await tenantScopedTable('user_activity_group_items')
        .whereIn(
          'group_id',
          tenantScopedTable('user_activity_groups')
            .select('group_id')
            .where({ user_id: userId })
        )
        .del();
      await tenantScopedTable('user_activity_groups').where({ user_id: userId }).del();

      // ── EE-only tables (guarded) ──────────────────────────────────────
      if (isEnterprise) {
        if (await trx.schema.hasTable('platform_notification_recipients')) {
          await tenantScopedTable('platform_notification_recipients')
            .where({ user_id: userId })
            .del();
        }
        if (await trx.schema.hasTable('user_auth_accounts')) {
          await tenantScopedTable('user_auth_accounts')
            .where({ user_id: userId })
            .del();
        }
        if (await trx.schema.hasTable('chats')) {
          await tenantScopedTable('chats')
            .where({ user_id: userId })
            .update({ user_id: null });
        }
      }

      const deleted = await tenantScopedTable('users').where({ user_id: userId }).del();
      if (!deleted || deleted === 0) {
        throw new Error('User record not found or could not be deleted');
      }
    });

    revalidatePath('/settings');

    const response = {
      ...result,
      success: result.deleted === true,
      deleted: result.deleted
    };

    if (response.success) {
      const occurredAt = new Date().toISOString();
      await publishNonCatalogWorkflowEvent({
        eventType: 'USER_DELETED',
        payload: {
          userId,
          actorUserId: user.user_id,
          deletedAt: occurredAt,
        },
        ctx: { tenantId: tenant, occurredAt, actor: maybeUserActor(user) },
        idempotencyKey: `user_deleted:${userId}:${occurredAt}`,
      });
    }

    return response;
  } catch (error) {
    logger.error('Error deleting user:', error);
    const message = getErrorMessage(error);
    // Same shape (and un-localized `message`) as the other deleteUser refusals.
    if (isUserRoleFloorError(error)) {
      return {
        success: false,
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: error.message,
        dependencies: [],
        alternatives: []
      };
    }
    if (message.startsWith('Permission denied:')) {
      return {
        success: false,
        canDelete: false,
        code: 'PERMISSION_DENIED',
        message,
        dependencies: [],
        alternatives: []
      };
    }
    if (message.includes('not found')) {
      return {
        success: false,
        canDelete: false,
        code: 'NOT_FOUND',
        message: 'User not found. It may have already been deleted. Please refresh and try again.',
        dependencies: [],
        alternatives: []
      };
    }
    return {
      success: false,
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message: 'Failed to delete user',
      dependencies: [],
      alternatives: []
    };
  }
});

export const updateUser = withAuth(async (
  currentUser,
  { tenant },
  userId: string,
  userData: Partial<IUser>
): Promise<UpdateUserResult> => {
  try {
    const { knex } = await createTenantKnex();
    const result = await withTransaction(knex, async (trx): Promise<UpdateUserResult> => {
      // Permission Check: User can update their own profile OR have user:update permission
      const isOwnProfile = currentUser.user_id === userId;

      if (isOwnProfile) {
        logger.debug(`[updateUser] User ${currentUser.user_id} updating their own profile`);
      } else if (!await hasPermission(currentUser, 'user', 'update', trx)) {
        throwPermissionError('update user');
      }

      await lockClientPortalMutations(trx, tenant);
      // Match API creation/update: role-floor lock before seat state, then rows.
      // Identity changes can affect reservation association; serialize them
      // with invitation send/accept and allocation admission.
      if (userData.email !== undefined) await lockInternalUserSeats(trx, tenant);

      // Client-portal callers may only manage client users of their own
      // company (self-profile updates above are unaffected). Email changes by
      // portal callers are allowed for in-scope users, matching the
      // sanctioned portal admin flow (updateClientUser). Internal callers are
      // gated by the RBAC check above.
      if (!isOwnProfile) {
        await assertPortalUserManagementScope(currentUser, tenant, trx, userId);
        await assertInteractiveUserTarget(tenant, trx, userId);
      }

      // Defense-in-depth against mass-assignment: this generic profile-update
      // path must never set privileged identity/credential columns. Dedicated
      // flows exist for password, 2FA, and role/type/tenant changes. Without
      // this, a user updating their own profile (isOwnProfile, no permission
      // gate) could escalate by setting e.g. user_type or disabling their 2FA.
      const PROTECTED_USER_FIELDS: ReadonlyArray<keyof IUser> = [
        'tenant', 'user_type', 'hashed_password', 'two_factor_secret', 'two_factor_enabled',
      ];
      for (const field of PROTECTED_USER_FIELDS) {
        if (field in userData) {
          delete (userData as Record<string, unknown>)[field as string];
        }
      }

      // Active state is a strict boolean. Seat admission and every seat count
      // read `is_inactive = false`, while sign-in only tests truthiness, so any
      // other value (null, "false") would leave a user signed in but uncounted.
      if ('is_inactive' in userData && typeof userData.is_inactive !== 'boolean') {
        return { success: false, code: 'INVALID_ACTIVE_STATE', error: 'Active state must be true or false.' };
      }

      if (
        userData.is_inactive === false
        && isEnterprise
        && await trx.schema.hasTable('scim_user_links')
      ) {
        const upstreamInactiveLink = await tenantDb(trx, tenant).table('scim_user_links')
          .where({ user_id: userId, upstream_active: false })
          .whereNot('link_state', 'unlinked')
          .first();
        if (upstreamInactiveLink) {
          return {
            success: false,
            code: 'SCIM_MANAGED_INACTIVE',
            error: 'This user is inactive in the connected directory. Reactivate them upstream or unlink SCIM management first.',
          };
        }
      }

      // If user is being deactivated, clear default_assigned_to on boards
      if (userData.is_inactive === true) {
        const floor = await assertUserRoleFloor(trx, tenant, { kind: 'deactivate_user', userId });
        if (isUserRoleFloorRejected(floor)) {
          return {
            success: false,
            code: 'LAST_MSP_ADMIN',
            error: floor.message,
            messageKey: userRoleFloorMessageKey(floor.violation),
          };
        }

        await tenantDb(trx, tenant).table('boards')
          .where({ default_assigned_to: userId })
          .update({ default_assigned_to: null });
      }

      if (userData.reports_to !== undefined) {
        if (userData.reports_to === userId) {
          return {
            success: false,
            code: 'REPORTS_TO_SELF',
            error: 'reports_to cannot reference the user itself',
          };
        }

        if (userData.reports_to) {
          const wouldCreateCycle = await User.isInReportsToChain(trx, userId, userData.reports_to);
          if (wouldCreateCycle) {
            return {
              success: false,
              code: 'REPORTS_TO_CYCLE',
              error: 'reports_to would create a circular reporting chain',
            };
          }
        }
      }

      let normalizedUserData = userData;

      // The email uniqueness check, the timezone change check and the
      // reactivation seat check all need the stored row, so read it once.
      const timezoneProvided = 'timezone' in userData && userData.timezone !== undefined;
      const existing = (userData.email || timezoneProvided || 'is_inactive' in userData)
        ? await tenantDb(trx, tenant).table('users')
            .where({ user_id: userId })
            .select('email', 'user_type', 'timezone', 'is_inactive', 'user_id')
            .first()
        : undefined;

      if (timezoneProvided) {
        // Only validate when the zone actually changes. This path saves the whole
        // profile at once; re-checking an unchanged legacy value (e.g. "EST" on
        // another install) would block unrelated edits such as a phone number.
        const requested = userData.timezone ?? null;
        const stored = (existing?.timezone as string | null | undefined) ?? null;
        if (requested !== stored) {
          const validation = validateStorableTimeZone(requested);
          if (validation.ok === false) {
            return {
              success: false,
              code: 'INVALID_TIMEZONE',
              error: validation.reason === 'not_location'
                ? `${validation.input} isn't a city-based time zone. Choose a zone such as America/New_York.`
                : `Invalid timezone: ${validation.input}`,
            };
          }
          normalizedUserData = { ...normalizedUserData, timezone: validation.timeZone as IUser['timezone'] };
        }
      }

      if (userData.email) {
        const normalizedEmail = userData.email.toLowerCase();
        // Only run the global uniqueness check when the email is actually
        // changing — otherwise editing any field (e.g. setting a manager)
        // would re-validate the unchanged email and could trip on legitimate
        // cross-tenant duplicates.
        const currentEmail = existing?.email?.toLowerCase();

        if (currentEmail !== normalizedEmail) {
          const existingUser = await findExistingUserByEmailGlobally(normalizedEmail, {
            excludeUserId: userId,
            userType: existing?.user_type as 'internal' | 'client' | undefined,
          });

          if (existingUser) {
            return {
              success: false,
              code: 'EMAIL_ALREADY_EXISTS',
              error: 'A user with this email address already exists',
            };
          }
        }

        normalizedUserData = {
          ...normalizedUserData,
          email: normalizedEmail,
        };
      }

      let licenseCheck: InternalUserLicenseLimitResult | null = null;
      // Moving an internal user from inactive to active occupies a seat, so it
      // is admitted like a new user. Only that transition is checked: an
      // unrelated edit by an already-active user must not be refused at the limit.
      if (
        existing?.user_type === 'internal'
        && existing.is_inactive === true
        && userData.is_inactive === false
      ) {
        if (await isActiveInAnotherTenant(tenant, normalizedUserData.email ?? existing.email)) {
          return {
            success: false,
            code: 'EMAIL_ALREADY_EXISTS',
            error: 'A user with this email address already exists',
          };
        }
        licenseCheck = await admitInternalUserSeat(trx, tenant, {
          email: existing.email,
          kind: 'user',
          existingUserId: userId,
        });
        if (isInternalUserLicenseLimitRejected(licenseCheck)) {
          return { success: false, code: licenseCheck.code, error: licenseCheck.error };
        }
      }

      await User.update(trx, userId, normalizedUserData);
      if (existing?.user_type === 'internal' && existing.is_inactive === false &&
          normalizedUserData.email !== undefined && normalizedUserData.email !== existing.email) {
        await assertCoManagedSeatCapacity(trx, tenant);
      }
      if (
        existing?.user_type === 'internal'
        && existing.is_inactive === true
        && userData.is_inactive === false
      ) {
        await assertInternalUserSeatsWithinLimit(trx, tenant, licenseCheck);
      }
      const updatedUser = await getSafeUserWithRoles(trx, userId, tenant);
      return { success: true, user: updatedUser };
    });

    if (result.success && result.user) {
      const occurredAt = new Date().toISOString();
      const changedFields = Object.keys(userData).filter(
        (field) => userData[field as keyof typeof userData] !== undefined
      );

      await publishNonCatalogWorkflowEvent({
        eventType: 'USER_UPDATED',
        payload: {
          userId,
          userType: result.user.user_type,
          email: result.user.email,
          changedFields,
          actorUserId: currentUser.user_id,
          updatedAt: occurredAt,
        },
        ctx: { tenantId: tenant, occurredAt, actor: maybeUserActor(currentUser) },
        idempotencyKey: `user_updated:${userId}:${occurredAt}`,
      });
    }

    return result;
  } catch (error) {
    logger.error(`Failed to update user with id ${userId}:`, error);
    if (error instanceof CoManagedAdmissionError) {
      return { success: false, code: error.code, error: error.message };
    }
    const message = getErrorMessage(error);
    if (message.startsWith('Permission denied:')) {
      return { success: false, code: 'PERMISSION_DENIED', error: message };
    }
    if (message === 'User not found') {
      return {
        success: false,
        code: 'USER_UPDATE_FAILED',
        error: 'User not found. Please refresh and try again.',
      };
    }
    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '23505') {
      return {
        success: false,
        code: 'EMAIL_ALREADY_EXISTS',
        error: 'A user with this email address already exists',
      };
    }
    if (dbError?.code === '23503' || dbError?.code === '22P02') {
      return {
        success: false,
        code: 'USER_UPDATE_FAILED',
        error: 'One of the selected user values is invalid or no longer exists. Please refresh and try again.',
      };
    }
    if (dbError?.code === '23502') {
      return {
        success: false,
        code: 'USER_UPDATE_FAILED',
        error: `Missing required user field${dbError.column ? `: ${dbError.column}` : ''}.`,
      };
    }
    throw error;
  }
});

export const getOpenWorkCountsForUserDeactivation = withAuth(
  async (
    currentUser,
    { tenant },
    userId: string,
  ): Promise<UserOpenWorkCounts> => {
    const { knex } = await createTenantKnex();
    return withTransaction(knex, async (trx: Knex.Transaction) => {
      if (!(await hasPermission(currentUser, "user", "update", trx))) {
        throwPermissionError("prepare user deactivation");
      }
      await assertPortalUserManagementScope(currentUser, tenant, trx, userId);

      const target = await tenantDb(trx, tenant)
        .table("users")
        .where({ user_id: userId })
        .first("user_id");
      if (!target) {
        throw new Error("User not found");
      }
      return getOpenWorkCounts(trx, tenant, userId);
    });
  },
);

/**
 * Reassignment is restricted to active internal users. Taking the user being
 * deactivated as an argument also lets client-portal callers prove that they
 * are managing a user in their own company before seeing the choices.
 */
export const getActiveInternalUsersForDeactivation = withAuth(
  async (
    currentUser,
    { tenant },
    userId: string,
  ): Promise<
    Array<Pick<IUser, "user_id" | "first_name" | "last_name" | "email">>
  > => {
    const { knex } = await createTenantKnex();
    return withTransaction(knex, async (trx: Knex.Transaction) => {
      if (!(await hasPermission(currentUser, "user", "update", trx))) {
        throwPermissionError("prepare user deactivation");
      }
      await assertPortalUserManagementScope(currentUser, tenant, trx, userId);

      return tenantDb(trx, tenant)
        .table("users")
        .where({ user_type: "internal", is_inactive: false })
        .whereNot("user_id", userId)
        .select("user_id", "first_name", "last_name", "email")
        .orderBy("first_name", "asc")
        .orderBy("last_name", "asc");
    });
  },
);

/**
 * Deactivates a user and disposes of all work that is still open at commit
 * time. Resource rows are re-keyed before each primary assignment mutation,
 * which is required by the NO ACTION compound FKs on ticket_resources and
 * task_resources.
 */
export const deactivateUserWithDisposition = withAuth(
  async (
    currentUser,
    { tenant },
    userId: string,
    disposition: UserDeactivationDisposition,
  ): Promise<DeactivateUserWithDispositionResult> => {
    try {
      const { knex } = await createTenantKnex();
      const result = await withTransaction(
        knex,
        async (trx: Knex.Transaction) => {
          if (!(await hasPermission(currentUser, "user", "update", trx))) {
            throwPermissionError("deactivate user");
          }
          await assertPortalUserManagementScope(
            currentUser,
            tenant,
            trx,
            userId,
          );

          await assertInteractiveUserTarget(tenant, trx, userId);

          const floor = await assertUserRoleFloor(trx, tenant, {
            kind: "deactivate_user",
            userId,
          });
          if (isUserRoleFloorRejected(floor)) {
            return {
              success: false as const,
              code: "DEACTIVATION_FAILED" as const,
              error: floor.message,
              messageKey: userRoleFloorMessageKey(floor.violation),
            };
          }

          for (const bucket of [
            disposition.tickets,
            disposition.projectTasks,
          ]) {
            if (
              !bucket ||
              !["reassign", "unassign", "archive"].includes(bucket.action)
            ) {
              throw new Error(
                "A disposition is required for tickets and project tasks",
              );
            }
            if (bucket.action === "reassign") {
              await requireActiveInternalAssignee(
                trx,
                tenant,
                bucket.assigneeId,
                userId,
              );
            }
          }

          const db = tenantDb(trx, tenant);
          const openTickets = await db
            .table("tickets as t")
            .where("t.assigned_to", userId)
            .whereExists(
              db
                .table("statuses as s")
                .select("*")
                .whereRaw("s.status_id = t.status_id")
                .andWhere("s.is_closed", false),
            )
            .select("t.ticket_id", "t.board_id");
          const openTasks = await db
            .table("project_tasks as pt")
            .where("pt.assigned_to", userId)
            .whereExists(
              openProjectTaskStatusMappings(trx, tenant)
                .select("*")
                .whereRaw(
                  "psm.project_status_mapping_id = pt.project_status_mapping_id",
                ),
            )
            .select("pt.task_id", "pt.phase_id");

          // Resolve all archive destinations before any work is touched. A missing
          // closed status therefore aborts the whole transaction without leaving a
          // partially-disposed user.
          const ticketArchiveStatuses = new Map<string | null, string>();
          if (disposition.tickets.action === "archive") {
            for (const ticket of openTickets) {
              if (!ticketArchiveStatuses.has(ticket.board_id)) {
                ticketArchiveStatuses.set(
                  ticket.board_id,
                  await getClosedTicketStatusId(trx, tenant, ticket.board_id),
                );
              }
            }
          }

          const taskArchiveStatuses = new Map<string, string>();
          if (disposition.projectTasks.action === "archive") {
            for (const task of openTasks) {
              const phase = await db
                .table("project_phases")
                .where({ phase_id: task.phase_id })
                .first("project_id");
              if (!phase?.project_id) {
                throw new Error(
                  "Cannot archive project task: its project phase no longer exists",
                );
              }
              taskArchiveStatuses.set(
                task.task_id,
                await getClosedProjectTaskStatusMappingId(
                  trx,
                  tenant,
                  phase.project_id,
                  task.phase_id,
                ),
              );
            }
          }

          for (const ticket of openTickets) {
            const nextAssignee =
              disposition.tickets.action === "reassign"
                ? disposition.tickets.assigneeId
                : null;
            const finalizeResources = await prepareTicketResourceReassignment(
              trx,
              tenant,
              ticket.ticket_id,
              userId,
              nextAssignee,
            );
            const update: Record<string, unknown> = {
              assigned_to: nextAssignee,
            };
            if (disposition.tickets.action === "archive") {
              // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
              update.status_id = ticketArchiveStatuses.get(ticket.board_id);
              Object.assign(update, ticketStatusClockPatch(trx, update.status_id as string | undefined));
              update.is_closed = true;
              update.closed_at = new Date();
              update.closed_by = currentUser.user_id;
            }
            await db
              .table("tickets")
              .where({ ticket_id: ticket.ticket_id })
              .update(update);
            await finalizeResources();
            await dropTicketTeamOnUnassignment(trx, tenant, currentUser.user_id, ticket.ticket_id, userId, nextAssignee);
            // LEVERAGE: pattern ticket-assignee-write — every tickets.assigned_to change advances the seat work revision in its transaction
            await recordTicketAssigneeChange(trx, tenant, ticket.ticket_id);
          }

          for (const task of openTasks) {
            const nextAssignee =
              disposition.projectTasks.action === "reassign"
                ? disposition.projectTasks.assigneeId
                : null;
            const finalizeResources = await prepareTaskResourceReassignment(
              trx,
              tenant,
              task.task_id,
              userId,
              nextAssignee,
            );
            // One removal can move many tasks, so no assignment notices.
            await applySystemTaskPatch(
              trx,
              tenant,
              { userId: currentUser.user_id },
              { taskId: task.task_id },
              {
                assigned_to: nextAssignee,
                project_status_mapping_id:
                  disposition.projectTasks.action === "archive"
                    ? taskArchiveStatuses.get(task.task_id)
                    : undefined,
              },
              { assignment: "none" },
            );
            await finalizeResources();
          }

          await db
            .table("boards")
            .where({ default_assigned_to: userId })
            .update({ default_assigned_to: null });
          await db
            .table("users")
            .where({ user_id: userId })
            .update({ is_inactive: true });

          logger.info("User activity:", {
            user_id: userId,
            activity_type: "user_deactivated",
            metadata: {
              changed_by: currentUser.user_id,
              disposition,
              open_ticket_count: openTickets.length,
              open_project_task_count: openTasks.length,
            },
          });

          return {
            success: true as const,
            user: await getSafeUserWithRoles(trx, userId, tenant),
          };
        },
      );

      if (result.success === false) {
        return result;
      }

      revalidatePath("/settings");
      const occurredAt = new Date().toISOString();
      try {
        await publishNonCatalogWorkflowEvent({
          eventType: "USER_UPDATED",
          payload: {
            userId,
            changedFields: ["is_inactive"],
            actorUserId: currentUser.user_id,
            updatedAt: occurredAt,
          },
          ctx: {
            tenantId: tenant,
            occurredAt,
            actor: maybeUserActor(currentUser),
          },
          idempotencyKey: `user_deactivated:${userId}:${occurredAt}`,
        });
      } catch (eventError) {
        // The database transaction has committed. Preserve its successful result
        // and make a failed asynchronous notification observable for retry.
        logger.error(
          `Failed to publish user deactivated event for ${userId}:`,
          eventError,
        );
      }
      return result;
    } catch (error) {
      logger.error(
        `Failed to deactivate user with disposition for ${userId}:`,
        error,
      );
      const message = getErrorMessage(error);
      if (message.startsWith("Permission denied:")) {
        return { success: false, code: "PERMISSION_DENIED", error: message };
      }
      return {
        success: false,
        code: "DEACTIVATION_FAILED",
        error:
          message ||
          "Unable to deactivate the user and dispose of their open work.",
      };
    }
  },
);

export const updateUserRoles = withAuth(async (
  currentUser,
  { tenant },
  userId: string,
  roleIds: string[]
): Promise<void | (ActionResult & ActionResultMessageKey)> => {
  try {
    const {knex: db} = await createTenantKnex();

    const floorRejection = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(currentUser, 'user', 'update', trx)) {
        throwPermissionError('update user roles');
      }
      await assertInteractiveUserTarget(tenant, trx, userId);

      // The final role set decides: swapping Admin for another role on the last
      // admin is refused, a swap that keeps Admin is not.
      const floor = await assertUserRoleFloor(trx, tenant, { kind: 'set_roles', userId, roleIds });
      if (isUserRoleFloorRejected(floor)) {
        return {
          success: false,
          error: floor.message,
          messageKey: userRoleFloorMessageKey(floor.violation),
        } satisfies ActionResult & ActionResultMessageKey;
      }

      // A live seat technician holds the seat role and no other.
      await assertSeatTechnicianWrite(trx, tenant, [userId], { roleIds });

      // Replace the role set. The shared write re-derives
      // contacts.is_client_admin from it in this transaction (client users only).
      // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
      await setUserRoles(trx, tenant, userId, roleIds);

      return null;
    });

    if (floorRejection) {
      return floorRejection;
    }

    const occurredAt = new Date().toISOString();
    await publishNonCatalogWorkflowEvent({
      eventType: 'USER_ROLES_UPDATED',
      payload: {
        userId,
        roleIds,
        actorUserId: currentUser.user_id,
        updatedAt: occurredAt,
      },
      ctx: { tenantId: tenant, occurredAt, actor: maybeUserActor(currentUser) },
      idempotencyKey: `user_roles_updated:${userId}:${occurredAt}`,
    });

    revalidatePath('/settings');
  } catch (error) {
    logger.error(`Failed to update roles for user with id ${userId}:`, error);
    const message = getErrorMessage(error);
    if (message.startsWith('Permission denied:')) {
      return { success: false, error: message };
    }
    if (message === 'User not found') {
      return { success: false, error: 'User not found' };
    }
    // LEVERAGE: pattern managed-role-error-mapping — same mapping as auth policyActions and users roleActions
    if (isSeatTechnicianGuardError(error) || isManagedRoleOwnershipError(error)) {
      return { success: false, error: error.message };
    }
    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '22P02' || dbError?.code === '23503') {
      return {
        success: false,
        error: 'One of the selected users or roles is invalid or no longer exists. Please refresh and try again.',
      };
    }
    if (dbError?.code === '23502') {
      return {
        success: false,
        error: `Missing required user role field${dbError.column ? `: ${dbError.column}` : ''}.`,
      };
    }
    if (dbError?.code === '23505') {
      return { success: false, error: 'That user already has one of the selected roles.' };
    }
    throw error;
  }
});

export async function verifyContactEmail(email: string): Promise<{ exists: boolean; isActive: boolean; clientId?: string; tenant?: string }> {
  try {
    // Email suffix functionality removed for security - only check contacts
    const contact = await withAdminTransaction(async (trx: Knex.Transaction) => {
      const discoveryDb = tenantDb(trx, USER_TENANT_DISCOVERY);
      const contactQuery = discoveryDb.unscoped('contacts', 'tenant discovery for client portal registration contact lookup');
      discoveryDb.tenantJoin(contactQuery, 'clients', 'clients.client_id', 'contacts.client_id');

      return await contactQuery
        .where({ 'contacts.email': email.toLowerCase() })
        .select({
          contact_name_id: 'contacts.contact_name_id',
          client_id: 'contacts.client_id',
          is_inactive: 'contacts.is_inactive',
          tenant: 'contacts.tenant',
        })
        .first();
    });

    if (!contact) {
      return { exists: false, isActive: false };
    }

    return {
      exists: true,
      isActive: !contact.is_inactive,
      clientId: contact.client_id,
      tenant: contact.tenant
    };
  } catch (error) {
    logger.error('Failed to verify contact email:', error);
    throw error;
  }
}

export const registerClientUser = withAuth(async (
  currentUser,
  _ctx,
  email: string,
  password: string
): Promise<RegisterClientUserResult> => {
  try {
    const db = await getAdminConnection();

    return await withTransaction(db, async (trx: Knex.Transaction): Promise<RegisterClientUserResult> => {
      if (!await hasPermission(currentUser, 'user', 'create', trx)) {
        throwPermissionError('create client user');
      }

      // First verify the contact exists and get their tenant
      const discoveryDb = tenantDb(trx, USER_TENANT_DISCOVERY);
      const contactQuery = discoveryDb.unscoped('contacts', 'tenant discovery for client portal registration contact lookup');
      discoveryDb.tenantJoin(contactQuery, 'clients', 'clients.client_id', 'contacts.client_id');

      const contact = await contactQuery
        .where({ 'contacts.email': email.toLowerCase() })
        .select({
          contact_name_id: 'contacts.contact_name_id',
          client_id: 'contacts.client_id',
          tenant: 'contacts.tenant',
          is_inactive: 'contacts.is_inactive',
          contact_kind: 'contacts.contact_kind',
          full_name: 'contacts.full_name',
        })
        .first();

      if (!contact) {
        return { success: false, code: 'CONTACT_NOT_FOUND', error: 'Contact not found' };
      }

      if (contact.is_inactive) {
        return { success: false, code: 'CONTACT_INACTIVE', error: 'Contact is inactive' };
      }

      if (contact.contact_kind === 'shared_mailbox') {
        return { success: false, code: 'REGISTRATION_FAILED', error: 'Shared mailbox contacts cannot have a client portal user.' };
      }

      // Check if a client user with this email already exists. Internal users
      // with the same email are allowed (tenant provisioning creates both).
      const emailExists = await findExistingUserByEmailGlobally(email, {
        userType: 'client',
      });
      if (emailExists) {
        return {
          success: false,
          code: 'EMAIL_ALREADY_EXISTS',
          error: 'A user with this email address already exists',
        };
      }

      // Split full name into first and last name
      const nameParts = contact.full_name.trim().split(' ');
      const firstName = nameParts[0] || '';
      const lastName = nameParts.slice(1).join(' ') || '';

      // Create the user with client user type
      logger.debug('Creating new user record...');
      const hashedPassword = await hashPassword(password);
      logger.debug('Password hashed successfully');

      await assertClientPortalContactAvailable(trx, contact.tenant, 'client', contact.contact_name_id);
      const [newUser] = await tenantDb(trx, contact.tenant).table('users')
        .insert({
          email: email.toLowerCase(),
          username: email.toLowerCase(),
          first_name: firstName,
          last_name: lastName,
          hashed_password: hashedPassword,
          tenant: contact.tenant,
          user_type: 'client',
          contact_id: contact.contact_name_id,
          is_inactive: false,
          created_at: new Date()
        })
        .returning(['user_id']);

      // Registration assigns User; the assigned role replaces the invitation pre-seed.
      const roleId = await resolveInitialPortalRoleId(trx, contact.tenant, null);

      if (!roleId) {
        throw new Error('Client portal User role not found for tenant');
      }

      // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
      await addUserRoles(trx, contact.tenant, newUser.user_id, [roleId]);

      return { success: true };
    });
  } catch (error) {
    logger.error('Error registering client user:', error);
    const message = getErrorMessage(error);
    if (message.startsWith('Permission denied:')) {
      return {
        success: false,
        code: 'REGISTRATION_FAILED',
        error: message,
      };
    }
    if (message === 'Client portal User role not found for tenant') {
      return {
        success: false,
        code: 'REGISTRATION_FAILED',
        error: 'Client portal role is not configured for this tenant. Please refresh and try again.',
      };
    }
    const dbError = error as { code?: string };
    if (dbError?.code === '23505') {
      return {
        success: false,
        code: 'EMAIL_ALREADY_EXISTS',
        error: 'A user with this email address already exists',
      };
    }
    if (dbError?.code === '23503' || dbError?.code === '22P02') {
      return {
        success: false,
        code: 'REGISTRATION_FAILED',
        error: 'One of the selected registration records is invalid or no longer exists. Please refresh and try again.',
      };
    }
    return {
      success: false,
      code: 'REGISTRATION_FAILED',
      error: 'Failed to register user',
    };
  }
});

export const checkPasswordResetStatus = withOptionalAuth(async (
  currentUser,
  _ctx
): Promise<{ hasResetPassword: boolean }> => {
  try {
    if (!currentUser) {
      return { hasResetPassword: true }; // Default to true if no user
    }

    const {knex} = await createTenantKnex();

    // RBAC check - users can only check their own password reset status
    if (!await hasPermission(currentUser, 'user', 'read', knex)) {
      // Use standardized permission error to avoid silent success paths
      throwPermissionError('check password reset status');
    }

    // UserPreferences enforces tenant scoping internally (tenant is part of its unique key)
    const preference = await UserPreferences.get(knex, currentUser.user_id, 'has_reset_password');

    // For existing users without this preference, assume they have already reset their password
    // Only new users created after this feature will have has_reset_password = false
    const hasReset = preference ? preference.setting_value === true : true;

    return { hasResetPassword: hasReset };
  } catch (error) {
    logger.error('Error checking password reset status:', error);
    return { hasResetPassword: true }; // Default to true on error to avoid showing warning
  }
});

// New function for users to change their own password
export const changeOwnPassword = withAuth(async (
  currentUser,
  _ctx,
  currentPassword: string,
  newPassword: string
): Promise<PasswordChangeResult> => {
  try {
    // Verify current password
    const isValidPassword = await User.verifyPassword(currentUser.user_id, currentPassword);
    if (!isValidPassword) {
      return {
        success: false,
        error: 'Current password is incorrect',
        messageKey: 'common:errors.password.currentIncorrect',
      };
    }

    // Hash the new password and update
    const hashedPassword = await hashPassword(newPassword);
    await User.updatePassword(currentUser.user_id, currentUser.tenant, hashedPassword);

    // Mark that the user has reset their password
    const {knex} = await createTenantKnex();
    await UserPreferences.upsert(knex, {
      user_id: currentUser.user_id,
      setting_name: 'has_reset_password',
      setting_value: true,
      updated_at: new Date()
    });

    return { success: true };
  } catch (error) {
    logger.error('Error changing password:', error);
    return {
      success: false,
      error: 'Failed to change password',
      messageKey: 'common:errors.password.changeFailed',
    };
  }
});

// Function for admins to change user passwords
export const adminChangeUserPassword = withAuth(async (
  currentUser,
  _ctx,
  userId: string,
  newPassword: string
): Promise<PasswordChangeResult> => {
  try {
    const {knex} = await createTenantKnex();
    // Get the user to verify they're in the same tenant
    const targetUser = await User.get(knex, userId);
    if (!targetUser) {
      return {
        success: false,
        error: 'User not found',
        messageKey: 'common:errors.auth.userNotFound',
      };
    }

    // Verify users are in the same tenant
    if (targetUser.tenant !== currentUser.tenant) {
      return {
        success: false,
        error: 'Unauthorized: Cannot modify user from different tenant',
        messageKey: 'common:errors.password.differentTenant',
      };
    }

    // Non-interactive principals (e.g. service) never have a password set
    // through user management. Fail closed as if the user does not exist.
    if (!isInteractiveUserType(targetUser.user_type)) {
      return {
        success: false,
        error: 'User not found',
        messageKey: 'common:errors.auth.userNotFound',
      };
    }

    // This flow is for MSP staff only. The 'Admin' role-name check below is
    // also satisfied by the client portal 'Admin' role, so gating on it alone
    // would let portal admins reset MSP staff passwords. Portal admins must
    // use the portal's own flow (resetClientUserPassword), which enforces
    // same-company scoping.
    if (!isLicensedUserType(currentUser.user_type)) {
      return {
        success: false,
        error: 'Unauthorized: Internal staff privileges required',
        messageKey: 'common:errors.password.internalStaffRequired',
      };
    }

    const currentUserRoles = await getUserRoles(currentUser.user_id);
    const isAdmin = currentUserRoles.some(role => role.role_name.toLowerCase() === 'admin');

    if (!isAdmin) {
      return {
        success: false,
        error: 'Unauthorized: Admin privileges required',
        messageKey: 'common:errors.password.adminRequired',
      };
    }

    // Hash the new password and update
    const hashedPassword = await hashPassword(newPassword);
    await User.updatePassword(targetUser.user_id, targetUser.tenant, hashedPassword);

    return { success: true };
  } catch (error) {
    logger.error('Error changing user password:', error);
    return {
      success: false,
      error: 'Failed to change user password',
      messageKey: 'common:errors.password.changeUserFailed',
    };
  }
});

/**
 * Uploads or replaces a user's avatar.
 *
 * @param userId - The ID of the user whose avatar is being uploaded.
 * @param formData - The FormData containing the avatar file under the key 'avatar'.
 * @returns ActionResult indicating success or failure, with optional avatar URL.
 */
export const uploadUserAvatar = withAuth(async (
  currentUser,
  { tenant },
  userId: string,
  formData: FormData
): Promise<ActionResult & { avatarUrl?: string | null }> => {
  try {
    // Context is already set by withAuth
    const { knex } = await createTenantKnex();
    const targetUser = await User.get(knex, userId);

    if (!targetUser) {
      return { success: false, error: 'Target user not found.' };
    }

    // Ensure users are in the same tenant
    if (targetUser.tenant !== currentUser.tenant) {
        return { success: false, error: 'Permission denied: Cannot modify user in different tenant.' };
    }

    // Permission Check: User can update their own avatar OR have user update permission
    const isOwnAvatar = currentUser.user_id === userId;
    // Always allow users to update their own avatar, regardless of permissions
    if (isOwnAvatar) {
        console.log(`[uploadUserAvatar] User ${currentUser.user_id} updating their own avatar`);
    } else {
        // Portal and MSP roles may share display names such as "Admin". Only
        // MSP principals may use the MSP user:update permission here.
        const hasUpdatePermission = isMspPrincipalUserType(currentUser.user_type)
          && await hasPermission(currentUser, 'user', 'update', knex);
        if (hasUpdatePermission) {
            console.log(`[uploadUserAvatar] User ${currentUser.user_id} with update permission updating avatar for user ${userId}`);
        } else {
            console.log(`[uploadUserAvatar] Permission denied: User ${currentUser.user_id} trying to update avatar for user ${userId}`);
            return { success: false, error: 'Permission denied: You can only update your own avatar.' };
        }
    }

    const file = formData.get('avatar') as File | null;

    if (!file) {
      return { success: false, error: 'No avatar file provided.' };
    }

    if (file.size === 0) {
        return { success: false, error: 'Avatar file cannot be empty.' };
    }

    // Call the generic service function - tenant context already set by withAuth
    const uploadResult = await uploadEntityImage(
      'user',
      userId,
      file,
      currentUser.user_id,
      tenant,
      'user_avatar',
      true
    );

    if (!uploadResult.success) {
      return { success: false, error: uploadResult.message || 'Failed to upload avatar.' };
    }

    // Invalidate cache
    revalidatePath(`/users/${userId}`);
    revalidatePath(`/profile/${userId}`);
    revalidatePath('/settings/users'); // Adjust path as needed

    // Use the imageUrl returned by the service
    const avatarUrl = uploadResult.imageUrl;
    logger.debug(`[uploadUserAvatar] New avatar URL: ${avatarUrl}`);

    return {
      success: true,
      message: 'Avatar uploaded successfully.',
      avatarUrl
    };

  } catch (error: any) {
    logger.error('[UserActions] Failed to upload user avatar:', {
      operation: 'uploadUserAvatar',
      userId,
      errorMessage: error.message || 'Unknown error',
      errorStack: error.stack,
      errorName: error.name
    });
    return { success: false, error: 'An unexpected error occurred while uploading the avatar.' };
  }
});


/**
 * Deletes a user's avatar.
 *
 * @param userId - The ID of the user whose avatar is being deleted.
 * @returns ActionResult indicating success or failure.
 */
export const deleteUserAvatar = withAuth(async (
  currentUser,
  { tenant },
  userId: string
): Promise<ActionResult> => {
  try {
    const { knex } = await createTenantKnex();
    const targetUser = await User.get(knex, userId);

    if (!targetUser) {
      return { success: false, error: 'Target user not found.' };
    }

    // Ensure users are in the same tenant
    if (targetUser.tenant !== currentUser.tenant) {
        return { success: false, error: 'Permission denied: Cannot modify user in different tenant.' };
    }

    // Permission Check: User can delete their own avatar OR have user update permission
    const isOwnAvatar = currentUser.user_id === userId;
    // Always allow users to delete their own avatar, regardless of permissions
    if (isOwnAvatar) {
        console.log(`[deleteUserAvatar] User ${currentUser.user_id} deleting their own avatar`);
    } else {
        const hasUpdatePermission = isMspPrincipalUserType(currentUser.user_type)
          && await hasPermission(currentUser, 'user', 'update', knex);
        if (!hasUpdatePermission) {
          console.log(`[deleteUserAvatar] Permission denied: User ${currentUser.user_id} trying to delete avatar for user ${userId}`);
          return { success: false, error: 'Permission denied: You can only delete your own avatar.' };
        }
        console.log(`[deleteUserAvatar] User ${currentUser.user_id} with update permission deleting avatar for user ${userId}`);
    }

    // Call the generic service function - tenant context already set by withAuth
    const deleteResult = await deleteEntityImage(
      'user',
      userId,
      currentUser.user_id,
      tenant
    );

    if (!deleteResult.success) {
      return { success: false, error: deleteResult.message || 'Failed to delete avatar.' };
    }

    // Invalidate cache
    revalidatePath(`/users/${userId}`);
    revalidatePath(`/profile/${userId}`);
    revalidatePath('/settings/users'); // Adjust path as needed

    return { success: true, message: deleteResult.message || 'Avatar deleted successfully.' };

  } catch (error: any) {
    logger.error(`[UserActions] Failed to delete user avatar:`, {
      operation: 'deleteUserAvatar',
      userId,
      errorMessage: error.message || 'Unknown error',
      errorStack: error.stack,
      errorName: error.name
    });
    return { success: false, error: 'An unexpected error occurred while deleting the avatar.' };
  }
});
