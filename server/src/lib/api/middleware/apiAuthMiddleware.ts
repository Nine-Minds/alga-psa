/**
 * Improved API Authentication Middleware
 * Handles API key authentication with proper tenant context
 */

import { NextRequest, NextResponse } from 'next/server';
import { ApiKeyServiceForApi } from '../../services/apiKeyServiceForApi';
import { runWithTenant } from '../../db';
import type { IUserWithRoles } from '@alga-psa/types';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { getAdminConnection } from '@alga-psa/db';
import {
  coManagedAcceptancePendingError,
  isCoManagedAwaitingAcceptanceLazily,
} from '@alga-psa/licensing/lifecycle';
import { getTenantProduct, ProductAccessError } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import { 
  ApiRequest, 
  AuthenticatedApiRequest,
  UnauthorizedError,
  buildAuthenticatedApiContext,
  handleApiError 
} from './apiMiddleware';
import { enforceApiRateLimit } from '../rateLimit/enforce';

export interface AuthenticateApiKeyRequestOptions {
  allowBearerToken?: boolean;
  deriveTenantFromKey?: boolean;
}

function extractApiKeyFromRequest(
  req: NextRequest,
  options: AuthenticateApiKeyRequestOptions = {},
): string | null {
  const headerApiKey = req.headers.get('x-api-key');
  if (headerApiKey) {
    return headerApiKey;
  }

  if (!options.allowBearerToken) {
    return null;
  }

  const authHeader = req.headers.get('authorization');
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7);
  }

  return null;
}

export async function authenticateApiKeyRequest(
  req: NextRequest,
  options: AuthenticateApiKeyRequestOptions = {},
): Promise<AuthenticatedApiRequest> {
  const apiKey = extractApiKeyFromRequest(req, options);

  if (!apiKey) {
    throw new UnauthorizedError('API key required');
  }

  let tenantId = options.deriveTenantFromKey ? null : req.headers.get('x-tenant-id');
  let keyRecord;

  if (tenantId) {
    keyRecord = await ApiKeyServiceForApi.validateApiKeyForTenant(apiKey, tenantId);
  } else {
    keyRecord = await ApiKeyServiceForApi.validateApiKeyAnyTenant(apiKey);
    if (keyRecord) {
      tenantId = keyRecord.tenant;
    }
  }

  if (!keyRecord) {
    throw new UnauthorizedError('Invalid API key');
  }

  if (!tenantId) {
    throw new UnauthorizedError('Tenant ID not found');
  }

  // A co-managed workspace awaiting its customer's acceptance has no API yet. Cached per
  // process, so a plain PSA tenant pays no statement here after the first probe.
  if (await isCoManagedAwaitingAcceptanceLazily(() => getAdminConnection(), tenantId)) {
    throw coManagedAcceptancePendingError();
  }

  const apiRequest = req as AuthenticatedApiRequest;
  apiRequest.context = await buildAuthenticatedApiContext(keyRecord, req);
  apiRequest.context.rateLimit = await enforceApiRateLimit(apiRequest, apiRequest.context);

  return apiRequest;
}

/**
 * Enhanced authentication middleware that properly handles API key auth
 */
export async function withApiKeyAuth(
  handler: (req: ApiRequest) => Promise<NextResponse>,
  options?: AuthenticateApiKeyRequestOptions,
) {
  return async (req: NextRequest): Promise<NextResponse> => {
    try {
      const apiRequest = await authenticateApiKeyRequest(req, options);

      const productCode = await getTenantProduct(apiRequest.context!.tenant);
      const pathname = new URL(req.url).pathname;
      if (resolveProductApiBehavior(productCode, pathname) === 'denied') {
        throw new ProductAccessError(`api:${pathname}`, productCode);
      }

      // Run the handler within the tenant context and with the API-key user
      // established, so `withAuth`-wrapped server actions resolve the caller.
      return await runWithTenant(apiRequest.context!.tenant, async () => {
        const user = apiRequest.context!.user as unknown as IUserWithRoles;
        return await runWithApiKeyUser(user, () => handler(apiRequest));
      });
    } catch (error) {
      return handleApiError(error);
    }
  };
}
