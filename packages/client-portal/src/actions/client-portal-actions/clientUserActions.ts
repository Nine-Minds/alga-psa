'use server';

import { trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import { getContactLocations } from '@alga-psa/shared/models/contactLocation';
import { createTenantKnex, getTenantSlugForTenant, tenantDb } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { hashPassword } from '@alga-psa/core/encryption';
import { revalidatePath } from 'next/cache';
// Note: getUserClientId removed - was unused and caused nested withAuth issues
import { uploadEntityImage, deleteEntityImage } from '@alga-psa/storage';
import { hasPermission, withAuth, type AuthContext } from '@alga-psa/auth';
import { getRoles, assignRoleToUser, removeRoleFromUser } from '@alga-psa/auth/actions/policyActions';
import {
  createPortalUserInDB,
  getClientPortalRoles as getClientPortalRolesFromDB,
  CreatePortalUserInput
} from '@shared/models/userModel';
import { assertValidContactManager } from '@shared/models/contactModel';
import { collectReportContactIds, getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';
import { IUser, IRole } from '@shared/interfaces/user.interfaces';
import type { ContactWorkArrangement, IContactLocation, IUserWithRoles } from '@alga-psa/types';
import { isClientUserType, projectUserMutationResult, TIER_FEATURES, USER_MUTATION_RETURNING_COLUMNS } from '@alga-psa/types';
import type { PublicUser } from '@alga-psa/types';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';
import { assertTenantTierAccess } from '@alga-psa/licensing';
import { canManageContactAvatar } from '@alga-psa/user-composition/lib/contactAvatarAuthorization';
import { clientPortalReportEnabled } from '../../lib/clientPortalFeatureSettings';
import { getClientPortalFeatureSettingsForTenant } from '../../lib/clientPortalFeatureSettingsDb';

/**
 * Whether the tenant's plan includes the portal service summary. The nav and the
 * route ask the same question the action asserts, so a below-tier tenant is
 * never shown the report. CE has no tiers, where the assertion is a no-op.
 */
async function tenantTierHasServiceSummary(tenant: string, userId: string): Promise<boolean> {
  try {
    await assertPsaOnlyTenantAccess({ tenantId: tenant, userId }, 'client_service_summary');
    await assertTenantTierAccess(tenant, TIER_FEATURES.CLIENT_SERVICE_SUMMARY);
    return true;
  } catch {
    return false;
  }
}

/**
 * A portal user plus the read-only facts about where their contact works. These live on
 * `contacts`/`contact_locations`, never on `users`, so they ride alongside `IUser` instead of
 * widening it; the portal write path rejects both fields.
 */
export type ClientUserWithLocations = IUser & {
  work_arrangement?: ContactWorkArrangement | null;
  locations?: IContactLocation[];
};

export type ClientUserActionError =
  | { readonly actionError: string }
  | { readonly permissionError: string };

function clientUserActionErrorFrom(error: unknown): ClientUserActionError | null {
  if (error && typeof error === 'object') {
    const candidate = error as { actionError?: unknown; permissionError?: unknown };
    if (typeof candidate.permissionError === 'string') {
      return { permissionError: candidate.permissionError };
    }
    if (typeof candidate.actionError === 'string') {
      return { actionError: candidate.actionError };
    }
  }

  if (!(error instanceof Error)) {
    const dbError = error as { code?: string; constraint?: string; column?: string };
    if (dbError?.code === '23505') {
      return { actionError: 'A client user with this email already exists.' };
    }
    if (dbError?.code === '23503') {
      return { actionError: 'The selected contact or role is no longer valid. Please refresh and try again.' };
    }
    if (dbError?.code === '23502') {
      return { actionError: `Missing required client user field${dbError.column ? `: ${dbError.column}` : ''}.` };
    }
    if (dbError?.code === '22P02') {
      return { actionError: 'Invalid client user data provided. Please refresh and try again.' };
    }
    return null;
  }

  if (error.message.includes('Permission denied')) {
    return { permissionError: error.message };
  }
  if (error.message === 'User not found') {
    return { actionError: 'Client user not found. It may have been deleted. Please refresh and try again.' };
  }
  if (error.message === 'Contact not found') {
    return { actionError: 'Contact not found. It may have been deleted. Please refresh and try again.' };
  }
  // Reports-to validation (assertValidContactManager) speaks in coded messages.
  const coded = /^(VALIDATION_ERROR|FOREIGN_KEY_ERROR):\s*([\s\S]*)$/.exec(error.message);
  if (coded) {
    return { actionError: coded[2].trim() };
  }

  const dbError = error as Error & { code?: string; constraint?: string; column?: string };
  if (dbError.code === '23505') {
    return { actionError: 'A client user with this email already exists.' };
  }
  if (dbError.code === '23503') {
    return { actionError: 'The selected contact or role is no longer valid. Please refresh and try again.' };
  }
  if (dbError.code === '23502') {
    return { actionError: `Missing required client user field${dbError.column ? `: ${dbError.column}` : ''}.` };
  }
  if (dbError.code === '22P02') {
    return { actionError: 'Invalid client user data provided. Please refresh and try again.' };
  }

  return null;
}

function clientUserActionErrorMessage(error: unknown, fallback: string): string {
  const mappedError = clientUserActionErrorFrom(error);
  if (mappedError) {
    return 'permissionError' in mappedError
      ? mappedError.permissionError
      : mappedError.actionError;
  }

  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (message === 'Contact not found') {
    return message;
  }

  return fallback;
}

/**
 * Get available client portal roles
 */
export const getClientPortalRoles = withAuth(async (user: IUserWithRoles, { tenant }: AuthContext): Promise<IRole[]> => {
  try {
    const { knex } = await createTenantKnex();

    // Listing assignable client roles is part of user management; gate it the
    // same way the portal gates the User Management tab (`user:read`).
    const canRead = await hasPermission(user, 'user', 'read', knex);
    if (!canRead) {
      return [];
    }

    return await getClientPortalRolesFromDB(knex, tenant);
  } catch (error) {
    console.error('Error fetching client portal roles:', error);
    return [];
  }
});

/**
 * Assign a role to a client user
 */
export async function assignClientUserRole(userId: string, roleId: string): Promise<void | ClientUserActionError> {
  try {
    const result = await assignRoleToUser(userId, roleId);
    if (result && typeof result === 'object' && ('permissionError' in result || 'actionError' in result)) {
      return result;
    }
  } catch (error) {
    const expected = clientUserActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error assigning role to client user:', error);
    throw error;
  }
}

/**
 * Remove a role from a client user
 */
export async function removeClientUserRole(userId: string, roleId: string): Promise<void | ClientUserActionError> {
  try {
    const result = await removeRoleFromUser(userId, roleId);
    if (result && typeof result === 'object' && ('permissionError' in result || 'actionError' in result)) {
      return result;
    }
  } catch (error) {
    const expected = clientUserActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error removing role from client user:', error);
    throw error;
  }
}

/**
 * Get roles for a specific client user
 */
export const getClientUserRoles = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  userId: string
): Promise<IRole[]> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      // A user may always read their own roles; reading someone else's requires
      // MSP user:update or same-company client admin (see assertCanManageClientUser).
      if (user.user_id !== userId) {
        await assertCanManageClientUser(user, tenant, trx, userId);
      }

      const scopedDb = tenantDb(trx, tenant);
      const query = scopedDb.table('user_roles');
      scopedDb.tenantJoin(query, 'roles', 'user_roles.role_id', 'roles.role_id');

      return await query
        .where({
          'user_roles.user_id': userId
        })
        .select('roles.*');
    });
  } catch (error) {
    console.error('Error getting client user roles:', error);
    return [];
  }
});

