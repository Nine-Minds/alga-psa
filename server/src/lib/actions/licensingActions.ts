'use server';

import { withAuth, type AuthContext } from '@alga-psa/auth/withAuth';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { IUserWithRoles } from '@alga-psa/types';
import { getConnection, tenantDb } from '@alga-psa/db';
import { getLicenseUsage, type LicenseUsage } from '@alga-psa/licensing/server';
import { isSelfHostLicensing } from '@alga-psa/licensing';
import { isEnterprise } from '@alga-psa/core/features';
import {
  readInternalUserSeatAvailability,
  type InternalUserSeatAvailability,
} from '@alga-psa/users/lib/internalUserLicenseGuard';

export interface UserSeatAvailability extends InternalUserSeatAvailability {
  /** Licenses are bought in the app (hosted Enterprise), as the purchase route layout decides. */
  purchaseInApp: boolean;
  /** The viewer may also buy them: account management update, which addLicensesAction requires. */
  canPurchaseLicenses: boolean;
}

/**
 * Whether a new MSP user or invitation would be admitted now, for the Users
 * screen. Read through the seat guard itself so the screen and the refusal agree.
 */
export const getUserSeatAvailabilityAction = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext
): Promise<UserSeatAvailability> => {
  if (!await hasPermission(user, 'user', 'read')) {
    throw new Error('Permission denied');
  }

  const knex = await getConnection(tenant);
  const availability = await knex.transaction((trx) => readInternalUserSeatAvailability(trx, tenant));
  const purchaseInApp = isEnterprise && !(await isSelfHostLicensing());
  const canPurchaseLicenses = purchaseInApp && await hasPermission(user, 'account_management', 'update');
  return { ...availability, purchaseInApp, canPurchaseLicenses };
});

/** Read license usage for the authenticated tenant. */
export const getLicenseUsageAction = withAuth(async (
  _user: IUserWithRoles,
  { tenant }: AuthContext
): Promise<{ success: boolean; data?: LicenseUsage; error?: string }> => {
  if (!await hasPermission(_user, 'account_management', 'read')) {
    throw new Error('Permission denied');
  }

  try {
    return { success: true, data: await getLicenseUsage(tenant) };
  } catch (error) {
    console.error('Error getting license usage:', error);
    return { success: false, error: 'Failed to get license usage' };
  }
});

/** Read the active internal-user count for the authenticated tenant. */
export const getActiveUserCountAction = withAuth(async (
  _user: IUserWithRoles,
  { tenant }: AuthContext
): Promise<{ success: boolean; data?: number; error?: string }> => {
  if (!await hasPermission(_user, 'account_management', 'read')) {
    throw new Error('Permission denied');
  }

  try {
    const knex = await getConnection(tenant);
    const result = await tenantDb(knex, tenant).table('users')
      .where({ user_type: 'internal', is_inactive: false })
      .count('user_id as count')
      .first();
    return { success: true, data: parseInt(result?.count as string || '0', 10) };
  } catch (error) {
    console.error('Error getting active user count:', error);
    return { success: false, error: 'Failed to get active user count' };
  }
});
