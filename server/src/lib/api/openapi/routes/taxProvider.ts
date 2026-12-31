import type { ZodTypeAny } from 'zod';
import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import {
  avalaraCredentialsRequestSchema,
  setClientTaxProviderSchema,
  setServiceProviderTaxCodeSchema,
  taxCodeSearchQuerySchema,
  updateTaxProviderSettingsSchema,
} from '../../schemas/taxProviderSchemas';

/** Tax provider settings, all behind the `tax-provider-engine` flag. */
export function registerTaxProviderRoutes(
  registry: ApiOpenApiRegistry,
  deps: { ErrorResponse: ZodTypeAny },
) {
  const envelope = (name: string, data: ZodTypeAny) => registry.registerSchema(
    `${name}Envelope`,
    zOpenApi.object({ data, meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional() }),
  );
  const nullableString = zOpenApi.string().nullable();
  const address = zOpenApi.object({
    line1: nullableString,
    line2: nullableString,
    line3: nullableString,
    city: nullableString,
    region: nullableString,
    postalCode: nullableString,
    countryCode: nullableString,
  });
  const endpointOverridden = zOpenApi.boolean()
    .describe('True when this deployment sends every Avalara call to one configured address, so the chosen sandbox or production environment was not contacted.');

  const Settings = envelope('TaxProviderSettings', zOpenApi.object({
    default_tax_provider: nullableString,
    default_provider_tax_code: nullableString,
    avalara: zOpenApi.object({
      available: zOpenApi.boolean().describe('False in the Community Edition.'),
      connected: zOpenApi.boolean().describe('Credentials are stored. They are never returned.'),
      endpoint_overridden: endpointOverridden,
    }),
  }));
  const Saved = envelope('AvalaraCredentialsSaved', zOpenApi.object({ connected: zOpenApi.boolean() }));
  const Cleared = envelope('AvalaraCredentialsCleared', zOpenApi.object({
    connected: zOpenApi.boolean(),
    still_selected: zOpenApi.object({
      tenant_default: zOpenApi.boolean(),
      client_overrides: zOpenApi.number().int(),
    }).describe('Settings that still choose Avalara. Clearing credentials does not change them.'),
  }));
  const Test = envelope('AvalaraConnectionTest', zOpenApi.union([
    zOpenApi.object({ ok: zOpenApi.literal(true), endpoint_overridden: endpointOverridden }),
    zOpenApi.object({
      ok: zOpenApi.literal(false),
      reason: zOpenApi.string().describe('Why it failed, e.g. not_connected, bad_credentials or unavailable.'),
      message: zOpenApi.string(),
      endpoint_overridden: endpointOverridden,
    }),
  ]));
  const TaxCodes = envelope('AvalaraTaxCodes', zOpenApi.array(zOpenApi.object({ code: zOpenApi.string(), description: nullableString })));
  const ClientProvider = envelope('ClientTaxProvider', zOpenApi.object({
    client_id: zOpenApi.string().guid(),
    tax_provider_override: nullableString.describe('null inherits the tenant default; "none" is an explicit "no provider".'),
    effective: zOpenApi.object({
      provider_id: nullableString,
      source: zOpenApi.enum(['client_override', 'tenant_default', 'none']),
    }),
  }));
  const AddressCheck = envelope('TaxAddressCheck', zOpenApi.object({
    address: address.describe('The stored address that was checked. It is not changed.'),
    suggestions: zOpenApi.array(address),
    messages: zOpenApi.array(zOpenApi.object({ severity: nullableString, summary: nullableString, details: nullableString }))
      .describe('Why an address could not be resolved. The request still succeeds.'),
    endpoint_overridden: endpointOverridden,
  }));
  const ServiceCode = envelope('ServiceProviderTaxCode', zOpenApi.object({
    service_id: zOpenApi.string().guid(),
    provider_tax_code: nullableString,
  }));

  const ClientParams = registry.registerSchema('ClientTaxProviderParams', zOpenApi.object({
    id: zOpenApi.string().guid().describe('Client UUID.'),
  }));
  const LocationParams = registry.registerSchema('ClientLocationTaxAddressParams', zOpenApi.object({
    id: zOpenApi.string().guid().describe('Client UUID.'),
    locationId: zOpenApi.string().guid().describe('Location UUID of that client.'),
  }));
  const ServiceParams = registry.registerSchema('ServiceProviderTaxCodeParams', zOpenApi.object({
    id: zOpenApi.string().guid().describe('Service UUID.'),
  }));

  const financial = ['Financial'];
  const provider = '/api/v1/financial/tax';
  interface Route {
    method: 'get' | 'put' | 'post' | 'delete';
    path: string;
    tags: string[];
    summary: string;
    description: string;
    response: ZodTypeAny;
    permissions: string;
    rbac: [resource: string, action: string];
    request?: Record<string, unknown>;
    /** Omit from the AI tool registries. */
    notCallable?: boolean;
    enterpriseOnly?: boolean;
  }

  const routes: Route[] = [
    {
      method: 'get', path: `${provider}/provider-settings`, tags: financial, response: Settings,
      summary: 'Get tax provider settings', description: 'The tenant default provider, default provider tax code and Avalara connection state.',
      permissions: 'billing:read', rbac: ['billing', 'read'],
    },
    {
      method: 'put', path: `${provider}/provider-settings`, tags: financial, response: Settings,
      summary: 'Update tax provider settings', description: 'Changes only the settings sent.',
      permissions: 'billing:update', rbac: ['billing', 'update'],
      request: { body: { schema: updateTaxProviderSettingsSchema } },
    },
    {
      method: 'put', path: `${provider}/avalara/credentials`, tags: financial, response: Saved,
      summary: 'Save Avalara credentials', description: 'Stores the credentials in the tenant secret store, replacing any already there. Enterprise Edition only.',
      permissions: 'billing:update', rbac: ['billing', 'update'],
      request: { body: { schema: avalaraCredentialsRequestSchema } }, notCallable: true, enterpriseOnly: true,
    },
    {
      method: 'delete', path: `${provider}/avalara/credentials`, tags: financial, response: Cleared,
      summary: 'Clear Avalara credentials', description: 'Removes the stored credentials. Provider choices are left as they are.',
      permissions: 'billing:update', rbac: ['billing', 'update'], notCallable: true, enterpriseOnly: true,
    },
    {
      method: 'post', path: `${provider}/avalara/test-connection`, tags: financial, response: Test,
      summary: 'Test the Avalara connection', description: 'Checks the stored credentials and company code. A failed test is a 200 with ok false.',
      permissions: 'billing:update', rbac: ['billing', 'update'], enterpriseOnly: true,
    },
    {
      method: 'get', path: `${provider}/avalara/tax-codes`, tags: financial, response: TaxCodes,
      summary: 'Search Avalara tax codes', description: 'Active tax codes whose description or code contains the text.',
      permissions: 'billing:read', rbac: ['billing', 'read'],
      request: { query: taxCodeSearchQuerySchema }, enterpriseOnly: true,
    },
    {
      method: 'get', path: '/api/v1/clients/{id}/tax-provider', tags: ['Clients'], response: ClientProvider,
      summary: 'Get client tax provider', description: 'The client\'s own choice, and the provider that follows from the provider settings (effective). It does not take the invoice\'s tax source into account. An external tax source takes precedence on new invoices: for a client with external tax this can report avalara while a new invoice with that tax source gets no provider.',
      permissions: 'billing:read', rbac: ['billing', 'read'], request: { params: ClientParams },
    },
    {
      method: 'put', path: '/api/v1/clients/{id}/tax-provider', tags: ['Clients'], response: ClientProvider,
      summary: 'Set client tax provider', description: 'Sets the client\'s override on its default billing profile. A client with no tax settings yet gets its default tax first; if the default tax rate cannot be used, answers 422 and saves nothing.',
      permissions: 'billing:update', rbac: ['billing', 'update'],
      request: { params: ClientParams, body: { schema: setClientTaxProviderSchema } },
    },
    {
      method: 'post', path: '/api/v1/clients/{id}/tax-provider/address-check', tags: ['Clients'], response: AddressCheck,
      summary: 'Check client tax address', description: 'Checks the billing (else default) address with Avalara. United States and Canada only.',
      permissions: 'billing:read and client:read', rbac: ['billing', 'read'], request: { params: ClientParams }, enterpriseOnly: true,
    },
    {
      method: 'post', path: '/api/v1/clients/{id}/locations/{locationId}/address-check', tags: ['Clients'], response: AddressCheck,
      summary: 'Check client location tax address', description: 'Checks one location\'s address with Avalara. United States and Canada only.',
      permissions: 'billing:read and client:read', rbac: ['billing', 'read'], request: { params: LocationParams }, enterpriseOnly: true,
    },
    {
      method: 'get', path: '/api/v1/services/{id}/provider-tax-code', tags: ['Services', 'Service Catalog'], response: ServiceCode,
      summary: 'Get service provider tax code', description: 'The tax provider\'s code for this service.',
      permissions: 'service:read', rbac: ['service', 'read'], request: { params: ServiceParams },
    },
    {
      method: 'put', path: '/api/v1/services/{id}/provider-tax-code', tags: ['Services', 'Service Catalog'], response: ServiceCode,
      summary: 'Set service provider tax code', description: 'Sets or clears the tax provider\'s code for this service.',
      permissions: 'service:update', rbac: ['service', 'update'],
      request: { params: ServiceParams, body: { schema: setServiceProviderTaxCodeSchema } },
    },
  ];

  const failure = (description: string) => ({ description, schema: deps.ErrorResponse });
  for (const route of routes) {
    const [resource, action] = route.rbac;
    registry.registerRoute({
      method: route.method,
      path: route.path,
      summary: route.summary,
      description: `${route.description} Requires ${route.permissions} and the tax-provider-engine feature; answers 404 while the feature is off.`,
      tags: route.tags,
      security: [{ ApiKeyAuth: [] }],
      request: route.request,
      responses: {
        200: { description: 'Success.', schema: route.response },
        400: failure('The request is invalid.'),
        401: failure('Authentication failed.'),
        403: failure('Permission denied.'),
        404: failure('The feature is off, or the record was not found.'),
        422: failure('Avalara is not connected or available, or refused the request.'),
        502: failure('Avalara or the credential store could not be reached.'),
      },
      extensions: {
        'x-tenant-header-required': true,
        'x-rbac-resource': resource,
        'x-rbac-action': action,
        'x-chat-callable': !route.notCallable,
        'x-chat-display-name': route.summary,
        'x-chat-rbac-resource': resource,
        'x-chat-approval-required': route.method !== 'get',
      },
      edition: route.enterpriseOnly ? 'ee' : 'both',
    });
  }
}
