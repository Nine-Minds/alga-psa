/**
 * Software licenses REST API controller
 * (plan 2026-11-09-asset-checkout-parity, F045, F046, F051 / S15).
 *
 * All business logic lives in `@alga-psa/assets/lib/licenses/service`, shared with
 * server actions. Product keys are stored exclusively in the tenant secret provider:
 * list, detail, create, and update return masked key metadata only; plaintext keys
 * are revealed only through GET /api/v1/licenses/{id}/product-key gated on `license:update`
 * with `Cache-Control: no-store`.
 */

import { NextRequest, NextResponse } from 'next/server';
import type { Knex } from 'knex';
import { ZodError } from 'zod';
import {
  createAssetReadContext,
  isAssetReadAllowed,
  type AssetAuthUser,
  type AssetAuthorizationInput,
} from '@alga-psa/authorization/assetReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import type { ISecretProvider } from '@alga-psa/core/secrets';
import { tenantDb } from '@alga-psa/db';
import {
  checkInLicenseSeatService,
  checkOutLicenseSeatService,
  createLicenseService,
  deleteLicenseService,
  getLicenseService,
  listLicenseSeatsService,
  listLicensesService,
  revealLicenseProductKeyService,
  updateLicenseService,
  type SeatEnrichmentAuthorization,
} from '@alga-psa/assets/lib/licenses/service';
import {
  isLicenseServiceError,
  type LicenseServiceErrorCode,
} from '@alga-psa/assets/lib/licenses/errors';
import {
  isAssetCheckoutError,
  type AssetCheckoutErrorCode,
} from '@alga-psa/shared/models/assetCheckoutModel';
import type {
  IUserWithRoles,
  LicenseSeatStatusFilter,
  ListSoftwareLicensesFilters,
} from '@alga-psa/types';
import { ProductAccessError, getTenantProduct } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import { getConnection } from '../../db/db';
import type { ApiContext } from '../middleware/apiMiddleware';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { requireRequestContext } from '../utils/requestContext';
import {
  createApiResponse,
  createErrorResponse,
  createPaginatedResponse,
} from '../utils/response';

const LICENSE_PERMISSION_ACTIONS = ['create', 'read', 'update', 'delete'] as const;
type LicensePermissionAction = (typeof LICENSE_PERMISSION_ACTIONS)[number];

const LICENSE_ERROR_MAP: Record<LicenseServiceErrorCode, { status: number; code: string }> = {
  license_not_found: { status: 404, code: 'NOT_FOUND' },
  checkout_not_found: { status: 404, code: 'NOT_FOUND' },
  license_has_open_seats: { status: 409, code: 'CONFLICT' },
  seats_below_used: { status: 409, code: 'CONFLICT' },
  client_change_with_open_seats: { status: 409, code: 'CONFLICT' },
  invalid_license_id: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_client: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_software: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_vendor: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_input: { status: 400, code: 'VALIDATION_ERROR' },
  secret_storage_error: { status: 500, code: 'INTERNAL_ERROR' },
};

