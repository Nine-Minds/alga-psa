/**
 * API Quote Controller
 * Handles all quote-related API endpoints with API key authentication
 */

import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { NextRequest, NextResponse } from 'next/server';
import { ApiBaseController } from './ApiBaseController';
import type { AuthenticatedApiRequest } from '../middleware/apiMiddleware';
import { QuoteService } from '../services/QuoteService';
import {
  createQuoteApiSchema,
  updateQuoteApiSchema,
  quoteListQuerySchema,
  createQuoteItemSchema,
  updateQuoteItemSchema,
  sendQuoteSchema,
  cancelQuoteSchema,
  approvalRequestChangesSchema,
  convertQuoteSchema,
  reorderQuoteItemsSchema,
} from '../schemas/quoteSchemas';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import { getConnection } from '../../db/db';
import {
  createOrderedQuoteImportAuthorizer,
  orderedQuoteImportSchema,
  type OrderedQuoteImportResult,
} from '@alga-psa/billing/services';
import type { IUserWithRoles } from '@alga-psa/types';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import {
  projectApiResourceRead,
  projectApiResourceReads,
  reprojectUnderDecision,
  type AuthorizedProjection,
} from './authorizationKernel';
import {
  QUOTE_CONVERSION_PREVIEW_SOURCE,
  QUOTE_ACTIVITY_SOURCE,
  QUOTE_LINE_RECORD_SOURCE,
  QUOTE_RECORD_SOURCE,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { buildProjectedPage } from '@alga-psa/authorization/pagination';
import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  createSuccessResponse,
  createPaginatedResponse,
  handleApiError,
} from '../middleware/apiMiddleware';
import { ZodError } from 'zod';

export class ApiQuoteController extends ApiBaseController {
  private quoteService: QuoteService;

  constructor() {
    const quoteService = new QuoteService();

    super(quoteService, {
      resource: 'quote',
      // Quotes are gated by the pre-existing `billing` permission set; there is
      // no `quote` resource in the permissions table.
      permissionResource: 'billing',
      createSchema: createQuoteApiSchema,
      updateSchema: updateQuoteApiSchema,
      querySchema: quoteListQuerySchema,
      permissions: {
        create: 'create',
        read: 'read',
        update: 'update',
        delete: 'delete',
        list: 'read',
      },
    });

    this.quoteService = quoteService;
  }

  /**
   * Approval is gated by the dedicated `quotes:approve` permission rather than
   * the `billing` set used for CRUD, mirroring quoteActions.
   */
  private async checkQuoteApprovePermission(apiRequest: AuthenticatedApiRequest): Promise<void> {
    if (!apiRequest.context.user) {
      throw new UnauthorizedError('User context required');
    }

    const knex = await getConnection(apiRequest.context.tenant);
    const allowed = await hasApiContextPermission(apiRequest.context, 'quotes', 'approve', knex);
    if (!allowed) {
      throw new ForbiddenError('Permission denied: Cannot approve quote');
    }
  }

  /** A quote-shaped result (mutation return value) redacted under the gate decision. Never served raw. */
  private serializeQuote(gate: AuthorizedProjection<Record<string, any>>, quote: Record<string, any>) {
    const projected = reprojectUnderDecision(gate, quote, QUOTE_RECORD_SOURCE);
    if (!projected) throw new NotFoundError('Quote not found');
    return projected;
  }

  /** Quote lines redacted under the quote's decision (hidden unit_price => total_price etc. nulled). */
  private serializeQuoteItems(gate: AuthorizedProjection<Record<string, any>>, items: Record<string, any>[]) {
    const out: AuthorizedProjection<Record<string, any>>[] = [];
    for (const item of items) {
      const projected = reprojectUnderDecision(gate, item, QUOTE_LINE_RECORD_SOURCE);
      if (projected) out.push(projected);
    }
    return out;
  }

  /** Conversion previews contain quote lines and totals, so project their full declared response shape. */
  private serializeConversionPreview(gate: AuthorizedProjection<Record<string, any>>, preview: Record<string, any>) {
    const projected = reprojectUnderDecision(gate, preview, QUOTE_CONVERSION_PREVIEW_SOURCE);
    if (!projected) throw new NotFoundError('Quote not found');
    return projected;
  }

