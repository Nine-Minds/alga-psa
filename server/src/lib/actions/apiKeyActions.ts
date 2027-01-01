'use server'

import { ApiKeyService } from '@alga-psa/auth';
import { getUserRoles } from '@alga-psa/auth/actions';
import { IRole } from '@alga-psa/types';
import { withAuth } from '@alga-psa/auth/withAuth';
import { isApiCredentialsRefusedError } from '@alga-psa/authorization/subject/principalKind';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { deleteMcpWebhooksForOwner } from '@/lib/webhooks/ownerLifecycle';

type ApiKeyActionError = ActionMessageError | ActionPermissionError;

interface ApiKeyCreateView {
  api_key_id: string;
  api_key: string;
  description: string | null;
  created_at: Date;
  expires_at: Date | null;
  purpose: string | null;
  metadata: Record<string, unknown> | null;
  usage_limit: number | null;
  usage_count: number;
}

interface ApiKeyListView {
  api_key_id: string;
  description: string | null;
  created_at: Date;
  last_used_at: Date | null;
  expires_at: Date | null;
  purpose: string | null;
  metadata: Record<string, unknown> | null;
  usage_limit: number | null;
  usage_count: number;
  active: boolean;
}

interface AdminApiKeyListView extends ApiKeyListView {
  username: string;
  first_name: string | null;
  last_name: string | null;
  user_type: string | null;
}

/**
 * API keys are internal-user credentials. A client-portal identity must not be
 * able to mint, list, or deactivate them — even when a client role happens to
 * carry an admin-like name. Returns a permission error for client users and
 * null for internal users.
 */
function clientUserPermissionError(user: { user_type?: string }): ActionPermissionError | null {
  if (user.user_type === 'client') {
    return permissionError('Permission denied: API key management is restricted to internal users', 'msp/profile:errors.apiKeys.internalOnly');
  }
  return null;
}

async function isTenantAdmin(userId: string): Promise<boolean> {
  const userRoles = await getUserRoles(userId);
  return userRoles.some((role: IRole) => role.role_name.toLowerCase() === 'admin');
}

async function requireTenantAdminPermission(userId: string): Promise<ActionPermissionError | null> {
  if (await isTenantAdmin(userId)) {
    return null;
  }

  return permissionError('Permission denied: Admin access required', 'msp/profile:errors.permissions.adminRequired');
}

/** Users may only deactivate keys they own; another user's key reads as not found. */
async function requireOwnApiKeyPermission(
  userId: string,
  tenant: string,
  apiKeyId: string,
): Promise<ActionMessageError | null> {
  const apiKeys = await ApiKeyService.listUserApiKeys(userId, tenant);
  if (apiKeys.some(key => key.api_key_id === apiKeyId)) {
    return null;
  }

  return actionError('API key not found.', 'msp/profile:errors.apiKeys.notFound');
}

/**
 * Create a new API key for the current user
 */
export const createApiKey = withAuth(async (
  user,
  { tenant },
  description?: string,
  expiresAt?: string,
): Promise<ApiKeyCreateView | ApiKeyActionError> => {
  const clientError = clientUserPermissionError(user);
  if (clientError) {
    return clientError;
  }

  const expiresOn = expiresAt ? new Date(expiresAt) : undefined;
  if (expiresAt && Number.isNaN(expiresOn?.getTime())) {
    return actionError('Choose a valid expiration date for this API key.', 'msp/profile:errors.apiKeys.invalidExpiration');
  }

  let apiKey;
  try {
    apiKey = await ApiKeyService.createApiKey(
      user.user_id,
      description,
      expiresOn,
      { tenantId: tenant }
    );
  } catch (error) {
    // The issuance boundary refuses a principal kind that holds no API credentials (a seat technician).
    if (isApiCredentialsRefusedError(error)) {
      return actionError('API keys are not available for this account.', 'msp/profile:errors.apiKeys.notAvailableForAccount');
    }
    throw error;
  }

  // Only return the full API key value upon creation
  return {
    api_key_id: apiKey.api_key_id,
    api_key: apiKey.api_key,
    description: apiKey.description,
    created_at: apiKey.created_at,
    expires_at: apiKey.expires_at,
    purpose: apiKey.purpose,
    metadata: apiKey.metadata,
    usage_limit: apiKey.usage_limit,
    usage_count: apiKey.usage_count,
  };
});