// Partial: only the AssetCheckoutErrorCode values the license checkout/check-in
// paths can actually throw are listed here. Product/inventory-only codes (e.g.
// `product_not_found`, `insufficient_stock`) never reach this controller; the
// `?? { status: 400, code: 'VALIDATION_ERROR' }` fallback in mapError() covers
// any AssetCheckoutErrorCode not enumerated below.
const CHECKOUT_ERROR_MAP: Partial<Record<AssetCheckoutErrorCode, { status: number; code: string }>> = {
  license_not_found: { status: 404, code: 'NOT_FOUND' },
  asset_not_found: { status: 404, code: 'NOT_FOUND' },
  product_not_found: { status: 404, code: 'NOT_FOUND' },
  checkout_not_found: { status: 404, code: 'NOT_FOUND' },
  holder_not_found: { status: 404, code: 'NOT_FOUND' },
  insufficient_stock: { status: 409, code: 'CONFLICT' },
  no_seats_available: { status: 409, code: 'CONFLICT' },
  license_not_reassignable: { status: 409, code: 'CONFLICT' },
  checkout_not_open: { status: 409, code: 'CONFLICT' },
  already_checked_out: { status: 409, code: 'CONFLICT' },
  unsupported_item_kind: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_holder_kind: { status: 400, code: 'VALIDATION_ERROR' },
  product_not_tracked: { status: 400, code: 'VALIDATION_ERROR' },
  unsupported_product_role: { status: 400, code: 'VALIDATION_ERROR' },
  serialized_product_not_supported: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_quantity: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_stock_location: { status: 400, code: 'VALIDATION_ERROR' },
  missing_default_company: { status: 400, code: 'VALIDATION_ERROR' },
  holder_client_mismatch: { status: 400, code: 'VALIDATION_ERROR' },
  shared_mailbox_contact: { status: 400, code: 'VALIDATION_ERROR' },
  inactive_user: { status: 400, code: 'VALIDATION_ERROR' },
  non_msp_user: { status: 400, code: 'VALIDATION_ERROR' },
  inactive_location: { status: 400, code: 'VALIDATION_ERROR' },
  self_holder: { status: 400, code: 'VALIDATION_ERROR' },
  asset_holder_cycle: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_status: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_location: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_source: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_timestamp: { status: 400, code: 'VALIDATION_ERROR' },
  checkout_not_requested: { status: 409, code: 'CONFLICT' },
  approver_required: { status: 403, code: 'FORBIDDEN' },
  checkin_approver_required: { status: 403, code: 'FORBIDDEN' },
  self_approval_forbidden: { status: 403, code: 'FORBIDDEN' },
  self_custody_forbidden: { status: 403, code: 'FORBIDDEN' },
  checkin_request_forbidden: { status: 403, code: 'FORBIDDEN' },
  strict_custody_disabled: { status: 409, code: 'CONFLICT' },
};

export interface ApiLicenseControllerOptions {
  secretProvider?: ISecretProvider;
}

export class ApiLicenseController {
  private readonly secretProvider?: ISecretProvider;

  constructor(options: ApiLicenseControllerOptions = {}) {
    this.secretProvider = options.secretProvider;
  }

  getPermissionRequirements(): Array<{ resource: string; action: string }> {
    return LICENSE_PERMISSION_ACTIONS.map((action) => ({ resource: 'license', action }));
  }

  private async requireAllowedContext(req: NextRequest): Promise<ApiContext> {
    const context = requireRequestContext(req);
    const pathname = new URL(req.url).pathname;
    const productCode = await getTenantProduct(context.tenant);
    if (resolveProductApiBehavior(productCode, pathname) === 'denied') {
      throw new ProductAccessError(`api_route:${pathname}`, productCode);
    }
    return context;
  }

  private async requireLicensePermission(
    context: ApiContext,
    action: LicensePermissionAction,
  ): Promise<NextResponse | null> {
    if (!(LICENSE_PERMISSION_ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`Undeclared license permission action: ${action}`);
    }
    if (!context.user) {
      return createErrorResponse('User context required', 401, 'UNAUTHORIZED');
    }
    const knex = await getConnection(context.tenant);
    const allowed = await hasApiContextPermission(context, 'license', action, knex);
    if (!allowed) {
      return createErrorResponse(`Permission denied: Cannot ${action} license`, 403, 'FORBIDDEN');
    }
    return null;
  }

  private authUser(context: ApiContext): AssetAuthUser {
    const user = context.user as any;
    return {
      user_id: context.effectiveUserId ?? context.userId ?? user.user_id,
      user_type: user.user_type as AssetAuthUser['user_type'],
      clientId: user.clientId ?? null,
      roles: user.roles,
      apiKeyId: context.apiKeyId,
    };
  }

  private buildClientScopeValidator(context: ApiContext) {
    const scopeUser = this.authUser(context) as unknown as IUserWithRoles;
    return async (trx: Knex.Transaction, clientId: string): Promise<boolean> => {
      const clientScope = await createClientScopeContext(trx, context.tenant, scopeUser);
      return clientScope.permits('client', clientId);
    };
  }

