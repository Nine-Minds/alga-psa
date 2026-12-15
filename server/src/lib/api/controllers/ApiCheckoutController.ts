/**
 * Checkout ledger REST API controller (plan 2026-11-09-asset-checkout-parity, F070 / S35).
 *
 * Every write goes through the checkout engine (`shared/models/assetCheckoutModel.ts`): `checkOut`,
 * `checkIn`, `updateCheckoutExpectedCheckin` and `updateCheckoutNote`. This controller only authorizes,
 * validates and maps errors.
 *
 * Authorization by item kind (PRD Security / Permissions):
 *  - asset:   coarse `asset:update` (`asset:read` for list rows) + record-level read and update on the asset.
 *  - license: `license:update` (`license:read` for list rows).
 *  - product: `inventory:update` (`inventory:read` for list rows) + client scope on the stock location's client.
 * By-id mutations fail closed as 404 when the caller cannot see the item, so ids cannot be probed.
 */

import { NextRequest, NextResponse } from 'next/server';
import type { Knex } from 'knex';
import { ZodError, z } from 'zod';
import {
  createAssetReadContext,
  isAssetMutationAllowed,
  isAssetReadAllowed,
  type AssetAuthUser,
  type AssetReadAuthorizationContext,
} from '@alga-psa/authorization/assetReadAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { resolveAssetHolderDisplays } from '@alga-psa/assets/lib/assetHolderDisplay';
import { isClientInAssetReadScope } from '@alga-psa/assets/lib/assetClientReadAuthorization';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  AssetCheckoutError,
  CHECKOUT_HOLDER_KINDS,
  CHECKOUT_ITEM_KINDS,
  checkIn,
  checkOut,
  isAssetCheckoutError,
  isCheckoutOverdue,
  openCheckoutOverdueSql,
  resolveCheckoutTimezone,
  updateCheckoutExpectedCheckin,
  updateCheckoutNote,
  type CheckoutHolderRef,
} from '@alga-psa/shared/models/assetCheckoutModel';
import type { Checkout, CheckoutItemKind, IUserWithRoles } from '@alga-psa/types';
import { ProductAccessError, getTenantProduct } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import { getConnection } from '../../db/db';
import type { ApiContext } from '../middleware/apiMiddleware';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { AssetService } from '../services/AssetService';
import { requireRequestContext } from '../utils/requestContext';
import { createApiResponse, createErrorResponse, createPaginatedResponse } from '../utils/response';
import { projectApiResourceRead } from './authorizationKernel';
import { CHECKOUT_ERROR_MAP } from './checkoutErrorMap';

const CHECKOUT_PERMISSION_REQUIREMENTS = [
  { resource: 'asset', action: 'read' },
  { resource: 'asset', action: 'update' },
  { resource: 'license', action: 'read' },
  { resource: 'license', action: 'update' },
  { resource: 'inventory', action: 'read' },
  { resource: 'inventory', action: 'update' },
] as const;

const READ_RESOURCE: Record<CheckoutItemKind, 'asset' | 'license' | 'inventory'> = {
  asset: 'asset',
  license: 'license',
  product: 'inventory',
};

const MAX_NOTE_LENGTH = 4000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A `YYYY-MM-DD` date or an ISO timestamp. */
const expectedCheckinSchema = z
  .string()
  .trim()
  .refine(
    (value) => (DATE_ONLY.test(value) || /^\d{4}-\d{2}-\d{2}T/.test(value)) && Number.isFinite(new Date(value).getTime()),
    'Expected a YYYY-MM-DD date or an ISO 8601 timestamp',
  );

const noteSchema = z.string().max(MAX_NOTE_LENGTH);

export const createCheckoutSchema = z
  .object({
    item_kind: z.enum(CHECKOUT_ITEM_KINDS as unknown as [string, ...string[]]),
    item_id: z.string().uuid(),
    holder_kind: z.enum(CHECKOUT_HOLDER_KINDS as unknown as [string, ...string[]]),
    holder_id: z.string().uuid(),
    quantity: z.number().int().min(1).optional(),
    stock_location_id: z.string().uuid().optional(),
    expected_checkin_at: expectedCheckinSchema.nullable().optional(),
    note: noteSchema.nullable().optional(),
  })
  .strict();

