import { checkMultiplePermissions } from '@alga-psa/auth/rbac';
import type { IUserWithRoles } from '@alga-psa/types';

export async function requireAccountingPermissions(
  user: IUserWithRoles,
  ...permissions: Parameters<typeof checkMultiplePermissions>[1]
): Promise<void> {
  const results = await checkMultiplePermissions(user, permissions);
  if (results.length !== permissions.length || results.some(({ granted }) => !granted)) {
    throw new Error('Forbidden');
  }
}