  private buildSeatEnrichmentAuth(knex: Knex, context: ApiContext): SeatEnrichmentAuthorization {
    const authUser = this.authUser(context);
    const scopeUser = authUser as unknown as IUserWithRoles;
    return {
      applyContactsNarrowing: async (query) => {
        const clientScope = await createClientScopeContext(knex, context.tenant, scopeUser);
        const narrowing = await clientScope.narrowing('contact', 'contacts');
        narrowing.apply(query);
      },
      isAssetReadable: async (asset) => {
        const readContext = await createAssetReadContext(knex, context.tenant, authUser);
        return isAssetReadAllowed(knex, context.tenant, readContext, asset);
      },
    };
  }

  private async parseJsonBody(req: NextRequest, options?: { allowEmpty?: boolean }): Promise<unknown> {
    const raw = await req.text();
    if (!raw.trim()) {
      if (options?.allowEmpty) {
        return {};
      }
      throw new SyntaxError('Request body must be valid JSON');
    }
    return JSON.parse(raw);
  }

  private parseListQuery(req: NextRequest): { filters?: ListSoftwareLicensesFilters; error?: NextResponse } {
    const params = new URL(req.url).searchParams;
    const filters: ListSoftwareLicensesFilters = {};

    const clientId = params.get('client_id');
    if (clientId !== null && clientId !== '') filters.client_id = clientId;

    const softwareId = params.get('software_id');
    if (softwareId !== null && softwareId !== '') filters.software_id = softwareId;

    const vendorId = params.get('vendor_id');
    if (vendorId !== null && vendorId !== '') filters.vendor_id = vendorId;

    const search = params.get('search');
    if (search !== null && search !== '') filters.search = search;

    const reassignable = params.get('reassignable');
    if (reassignable !== null && reassignable !== '') {
      if (reassignable === 'true') {
        filters.reassignable = true;
      } else if (reassignable === 'false') {
        filters.reassignable = false;
      } else {
        return {
          error: createErrorResponse('Invalid reassignable query parameter; expected true or false', 400, 'VALIDATION_ERROR'),
        };
      }
    }

    const pageRaw = params.get('page');
    if (pageRaw !== null && pageRaw !== '') {
      if (!/^\d+$/.test(pageRaw)) {
        return {
          error: createErrorResponse('Invalid page query parameter; expected a positive integer', 400, 'VALIDATION_ERROR'),
        };
      }
      filters.page = Number(pageRaw);
    }

    const limitRaw = params.get('limit');
    if (limitRaw !== null && limitRaw !== '') {
      if (!/^\d+$/.test(limitRaw)) {
        return {
          error: createErrorResponse('Invalid limit query parameter; expected an integer between 1 and 100', 400, 'VALIDATION_ERROR'),
        };
      }
      filters.limit = Number(limitRaw);
    }

    return { filters };
  }

  private mapError(error: unknown): NextResponse {
    if (isLicenseServiceError(error)) {
      const mapped = LICENSE_ERROR_MAP[error.code] ?? { status: 400, code: 'VALIDATION_ERROR' };
      return createErrorResponse(error.message, mapped.status, mapped.code, { reason: error.code });
    }
    if (isAssetCheckoutError(error)) {
      const mapped = CHECKOUT_ERROR_MAP[error.code] ?? { status: 400, code: 'VALIDATION_ERROR' };
      return createErrorResponse(error.message, mapped.status, mapped.code, { reason: error.code });
    }
    if (error instanceof ZodError) {
      return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', error.issues);
    }
    if (error instanceof SyntaxError) {
      return createErrorResponse('Request body must be valid JSON', 400, 'VALIDATION_ERROR');
    }
    throw error;
  }