  private async assertQuoteReadAllowed(
    apiRequest: AuthenticatedApiRequest,
    quoteId: string,
    knex?: Awaited<ReturnType<typeof getConnection>>
  ): Promise<AuthorizedProjection<Record<string, any>>> {
    const resolvedKnex = knex ?? await getConnection(apiRequest.context.tenant);
    const quote = await this.quoteService.getById(quoteId, apiRequest.context);

    if (!quote) {
      throw new NotFoundError('Quote not found');
    }

    // Denied OR suppressed answers 404: 403 would confirm the quote exists.
    const projection = await projectApiResourceRead({
      knex: resolvedKnex,
      tenant: apiRequest.context.tenant,
      user: apiRequest.context.user,
      apiKeyId: apiRequest.context.apiKeyId,
      kind: 'quote',
      record: quote as Record<string, any>,
    });

    if (!projection) {
      throw new NotFoundError('Quote not found');
    }

    return projection;
  }

  private async projectMutationResponse(
    request: AuthenticatedApiRequest,
    quote: Record<string, any>,
  ) {
    const context = request.context;
    const knex = await getConnection(context.tenant);
    if (!await hasApiContextPermission(context, 'billing', 'read', knex)) return null;
    return projectApiResourceRead({
      knex, tenant: context.tenant, user: context.user, apiKeyId: context.apiKeyId,
      kind: 'quote', record: quote,
    });
  }

  private async projectItemMutationResponse(
    request: AuthenticatedApiRequest, id: string, items: Record<string, any>[],
  ) {
    const quote = await this.quoteService.getById(id, request.context);
    const gate = quote && await this.projectMutationResponse(request, quote);
    return gate ? this.serializeQuoteItems(gate, items) : null;
  }

  /**
   * Reads the JSON request body, turning a missing/empty/unparseable body into a 400
   * instead of the raw SyntaxError from `req.json()` (which surfaced as HTTP 500).
   */
  private async readJsonBody(req: NextRequest): Promise<unknown> {
    let raw: string;
    try {
      raw = await req.text();
    } catch {
      throw new ValidationError('Request body could not be read');
    }

    if (raw.trim() === '') {
      throw new ValidationError('Request body is required and must be a JSON object');
    }

    try {
      return JSON.parse(raw);
    } catch {
      throw new ValidationError('Request body must be valid JSON');
    }
  }

  /**
   * CreateQuoteBodyV1 published `notes`, `terms` and `quote_number`, none of
   * which the create schema has, and zod dropped them silently — so callers
   * believed they had saved notes and terms that were never persisted
   * (alga-2026-0002902). Fold the two text aliases onto their real names for one
   * release, and drop `quote_number` (it has always been server-assigned).
   * The body is strict afterwards, so anything else unknown becomes a 400.
   */
  private applyDeprecatedCreateAliases(body: unknown): unknown {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return body;
    }

    const { notes, terms, quote_number, ...rest } = body as Record<string, unknown>;
    const mapped: Record<string, unknown> = { ...rest };

    if (notes !== undefined && mapped.internal_notes === undefined) {
      mapped.internal_notes = notes;
    }
    if (terms !== undefined && mapped.terms_and_conditions === undefined) {
      mapped.terms_and_conditions = terms;
    }

