/**
 * API Middleware Framework
 * Provides authentication, authorization, validation, and error handling for REST API endpoints
 */

import { hasApiContextPermission } from './apiContextPermission';
import { apiWriteOrigin } from './apiWriteOrigin';
import { NextRequest, NextResponse } from 'next/server';
import { applyFieldRangeRequests } from '../utils/fieldRange';
import { ZodSchema, ZodError } from 'zod';
import { ApiKeyServiceForApi } from '../../services/apiKeyServiceForApi';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import type { SafeApiUser } from '@alga-psa/users';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { runAsSystem } from '@alga-psa/db';
import { runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import type { RateLimitDecision } from '../rateLimit/enforce';
import { enforceApiRateLimit } from '../rateLimit/enforce';
import { redactSensitiveFields } from '../utils/redactSensitiveFields';
import type { BucketConfig } from '@alga-psa/core/rateLimit';
import {
  resolveServicePrincipalApiContext,
  mapServicePrincipalError,
  assertNoDelegationHeaders,
} from '@product/service-principals/entry';
import { isInteractiveUserType } from '@alga-psa/types';
import { isRecordCreateDeniedError } from '@alga-psa/authorization/recordCreateAuthorization';

/** Who the request is made as. Defaults to the key owner (`kind: 'user'`). */
export interface ApiPrincipal {
  userId: string;
  userType: string;
  kind: 'user' | 'service';
}

export interface ApiContext {
  userId: string;
  tenant: string;
  user?: SafeApiUser | null;
  apiKeyId?: string;
  rateLimitSubjectId?: string;
  rateLimit?: RateLimitDecision | null;
  kind?: 'system' | 'user';
  /** The authenticated key owner. Defaults to the owner as a plain user. */
  principal?: ApiPrincipal;
  /** User named by a delegation header, if any. Unset by default. */
  actAsUserId?: string | null;
  /** User the request is evaluated and attributed as. Defaults to the key owner; equals `userId`. */
  effectiveUserId?: string;
  /** Principal the work was done through when acting as another user; null otherwise. */
  viaPrincipalUserId?: string | null;
  /** Optional token-bucket override honored by enforceApiRateLimit. */
  rateLimitConfig?: BucketConfig;
}

export interface ApiRequest extends NextRequest {
  context?: ApiContext;
  params?: any;
}

export interface AuthenticatedApiContext extends ApiContext {
  user: SafeApiUser;
  kind?: 'user';
}

export interface AuthenticatedApiRequest extends NextRequest {
  context: AuthenticatedApiContext;
  params?: any;
}

export * from './apiErrors';
import {
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  BadRequestError,
  UnprocessableEntityError,
  BadGatewayError,
  NotImplementedError,
  TooManyRequestsError,
  type ApiError,
} from './apiErrors';

export type ServerActionErrorResult =
  | { readonly permissionError: string }
  | { readonly actionError: string };

export function isServerActionErrorResult(value: unknown): value is ServerActionErrorResult {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.permissionError === 'string' ||
    typeof candidate.actionError === 'string'
  );
}

function getActionErrorStatus(message: string): number {
  const normalized = message.toLowerCase();
  if (normalized.includes('not found')) {
    return 404;
  }
  if (normalized.includes('already exists')) {
    return 409;
  }
  return 400;
}

export function createServerActionErrorResponse(error: ServerActionErrorResult): NextResponse {
  if ('permissionError' in error) {
    return NextResponse.json({
      error: {
        code: 'FORBIDDEN',
        message: error.permissionError,
      },
    }, { status: 403 });
  }

  // A refused external link is the same conflict here as when the create paths throw it.
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && EXTERNAL_LINK_ERROR_STATUS[code] === 409) {
    return NextResponse.json({ error: { code, message: error.actionError } }, { status: 409 });
  }

  const status = getActionErrorStatus(error.actionError);
  return NextResponse.json({
    error: {
      code: status === 404 ? 'NOT_FOUND' : status === 409 ? 'CONFLICT' : 'BAD_REQUEST',
      message: error.actionError,
    },
  }, { status });
}

/**
 * The same status mapping as createServerActionErrorResponse, for a caller
 * that must throw rather than return a NextResponse -- a service method
 * sharing a transaction with its caller's insert, where only a thrown error
 * rolls the write back. handleApiError already knows how to map the typed
 * ApiError this throws, so the refusal still reaches the client as a 4xx
 * instead of escaping as an unmapped fault.
 */