/**
 * Authorize management of a client-portal user and confirm the target is a
 * `client` user inside the caller's scope. Returns nothing on success, throws
 * otherwise.
 *
 * - MSP (internal) staff need the standard `user:update` permission.
 * - Client-portal callers must be a client admin (`is_client_admin`) acting on
 *   a user that belongs to their own client company.
 *
 * The `user_type: 'client'` lookup is critical: without it these flows could be
 * pointed at MSP staff accounts (cross-portal account takeover).
 */
async function assertCanManageClientUser(
  user: IUserWithRoles,
  tenant: string,
  knex: Knex | Knex.Transaction,
  targetUserId: string
): Promise<void> {
  const scopedDb = tenantDb(knex, tenant);

  const targetUser = await scopedDb.table('users')
    .where({ user_id: targetUserId, user_type: 'client' })
    .select('contact_id')
    .first();

  if (!targetUser) {
    throw new Error('User not found');
  }

  const targetContact = targetUser.contact_id
    ? await scopedDb.table('contacts')
        .where({ contact_name_id: targetUser.contact_id })
        .select('client_id', 'contact_kind')
        .first()
    : undefined;
  if (targetContact?.contact_kind === 'shared_mailbox') {
    throw new Error('Shared mailbox contacts cannot have a client portal user.');
  }

  // MSP staff: gate on the standard user-management permission.
  if (!isClientUserType(user.user_type)) {
    const canUpdate = await hasPermission(user, 'user', 'update', knex);
    if (!canUpdate) {
      throw new Error('Permission denied: Cannot manage client users');
    }
    return;
  }

  // Client-portal caller: must be a client admin managing a user in their own company.
  if (!user.contact_id) {
    throw new Error('Permission denied: Client portal admin access is required');
  }

  const actorContact = await scopedDb.table('contacts')
    .where({ contact_name_id: user.contact_id })
    .select('client_id', 'is_client_admin')
    .first();

  if (!actorContact?.is_client_admin || !actorContact.client_id) {
    throw new Error('Permission denied: Client portal admin access is required');
  }

  if (!targetContact?.client_id || targetContact.client_id !== actorContact.client_id) {
    throw new Error('Permission denied: Cannot manage users for another client');
  }
}