    return mapped;
  }

  // ============================================================================
  // Override CRUD for quote-specific logic
  // ============================================================================

  create() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.create || 'create');

          const body = await this.readJsonBody(req);
          const data = createQuoteApiSchema.parse(this.applyDeprecatedCreateAliases(body));

          const created = await this.quoteService.create(data, apiRequest.context);

          const projection = await this.projectMutationResponse(apiRequest, created);

          return createSuccessResponse(projection, 201, undefined, apiRequest);
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  list() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'read');

          // alga-2026-0002902: quoteListQuerySchema was configured on the
          // controller but never applied here, so an unknown `sort` was
          // interpolated into orderBy() and came back as a 500.
          const query = this.validateQuery(apiRequest, quoteListQuerySchema);
          const { page, limit, sort, order, include_items, include_client } = query;

          const url = new URL(apiRequest.url);
          const filters: Record<string, any> = {};
          url.searchParams.forEach((value, key) => {
            if (!['page', 'limit', 'sort', 'order', 'include_items', 'include_client'].includes(key)) {
              filters[key] = value;
            }
          });

          const listOptions = {
            page,
            limit,
            sort,
            order,
            include_items,
            include_client,
            status: query.status,
            client_id: query.client_id,
            is_template: query.is_template,
            search: query.search,
          };

          const knex = await getConnection(apiRequest.context.tenant);
          const authorizedPage = await buildProjectedPage<Record<string, any>, AuthorizedProjection<Record<string, any>>>({
            page,
            limit,
            fetchPage: (sourcePage, sourceLimit) =>
              this.quoteService.list(
                {
                  ...listOptions,
                  page: sourcePage,
                  limit: sourceLimit,
                },
                apiRequest.context,
                filters
              ),
            projectRecord: (quote) =>
              projectApiResourceRead({
                knex,
                tenant: apiRequest.context.tenant,
                user: apiRequest.context.user,
                apiKeyId: apiRequest.context.apiKeyId,
                kind: 'quote',
                record: quote,
              }),
            scanLimit: 100,
          });

          return createPaginatedResponse(
            authorizedPage.data,
            authorizedPage.total,
            page,
            limit,
            { sort, order, filters },
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  getById() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const quote = await this.assertQuoteReadAllowed(apiRequest, id);

          return createSuccessResponse(quote);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  update() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const id = await this.extractIdFromPath(apiRequest);

          const data = this.options.updateSchema
            ? await this.validateData(apiRequest, this.options.updateSchema)
            : await apiRequest.json();

          const updated = await this.service.update(id, data, apiRequest.context);
          if (!updated) {
            throw new NotFoundError(`${this.options.resource} not found`);
          }

          return createSuccessResponse(await this.projectMutationResponse(apiRequest, updated));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  delete() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.delete || 'delete');

          const id = await this.extractIdFromPath(apiRequest);

          const resource = await this.service.getById(id, apiRequest.context);
          if (!resource) {
            throw new NotFoundError(`${this.options.resource} not found`);
          }

          await this.service.delete(id, apiRequest.context);
          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // Quote Items
  // ============================================================================

  listItems() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const gate = await this.assertQuoteReadAllowed(apiRequest, id, knex);
          const items = await this.quoteService.listItems(id, apiRequest.context);

          return createSuccessResponse(this.serializeQuoteItems(gate, items));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  addItem() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);
          const body = await req.json();
          const data = createQuoteItemSchema.parse(body);

          const item = await this.quoteService.addItem(id, data, apiRequest.context);

          return createSuccessResponse((await this.projectItemMutationResponse(apiRequest, id, [item]))?.[0] ?? null, 201);
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  updateItem() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const quoteId = await this.extractIdFromPath(apiRequest);
          const params = await (apiRequest as any).params;
          const itemId = params?.itemId;

          if (!itemId) {
            throw new ValidationError('Item ID is required');
          }

          const body = await req.json();
          const data = updateQuoteItemSchema.parse(body);

          const item = await this.quoteService.updateItem(quoteId, itemId, data, apiRequest.context);

          return createSuccessResponse((await this.projectItemMutationResponse(apiRequest, quoteId, [item]))?.[0] ?? null);
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  deleteItem() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const quoteId = await this.extractIdFromPath(apiRequest);
          const params = await (apiRequest as any).params;
          const itemId = params?.itemId;

          if (!itemId) {
            throw new ValidationError('Item ID is required');
          }

          await this.quoteService.removeItem(quoteId, itemId, apiRequest.context);

          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  reorderItems() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);
          const body = await req.json();
          const data = reorderQuoteItemsSchema.parse(body);

          const items = await this.quoteService.reorderItems(id, data.item_ids, apiRequest.context);

          return createSuccessResponse(await this.projectItemMutationResponse(apiRequest, id, items));
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // Lifecycle / Workflow
  // ============================================================================

  send() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);
          const body = await req.json().catch(() => ({}));
          const data = sendQuoteSchema.parse(body);

          const quote = await this.quoteService.send(id, data, apiRequest.context);

          return createSuccessResponse(await this.projectMutationResponse(apiRequest, quote));
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  resend() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);
          const body = await req.json().catch(() => ({}));
          const data = sendQuoteSchema.parse(body);

          const quote = await this.quoteService.resend(id, data, apiRequest.context);

          return createSuccessResponse(await this.projectMutationResponse(apiRequest, quote));
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  remind() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);

          const quote = await this.quoteService.sendReminder(id, apiRequest.context);

          return createSuccessResponse(await this.projectMutationResponse(apiRequest, quote));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  submitForApproval() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);

          const quote = await this.quoteService.submitForApproval(id, apiRequest.context);

          return createSuccessResponse(await this.projectMutationResponse(apiRequest, quote));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Archive is the alternative a blocked DELETE advertises; allowed from draft,
   * cancelled, rejected and expired (QUOTE_ALLOWED_STATUS_TRANSITIONS), any
   * other source status is a 409.
   */
  archive() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');
          const id = await this.extractIdFromPath(apiRequest);
          const quote = await this.quoteService.archive(id, apiRequest.context);
          return createSuccessResponse(await this.projectMutationResponse(apiRequest, quote));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  cancel() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');
          const id = await this.extractIdFromPath(apiRequest);
          const data = cancelQuoteSchema.parse(await req.json().catch(() => ({})));
          const quote = await this.quoteService.cancel(id, data.reason, apiRequest.context);
          return createSuccessResponse(await this.projectMutationResponse(apiRequest, quote));
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  approve() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkQuoteApprovePermission(apiRequest);

          const id = await this.extractIdFromPath(apiRequest);
          const quote = await this.quoteService.approve(id, apiRequest.context);

          return createSuccessResponse(await this.projectMutationResponse(apiRequest, quote));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  requestChanges() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkQuoteApprovePermission(apiRequest);

          const id = await this.extractIdFromPath(apiRequest);
          const body = await this.readJsonBody(req);
          const data = approvalRequestChangesSchema.parse(body);
          const quote = await this.quoteService.requestChanges(id, data.reason, apiRequest.context);

          return createSuccessResponse(await this.projectMutationResponse(apiRequest, quote));
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // Conversion
  // ============================================================================

  conversionPreview() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const gate = await this.assertQuoteReadAllowed(apiRequest, id, knex);

          const preview = await this.quoteService.getConversionPreview(id, apiRequest.context);

          return createSuccessResponse(this.serializeConversionPreview(gate, preview as unknown as Record<string, any>));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  convert() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);
          // LEVERAGE: pattern api-json-body-400 — raw req.json() throws SyntaxError -> 500 on empty/bad bodies; readJsonBody() (added for request-changes) belongs in ApiBaseController.
          const body = await req.json();
          const data = convertQuoteSchema.parse(body);

          const result = await this.quoteService.convert(id, data, apiRequest.context);

          const quote = await this.quoteService.getById(id, apiRequest.context);
          const gate = quote && await this.projectMutationResponse(apiRequest, quote);
          return createSuccessResponse(gate ? reprojectUnderDecision(gate, result, {
            ...QUOTE_RECORD_SOURCE,
            policySource: QUOTE_RECORD_SOURCE,
            derived: {
              contract_id: ['converted_contract_id'],
              invoice_id: ['converted_invoice_id'],
              sales_order_id: ['converted_sales_order_id'],
              so_number: ['converted_sales_order_id', 'sales_order_id'],
            },
          }) : null, 201);
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // Import of a quote ordered in an outside tool
  // ============================================================================

  /** 201 for a first import, 200 when the same quote was imported before. */
  importOrdered() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await this.runWithApiKeyContext(apiRequest, async () => {
          const { context } = apiRequest;
          if (context.user?.user_type === 'client') {
            throw new ForbiddenError('Permission denied: Cannot import quotes');
          }
          await this.checkPermission(apiRequest, 'create');
          await this.checkPermission(apiRequest, 'update');

          const data = orderedQuoteImportSchema.parse(await this.readJsonBody(req));
          const knex = await getConnection(context.tenant);
          const readGate = (quoteId: string) => this.assertQuoteReadAllowed(apiRequest, quoteId, knex)
            .catch((error: unknown) => {
              if (error instanceof NotFoundError) return null;
              throw error;
            });
          const authorizer = createOrderedQuoteImportAuthorizer({
            tenant: context.tenant,
            user: context.user as unknown as IUserWithRoles,
            apiKeyId: context.apiKeyId,
            viaPrincipalUserId: context.viaPrincipalUserId,
            hasPermission: (resource, action) => hasApiContextPermission(context, resource, action),
            canReadQuote: async (_conn, quoteId) => (await readGate(quoteId)) !== null,
          });

          const result = await this.quoteService.importOrdered(data, context, authorizer);
          const gate = await readGate(result.quote.quote_id);
          return createSuccessResponse(
            this.serializeImportResult(gate, result),
            result.outcome === 'imported' ? 201 : 200,
            undefined,
            apiRequest,
          );
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return handleApiError(new ValidationError('Validation failed', error.issues));
        }
        return handleApiError(error);
      }
    };
  }

  /**
   * The import result under the quote's read decision: a field hidden on the quote or its lines is
   * hidden here too. A quote the caller may not read at all still reports that the import happened,
   * so the caller does not retry it.
   */
  private serializeImportResult(gate: AuthorizedProjection<Record<string, any>> | null, result: OrderedQuoteImportResult) {
    const { outcome, complete, content_differs, options_differ } = result;
    if (!gate) return { outcome, complete, content_differs, options_differ, quote: null };

    const line = (fields: Record<string, any>): Record<string, any> => this.serializeQuoteItems(gate, [fields])[0] ?? {};
    const quote = this.serializeQuote(gate, result.quote);
    return {
      ...result,
      quote,
      products_created: result.products_created.map(({ quoted_unit_price, ...product }) => ({
        ...product,
        quoted_unit_price: line({ service_id: product.service_id, unit_price: quoted_unit_price }).unit_price ?? null,
      })),
      materials: result.materials.map(({ rate, ...material }) => ({
        ...material,
        rate: line({ quote_item_id: material.quote_item_id, unit_price: rate }).unit_price ?? null,
      })),
      not_converted: result.not_converted.map(({ description, ...rest }) => ({
        ...rest,
        description: line({ quote_item_id: rest.quote_item_id, description }).description ?? null,
      })),
    };
  }

  // ============================================================================
  // Versioning
  // ============================================================================

  listVersions() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          await this.assertQuoteReadAllowed(apiRequest, id, knex);

          const versions = await this.quoteService.listVersions(id, apiRequest.context);
          const projections = await projectApiResourceReads({
            knex,
            tenant: apiRequest.context.tenant,
            user: apiRequest.context.user,
            apiKeyId: apiRequest.context.apiKeyId,
            kind: 'quote',
            records: versions as unknown as Record<string, any>[],
          });

          return createSuccessResponse(projections);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  createRevision() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'update');

          const id = await this.extractIdFromPath(apiRequest);

          const revision = await this.quoteService.createRevision(id, apiRequest.context);

          return createSuccessResponse(await this.projectMutationResponse(apiRequest, revision), 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  // ============================================================================
  // Activities
  // ============================================================================

  listActivities() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, 'read');

          const id = await this.extractIdFromPath(apiRequest);
          const knex = await getConnection(apiRequest.context.tenant);
          const quoteGate = await this.assertQuoteReadAllowed(apiRequest, id, knex);

          const activities = await this.quoteService.listActivities(id, apiRequest.context);

          return createSuccessResponse(reprojectUnderDecision(quoteGate, activities, QUOTE_ACTIVITY_SOURCE));
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }
}