export function throwServerActionError(error: ServerActionErrorResult): never {
  if ('permissionError' in error) {
    throw new ForbiddenError(error.permissionError);
  }
  const status = getActionErrorStatus(error.actionError);
  if (status === 404) {
    throw new NotFoundError(error.actionError);
  }
  if (status === 409) {
    throw new ConflictError(error.actionError);
  }
  throw new ValidationError(error.actionError);
}

const APPLICATION_ERROR_STATUS: Record<string, number> = {
  CO_MANAGED_NOT_ACTIVE: 409,
  CO_MANAGED_SEAT_LIMIT: 403,
  CO_MANAGED_LICENSE_LAPSED: 403,
  CO_MANAGED_ALLOCATION_CONFLICT: 409,
  CO_MANAGED_INVITATION_INVALID: 409,
  CO_MANAGED_READ_ONLY: 423,
  API_CREDENTIALS_REFUSED: 403,
  HUMAN_WORK_ASSIGNEE_INVALID: 422,
  QBO_AUTH_ERROR: 401,
  QBO_CONFIG_MISSING: 400,
  QBO_INVALID_INPUT: 400,
  QBO_NOT_FOUND: 404,
  QBO_SETUP_INCOMPLETE: 409,
  QBO_STALE_OBJECT: 409,
  QBO_VALIDATION_ERROR: 400,
  QBO_API_ERROR: 502,
  QBO_REFRESH_FAILED: 502,
  XERO_CONNECTION_NOT_FOUND: 404,
  XERO_NOT_CONFIGURED: 409,
  XERO_REFRESH_EXPIRED: 401,
  XERO_UNAUTHORIZED: 401,
  XERO_VALIDATION_ERROR: 400,
  XERO_API_ERROR: 502,
};

// External-link validation failures surface from tenant link actions and the
// ticket/comment create paths (via ExternalLinkValidationError). They are
// client input problems, not server faults, so map each code to a 4xx while
// preserving the machine-readable code (e.g. origin_exists, duplicate_external_link).
const EXTERNAL_LINK_ERROR_STATUS: Record<string, number> = {
  ticket_not_found: 404,
  project_not_found: 404,
  task_not_found: 404,
  comment_not_found: 404,
  link_not_found: 404,
  system_not_found: 422,
  external_id_required: 422,
  invalid_url: 422,
  url_required: 422,
  invalid_relationship: 422,
  invalid_entity_type: 422,
  invalid_system_key: 422,
  system_label_required: 422,
  origin_exists: 409,
  duplicate_external_link: 409,
  ambiguous_external_link: 409,
  system_in_use: 409,
};

function isBundlePropagationConfirmationRequiredError(
  error: unknown
): error is { message: string; preview?: any; details?: any } {
  return (
    Boolean(error) &&
    typeof error === 'object' &&
    (error as { name?: unknown }).name === 'BundlePropagationConfirmationRequiredError'
  );
}

function isExternalLinkValidationError(error: unknown): error is { code: string; message: string } {
  return (
    Boolean(error) &&
    typeof error === 'object' &&
    (error as { name?: unknown }).name === 'ExternalLinkValidationError' &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}

function getApplicationErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') {
    return undefined;
  }

  return APPLICATION_ERROR_STATUS[code];
}

/**
 * Contexts produced by the edition boundary (resolveServicePrincipalApiContext).
 * Only membership here, never a field on the context, makes a non-internal
 * principal acceptable to assertApiPrincipal, so a forged `principal` is inert.
 */
const boundaryProducedContexts = new WeakSet<object>();

/**
 * The authenticated API principal is an internal-user credential, or a context
 * the edition boundary produced for a non-user principal. A client user must
 * never be admitted to an API context, even if a validator was accidentally
 * bypassed, replaced, or mocked permissively. This is the final
 * context-construction defense before a handler runs.
 *
 * Accepts the loaded API user (the copied-auth controllers) or a built context.
 */
export function assertApiPrincipal(
  subject: SafeApiUser | ApiContext | null | undefined
): asserts subject is SafeApiUser | AuthenticatedApiContext {
  if (!subject) {
    throw new UnauthorizedError('User not found');
  }
  if (boundaryProducedContexts.has(subject)) {
    return;
  }
  const userType =
    'user_type' in subject ? subject.user_type : (subject as ApiContext).user?.user_type;
  if (userType !== 'internal') {
    throw new UnauthorizedError('Invalid API key');
  }
}

