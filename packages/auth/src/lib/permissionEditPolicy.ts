import type { IPermission, IRole } from '@alga-psa/types';

/** Keep system Admin grants locked, except the explicitly opt-in portal report. */
export function isPermissionEditLocked(
  role: Pick<IRole, 'role_name' | 'client' | 'msp'>,
  permission?: Pick<IPermission, 'resource' | 'action' | 'client' | 'msp'>,
): boolean {
  if (role.role_name.toLowerCase() !== 'admin') return false;
  return !(role.client && !role.msp && permission?.client && !permission.msp
    && permission.resource === 'service_summary_report' && permission.action === 'read');
}
