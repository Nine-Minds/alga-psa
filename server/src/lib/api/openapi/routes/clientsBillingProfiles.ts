import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import {
  clientBillingProfileResponseSchema,
  createClientBillingProfileSchema,
  updateClientBillingProfileObjectSchema,
} from '../../schemas/client';
import { registerArrayEnvelope, registerSuccessEnvelope } from '../responseSchemas';

/** Client billing profile routes: list, read, create, change, delete. */
export function registerClientBillingProfileRoutes(registry: ApiOpenApiRegistry) {
  const tag = 'Clients';

  const ClientBillingProfilesParams = registry.registerSchema(
    'ClientBillingProfilesParams',
    zOpenApi.object({ id: zOpenApi.string().guid().describe('Client UUID from clients.client_id.') }),
  );
  const ClientBillingProfileParams = registry.registerSchema(
    'ClientBillingProfileParams',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Client UUID from clients.client_id.'),
      profileId: zOpenApi.string().guid().describe('Billing profile UUID from client_billing_profiles.billing_profile_id. Must belong to the client in the path.'),
    }),
  );
  const ApiError = registry.registerSchema(
    'ClientBillingProfileApiError',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );

  const Resource = registry.registerSchema(
    'ClientBillingProfile',
    clientBillingProfileResponseSchema.extend({
      billing_profile_id: zOpenApi.string().uuid().describe('The billing_profile_id used on invoices, contract lines, tickets and assets.'),
      bill_to_location_name: zOpenApi.string().nullable().optional().describe('Display name of bill_to_location_id; null when unset.'),
      billing_contact_name: zOpenApi.string().nullable().optional().describe('Full name of billing_contact_id; null when unset.'),
      invoice_template_name: zOpenApi.string().nullable().optional().describe('Name of the tenant invoice template in invoice_template_id; null when unset.'),
      is_tax_exempt: zOpenApi.boolean().nullable().optional().describe('Null means inherit from the client. The same applies to other nullable settings.'),
    }),
  );
  const ListEnvelope = registerArrayEnvelope(registry, 'ClientBillingProfileListEnvelope', Resource);
  const ItemEnvelope = registerSuccessEnvelope(registry, 'ClientBillingProfileEnvelope', Resource);

  const uuidOrNull = () => zOpenApi.string().uuid().nullable().optional();
  const settingDescriptions = {
    bills_separately: zOpenApi.boolean().optional().describe('True: this profile gets its own invoice. False (the default): its charges are billed on the invoice of the client default profile.'),
    bill_to_location_id: uuidOrNull().describe('A location of this client. Null clears it.'),
    billing_contact_id: uuidOrNull().describe('A contact of this client. Null inherits from the client.'),
    billing_email: zOpenApi.string().email().nullable().optional().describe('Null inherits from the client.'),
    invoice_template_id: uuidOrNull().describe('An invoice template of the tenant. Null inherits from the client.'),
    payment_terms: zOpenApi.string().nullable().optional().describe('A built-in term such as net_30, or the UUID of a tenant payment term. Null inherits from the client.'),
    no_invoice_copies: zOpenApi.boolean().optional().describe('True: invoices of this profile go only to their main recipient.'),
  };
  const CreateBody = registry.registerSchema(
    'ClientBillingProfileCreateRequest',
    createClientBillingProfileSchema.extend(settingDescriptions),
  );
  const UpdateBody = registry.registerSchema(
    'ClientBillingProfileUpdateRequest',
    updateClientBillingProfileObjectSchema.extend({
      ...settingDescriptions,
      is_default: zOpenApi.boolean().optional().describe('Only true is accepted: it makes this the client default profile and takes the flag from the previous one. False is refused, because a client always has one default.'),
      is_active: zOpenApi.boolean().optional().describe('False archives the profile, true restores it. The default profile cannot be archived.'),
    }),
  );

  const errs = {
    400: { description: 'Invalid client or profile id format.', schema: ApiError },
    401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
    403: { description: 'Permission denied for client read.', schema: ApiError },
    500: { description: 'Unexpected billing profile failure.', schema: ApiError },
  };
  const extensions = { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': 'read' };

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/clients/{id}/billing-profiles',
    summary: 'List client billing profiles',
    description:
      'Lists every billing profile of the client, including inactive ones: default profile first, then by name. billing_profile_id is the value used on invoices, contract lines, tickets and assets. Nullable settings mean "inherit from the client". Without the billing read permission the billing settings are left out; id, name, default, active and bills_separately are always returned.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientBillingProfilesParams },
    responses: {
      200: { description: 'Billing profiles returned.', schema: ListEnvelope },
      ...errs,
      404: { description: 'Client not found, or not visible to the caller.', schema: ApiError },
    },
    extensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/clients/{id}/billing-profiles/{profileId}',
    summary: 'Get a client billing profile',
    description:
      'Returns one billing profile of the client. billing_profile_id is the value used on invoices, contract lines, tickets and assets. A profile that belongs to another client returns 404, the same as an unknown one. Without the billing read permission the billing settings are left out.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientBillingProfileParams },
    responses: {
      200: { description: 'Billing profile returned.', schema: ItemEnvelope },
      ...errs,
      404: { description: 'Billing profile not found for this client.', schema: ApiError },
    },
    extensions,
    edition: 'both',
  });

  const writeErrs = {
    400: { description: 'Invalid id, unknown or invalid field, or a location, contact, template or payment term that this client cannot use.', schema: ApiError },
    401: errs[401],
    403: { description: 'Permission denied: client update, plus billing update when the body contains a billing setting.', schema: ApiError },
    500: errs[500],
  };
  const writeExtensions = { ...extensions, 'x-rbac-action': 'update' };

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/clients/{id}/billing-profiles',
    summary: 'Create a client billing profile',
    description:
      'Creates a billing profile, optionally with all its billing settings in the same call. Use one profile per site, facility or legal entity that needs its own invoice, and set bills_separately to true: only profiles with bills_separately get their own invoice, all other charges go to the invoice of the client default profile. Then point contract lines at the returned billing_profile_id. The new profile is active and is not the default. Omitted or null settings are inherited from the client. Billing settings also need the billing update permission.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientBillingProfilesParams, body: { schema: CreateBody } },
    responses: {
      201: { description: 'Billing profile created.', schema: ItemEnvelope },
      ...writeErrs,
      404: { description: 'Client not found, or not visible to the caller.', schema: ApiError },
    },
    extensions: writeExtensions,
    edition: 'both',
  });

  for (const method of ['patch', 'put'] as const) {
    registry.registerRoute({
      method,
      path: '/api/v1/clients/{id}/billing-profiles/{profileId}',
      summary: method === 'patch' ? 'Update a client billing profile' : 'Update a client billing profile (alias of PATCH)',
      description:
        `Renames the profile, changes its billing settings, makes it the default (is_default true), archives it (is_active false) or restores it (is_active true), in any combination.${method === 'put' ? ' PUT behaves exactly like PATCH and does not replace the whole profile.' : ''} An omitted field is left untouched; null goes back to inheriting from the client. An unknown field is refused. Only profiles with bills_separately get their own invoice. Billing settings also need the billing update permission.`,
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: { params: ClientBillingProfileParams, body: { schema: UpdateBody } },
      responses: {
        200: { description: 'Billing profile updated.', schema: ItemEnvelope },
        ...writeErrs,
        404: { description: 'Billing profile not found for this client.', schema: ApiError },
        409: { description: 'Refused by the default rules: the default profile cannot be archived or unset, and an archived profile cannot become the default.', schema: ApiError },
      },
      extensions: writeExtensions,
      edition: 'both',
    });
  }

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/clients/{id}/billing-profiles/{profileId}',
    summary: 'Delete an unused client billing profile',
    description:
      'Deletes a billing profile that nothing uses. A profile used by invoices, contracts, contract lines, locations, tickets, projects or assets is refused with 409 and error.details.references lists what uses it; archive it instead with PATCH and is_active false. The default profile cannot be deleted.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ClientBillingProfileParams },
    responses: {
      204: { description: 'Billing profile deleted.', emptyBody: true },
      ...errs,
      403: { description: 'Permission denied for client update.', schema: ApiError },
      404: { description: 'Billing profile not found for this client.', schema: ApiError },
      409: { description: 'The profile is the default, or it is in use.', schema: ApiError },
    },
    extensions: writeExtensions,
    edition: 'both',
  });
}