  /** GET /api/v1/licenses */
  async list(req: NextRequest): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'read');
    if (denied) return denied;

    const { filters, error } = this.parseListQuery(req);
    if (error) return error;

    try {
      const knex = await getConnection(context.tenant);
      const result = await listLicensesService(knex, context.tenant, filters, {
        secretProvider: this.secretProvider,
      });
      return createPaginatedResponse(result.licenses, {
        page: result.page,
        limit: result.limit,
        total: result.total,
      });
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** POST /api/v1/licenses */
  async create(req: NextRequest): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'create');
    if (denied) return denied;

    try {
      const body = await this.parseJsonBody(req);
      const knex = await getConnection(context.tenant);
      const license = await createLicenseService(knex, context.tenant, body as any, {
        secretProvider: this.secretProvider,
        assertClientReadable: this.buildClientScopeValidator(context),
      });
      return createApiResponse(license, 201);
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** GET /api/v1/licenses/{id} */
  async getById(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'read');
    if (denied) return denied;

    try {
      const knex = await getConnection(context.tenant);
      const license = await getLicenseService(knex, context.tenant, params.id, {
        secretProvider: this.secretProvider,
      });
      return createApiResponse(license);
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** PATCH / PUT /api/v1/licenses/{id} */
  async update(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'update');
    if (denied) return denied;

    try {
      const body = await this.parseJsonBody(req);
      const knex = await getConnection(context.tenant);
      const license = await updateLicenseService(knex, context.tenant, params.id, body as any, {
        secretProvider: this.secretProvider,
        assertClientReadable: this.buildClientScopeValidator(context),
      });
      return createApiResponse(license);
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** DELETE /api/v1/licenses/{id} */
  async remove(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'delete');
    if (denied) return denied;

    try {
      const knex = await getConnection(context.tenant);
      const result = await deleteLicenseService(knex, context.tenant, params.id, {
        secretProvider: this.secretProvider,
      });
      return createApiResponse(result);
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** GET /api/v1/licenses/{id}/product-key */
  async revealProductKey(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'update');
    if (denied) return denied;

    try {
      const knex = await getConnection(context.tenant);
      const result = await revealLicenseProductKeyService(knex, context.tenant, params.id, {
        secretProvider: this.secretProvider,
      });
      const response = createApiResponse(result);
      response.headers.set('Cache-Control', 'no-store');
      return response;
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** GET /api/v1/licenses/{id}/seats */
  async listSeats(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'read');
    if (denied) return denied;

    const statusParam = new URL(req.url).searchParams.get('status') ?? undefined;
    try {
      const knex = await getConnection(context.tenant);
      const seats = await listLicenseSeatsService(knex, context.tenant, params.id, {
        status: statusParam as LicenseSeatStatusFilter | undefined,
        enrichmentAuth: this.buildSeatEnrichmentAuth(knex, context),
      });
      return createApiResponse(seats);
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** POST /api/v1/licenses/{id}/seats/checkout */
  async checkOutSeat(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'update');
    if (denied) return denied;

    try {
      const body = await this.parseJsonBody(req);
      const knex = await getConnection(context.tenant);
      const authUser = this.authUser(context);
      const seat = await checkOutLicenseSeatService(knex, context.tenant, params.id, body as any, {
        actorUserId: context.effectiveUserId ?? context.userId,
        defaultSource: 'api',
        assertAssetHolderReadable: async (trx, assetId) => {
          const holderAsset = await tenantDb(trx, context.tenant)
            .table('assets')
            .where({ asset_id: assetId })
            .first<AssetAuthorizationInput>('asset_id', 'client_id');
          if (!holderAsset) {
            return false;
          }
          const readContext = await createAssetReadContext(trx, context.tenant, authUser);
          return isAssetReadAllowed(trx, context.tenant, readContext, holderAsset);
        },
        enrichmentAuth: this.buildSeatEnrichmentAuth(knex, context),
      });
      return createApiResponse(seat, 201);
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** POST /api/v1/licenses/{id}/seats/{checkoutId}/checkin */
  async checkInSeat(
    req: NextRequest,
    params: { id: string; checkoutId: string },
  ): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    const denied = await this.requireLicensePermission(context, 'update');
    if (denied) return denied;

    try {
      const body = await this.parseJsonBody(req, { allowEmpty: true });
      const knex = await getConnection(context.tenant);
      const seat = await checkInLicenseSeatService(
        knex,
        context.tenant,
        params.id,
        params.checkoutId,
        body as any,
        {
          actorUserId: context.effectiveUserId ?? context.userId,
          enrichmentAuth: this.buildSeatEnrichmentAuth(knex, context),
        },
      );
      return createApiResponse(seat);
    } catch (caught) {
      return this.mapError(caught);
    }
  }
}