/**
 * Authorize creation of a client-portal user for a given contact/client.
 * Mirrors assertCanManageClientUser for the create case (no target user exists
 * yet, so the target contact is scoped instead):
 *
 * - MSP (internal) staff need the standard `user:create` permission.
 * - Client-portal callers must be a client admin (`is_client_admin`) and the
 *   target contact must belong to their own client company. The supplied
 *   `clientId` must match that contact's client, so a portal admin of Company A
 *   cannot mint a login attached to Company B's contacts.
 */
async function assertCanCreateClientUser(
  user: IUserWithRoles,
  tenant: string,
  knex: Knex | Knex.Transaction,
  contactId: string,
  clientId: string
): Promise<void> {
  const scopedDb = tenantDb(knex, tenant);
  const targetContact = await scopedDb.table('contacts')
    .where({ contact_name_id: contactId })
    .select('client_id', 'contact_kind')
    .first();
  if (!targetContact) throw new Error('Contact not found');
  if (targetContact.contact_kind === 'shared_mailbox') {
    throw new Error('Shared mailbox contacts cannot have a client portal user.');
  }

  // MSP staff: gate on the standard user-management permission.
  if (!isClientUserType(user.user_type)) {
    const canCreate = await hasPermission(user, 'user', 'create', knex);
    if (!canCreate) {
      throw new Error('Permission denied: Cannot create client user');
    }
    return;
  }

  // Client-portal caller: must be a client admin acting within their own company.
  if (!user.contact_id) {
    throw new Error('Permission denied: Client portal admin access is required');
  }

  const actorContact = await scopedDb.table('contacts')
    .where({ contact_name_id: user.contact_id })
    .select('client_id', 'is_client_admin')
    .first();

  if (!actorContact?.is_client_admin || !actorContact.client_id) {
    throw new Error('Permission denied: Client portal admin access is required');
  }

  if (targetContact.client_id !== actorContact.client_id) {
    throw new Error('Permission denied: Cannot create users for another client');
  }

  if (clientId !== targetContact.client_id) {
    throw new Error('Permission denied: Client does not match the selected contact');
  }
}

