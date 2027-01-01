'use server'

import { getUserRoles } from '@alga-psa/auth/actions';
import { withAuth } from '@alga-psa/auth/withAuth';
import type { IRole } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { isUuidShaped } from '@alga-psa/validation';
import { isEnterpriseEdition } from '@/lib/features';

/** One person's connection of an AI app over MCP, as the tenant's admins see it. */
export interface AdminMcpConnection {
  grantId: string;
  ownerUserId: string;
  ownerName: string | null;
  ownerEmail: string | null;
  ownerInactive: boolean;
  clientId: string;
  clientName: string | null;
  clientHost: string;
  connectedAt: string;
  /** When the app last renewed its sign-in, which is close to but not exactly its last use. */
  lastActiveAt: string | null;
}

/** The internal-user check comes first: a client user with a role named Admin is still refused. */
async function requireInternalAdmin(user: { user_id: string; user_type?: string }): Promise<ActionPermissionError | null> {
  if (user.user_type !== 'internal') {
    return permissionError(
      'Permission denied: MCP connection management is restricted to internal users',
      'msp/profile:errors.mcpConnections.internalOnly',
    );
  }
  const roles = await getUserRoles(user.user_id);
  return roles.some((role: IRole) => role.role_name.toLowerCase() === 'admin')
    ? null
    : permissionError('Permission denied: Admin access required', 'msp/profile:errors.permissions.adminRequired');
}

/** The active MCP connections of everyone in the tenant (admin only). */
export const adminListMcpConnections = withAuth(async (
  user,
  { tenant },
): Promise<AdminMcpConnection[] | ActionPermissionError> => {
  const denied = await requireInternalAdmin(user);
  if (denied) return denied;
  if (!isEnterpriseEdition()) return [];

  const { listTenantConnections } = await import('@product/mcp/entry');
  return listTenantConnections(tenant);
});

/** Disconnects anyone's MCP client (admin only). A connection of another tenant looks the same as a missing one. */
export const adminDisconnectMcpConnection = withAuth(async (
  user,
  { tenant },
  grantId: string,
): Promise<{ disconnected: true } | ActionMessageError | ActionPermissionError> => {
  const denied = await requireInternalAdmin(user);
  if (denied) return denied;

  const notFound = () => actionError('Connection not found.', 'msp/profile:errors.mcpConnections.notFound');
  if (!isEnterpriseEdition() || !isUuidShaped(grantId)) return notFound();

  const { adminRevokeGrant } = await import('@product/mcp/entry');
  const revoked = await adminRevokeGrant({ tenant, grantId, actorUserId: user.user_id });
  return revoked ? { disconnected: true } : notFound();
});