export const checkInCheckoutSchema = z
  .object({
    note: noteSchema.nullable().optional(),
    stock_location_id: z.string().uuid().optional(),
    quantity: z.number().int().min(1).optional(),
  })
  .strict();

export const updateCheckoutSchema = z
  .object({
    expected_checkin_at: expectedCheckinSchema.nullable().optional(),
    note: noteSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (value) => value.expected_checkin_at !== undefined || value.note !== undefined,
    { message: 'At least one of expected_checkin_at or note is required' },
  );

const CHECKOUT_LIST_STATUSES = ['open', 'overdue', 'closed', 'requested'] as const;
const ACCEPTANCE_STATES = ['not_required', 'pending', 'accepted', 'declined'] as const;

export const listCheckoutsQuerySchema = z.object({
  item_kind: z.enum(CHECKOUT_ITEM_KINDS as unknown as [string, ...string[]]).optional(),
  holder_kind: z.enum(CHECKOUT_HOLDER_KINDS as unknown as [string, ...string[]]).optional(),
  client_id: z.string().uuid().optional(),
  item_id: z.string().uuid().optional(),
  holder_id: z.string().uuid().optional(),
  status: z.enum(CHECKOUT_LIST_STATUSES).optional(),
  acceptance: z.enum(ACCEPTANCE_STATES).optional(),
  from: expectedCheckinSchema.optional(),
  to: expectedCheckinSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** Thrown for authorization outcomes decided inside a transaction. */
class CheckoutAccessError extends Error {
  constructor(readonly status: 403 | 404, message: string) {
    super(message);
    this.name = 'CheckoutAccessError';
  }
}

type CheckoutRow = Record<string, any>;

type KindPermissions = Record<CheckoutItemKind, boolean>;

function iso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
}

/** The API shape of a ledger row: ISO timestamps plus the derived `is_overdue`. */
function toApiCheckout(row: CheckoutRow, timezone: string, now: Date): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  // Internal mapping to asset_assignments.assignment_id; only the assets assignments endpoint exposes it.
  delete out.legacy_assignment_id;
  for (const key of [
    'checked_out_at',
    'expected_checkin_at',
    'checked_in_at',
    'approved_at',
    'checkin_requested_at',
  ]) {
    if (key in out) out[key] = iso(out[key]);
  }
  out.quantity = Number(row.quantity ?? 1);
  out.is_overdue = isCheckoutOverdue(
    { state: row.state, checked_in_at: iso(row.checked_in_at), expected_checkin_at: iso(row.expected_checkin_at) },
    now,
    timezone,
  );
  return out;
}

export class ApiCheckoutController {
  private readonly assetService = new AssetService();

  getPermissionRequirements(): Array<{ resource: string; action: string }> {
    return CHECKOUT_PERMISSION_REQUIREMENTS.map((requirement) => ({ ...requirement }));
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

  private actorId(context: ApiContext): string {
    return this.authUser(context).user_id;
  }

  private async kindPermissions(
    context: ApiContext,
    knex: Knex,
    action: 'read' | 'update',
  ): Promise<KindPermissions> {
    const [asset, license, product] = await Promise.all(
      CHECKOUT_ITEM_KINDS.map((kind) => hasApiContextPermission(context, READ_RESOURCE[kind], action, knex)),
    );
    return { asset, license, product };
  }

  private async parseJsonBody(req: NextRequest, options?: { allowEmpty?: boolean }): Promise<unknown> {
    const raw = await req.text();
    if (!raw.trim()) {
      if (options?.allowEmpty) return {};
      throw new SyntaxError('Request body must be valid JSON');
    }
    return JSON.parse(raw);
  }

  private mapError(error: unknown): NextResponse {
    if (error instanceof CheckoutAccessError) {
      return createErrorResponse(
        error.message,
        error.status,
        error.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN',
      );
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

  private checkoutNotFound(id: string): CheckoutAccessError {
    return new CheckoutAccessError(404, `Checkout "${id}" not found`);
  }

  /**
   * Holder visibility for a new checkout: asset holders must be readable; contact/location/client holders must be in
   * the item's client or in the caller's read scope. Anything else is `holder_not_found`, never a probe oracle.
   */
  private async assertHolderReadable(
    trx: Knex.Transaction,
    tenant: string,
    context: AssetReadAuthorizationContext,
    holder: CheckoutHolderRef,
    itemClientId: string | null,
  ): Promise<void> {
    const db = tenantDb(trx, tenant);
    const inScope = async (clientId: string | null | undefined) =>
      Boolean(clientId && (clientId === itemClientId || (await isClientInAssetReadScope(trx, context, clientId))));

    let readable = true;
    if (holder.kind === 'asset') {
      const asset = await db.table('assets').where({ asset_id: holder.id }).first('asset_id', 'client_id');
      readable = Boolean(asset && (await isAssetReadAllowed(trx, tenant, context, asset)));
    } else if (holder.kind === 'client') {
      const client = await db.table('clients').where({ client_id: holder.id }).first('client_id');
      readable = Boolean(client && (await inScope(client.client_id)));
    } else if (holder.kind === 'contact') {
      const contact = await db.table('contacts').where({ contact_name_id: holder.id }).first('client_id');
      readable = await inScope(contact?.client_id);
    } else if (holder.kind === 'location') {
      const location = await db.table('client_locations').where({ location_id: holder.id }).first('client_id');
      readable = await inScope(location?.client_id);
    }
    if (!readable) {
      throw new AssetCheckoutError('holder_not_found', `${holder.kind} holder "${holder.id}" not found`);
    }
  }

  /** Authorizes an update on an existing checkout (check-in, PATCH). Throws `CheckoutAccessError`. */
  private async authorizeMutation(
    trx: Knex.Transaction,
    context: ApiContext,
    perms: KindPermissions,
    row: CheckoutRow,
  ): Promise<void> {
    const notFound = this.checkoutNotFound(row.checkout_id);
    if (!perms[row.item_kind as CheckoutItemKind]) throw notFound;

    if (row.item_kind === 'asset') {
      const readContext = await createAssetReadContext(trx, context.tenant, this.authUser(context));
      const asset = await tenantDb(trx, context.tenant)
        .table('assets')
        .where({ asset_id: row.item_id })
        .first('asset_id', 'client_id');
      if (!asset || !(await isAssetReadAllowed(trx, context.tenant, readContext, asset))) throw notFound;
      if (!(await isAssetMutationAllowed(trx, context.tenant, readContext, asset, 'update'))) {
        throw new CheckoutAccessError(403, 'Permission denied: Cannot update assets');
      }
    } else if (row.item_kind === 'product') {
      const scope = await createClientScopeContext(
        trx,
        context.tenant,
        this.authUser(context) as unknown as IUserWithRoles,
      );
      if (!(await scope.permits('client', row.client_id))) throw notFound;
    }
  }

  private async loadForMutation(
    context: ApiContext,
    trx: Knex.Transaction,
    perms: KindPermissions,
    checkoutId: string,
  ): Promise<CheckoutRow> {
    const row = await tenantDb(trx, context.tenant).table('checkouts').where({ checkout_id: checkoutId }).first();
    if (!row) throw this.checkoutNotFound(checkoutId);
    await this.authorizeMutation(trx, context, perms, row);
    return row;
  }

  /** 403 when the caller lacks the update permission for every item kind; per-kind gaps fail closed as 404 later. */
  private async requireAnyUpdatePermission(context: ApiContext, knex: Knex): Promise<{ perms: KindPermissions } | NextResponse> {
    if (!context.user) return createErrorResponse('User context required', 401, 'UNAUTHORIZED');
    const perms = await this.kindPermissions(context, knex, 'update');
    if (!perms.asset && !perms.license && !perms.product) {
      return createErrorResponse('Permission denied: Cannot update checkouts', 403, 'FORBIDDEN');
    }
    return { perms };
  }

  private async respondWithRow(
    knex: Knex,
    tenant: string,
    row: Checkout | CheckoutRow,
    status = 200,
    extra: Record<string, unknown> = {},
  ): Promise<NextResponse> {
    const timezone = await resolveCheckoutTimezone(knex, tenant);
    return createApiResponse({ ...toApiCheckout(row as CheckoutRow, timezone, new Date()), ...extra }, status);
  }

  /** POST /api/v1/checkouts */
  async create(req: NextRequest): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    try {
      const knex = await getConnection(context.tenant);
      const gate = await this.requireAnyUpdatePermission(context, knex);
      if (gate instanceof NextResponse) return gate;

      const body = createCheckoutSchema.parse(await this.parseJsonBody(req));
      const itemKind = body.item_kind as CheckoutItemKind;
      if (!gate.perms[itemKind]) {
        return createErrorResponse(
          `Permission denied: Cannot check out ${itemKind} items`,
          403,
          'FORBIDDEN',
        );
      }
      const holder: CheckoutHolderRef = { kind: body.holder_kind as CheckoutHolderRef['kind'], id: body.holder_id };
      const actor = this.actorId(context);

      const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const db = tenantDb(trx, context.tenant);
        const readContext = await createAssetReadContext(trx, context.tenant, this.authUser(context));
        let itemClientId: string | null = null;
        let stockLocationId: string | undefined;

        if (itemKind === 'asset') {
          const asset = await db.table('assets').where({ asset_id: body.item_id }).first('asset_id', 'client_id');
          if (!asset || !(await isAssetReadAllowed(trx, context.tenant, readContext, asset))) {
            throw new AssetCheckoutError('asset_not_found', `Asset "${body.item_id}" not found`);
          }
          if (!(await isAssetMutationAllowed(trx, context.tenant, readContext, asset, 'update'))) {
            throw new CheckoutAccessError(403, 'Permission denied: Cannot update assets');
          }
          itemClientId = asset.client_id;
        } else if (itemKind === 'product') {
          if (!body.stock_location_id) {
            throw new AssetCheckoutError('invalid_stock_location', 'stock_location_id is required for product checkouts');
          }
          const location = await db
            .table('stock_locations')
            .where({ location_id: body.stock_location_id })
            .first('location_id', 'client_id');
          const scope = await createClientScopeContext(
            trx,
            context.tenant,
            this.authUser(context) as unknown as IUserWithRoles,
          );
          if (!location || !(await scope.permits('client', location.client_id))) {
            throw new AssetCheckoutError('invalid_stock_location', `Stock location "${body.stock_location_id}" not found`);
          }
          itemClientId = location.client_id;
          stockLocationId = body.stock_location_id;
        } else if (body.stock_location_id || body.quantity) {
          if (body.quantity && body.quantity !== 1) {
            throw new AssetCheckoutError('invalid_quantity', 'License checkouts must have quantity 1');
          }
        }

        await this.assertHolderReadable(trx, context.tenant, readContext, holder, itemClientId);

        return checkOut(trx, context.tenant, { kind: itemKind, id: body.item_id }, holder, {
          actorUserId: actor,
          requestedByUserId: actor,
          source: 'api',
          note: body.note ?? null,
          expectedCheckinAt: body.expected_checkin_at ?? null,
          ...(body.quantity !== undefined ? { quantity: body.quantity } : {}),
          ...(stockLocationId ? { stockLocationId } : {}),
        });
      });

      return await this.respondWithRow(knex, context.tenant, result.checkout, 201);
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /**
   * POST /api/v1/checkouts/{id}/checkin. A `requested` (or rejected/closed) checkout is not open, so the engine answers
   * 409 `checkout_not_open`; a requested checkout holds nothing and must be approved or rejected instead.
   */
  async checkin(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    try {
      const knex = await getConnection(context.tenant);
      const gate = await this.requireAnyUpdatePermission(context, knex);
      if (gate instanceof NextResponse) return gate;
      const body = checkInCheckoutSchema.parse(await this.parseJsonBody(req, { allowEmpty: true }));
      const checkoutId = z.string().uuid().safeParse(params.id);
      if (!checkoutId.success) throw this.checkoutNotFound(params.id);

      const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const row = await this.loadForMutation(context, trx, gate.perms, checkoutId.data);
        return checkIn(trx, context.tenant, row.checkout_id, {
          actorUserId: this.actorId(context),
          note: body.note ?? null,
          ...(body.stock_location_id ? { stockLocationId: body.stock_location_id } : {}),
          ...(body.quantity !== undefined ? { quantity: body.quantity } : {}),
        });
      });

      return await this.respondWithRow(knex, context.tenant, result.checkout, 200, {
        remaining_checkout: result.remainingCheckout
          ? toApiCheckout(
              result.remainingCheckout as unknown as CheckoutRow,
              await resolveCheckoutTimezone(knex, context.tenant),
              new Date(),
            )
          : null,
      });
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** PATCH /api/v1/checkouts/{id}: expected check-in date and/or note of an open checkout. */
  async update(req: NextRequest, params: { id: string }): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    try {
      const knex = await getConnection(context.tenant);
      const gate = await this.requireAnyUpdatePermission(context, knex);
      if (gate instanceof NextResponse) return gate;
      const body = updateCheckoutSchema.parse(await this.parseJsonBody(req));
      const checkoutId = z.string().uuid().safeParse(params.id);
      if (!checkoutId.success) throw this.checkoutNotFound(params.id);

      const updated = await withTransaction(knex, async (trx: Knex.Transaction) => {
        const row = await this.loadForMutation(context, trx, gate.perms, checkoutId.data);
        let result: Checkout | null = null;
        if (body.expected_checkin_at !== undefined) {
          result = await updateCheckoutExpectedCheckin(trx, context.tenant, row.checkout_id, body.expected_checkin_at, {
            actorUserId: this.actorId(context),
          });
        }
        if (body.note !== undefined) {
          result = await updateCheckoutNote(trx, context.tenant, row.checkout_id, body.note);
        }
        return result as Checkout;
      });

      return await this.respondWithRow(knex, context.tenant, updated);
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /** GET /api/v1/checkouts */
  async list(req: NextRequest): Promise<NextResponse> {
    const context = await this.requireAllowedContext(req);
    try {
      if (!context.user) return createErrorResponse('User context required', 401, 'UNAUTHORIZED');
      const knex = await getConnection(context.tenant);
      const perms = await this.kindPermissions(context, knex, 'read');
      if (!perms.asset && !perms.license && !perms.product) {
        return createErrorResponse('Permission denied: Cannot read checkouts', 403, 'FORBIDDEN');
      }

      const params = new URL(req.url).searchParams;
      const raw: Record<string, string> = {};
      for (const [key, value] of params.entries()) if (value !== '') raw[key] = value;
      const query = listCheckoutsQuerySchema.parse(raw);

      const timezone = await resolveCheckoutTimezone(knex, context.tenant);
      const db = tenantDb(knex, context.tenant);
      const candidates = db.table('checkouts as co');
      const allowedKinds = CHECKOUT_ITEM_KINDS.filter((kind) => perms[kind]);
      candidates.whereIn('co.item_kind', allowedKinds);
      if (query.item_kind) candidates.where('co.item_kind', query.item_kind);
      if (query.holder_kind) candidates.where('co.holder_kind', query.holder_kind);
      if (query.client_id) candidates.where('co.client_id', query.client_id);
      if (query.item_id) candidates.where('co.item_id', query.item_id);
      if (query.holder_id) candidates.where('co.holder_id', query.holder_id);
      if (query.acceptance) candidates.where('co.acceptance_state', query.acceptance);
      if (query.status === 'open') candidates.where('co.state', 'open').whereNull('co.checked_in_at');
      else if (query.status === 'overdue') candidates.whereRaw(openCheckoutOverdueSql('co', timezone));
      else if (query.status === 'closed') candidates.where('co.state', 'closed');
      else if (query.status === 'requested') candidates.where('co.state', 'requested');
      if (query.from) candidates.where('co.checked_out_at', '>=', new Date(query.from).toISOString());
      if (query.to) {
        const upper = new Date(query.to);
        if (DATE_ONLY.test(query.to)) {
          upper.setUTCDate(upper.getUTCDate() + 1);
          candidates.where('co.checked_out_at', '<', upper.toISOString());
        } else {
          candidates.where('co.checked_out_at', '<=', upper.toISOString());
        }
      }

      // Light pass over every matching row so authorization (not SQL paging) decides what is visible and counted.
      const light: Array<{ checkout_id: string; item_kind: CheckoutItemKind; item_id: string; client_id: string }> =
        await candidates
          .select('co.checkout_id', 'co.item_kind', 'co.item_id', 'co.client_id')
          .orderBy('co.checked_out_at', 'desc')
          .orderBy('co.checkout_id', 'desc');

      const visible = await this.filterVisible(context, knex, light);
      const total = visible.length;
      const start = (query.page - 1) * query.limit;
      const pageIds = visible.slice(start, start + query.limit).map((row) => row.checkout_id);

      let data: Array<Record<string, unknown>> = [];
      if (pageIds.length > 0) {
        const rows: CheckoutRow[] = await db.table('checkouts').whereIn('checkout_id', pageIds);
        const byId = new Map(rows.map((row) => [row.checkout_id, row]));
        const now = new Date();
        // Mobile addition (S42): a display name for each row's holder, never an id. Resolved in one batched
        // lookup per holder kind; an unreadable or missing holder gives a null name.
        const holderNames = await resolveAssetHolderDisplays(
          knex,
          context.tenant,
          this.authUser(context),
          rows.map((row) => ({ asset_id: row.checkout_id, holder_kind: row.holder_kind, holder_id: row.holder_id })),
        );
        data = pageIds.flatMap((id) => {
          const row = byId.get(id);
          return row
            ? [{ ...toApiCheckout(row, timezone, now), holder_name: holderNames.get(id)?.holder_name ?? null }]
            : [];
        });
      }

      return createPaginatedResponse(data, { page: query.page, limit: query.limit, total });
    } catch (caught) {
      return this.mapError(caught);
    }
  }

  /**
   * Per-row read authorization, order preserved:
   *  - asset rows pass the REST asset read kernel (`projectApiResourceReads`, the engine behind `readAssetProjection`);
   *    a denied or suppressed asset drops its rows exactly like a missing one;
   *  - license rows need `license:read` (already enforced by the kind filter);
   *  - product rows need `inventory:read` and the checkout's owning client inside the caller's client scope.
   */
  private async filterVisible<T extends { item_kind: CheckoutItemKind; item_id: string; client_id: string }>(
    context: ApiContext,
    knex: Knex,
    rows: T[],
  ): Promise<T[]> {
    const assetIds = [...new Set(rows.filter((row) => row.item_kind === 'asset').map((row) => row.item_id))];
    const readableAssets = new Set<string>();
    if (assetIds.length > 0) {
      const requestCache = new RequestLocalAuthorizationCache();
      const CHUNK = 25;
      for (let i = 0; i < assetIds.length; i += CHUNK) {
        await Promise.all(
          assetIds.slice(i, i + CHUNK).map(async (id) => {
            const record = await this.assetService.getAuthorizationRecord(id, { ...context, db: knex } as ApiContext);
            if (!record) return;
            // The same kernel decision `readAssetProjection` makes; a denied or suppressed asset is "not found".
            const gate = await projectApiResourceRead({
              knex,
              tenant: context.tenant,
              user: context.user,
              apiKeyId: (context as any).apiKeyId,
              kind: 'asset',
              record,
              recordContext: record as any,
              requestCache,
            });
            if (gate !== null) readableAssets.add(id);
          }),
        );
      }
    }

    let productScope: { permits(resource: 'client', id: string): Promise<boolean> } | null = null;
    const productClientDecisions = new Map<string, boolean>();
    const out: T[] = [];
    for (const row of rows) {
      if (row.item_kind === 'asset') {
        if (readableAssets.has(row.item_id)) out.push(row);
      } else if (row.item_kind === 'product') {
        productScope ??= await createClientScopeContext(
          knex,
          context.tenant,
          this.authUser(context) as unknown as IUserWithRoles,
        );
        let allowed = productClientDecisions.get(row.client_id);
        if (allowed === undefined) {
          allowed = await productScope.permits('client', row.client_id);
          productClientDecisions.set(row.client_id, allowed);
        }
        if (allowed) out.push(row);
      } else {
        out.push(row);
      }
    }
    return out;
  }
}