/**
 * Who a client user may be set to report to: people at the same client other
 * than the user and anyone already reporting (directly or indirectly) to them.
 * Same permission gate as updating the user.
 */
export const getClientUserManagerOptions = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  userId: string
): Promise<{
  managerContactId: string | null;
  options: Array<{ contact_name_id: string; full_name: string }>;
} | ClientUserActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanManageClientUser(user, tenant, trx, userId);

      const scopedDb = tenantDb(trx, tenant);
      const target = await scopedDb.table('users')
        .where({ user_id: userId, user_type: 'client' })
        .first('contact_id');
      if (!target?.contact_id) {
        return { managerContactId: null, options: [] };
      }

      const self = await scopedDb.table('contacts')
        .where({ contact_name_id: target.contact_id })
        .first('contact_name_id', 'client_id', 'manager_contact_id');
      if (!self?.client_id) {
        return { managerContactId: null, options: [] };
      }

      const clientContacts = await scopedDb.table('contacts')
        .where({ client_id: self.client_id, contact_kind: 'person' })
        .select('contact_name_id', 'full_name', 'manager_contact_id')
        .orderBy('full_name', 'asc');

      const excluded = new Set<string>([
        self.contact_name_id as string,
        ...collectReportContactIds(
          clientContacts as Array<{ contact_name_id: string; manager_contact_id: string | null }>,
          self.contact_name_id as string
        ),
      ]);

      return {
        managerContactId: (self.manager_contact_id as string | null) ?? null,
        options: (clientContacts as Array<{ contact_name_id: string; full_name: string }>)
          .filter((contact) => !excluded.has(contact.contact_name_id))
          .map(({ contact_name_id, full_name }) => ({ contact_name_id, full_name })),
      };
    });
  } catch (error) {
    const expected = clientUserActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error loading client user manager options:', error);
    throw error;
  }
});

/**
 * Update a client user
 *
 * `manager_contact_id` (reports-to) is persisted on the user's contact, behind
 * the same permission gate as every other field here (MSP user:update, or a
 * client admin of the same client), and validated like every other write path.
 */
export const updateClientUser = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  userId: string,
  userData: Partial<IUser> & { manager_contact_id?: string | null }
): Promise<PublicUser | null | ClientUserActionError> => {
  try {
    const { knex } = await createTenantKnex();

    // Locations and work arrangement are MSP-managed facts about where someone works, not portal
    // self-service profile fields. The field allowlist below would drop them silently; rejecting
    // outright is the honest answer, and it keeps the portal from looking like it can edit them.
    for (const field of ['locations', 'work_arrangement'] as const) {
      if (Object.prototype.hasOwnProperty.call(userData, field)) {
        return { actionError: 'Locations and work arrangement cannot be changed from the client portal' };
      }
    }

    const [updatedUser] = await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanManageClientUser(user, tenant, trx, userId);

      if (Object.prototype.hasOwnProperty.call(userData, 'manager_contact_id')) {
        const scopedDb = tenantDb(trx, tenant);
        const target = await scopedDb.table('users')
          .where({ user_id: userId, user_type: 'client' })
          .first('contact_id');
        if (!target?.contact_id) {
          throw new Error('Contact not found');
        }
        const contact = await scopedDb.table('contacts')
          .where({ contact_name_id: target.contact_id })
          .first('contact_name_id', 'client_id');
        if (!contact) {
          throw new Error('Contact not found');
        }
        const managerContactId = userData.manager_contact_id || null;
        if (managerContactId) {
          await assertValidContactManager(trx, tenant, {
            contactId: contact.contact_name_id as string,
            clientId: contact.client_id as string | null,
            managerContactId,
          });
        }
        await trackContactUpdates(trx, tenant, [contact.contact_name_id as string], ['manager_contact_id'], () =>
          scopedDb.table('contacts')
            .where({ contact_name_id: contact.contact_name_id })
            .update({ manager_contact_id: managerContactId, updated_at: new Date().toISOString() })
        );
      }

      // Allowlist of self-service profile fields. Never allow privileged columns
      // (user_type, tenant, hashed_password, roles, username, ...) via this path.
      const allowedUpdates: Partial<IUser> = {};
      for (const field of ['first_name', 'last_name', 'email', 'is_inactive'] as const) {
        if (Object.prototype.hasOwnProperty.call(userData, field)) {
          (allowedUpdates as Record<string, unknown>)[field] = (userData as Record<string, unknown>)[field];
        }
      }

      return await tenantDb(trx, tenant).table('users')
        .where({ user_id: userId, user_type: 'client' })
        .update({
          ...allowedUpdates,
          updated_at: new Date().toISOString()
        })
        .returning(USER_MUTATION_RETURNING_COLUMNS);
    });

    return projectUserMutationResult(updatedUser as Record<string, any> | undefined) || { actionError: 'Client user not found' };
  } catch (error) {
    if (error instanceof Error && error.message === 'User not found') {
      return null;
    }
    const expected = clientUserActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error updating client user:', error);
    throw error;
  }
});