export async function buildAuthenticatedApiContext(
  keyRecord: {
    user_id: string;
    tenant: string;
    api_key_id?: string;
    agent_id?: string | null;
  },
  req?: Request
): Promise<AuthenticatedApiContext> {
  const user = await findUserByIdForApi(keyRecord.user_id, keyRecord.tenant);

  // Owners that are neither internal nor client belong to the edition boundary.
  // The CE implementation returns null, which rejects the key exactly as before.
  if (user && !isInteractiveUserType(user.user_type)) {
    const boundaryContext = await resolveServicePrincipalApiContext(
      keyRecord,
      user,
      req ?? new Request('http://localhost')
    );
    if (!boundaryContext) {
      throw new UnauthorizedError('Invalid API key');
    }
    const context = boundaryContext as unknown as AuthenticatedApiContext;
    boundaryProducedContexts.add(context);
    assertApiPrincipal(context);
    return context;
  }

  assertApiPrincipal(user);
  if (req) assertNoDelegationHeaders(req);

  return {
    userId: keyRecord.user_id,
    tenant: keyRecord.tenant,
    apiKeyId: keyRecord.api_key_id,
    // The subject resolver reads `apiKeyId` off the user, so every authorization path that
    // receives this user (kernel checks, read narrowing, create checks) folds in the bundles
    // assigned to the key. Stamped here once so no controller has to remember it.
    user: keyRecord.api_key_id ? ({ ...user, apiKeyId: keyRecord.api_key_id } as SafeApiUser) : user,
    kind: 'user',
    principal: { userId: keyRecord.user_id, userType: user.user_type, kind: 'user' },
    actAsUserId: null,
    effectiveUserId: keyRecord.user_id,
    viaPrincipalUserId: null,
  };
}

/**
 * API key authentication with NM Store support.
 * - When `allowNmStore` is true and `x-api-key` equals `nm_store_api_key`,
 *   requires `x-tenant-id` (when `requireTenantForNmStore` is true) and sets a system context.
 * - Otherwise validates tenant-scoped API key and sets user context.
 */
export interface ApiKeyAuthOptions {
  allowNmStore?: boolean;
  requireTenantForNmStore?: boolean;
}

function validateRequestApiKey(req: ApiRequest, apiKey: string) {
  const tenantId = req.headers.get('x-tenant-id');
  return tenantId
    ? ApiKeyServiceForApi.validateApiKeyForTenant(apiKey, tenantId)
    : ApiKeyServiceForApi.validateApiKeyAnyTenant(apiKey);
}

let CACHED_NM_STORE_KEY: string | null = null;
let LAST_NM_STORE_FETCH = 0;
const NM_STORE_CACHE_TTL_MS = 60_000; // 1 minute

async function getNmStoreApiKey(): Promise<string | null> {
  const now = Date.now();
  if (CACHED_NM_STORE_KEY && now - LAST_NM_STORE_FETCH < NM_STORE_CACHE_TTL_MS) {
    return CACHED_NM_STORE_KEY;
  }
  try {
    const secretProvider = await getSecretProviderInstance();
    const key = await secretProvider.getAppSecret('nm_store_api_key');
    CACHED_NM_STORE_KEY = key || null;
    LAST_NM_STORE_FETCH = now;
    return CACHED_NM_STORE_KEY;
  } catch {
    return null;
  }
}

export function withApiKeyAuth(options: ApiKeyAuthOptions = {}) {
  const { allowNmStore = false, requireTenantForNmStore = true } = options;
  return function(handler: (req: ApiRequest) => Promise<NextResponse>) {
    return async (req: ApiRequest): Promise<NextResponse> => {
      try {
        const apiKey = req.headers.get('x-api-key');
        if (!apiKey) {
          throw new UnauthorizedError('API key required');
        }

        // NM Store global key path
        if (allowNmStore) {
          const nmKey = await getNmStoreApiKey();
          if (nmKey && apiKey === nmKey) {
            const tenantId = req.headers.get('x-tenant-id') || undefined;
            if (requireTenantForNmStore && !tenantId) {
              throw new BadRequestError('x-tenant-id header required for NM store key');
            }
            req.context = {
              userId: '00000000-0000-0000-0000-000000000000',
              tenant: tenantId as string,
              user: null,
              rateLimitSubjectId: 'nm_store',
              kind: 'system'
            };
            req.context.rateLimit = await enforceApiRateLimit(req, req.context);
            // Ensure system operations are allowed for downstream createSystemContext()
            const systemOrigin = apiWriteOrigin(req.context);
            return await runAsSystem('withApiKeyAuth.system', () => runWithWriteOrigin(systemOrigin, () => handler(req)));
          }
        }

        // Default tenant API key path
        const keyRecord = await validateRequestApiKey(req, apiKey);
        if (!keyRecord) {
          throw new UnauthorizedError('Invalid API key');
        }
        req.context = await buildAuthenticatedApiContext(keyRecord, req);
        req.context.rateLimit = await enforceApiRateLimit(req, req.context);

        return await runWithWriteOrigin(apiWriteOrigin(req.context), () => handler(req));
      } catch (error) {
        return handleApiError(error);
      }
    };
  };
}