/**
 * List all API keys for the current user
 */
export const listApiKeys = withAuth(async (user, { tenant }): Promise<ApiKeyListView[]> => {
  const clientError = clientUserPermissionError(user);
  if (clientError) {
    return clientError;
  }

  const apiKeys = await ApiKeyService.listUserApiKeys(user.user_id, tenant);

  // Remove sensitive information from the response
  return apiKeys.map(key => ({
    api_key_id: key.api_key_id,
    description: key.description,
    created_at: key.created_at,
    last_used_at: key.last_used_at,
    expires_at: key.expires_at,
    purpose: key.purpose,
    metadata: key.metadata,
    usage_limit: key.usage_limit,
    usage_count: key.usage_count,
    active: key.active,
  }));
});

/**
 * Deactivate an API key
 */
export const deactivateApiKey = withAuth(async (
  user,
  { tenant },
  apiKeyId: string,
): Promise<{ deactivated: true } | ApiKeyActionError> => {
  const clientError = clientUserPermissionError(user);
  if (clientError) {
    return clientError;
  }

  const ownershipError = await requireOwnApiKeyPermission(user.user_id, tenant, apiKeyId);
  if (ownershipError) {
    return ownershipError;
  }

  await ApiKeyService.deactivateApiKey(apiKeyId, tenant);
  await deleteMcpWebhooksForOwner(tenant, { ownerKind: 'mcp_api_key', connectionId: apiKeyId });
  return { deactivated: true };
});

/**
 * List all API keys across users (admin only)
 */
export const adminListApiKeys = withAuth(async (
  user,
  { tenant },
): Promise<AdminApiKeyListView[] | ApiKeyActionError> => {
  // The internal-user boundary precedes the admin role check: a client user
  // with an admin-like role name must still be denied.
  const clientError = clientUserPermissionError(user);
  if (clientError) {
    return clientError;
  }

  // Check if user has admin role
  const adminError = await requireTenantAdminPermission(user.user_id);
  if (adminError) {
    return adminError;
  }

  const apiKeys = await ApiKeyService.listAllApiKeys(tenant);

  // Remove sensitive information from the response
  return apiKeys.map(key => ({
    api_key_id: key.api_key_id,
    description: key.description,
    username: key.username,
    first_name: key.first_name,
    last_name: key.last_name,
    user_type: key.user_type,
    created_at: key.created_at,
    last_used_at: key.last_used_at,
    expires_at: key.expires_at,
    purpose: key.purpose,
    metadata: key.metadata,
    usage_limit: key.usage_limit,
    usage_count: key.usage_count,
    active: key.active,
  }));
});

/**
 * Admin deactivate any API key
 */
export const adminDeactivateApiKey = withAuth(async (
  user,
  { tenant },
  apiKeyId: string,
): Promise<{ deactivated: true } | ApiKeyActionError> => {
  const clientError = clientUserPermissionError(user);
  if (clientError) {
    return clientError;
  }

  // Check if user has admin role
  const adminError = await requireTenantAdminPermission(user.user_id);
  if (adminError) {
    return adminError;
  }

  try {
    await ApiKeyService.adminDeactivateApiKey(apiKeyId, tenant);
    await deleteMcpWebhooksForOwner(tenant, { ownerKind: 'mcp_api_key', connectionId: apiKeyId });
    return { deactivated: true };
  } catch (error) {
    if (error instanceof Error && error.message.includes('not found')) {
      return actionError('API key not found.', 'msp/profile:errors.apiKeys.notFound');
    }
    throw error;
  }
});