/**
 * Reset client user password
 */
export const resetClientUserPassword = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  userId: string,
  newPassword: string
): Promise<{ success: boolean; error?: string }> => {
  try {
    const { knex } = await createTenantKnex();

    const hashedPassword = await hashPassword(newPassword);

    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await assertCanManageClientUser(user, tenant, trx, userId);

      await tenantDb(trx, tenant).table('users')
        .where({ user_id: userId, user_type: 'client' })
        .update({
          hashed_password: hashedPassword,
          updated_at: new Date().toISOString()
        });
    });

    return { success: true };
  } catch (error) {
    console.error('Error resetting client user password:', error);
    return {
      success: false,
      error: clientUserActionErrorMessage(error, 'Failed to reset client user password')
    };
  }
});

/**
 * Get client user by ID
 */
export const getClientUserById = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  userId: string
): Promise<ClientUserWithLocations | null> => {
  try {
    const { knex } = await createTenantKnex();

    const clientUser = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // A user may always read their own record; reading someone else's requires
      // MSP user:update or same-company client admin (see assertCanManageClientUser).
      if (user.user_id !== userId) {
        await assertCanManageClientUser(user, tenant, trx, userId);
      }

      // Column whitelist: never return credential material (hashed_password,
      // two_factor_secret, ...) to the client portal.
      return await tenantDb(trx, tenant).table('users')
        .where({ user_id: userId, user_type: 'client' })
        .select(
          'user_id',
          'username',
          'first_name',
          'last_name',
          'email',
          'contact_id',
          'user_type',
          'is_inactive',
          'two_factor_enabled',
          'last_login_at',
          'created_at',
          'updated_at',
          'tenant'
        )
        .first();
    });

    if (!clientUser) return null;

    // Read-only in the portal: the locations line tells the person (and their client admin) where
    // this account's contact works, but nothing here can change the links — the portal write path
    // rejects them outright.
    const contactId = (clientUser as { contact_id?: string | null }).contact_id;
    if (contactId) {
      const locations = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const contact = await tenantDb(trx, tenant).table('contacts')
          .where({ contact_name_id: contactId })
          .first(['work_arrangement']);
        return {
          work_arrangement: (contact as { work_arrangement?: ContactWorkArrangement | null })?.work_arrangement ?? null,
          locations: await getContactLocations(trx, tenant, contactId),
        };
      });
      return { ...(clientUser as IUser), ...locations };
    }

    return clientUser as ClientUserWithLocations;
  } catch (error) {
    console.error('Error getting client user:', error);
    throw error;
  }
});