/**
 * Authentication middleware - validates API key and sets user context
 */
export async function withAuth(handler: (req: ApiRequest) => Promise<NextResponse>) {
  return async (req: ApiRequest): Promise<NextResponse> => {
    try {
      const apiKey = req.headers.get('x-api-key');

      if (!apiKey) {
        throw new UnauthorizedError('API key required');
      }

      const keyRecord = await validateRequestApiKey(req, apiKey);

      if (!keyRecord) {
        throw new UnauthorizedError('Invalid API key');
      }

      req.context = await buildAuthenticatedApiContext(keyRecord, req);
      req.context.rateLimit = await enforceApiRateLimit(req, req.context);

      return await runWithWriteOrigin(apiWriteOrigin(req.context), () => handler(req));
    } catch (error) {
      return handleApiError(error);
    }
  };
}

/**
 * Authorization middleware - checks RBAC permissions
 */
export function withPermission(resource: string, action: string) {
  return function(handler: (req: ApiRequest) => Promise<NextResponse>) {
    return async (req: ApiRequest): Promise<NextResponse> => {
      try {
        if (!req.context?.user) {
          throw new UnauthorizedError('User context required');
        }

        const hasAccess = await hasApiContextPermission(req.context, resource, action);
        if (!hasAccess) {
          throw new ForbiddenError(`Permission denied: Cannot ${action} ${resource}`);
        }

        return await handler(req);
      } catch (error) {
        return handleApiError(error);
      }
    };
  };
}

/**
 * Validation middleware - validates request body against Zod schema
 */
