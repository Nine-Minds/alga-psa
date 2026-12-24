import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import {
  billingProfileInvoiceCopyRecipientsResponseSchema,
  invoiceCopyRecipientInputSchema,
  invoiceCopyRecipientsResponseSchema,
  setBillingProfileInvoiceCopyRecipientsSchema,
  setInvoiceCopyRecipientsSchema,
} from '../../schemas/client';
import { registerSuccessEnvelope } from '../responseSchemas';

/** Who gets a copy of invoice emails and payment receipts: the client's list and each profile's own. */
export function registerClientInvoiceCopyRecipientRoutes(registry: ApiOpenApiRegistry) {
  const clientId = zOpenApi.string().guid().describe('Client UUID from clients.client_id.');
  const ClientParams = registry.registerSchema(
    'ClientInvoiceCopyRecipientsParams',
    zOpenApi.object({ id: clientId }),
  );
  const ProfileParams = registry.registerSchema(
    'BillingProfileInvoiceCopyRecipientsParams',
    zOpenApi.object({
      id: clientId,
      profileId: zOpenApi.string().guid().describe('Billing profile UUID from client_billing_profiles.billing_profile_id. Must belong to the client in the path.'),
    }),
  );
  const ApiError = registry.registerSchema(
    'InvoiceCopyRecipientsApiError',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );

  const Recipients = zOpenApi.array(invoiceCopyRecipientInputSchema.extend({
    contact_name_id: zOpenApi.string().uuid().optional().describe('A contact of this client. Send this or email, not both.'),
    contact_email_address: zOpenApi.string().nullable().optional().describe('One of the contact\'s additional email addresses. Null or omitted means the contact\'s primary email.'),
    email: zOpenApi.string().optional().describe('An address that is not a contact. Send this or contact_name_id, not both.'),
    name: zOpenApi.string().nullable().optional().describe('Display name for a plain address. Ignored for a contact.'),
  })).max(10).describe('The whole list, in order. An empty list removes everybody.');
  const ClientBody = registry.registerSchema(
    'SetInvoiceCopyRecipientsBody',
    setInvoiceCopyRecipientsSchema.extend({ recipients: Recipients }),
  );
  const ProfileBody = registry.registerSchema(
    'SetBillingProfileInvoiceCopyRecipientsBody',
    setBillingProfileInvoiceCopyRecipientsSchema.extend({
      recipients: Recipients,
      no_copies: zOpenApi.boolean().optional().describe('True: invoices on this profile are sent without copies; recipients must be empty. Omitted means false.'),
    }),
  );
  const ClientEnvelope = registerSuccessEnvelope(
    registry,
    'InvoiceCopyRecipientsEnvelope',
    registry.registerSchema('InvoiceCopyRecipients', invoiceCopyRecipientsResponseSchema),
  );
  const ProfileEnvelope = registerSuccessEnvelope(
    registry,
    'BillingProfileInvoiceCopyRecipientsEnvelope',
    registry.registerSchema('BillingProfileInvoiceCopyRecipients', billingProfileInvoiceCopyRecipientsResponseSchema),
  );

  const rowHelp =
    'email is the address the copy goes to now. status is "skipped", with a skip_reason, for a recipient that cannot be sent to at the moment, such as an inactive contact.';
  const writeHelp =
    'Replaces the whole list. Refused with 400: more than 10 recipients, an invalid or repeated address, a contact of another client, or an address the contact does not have.';

  const scopes = [
    {
      path: '/api/v1/clients/{id}/invoice-copy-recipients',
      params: ClientParams, body: ClientBody, envelope: ClientEnvelope,
      whose: 'client', missing: 'Client not found, or not visible to the caller.',
      note: 'Billing profiles without a list of their own use this one.',
    },
    {
      path: '/api/v1/clients/{id}/billing-profiles/{profileId}/invoice-copy-recipients',
      params: ProfileParams, body: ProfileBody, envelope: ProfileEnvelope,
      whose: 'billing profile', missing: 'Billing profile not found for this client.',
      note: 'An empty list with no_copies false means the profile uses the client\'s list.',
    },
  ];

  for (const scope of scopes) {
    for (const method of ['get', 'put'] as const) {
      const isRead = method === 'get';
      const action = isRead ? 'read' : 'update';
      registry.registerRoute({
        method,
        path: scope.path,
        summary: `${isRead ? 'List' : 'Replace'} ${scope.whose} invoice copy recipients`,
        description:
          `People who get a copy (Cc) of invoice emails and payment receipts, besides the billing recipient. ${isRead ? rowHelp : writeHelp} ${scope.note} Requires client:${action} and billing:${action}.`,
        tags: ['Clients'],
        security: [{ ApiKeyAuth: [] }],
        request: { params: scope.params, ...(isRead ? {} : { body: { schema: scope.body } }) },
        responses: {
          200: { description: `Invoice copy recipients ${isRead ? 'returned' : 'replaced'}.`, schema: scope.envelope },
          400: { description: isRead ? 'Invalid id format.' : 'Invalid id format, or a list that is refused.', schema: ApiError },
          401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
          403: { description: `client:${action} or billing:${action} permission denied.`, schema: ApiError },
          404: { description: scope.missing, schema: ApiError },
          500: { description: 'Unexpected invoice copy recipient failure.', schema: ApiError },
        },
        extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'client', 'x-rbac-action': action },
        edition: 'both',
      });
    }
  }
}