/**
 * Create a client user
 */
export const createClientUser = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  {
    email,
    password,
    contactId,
    clientId,
    firstName,
    lastName,
    roleId
  }: {
    email: string;
    password: string;
    contactId: string;
    clientId: string;
    firstName?: string;
    lastName?: string;
    roleId?: string;
  }
): Promise<{ success: boolean; error?: string }> => {
  try {
    const { knex } = await createTenantKnex();

    // Authorize: MSP staff need `user:create`; client-portal callers must be a
    // client admin creating a login for a contact in their own company, with a
    // clientId consistent with that contact.
    await assertCanCreateClientUser(currentUser, tenant, knex, contactId, clientId);

    // Use the shared model to create the portal user
    const input: CreatePortalUserInput = {
      email,
      password,
      contactId,
      clientId,
      tenantId: tenant,
      firstName,
      lastName,
      roleId
    };

    const result = await createPortalUserInDB(knex, input);

    // Revalidate paths after successful creation
    if (result.success) {
      revalidatePath('/client/settings/users');
      revalidatePath('/contacts');
    }

    return {
      success: result.success,
      error: result.error
    };
  } catch (error) {
    console.error('Error creating client user:', error);
    return {
      success: false,
      error: clientUserActionErrorMessage(error, 'Failed to create client user')
    };
  }
});


/**
 * Upload a contact avatar image
 *
 * Allows an authenticated client user to upload an avatar for their own linked contact record,
 * or an MSP user with appropriate permissions to manage contact avatars.
 */
export const uploadContactAvatar = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  contactId: string,
  formData: FormData
): Promise<{ success: boolean; message?: string; imageUrl?: string | null }> => {
  const { knex } = await createTenantKnex();

  if (!await canManageContactAvatar(currentUser, tenant, contactId, knex)) {
    return { success: false, message: 'You do not have permission to modify this contact\'s avatar' };
  }

  const file = formData.get('avatar') as File;
  if (!file) {
    return { success: false, message: 'No avatar file provided' };
  }

  // Verify contact exists
  const contact = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return await tenantDb(trx, tenant).table('contacts')
      .where({ contact_name_id: contactId })
      .first();
  });
  if (!contact) {
    return { success: false, message: 'Contact not found' };
  }

  try {
    // Call the generic entity image upload service
    const uploadResult = await uploadEntityImage(
      'contact',
      contactId,
      file,
      currentUser.user_id,
      tenant,
      'contact_avatar',
      true
    );

    if (!uploadResult.success) {
      return { success: false, message: uploadResult.message || 'Failed to upload contact avatar' };
    }

    // Invalidate cache for relevant paths
    revalidatePath(`/contacts/${contactId}`);
    revalidatePath('/contacts');
    revalidatePath('/client/profile');

    // Generate the URL for the newly uploaded avatar
    return { success: true, imageUrl: uploadResult.imageUrl };
  } catch (error) {
    console.error('[ClientUserActions] Failed to upload contact avatar:', {
      operation: 'uploadContactAvatar',
      contactId,
      userId: currentUser.user_id,
      tenant,
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
      errorStack: error instanceof Error ? error.stack : undefined,
      errorName: error instanceof Error ? error.name : undefined
    });
    const message = clientUserActionErrorMessage(error, 'Failed to upload contact avatar');
    return { success: false, message };
  }
});

/**
 * Delete a contact's avatar
 *
 * Allows an authenticated client user to delete the avatar for their own linked contact record,
 * or an MSP user with appropriate permissions to manage contact avatars.
 */
