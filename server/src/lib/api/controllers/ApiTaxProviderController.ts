/**
 * Tax provider settings over REST. Each handler runs authenticate -> tenant
 * context -> `tax-provider-engine` flag (404 when off) -> permissions, then the
 * same billing functions as the server actions in taxProviderActions.
 */
import { NextRequest, NextResponse } from 'next/server';
import { ZodError, type ZodType } from 'zod';
import type { Knex } from 'knex';
import * as settings from '@alga-psa/billing/services/taxProviderSettings';
import { getConnection } from '../../db/db';
import { ApiBaseController, type AuthenticatedApiRequest } from './ApiBaseController';
import { ServiceCatalogService } from '../services/ServiceCatalogService';
import { subjectFromServiceContext } from '../services/serviceContextSubject';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import {
  setClientTaxProviderSchema,
  setServiceProviderTaxCodeSchema,
  updateTaxProviderSettingsSchema,
} from '../schemas/taxProviderSchemas';
import {
  BadGatewayError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
  ValidationError,
  createSuccessResponse,
  handleApiError,
} from '../middleware/apiMiddleware';

type Permission = readonly [resource: string, action: string];
type Handler = (request: AuthenticatedApiRequest, knex: Knex) => Promise<unknown>;

const BILLING_READ: readonly Permission[] = [['billing', 'read']];
const BILLING_UPDATE: readonly Permission[] = [['billing', 'update']];
const ADDRESS_CHECK: readonly Permission[] = [['billing', 'read'], ['client', 'read']];

function toApiError(error: unknown): unknown {
  if (!(error instanceof settings.TaxProviderSettingsError)) return error;
  const details = { reason: error.code, ...(error.fields ? { fields: error.fields } : {}) };
  if (error.status === 404) return new NotFoundError(error.message);
  if (error.status === 502) return new BadGatewayError(error.message);
  if (error.status === 422) return new UnprocessableEntityError(error.message, details);
  return new ValidationError(error.message, details);
}

/** The path segment after `name`. The service layer answers a malformed id as not found. */
function segmentAfter(request: NextRequest, name: string): string {
  const parts = new URL(request.url).pathname.split('/');
  return parts[parts.indexOf(name) + 1] ?? '';
}

async function readBody<T = unknown>(request: NextRequest, schema?: ZodType<T>): Promise<T> {
  // No parser message: it can quote the body, which may hold a license key.
  const body = await request.json().catch(() => {
    throw new ValidationError('The request body must be valid JSON.');
  });
  if (!schema) return body as T;
  try {
    return schema.parse(body);
  } catch (error) {
    if (error instanceof ZodError) throw new ValidationError('Validation failed', error.issues);
    throw error;
  }
}

export class ApiTaxProviderController extends ApiBaseController {
  constructor() {
    super(new ServiceCatalogService(), {
      resource: 'billing',
      permissions: { read: 'read', update: 'update' },
    });
  }

  private handle(permissions: readonly Permission[], handler: Handler) {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await runWithApiContext(apiRequest.context, async () => {
          if (!(await settings.isTaxProviderFeatureEnabled(apiRequest.context.tenant))) {
            throw new NotFoundError('Tax providers are not enabled for this tenant');
          }
          const knex = await getConnection(apiRequest.context.tenant);
          for (const [resource, action] of permissions) {
            if (!(await hasApiContextPermission(apiRequest.context, resource, action, knex))) {
              throw new ForbiddenError(`Permission denied: Cannot ${action} ${resource}`);
            }
          }
          return createSuccessResponse(await handler(apiRequest, knex));
        });
      } catch (error) {
        return handleApiError(toApiError(error));
      }
    };
  }

  getSettings() {
    return this.handle(BILLING_READ, (request, knex) =>
      settings.getTaxProviderSettings(knex, request.context.tenant));
  }

  updateSettings() {
    return this.handle(BILLING_UPDATE, async (request, knex) =>
      settings.updateTaxProviderSettings(knex, request.context.tenant, await readBody(request, updateTaxProviderSettingsSchema)));
  }

  saveAvalaraCredentials() {
    return this.handle(BILLING_UPDATE, async (request) =>
      settings.saveAvalaraCredentials(request.context.tenant, await readBody(request)));
  }

  clearAvalaraCredentials() {
    return this.handle(BILLING_UPDATE, (request, knex) =>
      settings.clearAvalaraCredentials(knex, request.context.tenant));
  }

  testAvalaraConnection() {
    return this.handle(BILLING_UPDATE, (request) =>
      settings.testAvalaraConnection(request.context.tenant));
  }

  searchAvalaraTaxCodes() {
    return this.handle(BILLING_READ, (request) => {
      const params = new URL(request.url).searchParams;
      const limit = params.get('limit');
      return settings.searchAvalaraTaxCodes(request.context.tenant, {
        query: params.get('query') ?? '',
        by: (params.get('by') ?? undefined) as 'description' | 'code' | undefined,
        limit: limit === null ? undefined : Number(limit),
      });
    });
  }

  getClientTaxProvider() {
    return this.handle(BILLING_READ, (request, knex) => settings.getClientTaxProvider(
      knex, request.context.tenant, subjectFromServiceContext(request.context), segmentAfter(request, 'clients'),
    ));
  }

  setClientTaxProvider() {
    return this.handle(BILLING_UPDATE, async (request, knex) => {
      const body = await readBody(request, setClientTaxProviderSchema);
      return settings.setClientTaxProvider(
        knex, request.context.tenant, subjectFromServiceContext(request.context),
        segmentAfter(request, 'clients'), body.tax_provider_override,
      );
    });
  }

  checkClientTaxAddress() {
    return this.handle(ADDRESS_CHECK, (request, knex) => settings.checkClientTaxAddress(
      knex, request.context.tenant, subjectFromServiceContext(request.context), segmentAfter(request, 'clients'),
    ));
  }

  checkClientLocationTaxAddress() {
    return this.handle(ADDRESS_CHECK, (request, knex) => settings.checkClientLocationTaxAddress(
      knex, request.context.tenant, subjectFromServiceContext(request.context),
      segmentAfter(request, 'clients'), segmentAfter(request, 'locations'),
    ));
  }

  getServiceProviderTaxCode() {
    return this.handle([['service', 'read']], (request, knex) =>
      settings.getServiceProviderTaxCode(knex, request.context.tenant, segmentAfter(request, 'services')));
  }

  setServiceProviderTaxCode() {
    return this.handle([['service', 'update']], async (request, knex) => {
      const body = await readBody(request, setServiceProviderTaxCodeSchema);
      return settings.setServiceProviderTaxCode(
        knex, request.context.tenant, segmentAfter(request, 'services'), body.provider_tax_code,
      );
    });
  }
}
