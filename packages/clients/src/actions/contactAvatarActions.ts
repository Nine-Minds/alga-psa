'use server';

import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { createTenantKnex } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { revalidatePath } from 'next/cache';
import { uploadEntityImage, deleteEntityImage } from '@alga-psa/storage';
import { withAuth, type AuthContext } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { canManageContactAvatar } from '@alga-psa/user-composition/lib/contactAvatarAuthorization';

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

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeRecordMutation(trx, {
        tenant, user: currentUser, resourceType: 'contact', action: 'update', recordId: contactId,
      });
      return uploadEntityImage(
        'contact', contactId, file, currentUser.user_id, tenant, 'contact_avatar', true, 'default', { transaction: trx },
      );
    });
    if (!result.success) {
      return { success: false, message: result.message };
    }

    revalidatePath(`/contacts/${contactId}`);
    revalidatePath(`/msp/contacts/${contactId}`);
    revalidatePath('/contacts');
    revalidatePath('/client/profile');

    return { success: true, imageUrl: result.imageUrl };
  } catch (error) {
    if (error instanceof RecordMutationNotFoundError) return { success: false, message: error.message };
    console.error('[contactAvatarActions] Failed to upload contact avatar:', error);
    return { success: false, message: 'Failed to upload contact avatar' };
  }
});

/**
 * Delete a contact's avatar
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

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeRecordMutation(trx, {
        tenant, user: currentUser, resourceType: 'contact', action: 'update', recordId: contactId,
      });
      return deleteEntityImage('contact', contactId, currentUser.user_id, tenant, undefined, 'default', trx);
    });
    if (!result.success) {
      return { success: false, message: result.message };
    }

    revalidatePath(`/contacts/${contactId}`);
    revalidatePath(`/msp/contacts/${contactId}`);
    revalidatePath('/contacts');
    revalidatePath('/client/profile');

    return { success: true };
  } catch (error) {
    if (error instanceof RecordMutationNotFoundError) return { success: false, message: error.message };
    console.error('[contactAvatarActions] Failed to delete contact avatar:', error);
    return { success: false, message: 'Failed to delete contact avatar' };
  }
});
