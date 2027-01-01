/**
 * API Client Controller V2
 * Simplified version with proper API key authentication
 */

import { NextRequest, NextResponse } from 'next/server';
import { ApiBaseController } from './ApiBaseController';
import { ClientService } from '../services/ClientService';
import { ContactService } from '../services/ContactService';
import {
  createClientSchema,
  updateClientSchema,
  clientListQuerySchema,
  createClientLocationSchema,
  updateClientLocationSchema,
  clientMergePreviewRequestSchema,
  clientMergeRequestSchema,
  createClientBillingProfileSchema,
  updateClientBillingProfileSchema,
  setBillingProfileContactsSchema,
  setBillingProfileInvoiceCopyRecipientsSchema,
  setInvoiceCopyRecipientsSchema
} from '../schemas/client';
import { contactFilterSchema } from '../schemas/contact';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import {
  AuthenticatedApiRequest,
  NotFoundError,
  ValidationError,
  createSuccessResponse,
  createPaginatedResponse,
  handleApiError
} from '../middleware/apiMiddleware';
import { ZodError } from 'zod';

// LEVERAGE: pattern path-uuid-validation — ApiBaseController.extractIdFromPath repeats this regex twice; a shared
// path-param parser in the base controller would replace the per-controller copies.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ApiClientController extends ApiBaseController {
  private clientService: ClientService;
  private contactService: ContactService;

  constructor() {
    const clientService = new ClientService();
    const contactService = new ContactService();
    
    super(clientService, {
      resource: 'client',
      checkExistenceBeforeDelete: false,
      createSchema: createClientSchema,
      updateSchema: updateClientSchema,
      querySchema: clientListQuerySchema,
      permissions: {
        create: 'create',
        read: 'read',
        update: 'update',
        delete: 'delete',
        list: 'read'
      }
    });
    
    this.clientService = clientService;
    this.contactService = contactService;
  }

  /**
   * Get client statistics
   */
  stats() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        // Run within tenant context
        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const stats = await this.clientService.getClientStats(apiRequest.context!);
          return createSuccessResponse(stats);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get client contacts
   */
  getContacts() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        // Extract client/client ID from path (support both old and new paths)
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const clientsIndex = pathParts.findIndex(part => part === 'clients' || part === 'clients');
        const clientId = pathParts[clientsIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          await this.checkPermission(apiRequest, 'read', 'contact');

          // Verify client exists
          const client = await this.clientService.getById(clientId, apiRequest.context!);
          if (!client) {
            throw new NotFoundError('Client not found');
          }

          // Get pagination params
          const page = parseInt(url.searchParams.get('page') || '1');
          const limit = Math.min(parseInt(url.searchParams.get('limit') || '25'), 100);

          // The client-scoped list accepts the contact filters that make sense inside one client,
          // validated by the same schema /api/v1/contacts uses; client_id stays ours, so a query
          // string cannot widen the scope past the client in the path.
          let filters: Record<string, unknown>;
          try {
            const { client_id: _scoped, ...parsed } = contactFilterSchema
              .partial()
              .parse(Object.fromEntries(url.searchParams.entries()));
            filters = parsed;
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          // Use ContactService to get contacts for this client
          const contacts = await this.contactService.list(
            {
              page,
              limit,
              filters: { ...filters, client_id: clientId }
            },
            apiRequest.context!
          );
          
          return createPaginatedResponse(
            contacts.data,
            contacts.total,
            page,
            limit
          );
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Create client location
   */
  createLocation() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        // Extract client/client ID from path (support both old and new paths)
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const clientsIndex = pathParts.findIndex(part => part === 'clients' || part === 'clients');
        const clientId = pathParts[clientsIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          // Verify client exists
          const client = await this.clientService.getById(clientId, apiRequest.context!);
          if (!client) {
            throw new NotFoundError('Client not found');
          }

          // Validate data
          let data;
          try {
            const body = await req.json();
            data = createClientLocationSchema.parse(body);
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const location = await this.clientService.createLocation(
            clientId,
            data,
            apiRequest.context!
          );
          
          return createSuccessResponse(location, 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** The `{id}/locations/{locationId}` segments of the request path. */
  private locationPathIds(req: NextRequest): { clientId: string; locationId: string } {
    const pathParts = new URL(req.url).pathname.split('/');
    const clientsIndex = pathParts.findIndex(part => part === 'clients');
    const clientId = pathParts[clientsIndex + 1];
    const locationId = pathParts[pathParts.indexOf('locations', clientsIndex) + 1];
    if (!clientId || !UUID_PATTERN.test(clientId)) throw new ValidationError('Invalid client ID format');
    if (!locationId || !UUID_PATTERN.test(locationId)) throw new ValidationError('Invalid location ID format');
    return { clientId, locationId };
  }

  /**
   * Update client location
   */
  updateLocation() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;
        const { clientId, locationId } = this.locationPathIds(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const client = await this.clientService.getById(clientId, apiRequest.context!);
          if (!client) {
            throw new NotFoundError('Client not found');
          }

          let data;
          try {
            data = updateClientLocationSchema.parse(await req.json());
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ValidationError('Validation failed', error.issues);
            }
            throw error;
          }

          const location = await this.clientService.updateLocation(clientId, locationId, data, apiRequest.context!);
          return createSuccessResponse(location);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Delete client location
   */
  deleteLocation() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;
        const { clientId, locationId } = this.locationPathIds(req);

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const client = await this.clientService.getById(clientId, apiRequest.context!);
          if (!client) {
            throw new NotFoundError('Client not found');
          }

          await this.clientService.deleteLocation(clientId, locationId, apiRequest.context!);
          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Get client locations
   */
  getLocations() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        // Extract client/client ID from path (support both old and new paths)
        const url = new URL(req.url);
        const pathParts = url.pathname.split('/');
        const clientsIndex = pathParts.findIndex(part => part === 'clients' || part === 'clients');
        const clientId = pathParts[clientsIndex + 1];

        // Run within tenant context
        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');

          // Verify client exists
          const client = await this.clientService.getById(clientId, apiRequest.context!);
          if (!client) {
            throw new NotFoundError('Client not found');
          }

          const locations = await this.clientService.getClientLocations(
            clientId,
            apiRequest.context!
          );
          
          return createSuccessResponse(locations);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Path ids for the merge and billing-profile routes.
   *
   * The existing helpers in this controller re-derive the client id from the
   * URL on every call; these routes nest one level deeper, so the segment
   * lookup is done once and by name rather than by offset.
   */
  private pathSegmentAfter(req: NextRequest, segment: string): string | undefined {
    const parts = new URL(req.url).pathname.split('/');
    const index = parts.findIndex((part) => part === segment);
    return index === -1 ? undefined : parts[index + 1];
  }

  /** pathSegmentAfter for an id segment: a present but malformed UUID is a 400, not a database error. */
  private uuidSegmentAfter(req: NextRequest, segment: string, label: string): string | undefined {
    const value = this.pathSegmentAfter(req, segment);
    if (value && !UUID_PATTERN.test(value)) {
      throw new ValidationError(`Invalid ${label} ID format`);
    }
    return value;
  }

  private async parseBody<T>(req: NextRequest, schema: { parse: (value: unknown) => T }): Promise<T> {
    try {
      return schema.parse(await req.json());
    } catch (error) {
      if (error instanceof ZodError) {
        throw new ValidationError('Validation failed', error.issues);
      }
      throw error;
    }
  }

  /**
   * Dry run of a merge. Read-only, but a POST because the source client is a
   * body parameter rather than a filter — and because a preview is a request
   * to compute something, not a resource to fetch. Writes nothing, so it is
   * gated on `client:update` alone; the merge itself additionally requires
   * `client:delete`.
   */
  mergePreview() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;
        const clientId = this.pathSegmentAfter(req, 'clients');

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');

          const client = clientId ? await this.clientService.getById(clientId, apiRequest.context!) : null;
          if (!client || !clientId) {
            throw new NotFoundError('Client not found');
          }

          const body = await this.parseBody(req, clientMergePreviewRequestSchema);
          const preview = await this.clientService.previewMerge(
            clientId,
            body.source_client_id,
            apiRequest.context!
          );
          return createSuccessResponse(preview);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /**
   * Absorbs another client into this one as a billing profile.
   *
   * Requires delete as well as update: it retires the source client, and an
   * API key that may only edit clients must not be able to retire one.
   */
  merge() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;
        const clientId = this.pathSegmentAfter(req, 'clients');

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          await this.checkPermission(apiRequest, this.options.permissions?.delete || 'delete');

          const client = clientId ? await this.clientService.getById(clientId, apiRequest.context!) : null;
          if (!client || !clientId) {
            throw new NotFoundError('Client not found');
          }

          const body = await this.parseBody(req, clientMergeRequestSchema);
          const result = await this.clientService.mergeClient(
            clientId,
            {
              sourceClientId: body.source_client_id,
              contactAssignments: body.contact_assignments?.map((entry) => ({
                contactNameId: entry.contact_name_id,
                billingProfileId: entry.billing_profile_id,
                isManager: entry.is_manager,
                canViewProfileTickets: entry.can_view_profile_tickets,
              })),
              contractDecisions: body.contract_decisions?.map((entry) => ({
                clientContractId: entry.client_contract_id,
                choice: entry.choice,
                cutoverDate: entry.cutover_date ?? null,
              })),
              pinPortalGrants: body.pin_portal_grants,
              externalRemapChoices: body.external_remap_choices?.map((entry) => ({
                mappingId: entry.mapping_id,
                apply: entry.apply,
              })),
              billingStrategy: body.billing_strategy,
            },
            apiRequest.context!
          );

          return createSuccessResponse({
            merge_id: result.mergeId,
            source_client_id: result.sourceClientId,
            target_client_id: result.targetClientId,
            moved_profile_ids: result.movedProfileIds,
            moved_default_profile_id: result.movedDefaultProfileId,
            counts: result.counts,
            remapped_external_mapping_ids: result.remappedExternalMappingIds,
            skipped_external_mapping_ids: result.skippedExternalMappingIds,
            billing_strategy: result.billingStrategy,
          });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  listBillingProfiles() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          if (!clientId) {
            throw new NotFoundError('Client not found');
          }
          const profiles = await this.clientService.listBillingProfiles(clientId, apiRequest.context!);
          return createSuccessResponse(profiles);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  getBillingProfile() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          const profileId = this.uuidSegmentAfter(req, 'billing-profiles', 'billing profile');
          if (!clientId || !profileId) {
            throw new NotFoundError('Billing profile not found for this client');
          }
          const profile = await this.clientService.getBillingProfile(clientId, profileId, apiRequest.context!);
          return createSuccessResponse(profile);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  createBillingProfile() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          if (!clientId) {
            throw new NotFoundError('Client not found');
          }
          const body = await this.parseBody(req, createClientBillingProfileSchema);
          const profile = await this.clientService.createBillingProfile(clientId, body, apiRequest.context!);
          return createSuccessResponse(profile, 201);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** PATCH and PUT: both change only the fields that are sent. */
  updateBillingProfile() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          const profileId = this.uuidSegmentAfter(req, 'billing-profiles', 'billing profile');
          if (!clientId || !profileId) {
            throw new NotFoundError('Billing profile not found for this client');
          }
          const body = await this.parseBody(req, updateClientBillingProfileSchema);
          const profile = await this.clientService.updateBillingProfile(clientId, profileId, body, apiRequest.context!);
          return createSuccessResponse(profile);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** Needs client:update, like the web app: a profile is a part of the client, not a client. */
  deleteBillingProfile() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          const profileId = this.uuidSegmentAfter(req, 'billing-profiles', 'billing profile');
          if (!clientId || !profileId) {
            throw new NotFoundError('Billing profile not found for this client');
          }
          await this.clientService.deleteBillingProfile(clientId, profileId, apiRequest.context!);
          return new NextResponse(null, { status: 204 });
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  getBillingProfileContacts() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;
        const clientId = this.pathSegmentAfter(req, 'clients');
        const profileId = this.pathSegmentAfter(req, 'billing-profiles');

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          if (!clientId || !profileId) {
            throw new NotFoundError('Billing profile not found for this client');
          }
          const contacts = await this.clientService.getBillingProfileContacts(
            clientId,
            profileId,
            apiRequest.context!
          );
          return createSuccessResponse(contacts);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  setBillingProfileContacts() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;
        const clientId = this.pathSegmentAfter(req, 'clients');
        const profileId = this.pathSegmentAfter(req, 'billing-profiles');

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          if (!clientId || !profileId) {
            throw new NotFoundError('Billing profile not found for this client');
          }

          const body = await this.parseBody(req, setBillingProfileContactsSchema);
          await this.clientService.setBillingProfileContacts(
            clientId,
            profileId,
            body.contacts,
            apiRequest.context!
          );

          const contacts = await this.clientService.getBillingProfileContacts(
            clientId,
            profileId,
            apiRequest.context!
          );
          return createSuccessResponse(contacts);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  getInvoiceCopyRecipients() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          if (!clientId) {
            throw new NotFoundError('Client not found');
          }
          const list = await this.clientService.getInvoiceCopyRecipients(
            clientId, apiRequest.context!
          );
          return createSuccessResponse(list);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  setInvoiceCopyRecipients() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          if (!clientId) {
            throw new NotFoundError('Client not found');
          }
          const body = await this.parseBody(req, setInvoiceCopyRecipientsSchema);
          const list = await this.clientService.setInvoiceCopyRecipients(
            clientId, body.recipients, apiRequest.context!
          );
          return createSuccessResponse(list);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  getBillingProfileInvoiceCopyRecipients() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.read || 'read');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          const profileId = this.uuidSegmentAfter(req, 'billing-profiles', 'billing profile');
          if (!clientId || !profileId) {
            throw new NotFoundError('Billing profile not found for this client');
          }
          const list = await this.clientService.getBillingProfileInvoiceCopyRecipients(
            clientId, profileId, apiRequest.context!
          );
          return createSuccessResponse(list);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  setBillingProfileInvoiceCopyRecipients() {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;

        return await runWithApiContext(apiRequest.context, async () => {
          await this.checkPermission(apiRequest, this.options.permissions?.update || 'update');
          const clientId = this.uuidSegmentAfter(req, 'clients', 'client');
          const profileId = this.uuidSegmentAfter(req, 'billing-profiles', 'billing profile');
          if (!clientId || !profileId) {
            throw new NotFoundError('Billing profile not found for this client');
          }
          const body = await this.parseBody(req, setBillingProfileInvoiceCopyRecipientsSchema);
          const list = await this.clientService.setBillingProfileInvoiceCopyRecipients(
            clientId, profileId, body, apiRequest.context!
          );
          return createSuccessResponse(list);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }
}