export const deleteContactAvatar = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  contactId: string
): Promise<{ success: boolean; message?: string }> => {
  const { knex } = await createTenantKnex();

  if (!await canManageContactAvatar(currentUser, tenant, contactId, knex)) {
    return { success: false, message: 'You do not have permission to delete this contact\'s avatar' };
  }

  // Verify contact exists
  const contact = await withTransaction(knex, async (trx: Knex.Transaction) => {
    return await tenantDb(trx, tenant).table('contacts')
      .where({ contact_name_id: contactId })
      .first();
  });
  if (!contact) {
    return { success: false, message: 'Contact not found' };
  }

  try {
    // Call the generic entity image delete service
    const deleteResult = await deleteEntityImage(
      'contact',
      contactId,
      currentUser.user_id,
      tenant
    );

    if (!deleteResult.success) {
      // The service function already logs errors, just return success: true if no image was found (as per original logic)
      // or if the deletion was successful. If it failed, the service returns success: false.
      // We return success: true here to match the original logic where finding no association was considered success.
      // The service handles the case where deletion fails internally.
      // Let's adjust slightly: if the service says success: false, we should probably return that.
      // If the service says success: true (meaning deleted or not found), we return success: true.
      // The original logic returned success: true if no association was found. deleteEntityImage returns success: true in that case too.
      // So, we just need to check if deleteResult.success is false.
       if (deleteResult.message && deleteResult.message.includes("No contact image found to delete")) {
         // If no image was found, it's considered a success in this context
         return { success: true };
       }
       // Otherwise, return the result from the service
       return { success: deleteResult.success, message: deleteResult.message };
    }

    // Invalidate cache for relevant paths
    revalidatePath(`/contacts/${contactId}`);
    revalidatePath('/contacts');
    revalidatePath('/client/profile');

    return { success: true };
  } catch (error) {
    console.error('[ClientUserActions] Failed to delete contact avatar:', {
      operation: 'deleteContactAvatar',
      contactId,
      userId: currentUser.user_id,
      tenant,
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
      errorStack: error instanceof Error ? error.stack : undefined,
      errorName: error instanceof Error ? error.name : undefined
    });
    const message = clientUserActionErrorMessage(error, 'Failed to delete contact avatar');
    return { success: false, message };
  }
});

/**
 * Get tenant slug for sign-out redirect URL.
 * Server action wrapper so client components don't import @alga-psa/db directly.
 */
export const getSignOutTenantSlug = withAuth(async (
  _user: IUserWithRoles,
  { tenant }: AuthContext
): Promise<string | null> => {
  try {
    return await getTenantSlugForTenant(tenant);
  } catch (error) {
    console.error('Error getting tenant slug for sign out:', error);
    return null;
  }
});

/**
 * Check client portal permissions for navigation
 * Returns permissions for billing, user management, client settings, and account
 */