export function withValidation(schema: ZodSchema) {
  return function(handler: (req: ApiRequest, validatedData: any) => Promise<NextResponse>) {
    return async (req: ApiRequest): Promise<NextResponse> => {
      try {
        const body = await req.json().catch(() => ({}));
        const validatedData = schema.parse(body);

        return await handler(req, validatedData);
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  };
}

/**
 * Query parameter validation middleware
 */
export function withQueryValidation(schema: ZodSchema) {
  return function(handler: (req: ApiRequest, validatedQuery: any) => Promise<NextResponse>) {
    return async (req: ApiRequest): Promise<NextResponse> => {
      try {
        const url = new URL(req.url);
        const query = Object.fromEntries(url.searchParams.entries());
        const validatedQuery = schema.parse(query);

        return await handler(req, validatedQuery);
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Query validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  };
}

/**
 * `withAuth` throws AuthenticationError when no session/API-key identity resolves.
 * Matched by name, not instanceof: packages and tests hold separate copies of the class.
 */
function isAuthenticationError(error: any): boolean {
  return error?.name === 'AuthenticationError';
}

/**
 * Error handling middleware
 */
export function handleApiError(rawError: any): NextResponse {
  // A create the subject's scope refuses (a record of a client outside it) is the same 403 as a permission refusal,
  // whichever write path raised it.
  const error = mapServicePrincipalError(
    isRecordCreateDeniedError(rawError) ? new ForbiddenError(rawError.message) : rawError
  );
  const redactedDetails = redactSensitiveFields(error.details);
  const redactedStack = process.env.NODE_ENV === 'development' ? error.stack : undefined;

  console.error('API Error:', {
    name: error.name,
    message: error.message,
    details: redactedDetails,
    stack: redactedStack,
    timestamp: new Date().toISOString()
  });

  const explicitStatus =
    typeof error?.statusCode === 'number'
      ? error.statusCode
      : typeof error?.status === 'number'
        ? error.status
        : undefined;

  if (typeof explicitStatus === 'number') {
    return NextResponse.json({
      error: {
        code: error.code || 'UNKNOWN_ERROR',
        message: error.message,
        details: redactedDetails
      }
    }, {
      status: explicitStatus,
      headers: error.headers
    });
  }

  if (isBundlePropagationConfirmationRequiredError(error)) {
    const preview = error.preview ?? error.details ?? {};
    return NextResponse.json({
      error: {
        code: 'CONFLICT',
        message: error.message,
        details: {
          reason: 'bundle_propagation_confirmation_required',
          crossesBoundary: preview.crossesBoundary ?? null,
          affectedChildren: preview.affectedChildren ?? [],
          unaffectedChildren: preview.unaffectedChildren ?? [],
        },
      },
    }, { status: 409 });
  }

  if (isExternalLinkValidationError(error)) {
    return NextResponse.json({
      error: {
        code: error.code,
        message: error.message,
      }
    }, { status: EXTERNAL_LINK_ERROR_STATUS[error.code] ?? 422 });
  }

  const applicationStatus = getApplicationErrorStatus(error);
  if (typeof applicationStatus === 'number') {
    return NextResponse.json({
      error: {
        code: error.code,
        message: error.message,
        details: redactedDetails
      }
    }, { status: applicationStatus });
  }

  // Handle Zod validation errors
  if (error instanceof ZodError) {
    return NextResponse.json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        details: redactSensitiveFields(error.issues)
      }
    }, { status: 400 });
  }

  // A missing or garbled request body is the caller's mistake: `req.json()`
  // throws SyntaxError, which used to fall through to a 500.
  if (error instanceof SyntaxError) {
    return NextResponse.json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request body must be valid JSON'
      }
    }, { status: 400 });
  }

  // Handle database errors
  if (error.code === '23505') { // PostgreSQL unique violation
    return NextResponse.json({
      error: {
        code: 'CONFLICT',
        message: 'Resource already exists',
        details: redactSensitiveFields(error.detail)
      }
    }, { status: 409 });
  }

  if (error.code === '23503') { // PostgreSQL foreign key violation
    return NextResponse.json({
      error: {
        code: 'BAD_REQUEST',
        message: 'Invalid reference',
        details: redactSensitiveFields(error.detail)
      }
    }, { status: 400 });
  }

  if (error.code === '42703') { // PostgreSQL undefined column
    // Keep identifiers in structured logs for operators; never return them in
    // production where responses may be copied into customer-visible reports.
    const missingColumn = error.message?.match(/column\s+"([^"]+)"/i)?.[1];
    const relation = error.message?.match(/relation\s+"([^"]+)"/i)?.[1];
    const diagnostic = {
      table: error.table ?? relation,
      column: error.column ?? missingColumn,
      timestamp: new Date().toISOString(),
    };
    console.error('Undefined database column (42703):', {
      ...diagnostic,
      message: error.message,
    });
    const isProduction = process.env.NODE_ENV === 'production';
    return NextResponse.json({
      error: {
        code: 'INTERNAL_CONFIGURATION',
        message: 'The server is misconfigured for this operation. Please contact support.',
        ...(isProduction ? {} : { details: diagnostic }),
      }
    }, { status: 500 });
  }

  // withAuth could not resolve a caller: that is a 401, not a server fault.
  if (isAuthenticationError(error)) {
    return NextResponse.json({
      error: {
        code: 'UNAUTHORIZED',
        message: error.message || 'Unauthorized'
      }
    }, { status: 401 });
  }

  // Default server error
  return NextResponse.json({
    error: {
      code: 'INTERNAL_ERROR',
      message: process.env.NODE_ENV === 'development' ? error.message : 'An unexpected error occurred'
    }
  }, { status: 500 });
}

/**
 * Success response helper
 */