export const checkClientPortalPermissions = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext
): Promise<{
  hasBillingAccess: boolean;
  hasUserManagementAccess: boolean;
  hasClientReadAccess: boolean;
  hasAccountAccess: boolean;
  hasVisibilityGroupAccess: boolean;
  hasProjectAccess: boolean;
  hasDocumentAccess: boolean;
  hasWarrantyReportAccess: boolean;
  hasAuditReportAccess: boolean;
  hasServiceSummaryReportAccess: boolean;
  isLicenseDistributor: boolean;
  hasClientAssetScope: boolean;
}> => {
  try {
    const { knex } = await createTenantKnex();

    // Check if this is a hosted tenant (has Stripe customer record)
    const scopedDb = tenantDb(knex, tenant);

    const isHosted = await scopedDb.table('stripe_customers')
      .first()
      .then(result => !!result)
      .catch(() => false);

    // Check permissions using the hasPermission function from rbac
    // The portal reports are off until the MSP grants them to a portal
    // role, so each is its own resource rather than a flag on an existing one.
    const [hasBilling, hasUser, hasClient, hasSettings, hasProject, hasDocument, hasWarrantyReport, hasAuditReport, hasServiceSummaryReport] = await Promise.all([
      hasPermission(currentUser, 'billing', 'read'),
      hasPermission(currentUser, 'user', 'read'),
      hasPermission(currentUser, 'client', 'read'),
      hasPermission(currentUser, 'settings', 'read'),
      hasPermission(currentUser, 'project', 'read'),
      hasPermission(currentUser, 'document', 'read'),
      hasPermission(currentUser, 'warranty_report', 'read'),
      hasPermission(currentUser, 'audit_report', 'read'),
      hasPermission(currentUser, 'service_summary_report', 'read')
    ]);

    // The grant opens a report only while the MSP offers it in the portal.
    const portalSettings = hasWarrantyReport || hasAuditReport || hasServiceSummaryReport
      ? await getClientPortalFeatureSettingsForTenant(knex, tenant)
      : null;
    const hasWarrantyReportAccess = hasWarrantyReport
      && !!portalSettings && clientPortalReportEnabled(portalSettings, 'warrantyReportEnabled');
    const hasAuditReportAccess = hasAuditReport
      && !!portalSettings && clientPortalReportEnabled(portalSettings, 'auditReportEnabled');
    // The service summary also has a tier.
    const hasServiceSummaryReportAccess = hasServiceSummaryReport
      && isClientUserType(currentUser.user_type) && !!currentUser.contact_id
      && !!portalSettings && clientPortalReportEnabled(portalSettings, 'serviceSummaryEnabled')
      && await tenantTierHasServiceSummary(tenant, currentUser.user_id);

    let hasVisibilityGroupAccess = false;
    if (currentUser.user_type === 'client' && currentUser.contact_id) {
      const actorContact = await scopedDb.table('contacts')
        .where({
          contact_name_id: currentUser.contact_id
        })
        .select('is_client_admin')
        .first();
      hasVisibilityGroupAccess = !!actorContact?.is_client_admin;
    }

    // S40: the checkout-ledger nav link needs `asset_checkout:read` and the effective asset scope (forced to
    // `client` for client admins), the same server-side gate as the ledger action. The portal flag is read
    // client-side; any failure reads as "no".
    let hasClientAssetScope = false;
    if (currentUser.user_type === 'client' && currentUser.contact_id) {
      try {
        if (await hasPermission(currentUser, 'asset_checkout', 'read')) {
          const contactId = currentUser.contact_id;
          const visibility = await withTransaction(knex, (trx: Knex.Transaction) =>
            getClientContactVisibilityContext(trx, tenant, contactId),
          );
          hasClientAssetScope = visibility.effectiveAssetScope === 'client';
        }
      } catch {
        hasClientAssetScope = false;
      }
    }

    // Appliance-license distribution is Enterprise-only; resolved via the
    // @enterprise seam (no-op stub on CE), so no licensing logic ships in CE.
    const { isLicenseDistributionTenant } = await import('@enterprise/lib/license/distributionTenant');

    return {
      hasBillingAccess: hasBilling,
      hasUserManagementAccess: hasUser,
      hasClientReadAccess: hasClient,
      // Account access requires both hosted tenant and settings permission
      hasAccountAccess: isHosted && hasSettings,
      hasVisibilityGroupAccess,
      // Navigation entries for role-gated sections; the routes enforce the same
      // permissions server-side.
      hasProjectAccess: hasProject,
      hasDocumentAccess: hasDocument,
      hasWarrantyReportAccess,
      hasAuditReportAccess,
      hasServiceSummaryReportAccess,
      // Only the Nine Minds distribution tenant (with distribution enabled) sees
      // the appliance-license surface.
      isLicenseDistributor: isLicenseDistributionTenant(tenant),
      hasClientAssetScope
    };
  } catch (error) {
    console.error('Error checking client portal permissions:', error);
    return {
      hasBillingAccess: false,
      hasUserManagementAccess: false,
      hasClientReadAccess: false,
      hasAccountAccess: false,
      hasVisibilityGroupAccess: false,
      hasProjectAccess: false,
      hasDocumentAccess: false,
      hasWarrantyReportAccess: false,
      hasAuditReportAccess: false,
      hasServiceSummaryReportAccess: false,
      isLicenseDistributor: false,
      hasClientAssetScope: false
    };
  }
});