export function createSuccessResponse(
  data: any,
  status: number = 200,
  metadata?: any,
  request?: NextRequest | URL | string,
  extraHeaders?: Record<string, string>,
): NextResponse {
  // For 204 No Content, return empty response
  if (status === 204) {
    return new NextResponse(null, { status: 204 });
  }

  const ranged = applyFieldRangeRequests(data, request);
  const response: any = { data: ranged.data };
  const mergedMetadata = metadata ? { ...metadata } : undefined;

  if (ranged.truncatedFields) {
    const nextMeta = mergedMetadata ?? {};
    nextMeta.truncated_fields = ranged.truncatedFields;
    response.meta = nextMeta;
  } else if (mergedMetadata) {
    response.meta = mergedMetadata;
  }

  const rateLimitHeaders =
    typeof request === 'object' &&
    request !== null &&
    'context' in request &&
    (request as ApiRequest).context?.rateLimit
      ? {
          'X-RateLimit-Limit': String((request as ApiRequest).context!.rateLimit!.limit),
          'X-RateLimit-Remaining': String((request as ApiRequest).context!.rateLimit!.remaining),
        }
      : undefined;

  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...(rateLimitHeaders ?? {}),
    ...(extraHeaders ?? {})
  };

  // Add deprecation warning if metadata indicates deprecated endpoint
  if (metadata?.deprecated) {
    headers['X-API-Deprecated'] = 'true';
    headers['X-API-Deprecation-Message'] = metadata.deprecationMessage || 'This endpoint is deprecated';
    if (metadata.deprecationUrl) {
      headers['X-API-Deprecation-Url'] = metadata.deprecationUrl;
    }
  }

  return NextResponse.json(response, { status, headers });
}

/**
 * Paginated response helper
 */
export function createPaginatedResponse(
  data: any[],
  total: number,
  page: number,
  limit: number,
  metadata?: any,
  request?: NextRequest | URL | string,
  extraHeaders?: Record<string, string>,
): NextResponse {
  const totalPages = Math.ceil(total / limit);
  const ranged = applyFieldRangeRequests(data, request);
  const mergedMetadata = metadata ? { ...metadata } : undefined;

  if (ranged.truncatedFields) {
    const nextMeta = mergedMetadata ?? {};
    nextMeta.truncated_fields = ranged.truncatedFields;
    metadata = nextMeta;
  } else {
    metadata = mergedMetadata;
  }

  const rateLimitHeaders =
    typeof request === 'object' &&
    request !== null &&
    'context' in request &&
    (request as ApiRequest).context?.rateLimit
      ? {
          'X-RateLimit-Limit': String((request as ApiRequest).context!.rateLimit!.limit),
          'X-RateLimit-Remaining': String((request as ApiRequest).context!.rateLimit!.remaining),
        }
      : undefined;

  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...(rateLimitHeaders ?? {}),
    ...(extraHeaders ?? {})
  };

  // Add deprecation warning if metadata indicates deprecated endpoint
  if (metadata?.deprecated) {
    headers['X-API-Deprecated'] = 'true';
    headers['X-API-Deprecation-Message'] = metadata.deprecationMessage || 'This endpoint is deprecated';
    if (metadata.deprecationUrl) {
      headers['X-API-Deprecation-Url'] = metadata.deprecationUrl;
    }
  }

  return NextResponse.json({
    data: ranged.data,
    pagination: {
      page,
      limit,
      total,
      totalPages,
      hasNext: page < totalPages,
      hasPrev: page > 1
    },
    meta: metadata
  }, { headers });
}

/**
 * Transform client response to include deprecated client fields
 * This ensures backward compatibility during the client → client migration
 */
export function addDeprecatedClientFields(data: any): any {
  if (!data) return data;

  // Handle arrays
  if (Array.isArray(data)) {
    return data.map(item => addDeprecatedClientFields(item));
  }

  // Handle single object
  if (typeof data === 'object') {
    const transformed: any = { ...data };

    // Map client fields to client fields (deprecated)
    if ('client_id' in data) {
      transformed.client_id = data.client_id;
    }
    if ('client_name' in data) {
      transformed.client_name = data.client_name;
    }
    if ('client_type' in data) {
      // client_type is the same in both schemas, no change needed
    }

    // Handle nested locations
    if (data.locations && Array.isArray(data.locations)) {
      transformed.locations = data.locations.map((loc: any) => ({
        ...loc,
        client_id: loc.client_id
      }));
    }

    return transformed;
  }

  return data;
}

/**
 * Transform client request to client fields
 * This allows old API calls with client fields to work with new client schema
 */
export function transformClientToClientFields(data: any): any {
  if (!data) return data;

  const transformed: any = { ...data };

  // Map client fields to client fields
  if ('client_name' in data) {
    transformed.client_name = data.client_name;
    delete transformed.client_name;
  }
  if ('client_id' in data) {
    transformed.client_id = data.client_id;
    delete transformed.client_id;
  }

  return transformed;
}

/**
 * Compose multiple middleware functions
 */
export function compose(...middlewares: any[]) {
  return middlewares.reduce(
    (acc, middleware) => (handler: any) => middleware(acc(handler)),
    (handler: any) => handler
  );
}
