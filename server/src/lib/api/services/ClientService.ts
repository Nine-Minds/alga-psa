import { authorizeBillingProfileContactWrites } from '@alga-psa/shared/billingClients/billingProfileContactScope';
import { authorizeClientContactLifecycle, authorizeContactReparenting } from '@alga-psa/shared/models/contactMutationCommands';
/**
 * Client Service
 * Business logic for client-related operations
 */

import { randomUUID } from 'node:crypto';
import { canonicalUuid } from '@alga-psa/types';
import { assertRecordCreateAllowed, isRecordCreateDeniedError } from '@alga-psa/authorization/recordCreateAuthorization';
import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import {
  normalizeBillingCurrencyCode,
  syncSystemManagedDefaultContractCurrency,
  SystemManagedDefaultContractCurrencyConflictError,
} from '@alga-psa/shared/billingClients/defaultContract';
import {
  INVOICE_COPY_RECIPIENTS_TABLE,
  InvoiceCopyRecipientError,
  listInvoiceCopyRecipients,
  replaceInvoiceCopyRecipients,
  type InvoiceCopyRecipientInput,
  type InvoiceCopyRecipientRow,
} from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import {
  BILLING_PROFILE_SETTINGS_FIELDS,
  BillingProfileRuleError,
  createBillingProfile,
  deleteBillingProfile,
  updateBillingProfile,
  type BillingProfileRuleCode,
  type ClientBillingProfileSettingsInput,
} from '@alga-psa/shared/billingClients/billingProfileMutations';
import { BillingProfileAssignmentError } from '@alga-psa/shared/billingClients/billingProfileAssignment';
import { assertPaymentTermAssignment, InvalidPaymentTermError } from '@alga-psa/shared/billingClients/paymentTermValidation';
import { assertAssignableInvoiceTemplate } from '@alga-psa/shared/billingClients/invoiceTemplates';
import {
  CLIENT_BILLING_COLUMNS,
  CLIENT_BILLING_PERMISSION,
  CLIENT_BILLING_WRITE_PERMISSION,
  billingColumnsPresent,
  omitClientBillingColumns,
  gateClientBillingOnCreate,
} from '@alga-psa/auth/lib/clientBillingProjection';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { deactivateClientScopedChecklistTemplates } from '@alga-psa/shared/lib/ticketChecklists';
import { deactivateClientScopedTicketTemplates } from '@alga-psa/shared/lib/ticketTemplates';
import { Knex } from 'knex';
import { formatRestLocationAddress, selectLocationAddressParts } from './locationAddress';
import type { LocationAddressParts } from './locationAddress';
import { getContactCountsByLocation } from '@alga-psa/shared/models/contactLocation';
import { BaseService, ServiceContext, ListResult, tenantDb, withTransaction } from '@alga-psa/db';
import { IClient, IClientLocation } from 'server/src/interfaces/client.interfaces';
import { getClientLogoUrl } from '@alga-psa/formatting/avatarUtils';
import { displayTagKey, loadDisplayTagsForEntities } from '@alga-psa/tags/lib/loadDisplayTags';
import { displayAudienceForUser } from '@alga-psa/tags/lib/tagDisplayRules';
import { availableCreditSubquerySql } from '@alga-psa/billing/lib/creditBalance';
import { isEnterprise } from '@alga-psa/core';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { assertClientPatchKeepsSeatArrangement, ClientSeatArrangementError } from '@alga-psa/core/config/deletion';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../api/middleware/apiMiddleware';
import {
  createLocation as createClientLocation,
  deleteLocation as deleteClientLocation,
  updateLocation as updateClientLocation,
} from '@alga-psa/clients/models';
import {
  BILLING_PROFILE_PERMISSIONED_FIELDS,
  type BillingProfileInvoiceCopyRecipientsResponse,
  type ClientBillingProfileResponse,
  type CreateClientBillingProfileData,
  type InvoiceCopyRecipientsResponse,
  type UpdateClientBillingProfileData
} from '../schemas/client';
import { withClientSinceDateString } from '@alga-psa/clients/lib/clientSince';
import {
  CreateClientData,
  UpdateClientData,
  ClientFilterData,
  CreateClientLocationData,
  UpdateClientLocationData
} from '../schemas/client';
import { ListOptions } from '../controllers/types';
import { runWithTenant } from 'server/src/lib/db';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { subjectFromServiceContext } from './serviceContextSubject';
import { analytics } from '../../analytics/posthog';
import { AnalyticsEvents } from '../../analytics/events';
import { publishNonCatalogWorkflowEvent, publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import {
  buildClientArchivedPayload,
  buildClientCreatedPayload,
  buildClientMergedPayload,
  buildClientOwnerAssignedPayload,
  buildClientStatusChangedPayload,
  buildClientUpdatedPayload,
} from '@alga-psa/workflow-streams';
import { buildContactPrimarySetPayload } from '@alga-psa/workflow-streams';
import {
  createClientWithDefaults,
  type CreateClientWithDefaultsData,
} from '@alga-psa/shared/models/clientCreation';
import {
  ClientMergeBlockedError,
  executeClientMerge,
  previewClientMerge,
  type ClientMergePreview,
  type ClientMergeResult,
} from '@alga-psa/clients/lib/clientMergeEngine';
import { findClientDefaultContactGroup, listClientDefaultContactGroupIds } from '@alga-psa/shared/models/clientDefaultContactGroup';
import { mergeClientWebsiteUpdate } from '@alga-psa/clients/lib/clientWebsiteUpdate';

export function normalizeLegacyClientTaxId<T extends { tax_id_number?: string; properties?: any }>(data: T): T {
  const properties = data.properties && typeof data.properties === 'object' ? { ...data.properties } : data.properties;
  // Canonical input wins whenever present; legacy input is accepted only as fallback.
  const legacyTaxId = typeof properties?.tax_id === 'string' ? properties.tax_id.trim() : properties?.tax_id;
  const taxIdNumber = data.tax_id_number ?? legacyTaxId;
  if (properties && typeof properties === 'object') delete properties.tax_id;
  return { ...data, ...(taxIdNumber === undefined ? {} : { tax_id_number: taxIdNumber }), ...(properties === undefined ? {} : { properties }) };
}

export function stripLegacyClientTaxId<T>(client: T): T {
  const record = client as T & { properties?: any };
  if (!record.properties || typeof record.properties !== 'object') return client;
  const properties = { ...record.properties };
  delete properties.tax_id;
  return { ...record, properties };
}

function maybeUserActorFromContext(context: ServiceContext) {
  if (typeof context.userId !== 'string' || !context.userId) return undefined;
  return { actorType: 'USER' as const, actorUserId: context.userId };
}

/** The unique index on (tenant, client_name) surfaces as a 409 with the web's wording. */
function throwClientWriteApiError(error: unknown, clientName?: string | null): never {
  if (error instanceof InvalidPaymentTermError) throw new ValidationError(error.message);
  if (error instanceof Error && error.message === 'TEMPLATE_NOT_FOUND') throw new ValidationError('Invoice template not found');
  const dbError = error as { code?: string; constraint?: string };
  if (dbError?.code === '23505') {
    if (dbError.constraint?.includes('clients_tenant_client_name_unique')) {
      throw new ConflictError(`A client with the name "${clientName || 'this name'}" already exists. Please choose a different name.`);
    }
    throw new ConflictError('A client with these details already exists. Please check the client name.');
  }
  throw error;
}

const BILLING_PROFILE_CONFLICTS: ReadonlySet<BillingProfileRuleCode> = new Set([
  'archivedCannotBeDefault', 'defaultCannotArchive', 'defaultCannotDelete', 'defaultCannotBeUnset',
]);

function throwBillingProfileApiError(error: unknown): never {
  if (error instanceof BillingProfileRuleError) {
    if (error.code === 'notThisClient') throw new NotFoundError('Billing profile not found for this client');
    if (error.code === 'inUse') {
      throw new ConflictError(
        `This billing profile is used by ${error.references.join(', ')} and cannot be deleted. Archive it instead: PATCH the profile with is_active false.`,
        { code: error.code, references: error.references },
      );
    }
    if (BILLING_PROFILE_CONFLICTS.has(error.code)) throw new ConflictError(error.message, { code: error.code });
    throw new ValidationError(error.message, { code: error.code });
  }
  const dbError = error as { code?: string };
  if (dbError?.code === '23503') {
    throw new ConflictError('The billing profile is still referenced and cannot be deleted. Archive it instead: PATCH the profile with is_active false.');
  }
  if (dbError?.code === '23505') throw new ConflictError('This client already has a default billing profile.');
  throw error;
}

/** The billing settings present in a profile body, apart from name, is_default and is_active. */
function billingProfileSettingsFrom(
  data: CreateClientBillingProfileData | UpdateClientBillingProfileData,
): ClientBillingProfileSettingsInput {
  return Object.fromEntries(
    BILLING_PROFILE_SETTINGS_FIELDS
      .filter((field) => data[field] !== undefined)
      .map((field) => [field, data[field]]),
  );
}

function throwClientLocationApiError(error: unknown): never {
  if ((error as { code?: string })?.code === '23505') {
    throw new ConflictError('Another location is already the default for this client');
  }
  if (error instanceof BillingProfileAssignmentError) {
    throw new ValidationError('Validation failed', [
      { path: ['default_billing_profile_id'], message: error.message },
    ]);
  }

  if (error instanceof Error) {
    if (error.message === 'Client not found') {
      throw new NotFoundError('Client not found');
    }
    if (error.message === 'Location not found') {
      throw new NotFoundError('Client location not found');
    }
    if (error.message === 'A default location must be active') {
      throw new ValidationError('Validation failed', [
        { path: ['is_default'], message: error.message },
      ]);
    }
    if (
      error.message === 'Cannot unset default: no other active location available' ||
      error.message.startsWith('Cannot delete location: it has associated ')
    ) {
      throw new ConflictError(error.message);
    }
  }

  throw error;
}

function scopedTable<Row extends object = Record<string, any>>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableExpression: string
): Knex.QueryBuilder<any, any> {
  return tenantDb(conn, tenant).table<Row>(tableExpression) as Knex.QueryBuilder<any, any>;
}

async function getExistingPublicTables(
  trx: Knex.Transaction,
  tenantId: string,
  tableNames: string[]
): Promise<Set<string>> {
  const rows = await tenantDb(trx, tenantId)
    .unscoped('information_schema.tables', 'schema discovery for optional Entra client cleanup tables')
    .select('table_name')
    .where({ table_schema: 'public' })
    .whereIn('table_name', tableNames);

  return new Set((rows as Array<{ table_name: string }>).map((row) => row.table_name));
}

async function cleanupEntraReferencesBeforeClientDelete(
  trx: Knex.Transaction,
  tenantId: string,
  clientId: string
): Promise<void> {
  if (!isEnterprise) {
    return;
  }

  const tableNames = [
    'entra_sync_run_tenants',
    'entra_contact_links',
    'entra_contact_reconciliation_queue',
    'entra_client_tenant_mappings',
  ];
  const existingTables = await getExistingPublicTables(trx, tenantId, tableNames);
  if (existingTables.size === 0) {
    return;
  }

  const now = trx.fn.now();
  const db = tenantDb(trx, tenantId);

  if (existingTables.has('entra_sync_run_tenants')) {
    await db.table('entra_sync_run_tenants')
      .where({ client_id: clientId })
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_contact_links')) {
    await db.table('entra_contact_links')
      .where({ client_id: clientId })
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_contact_reconciliation_queue')) {
    await db.table('entra_contact_reconciliation_queue')
      .where({ client_id: clientId })
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_client_tenant_mappings')) {
    const activeMappings = await db.table('entra_client_tenant_mappings')
      .where({
        client_id: clientId,
        is_active: true,
      })
      .select('managed_tenant_id');

    if (activeMappings.length > 0) {
      await db.table('entra_client_tenant_mappings')
        .where({
          client_id: clientId,
          is_active: true,
        })
        .update({
          is_active: false,
          updated_at: now,
        });

      const unmappedRows = (activeMappings as Array<{ managed_tenant_id: string }>).map((mapping) => ({
        tenant: tenantId,
        managed_tenant_id: mapping.managed_tenant_id,
        client_id: null,
        mapping_state: 'unmapped',
        confidence_score: null,
        is_active: true,
        decided_by: null,
        decided_at: now,
        created_at: now,
        updated_at: now,
      }));

      await db.table('entra_client_tenant_mappings').insert(unmappedRows);
    }

    await db.table('entra_client_tenant_mappings')
      .where({ client_id: clientId })
      .update({ client_id: null, updated_at: now });
  }
}

// A client's phone, email and address are those of its default location (the
// clients table has none of its own); the web actions derive them the same way.
function joinDefaultLocation(db: ReturnType<typeof tenantDb>, query: Knex.QueryBuilder): void {
  db.tenantJoinFirstMatching(query, 'client_locations', 'cl', 'c.client_id', 'client_id', {
    type: 'left',
    rootTenantColumn: 'c.tenant',
    where: (q, alias) => q.where({
      [`${alias}.is_default`]: true,
      [`${alias}.is_active`]: true,
    }),
    orderBy: [
      { column: 'updated_at', order: 'desc' },
      { column: 'created_at', order: 'desc' },
      { column: 'location_id', order: 'desc' },
    ],
  });
}

function defaultLocationContactColumns(trx: Knex): Array<string | Knex.Raw> {
  return ['cl.phone as phone_no', 'cl.email as email', selectLocationAddressParts(trx)];
}

export class ClientService extends BaseService<IClient> {
  constructor() {
    super({
      tableName: 'clients',
      primaryKey: 'client_id',
      tenantColumn: 'tenant',
      searchableFields: ['client_name', 'email', 'phone_no', 'address'],
      defaultSort: 'client_name',
      defaultOrder: 'asc'
    });
  }

  /**
   * The clients the caller may read, as one SQL predicate (the same compiled narrowing the client actions use, with the
   * API key's bundles folded into the subject). Free for a caller nothing narrows.
   */
  private async clientNarrowing(trx: Knex.Transaction, context: ServiceContext, alias: string) {
    return (await createClientScopeContext(trx, context.tenant, subjectFromServiceContext(context))).narrowing('client', alias);
  }

  // LEVERAGE: pattern rest-assert-in-scope — the same "404 unless the one row is in the caller's read scope" guard is in ContactService; a shared service-layer guard over ClientScopeContext.permits would own it.
  /** 404 for a client the caller may not read: an out-of-scope client is indistinguishable from a missing one. */
  private async assertClientInScope(
    trx: Knex.Transaction, clientId: string, context: ServiceContext, requestCache?: AuthorizationRequestCache,
  ): Promise<void> {
    const scope = await createClientScopeContext(trx, context.tenant, subjectFromServiceContext(context), requestCache);
    if (!(await scope.permits('client', clientId))) {
      throw new NotFoundError('Client not found');
    }
  }

  private async authorizeClientWrite(
    trx: Knex.Transaction, clientId: string, context: ServiceContext,
    action: 'update' | 'delete' = 'update', requestCache?: AuthorizationRequestCache,
  ) {
    try {
      return await authorizeRecordMutation(trx, {
        tenant: context.tenant, user: subjectFromServiceContext(context),
        resourceType: 'client', action, recordId: clientId, requestCache,
      });
    } catch (error) {
      if (error instanceof RecordMutationNotFoundError) throw new NotFoundError(error.message);
      throw error;
    }
  }

  /**
   * List clients with enhanced filtering and search
   */
  async list(options: ListOptions, context: ServiceContext): Promise<ListResult<IClient>> {
    const { knex } = await this.getKnex();

    const {
      page = 1,
      limit = 25,
      filters = {} as ClientFilterData,
      sort,
      order
    } = options;

    return withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, context.tenant);

      // One permission answer for the whole request: it gates the filters/sorts before either query
      // runs, and the row projection afterwards. A hidden billing value must not affect membership or
      // the total, so a billing filter or sort is rejected instead of silently dropped.
      const billingVisible = await this.clientBillingVisible(context, trx);
      if (!billingVisible) {
        const billingFilterKeys = ['billing_cycle', 'credit_balance_min', 'credit_balance_max', 'has_credit_limit'] as const;
        const hasBillingFilter = billingFilterKeys.some((key) => {
          const value = (filters as Record<string, unknown>)[key];
          return value !== undefined && value !== null;
        });
        if (hasBillingFilter) {
          throw new ForbiddenError('Permission denied: Cannot filter clients by billing fields without billing:read');
        }
        if (typeof sort === 'string' && (CLIENT_BILLING_COLUMNS as readonly string[]).includes(sort)) {
          throw new ForbiddenError('Permission denied: Cannot sort clients by billing fields without billing:read');
        }
      }

      // Build base query with account manager and location joins
      let dataQuery = db.table('clients as c');
      db.tenantJoin(dataQuery, 'users as u', 'c.account_manager_id', 'u.user_id', { type: 'left' });
      joinDefaultLocation(db, dataQuery);

      let countQuery = db.table('clients as c');
      joinDefaultLocation(db, countQuery);

      // Narrow both queries before filters and pagination: the page and the total cover the readable set.
      const narrowing = await this.clientNarrowing(trx, context, 'c');
      narrowing.apply(dataQuery);
      narrowing.apply(countQuery);

      // Apply filters
      dataQuery = this.applyClientFilters(dataQuery, filters);
      countQuery = this.applyClientFilters(countQuery, filters);

      // Apply sorting
      const sortField = sort || this.defaultSort;
      const sortOrder = order || this.defaultOrder;
      dataQuery = dataQuery.orderBy(`c.${sortField}`, sortOrder);

      // Apply pagination
      const offset = (page - 1) * limit;
      dataQuery = dataQuery.limit(limit).offset(offset);

      // Select fields
      dataQuery = dataQuery.select(
        'c.*',
        ...defaultLocationContactColumns(trx),
        trx.raw(`${availableCreditSubquerySql('c')} as credit_balance`),
        trx.raw(`CASE WHEN u.first_name IS NOT NULL AND u.last_name IS NOT NULL THEN CONCAT(u.first_name, ' ', u.last_name) ELSE NULL END as account_manager_full_name`)
      );

      // Execute queries
      const [clients, [{ count }]] = await Promise.all([
        dataQuery,
        countQuery.count('* as count') as unknown as Promise<Array<{ count: string }>>
      ]);

      // Add logo URLs
      const clientsWithLogos = await Promise.all(
        (clients as Array<IClient & LocationAddressParts>).map(async ({ location_address_parts, ...client }) => {
          const logoUrl = await getClientLogoUrl(client.client_id, context.tenant);
          return withClientSinceDateString(stripLegacyClientTaxId({
            ...client,
            address: formatRestLocationAddress(location_address_parts),
            logoUrl,
          }));
        })
      );

      // Chip tags for picker rows (tag display rules, caller audience): one query for the page.
      const displayTags = await loadDisplayTagsForEntities(trx, context.tenant, displayAudienceForUser(context.user), [
        { taggedType: 'client', ids: clientsWithLogos.map((client) => client.client_id) },
      ]);
      const defaultGroupIds = await listClientDefaultContactGroupIds(
        trx, context.tenant, clientsWithLogos.map((client) => client.client_id),
      );

      return {
        data: clientsWithLogos.map((client) => {
          const row = {
            ...client,
            default_contact_group_id: defaultGroupIds.get(client.client_id) ?? null,
            display_tags: displayTags.get(displayTagKey('client', client.client_id)) ?? [],
          };
          return billingVisible ? row : omitClientBillingColumns(row);
        }),
        total: parseInt(count as string)
      };
    });
  }

  /**
   * Whether the caller sees a client's billing columns (clientBillingProjection). Decided like every other
   * API permission: the effective user and, when acting through a principal, the principal must both hold
   * it; a context with no user sees none.
   */
  private clientBillingVisible(context: ServiceContext, trx: Knex | Knex.Transaction): Promise<boolean> {
    return hasApiContextPermission(context, CLIENT_BILLING_PERMISSION.resource, CLIENT_BILLING_PERMISSION.action, trx);
  }

  /** Whether the caller may write a client's billing columns (`billing:update`), independent of read. */
  private clientBillingWritable(context: ServiceContext, trx: Knex | Knex.Transaction): Promise<boolean> {
    return hasApiContextPermission(context, CLIENT_BILLING_WRITE_PERMISSION.resource, CLIENT_BILLING_WRITE_PERMISSION.action, trx);
  }

  /**
   * Get client by ID with account manager and logo
   */
  async getById(id: string, context: ServiceContext): Promise<IClient | null> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, context.tenant);
      const clientQuery = db.table<IClient & LocationAddressParts>('clients as c');
      db.tenantJoin(clientQuery, 'users as u', 'c.account_manager_id', 'u.user_id', { type: 'left' });
      joinDefaultLocation(db, clientQuery);

      (await this.clientNarrowing(trx, context, 'c')).apply(clientQuery);

      const client = await clientQuery
        .select(
          'c.*',
          ...defaultLocationContactColumns(trx),
          trx.raw(`${availableCreditSubquerySql('c')} as credit_balance`),
          trx.raw(`CASE WHEN u.first_name IS NOT NULL AND u.last_name IS NOT NULL THEN CONCAT(u.first_name, ' ', u.last_name) ELSE NULL END as account_manager_full_name`)
        )
        .where({ 'c.client_id': id })
        .first();

      if (!client) {
        return null;
      }

      const [logoUrl, defaultGroup, displayTags] = await Promise.all([
        getClientLogoUrl(id, context.tenant),
        findClientDefaultContactGroup(trx, context.tenant, id),
        loadDisplayTagsForEntities(trx, context.tenant, displayAudienceForUser(context.user), [
          { taggedType: 'client', ids: [id] },
        ]),
      ]);

      const { location_address_parts, ...clientFields } = client;
      const row = withClientSinceDateString({
        ...stripLegacyClientTaxId(clientFields),
        address: formatRestLocationAddress(location_address_parts),
        logoUrl,
        default_contact_group_id: defaultGroup?.group_id ?? null,
        // Chip tags (tag display rules for the caller's audience), as the web pickers and ticket header show them.
        display_tags: displayTags.get(displayTagKey('client', id)) ?? [],
      }) as unknown as IClient;
      return (await this.clientBillingVisible(context, trx)) ? row : omitClientBillingColumns(row);
    });
  }

  /**
   * Create new client with default settings. Billing values need billing:update; without it the
   * client gets the default billing settings and `warnings` names what was not saved.
   */
  async create(data: Partial<IClient>, context: ServiceContext): Promise<IClient & { warnings?: string[] }> {
    const normalized = normalizeLegacyClientTaxId(data as any);
    const taxIdNumber = normalized.tax_id_number;
    const properties = normalized.properties;
    const { knex } = await this.getKnex();
    const { client, refused } = await withTransaction(knex, async (trx) => {
      const clientId = randomUUID();
      try {
        await assertRecordCreateAllowed(trx, {
          tenant: context.tenant, user: subjectFromServiceContext(context),
          resourceType: 'client', record: { id: clientId, clientId },
        });
      } catch (error) {
        if (isRecordCreateDeniedError(error)) throw new ForbiddenError(error.message);
        throw error;
      }
      // Prepare client data
      const clientData = {
        client_id: clientId,
        client_name: data.client_name,
        url: data.url || '',
        client_type: data.client_type,
        tax_id_number: taxIdNumber,
        notes: data.notes,
        properties,
        payment_terms: data.payment_terms,
        billing_cycle: data.billing_cycle,
        credit_limit: data.credit_limit,
        default_currency_code: data.default_currency_code,
        preferred_payment_method: data.preferred_payment_method,
        auto_invoice: data.auto_invoice || false,
        invoice_delivery_method: data.invoice_delivery_method,
        region_code: data.region_code,
        is_tax_exempt: data.is_tax_exempt || false,
        tax_exemption_certificate: data.tax_exemption_certificate,
        timezone: data.timezone,
        invoice_template_id: data.invoice_template_id,
        billing_contact_id: data.billing_contact_id,
        billing_email: data.billing_email,
        account_manager_id: data.account_manager_id,
        is_inactive: data.is_inactive || false,
        lifecycle_status: (data as any).lifecycle_status ?? 'active',
        client_since: data.client_since ?? null,
        tenant: context.tenant
      };

      // The shared creation seam owns the insert plus every default a client
      // needs (tenant currency, default billing profile, default contract,
      // default tax settings) in this transaction. Its failures are mapped to
      // the same API errors direct inserts used to raise.
      const gated = await gateClientBillingOnCreate(clientData, () => this.clientBillingWritable(context, trx));
      const client = await createClientWithDefaults(
        trx,
        context.tenant,
        gated.data as unknown as CreateClientWithDefaultsData
      ).catch((error: unknown) => throwClientWriteApiError(error, data.client_name));

      // Tags are written in the client's transaction, so a tag failure fails the create. It cannot be caught and
      // skipped here: after a failed statement PostgreSQL aborts the transaction and the commit becomes a rollback,
      // so the caller would get a 201 for a client that was never saved.
      if ((data as any).tags && (data as any).tags.length > 0) {
        await this.handleTags(client.client_id, (data as any).tags, context, trx);
      }

      return { client, refused: gated.refused };
    });

    const createdAt = (client as any).created_at ?? new Date().toISOString();
    const status =
      (client as any)?.properties?.status ??
      ((client as any)?.is_inactive ? 'inactive' : 'active');
    await publishWorkflowEvent({
      eventType: 'CLIENT_CREATED',
      payload: buildClientCreatedPayload({
        clientId: client.client_id,
        clientName: client.client_name,
        createdByUserId: typeof context.userId === 'string' ? context.userId : undefined,
        createdAt,
        status,
      }),
      ctx: {
        tenantId: context.tenant,
        occurredAt: createdAt,
        actor: maybeUserActorFromContext(context),
      },
      idempotencyKey: `client_created:${client.client_id}`,
    });

    const responseRow = withClientSinceDateString(stripLegacyClientTaxId(client) as Record<string, any>) as IClient;
    const billingVisible = await this.clientBillingVisible(context, knex);
    const response = billingVisible ? responseRow : omitClientBillingColumns(responseRow);
    if (refused.length === 0) return response;
    return {
      ...response,
      warnings: [
        `The client was created with default billing settings. You do not have permission to set: ${refused.join(', ')}.`,
      ],
    };
  }

  async delete(id: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();

    const removeClient = async (trx: Knex.Transaction, tenantId: string) => {
      await this.cleanupClientDeleteArtifacts(trx, tenantId, id);
      await this.cleanupClientNotesDocument(trx, tenantId, id);
      await cleanupEntraReferencesBeforeClientDelete(trx, tenantId, id);

      const deleted = await scopedTable(trx, tenantId, 'clients')
        .where({ client_id: id })
        .delete();
      if (!deleted) {
        throw new NotFoundError('Client not found');
      }
    };
    const result = await withTransaction(knex, async (trx) => {
      // Deletion locks the client row. Billing writers lock billing before they
      // reference the client, so take the locks in that order too.
      await lockTenantBilling(trx, context.tenant);
      await this.authorizeClientWrite(trx, id, context, 'delete');
      const isDefaultClient = await scopedTable(trx, context.tenant, 'tenant_companies')
        .where({ client_id: id, is_default: true })
        .first();
      if (isDefaultClient) {
        throw new ValidationError(
          'Cannot delete the default client. Please set another client as default in General settings first.'
        );
      }
      return deleteEntityWithValidation('client', id, trx, context.tenant, removeClient, { reuseTransaction: true });
    });

    if (!result.deleted) {
      throw new ValidationError(result.message ?? 'Unable to delete client.');
    }

    const occurredAt = new Date().toISOString();
    await publishNonCatalogWorkflowEvent({
      eventType: 'CLIENT_DELETED',
      payload: {
        clientId: id,
        deletedByUserId: typeof context.userId === 'string' ? context.userId : undefined,
        deletedAt: occurredAt,
      },
      ctx: {
        tenantId: context.tenant,
        occurredAt,
        actor: maybeUserActorFromContext(context),
      },
      idempotencyKey: `client_deleted:${id}:${occurredAt}`,
    });
  }

  private async cleanupClientDeleteArtifacts(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string
  ): Promise<void> {
    await this.cleanupDefaultContractsForDeletedClient(trx, tenant, clientId);
    await deactivateClientScopedChecklistTemplates(trx, tenant, clientId);
    await deactivateClientScopedTicketTemplates(trx, tenant, clientId);
    await this.deleteFromTenantTableIfExists(trx, tenant, 'client_billing_settings', { client_id: clientId });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'client_billing_cycles', { client_id: clientId });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'client_tax_settings', { client_id: clientId });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'client_tax_rates', { client_id: clientId });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'client_locations', { client_id: clientId });
    await this.deleteFromTenantTableIfExists(trx, tenant, INVOICE_COPY_RECIPIENTS_TABLE, { client_id: clientId });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'client_billing_profiles', { client_id: clientId });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'client_payment_customers', { client_id: clientId });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'tag_mappings', {
      tagged_type: 'client',
      tagged_id: clientId,
    });
  }

  private async cleanupClientNotesDocument(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string
  ): Promise<void> {
    const clientRecord = await scopedTable<{ notes_document_id: string | null }>(trx, tenant, 'clients')
      .where({ client_id: clientId })
      .select('notes_document_id')
      .first();

    if (!clientRecord?.notes_document_id) {
      return;
    }

    await this.deleteFromTenantTableIfExists(trx, tenant, 'document_block_content', {
      document_id: clientRecord.notes_document_id,
    });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'document_associations', {
      document_id: clientRecord.notes_document_id,
    });
    await this.deleteFromTenantTableIfExists(trx, tenant, 'documents', {
      document_id: clientRecord.notes_document_id,
    });
  }

  private async cleanupDefaultContractsForDeletedClient(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string
  ): Promise<void> {
    const db = tenantDb(trx, tenant);
    const defaultContracts = await db.table('contracts')
      .where({
        owner_client_id: clientId,
        is_system_managed_default: true,
      })
      .select('contract_id');

    const assignmentsForClient = await db.table('client_contracts')
      .where({ client_id: clientId })
      .select('client_contract_id', 'contract_id');

    const assignmentsById = new Map<string, string>();
    for (const assignment of assignmentsForClient) {
      assignmentsById.set(assignment.client_contract_id, assignment.contract_id);
    }

    const invoicedDefaultContractIds = new Set<string>();
    if (assignmentsById.size > 0) {
      const invoiceRows = await db.table('invoice_charges')
        .whereIn('client_contract_id', [...assignmentsById.keys()])
        .distinct('client_contract_id');
      for (const row of invoiceRows) {
        const contractId = assignmentsById.get(row.client_contract_id);
        if (contractId) {
          invoicedDefaultContractIds.add(contractId);
        }
      }
    }

    await db.table('client_contracts')
      .where({ client_id: clientId })
      .delete();

    for (const contract of defaultContracts) {
      const countRow = await db.table('client_contracts')
        .where({ contract_id: contract.contract_id })
        .count<{ count?: string }>('client_contract_id as count')
        .first();
      const assignmentCount = Number(countRow?.count ?? 0);
      if (assignmentCount > 0) {
        continue;
      }

      if (invoicedDefaultContractIds.has(contract.contract_id)) {
        await db.table('contracts')
          .where({ contract_id: contract.contract_id })
          .update({
            status: 'archived',
            is_active: false,
            updated_at: trx.fn.now(),
          });
      } else {
        // ticket_materials FK to contracts is NO ACTION on Citus / PG < 15: detach first.
        // LEVERAGE: pattern contract-unlink — same explicit detach as Contract.delete
        await db.table('ticket_materials')
          .where({ contract_id: contract.contract_id })
          .update({ contract_id: null });
        await db.table('contracts')
          .where({ contract_id: contract.contract_id })
          .delete();
      }
    }
  }

  private async deleteFromTenantTableIfExists(
    trx: Knex.Transaction,
    tenant: string,
    tableName: string,
    where: Record<string, unknown>
  ): Promise<void> {
    if (!await trx.schema.hasTable(tableName)) {
      return;
    }
    await scopedTable(trx, tenant, tableName).where(where).delete();
  }

  /**
   * Create client with typed data
   */
  async createClient(data: CreateClientData, context: ServiceContext): Promise<IClient> {
    return this.create(data as Partial<IClient>, context);
  }

  /**
   * Update client   */
  async update(id: string, data: UpdateClientData, context: ServiceContext): Promise<IClient> {
    const { knex } = await this.getKnex();
    const result = await withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, context.tenant);
      const { client: before, setContactsInactive } = await authorizeClientContactLifecycle(trx, {
        tenant: context.tenant, user: subjectFromServiceContext(context), clientId: id,
      });

      // Prepare update data
      const normalized = normalizeLegacyClientTaxId(data as any);
      // Keep SQL writes constrained to persisted clients columns; tags are stored separately.
      // This list must stay aligned with clientBodySchema and the clients migrations.
      const clientColumns = [
        'client_name', 'url', 'client_type', 'tax_id_number', 'notes', 'properties',
        'payment_terms', 'billing_cycle', 'credit_limit', 'default_currency_code',
        'preferred_payment_method', 'auto_invoice', 'invoice_delivery_method', 'region_code',
        'is_tax_exempt', 'tax_exemption_certificate', 'timezone', 'invoice_template_id', 'client_since',
        'billing_contact_id', 'billing_email', 'account_manager_id', 'is_inactive', 'lifecycle_status',
      ] as const;

      // Presence, not diff: resubmitting the stored value is still a billing write. Only columns the
      // update allowlist can persist count, so derived `credit_balance` and non-persisted columns do not.
      const writableBillingColumns = billingColumnsPresent(normalized as Record<string, unknown>)
        .filter((column) => (clientColumns as readonly string[]).includes(column));
      if (writableBillingColumns.length > 0 && !(await this.clientBillingWritable(context, trx))) {
        throw new ForbiddenError('Permission denied: Cannot update client billing fields without billing:update');
      }

      const updateData: Record<string, unknown> = { updated_at: knex.raw('now()') };
      for (const column of clientColumns) {
        const value = (normalized as Record<string, unknown>)[column];
        if (value !== undefined) updateData[column] = value;
      }
      if (Object.prototype.hasOwnProperty.call(updateData, 'default_currency_code')) {
        const rawCurrency = updateData.default_currency_code;
        if (typeof rawCurrency === 'string' && rawCurrency.trim().length > 0) {
          updateData.default_currency_code = normalizeBillingCurrencyCode(rawCurrency);
        } else {
          delete updateData.default_currency_code;
        }
      }
      if (normalized.properties !== undefined && normalized.properties !== null) {
        updateData.properties = { ...(before.properties ?? {}), ...normalized.properties };
      }

      // API PATCH-style updates must preserve omitted properties and synchronize
      // website copies only when url or properties.website was explicitly sent.
      const websiteUpdate = mergeClientWebsiteUpdate(before.url, before.properties, normalized);
      for (const column of clientColumns) {
        const value = (websiteUpdate as Record<string, unknown>)[column];
        if (value !== undefined) updateData[column] = value;
      }
      // A null properties value means "no property update" here.
      if (normalized.properties === null) {
        delete updateData.properties;
      }
      await assertPaymentTermAssignment(trx, context.tenant, updateData.payment_terms, before.payment_terms)
        .catch((error: unknown) => throwClientWriteApiError(error));
      // An unchanged stored value still saves; client scope is asserted above.
      if (typeof updateData.invoice_template_id === 'string' && updateData.invoice_template_id !== before.invoice_template_id) {
        await assertAssignableInvoiceTemplate(trx, context.tenant, updateData.invoice_template_id)
          .catch((error: unknown) => throwClientWriteApiError(error));
      }
      const updatedFieldKeys = Object.keys(updateData);

      // LEVERAGE: pattern client-inactive-write — every clients.is_inactive write asks the seat arrangement guard in its transaction
      await assertClientPatchKeepsSeatArrangement(trx, context.tenant, id, updateData).catch((error: unknown) => {
        throw error instanceof ClientSeatArrangementError ? new ConflictError(error.message) : error;
      });

      const previousCurrencyCode = normalizeBillingCurrencyCode(before.default_currency_code);
      const nextCurrencyCode = typeof updateData.default_currency_code === 'string'
        ? updateData.default_currency_code
        : previousCurrencyCode;
      if (nextCurrencyCode !== previousCurrencyCode) {
        await syncSystemManagedDefaultContractCurrency(trx, {
          tenant: context.tenant,
          clientId: id,
          targetCurrencyCode: nextCurrencyCode,
          onBlocked: 'throw',
        }).catch((error: unknown) => {
          throw error instanceof SystemManagedDefaultContractCurrencyConflictError
            ? new ConflictError(error.message)
            : error;
        });
      }

      // Update client
      const [client] = await db.table('clients')
        .where('client_id', id)
        .update(updateData)
        .returning('*')
        .catch((error: unknown) => throwClientWriteApiError(error, data.client_name));

      if (!client) {
        throw new NotFoundError('Client not found');
      }

      // Deactivating a client also deactivates its contacts and their portal users
      // unless the caller chose "client only" — the same choice the web dialog offers.
      if (data.is_inactive === true && data.deactivate_contacts !== false) {
        if (!(await hasApiContextPermission(context, 'contact', 'update', trx))) {
          throw new ForbiddenError('Permission denied: Cannot update contacts');
        }
        await setContactsInactive({
          inactive: true, includeAlreadyInactive: true,
          archiveEventAt: new Date(client.updated_at ?? Date.now()).toISOString(),
        });
      }

      // In the update's transaction, so a tag failure fails the update (see create: it cannot be skipped).
      if (data.tags !== undefined) {
        await this.handleTags(id, data.tags, context, trx);
      }

      return { before, after: client, updatedFieldKeys };
    }).catch((error: unknown) => {
      if (error instanceof RecordMutationNotFoundError) throw new NotFoundError('Client not found');
      throw error;
    });

    const occurredAt = (result.after as any).updated_at ?? new Date().toISOString();
    const actor = maybeUserActorFromContext(context);

    const previousLifecycleStatus = (result.before as any)?.properties?.status;
    const newLifecycleStatus = (result.after as any)?.properties?.status;
    if (
      typeof previousLifecycleStatus === 'string' &&
      typeof newLifecycleStatus === 'string' &&
      previousLifecycleStatus &&
      newLifecycleStatus &&
      previousLifecycleStatus !== newLifecycleStatus
    ) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_STATUS_CHANGED',
        payload: buildClientStatusChangedPayload({
          clientId: id,
          previousStatus: previousLifecycleStatus,
          newStatus: newLifecycleStatus,
          changedAt: occurredAt,
        }),
        ctx: { tenantId: context.tenant, occurredAt, actor },
        idempotencyKey: `client_status_changed:${id}:${occurredAt}`,
      });
    }

    // Lifecycle column transitions (prospect → active → former) emit the same event
    // the web action publishes, under its own key so both can change in one request.
    const previousClientLifecycleStatus = (result.before as any)?.lifecycle_status;
    const newClientLifecycleStatus = (result.after as any)?.lifecycle_status;
    if (
      typeof previousClientLifecycleStatus === 'string' &&
      typeof newClientLifecycleStatus === 'string' &&
      previousClientLifecycleStatus !== newClientLifecycleStatus
    ) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_STATUS_CHANGED',
        payload: buildClientStatusChangedPayload({
          clientId: id,
          previousStatus: previousClientLifecycleStatus,
          newStatus: newClientLifecycleStatus,
          changedAt: occurredAt,
        }),
        ctx: { tenantId: context.tenant, occurredAt, actor },
        idempotencyKey: `client_lifecycle_status_changed:${id}:${occurredAt}`,
      });
    }

    const previousOwnerUserId = (result.before as any)?.account_manager_id;
    const newOwnerUserId = (result.after as any)?.account_manager_id;
    if (previousOwnerUserId !== newOwnerUserId && typeof newOwnerUserId === 'string' && newOwnerUserId) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_OWNER_ASSIGNED',
        payload: buildClientOwnerAssignedPayload({
          clientId: id,
          previousOwnerUserId: typeof previousOwnerUserId === 'string' ? previousOwnerUserId : undefined,
          newOwnerUserId,
          assignedByUserId: typeof context.userId === 'string' ? context.userId : undefined,
          assignedAt: occurredAt,
        }),
        ctx: { tenantId: context.tenant, occurredAt, actor },
        idempotencyKey: `client_owner_assigned:${id}:${occurredAt}`,
      });
    }

    const wasInactive = Boolean((result.before as any)?.is_inactive);
    const isInactive = Boolean((result.after as any)?.is_inactive);
    if (!wasInactive && isInactive) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_ARCHIVED',
        payload: buildClientArchivedPayload({
          clientId: id,
          archivedByUserId: typeof context.userId === 'string' ? context.userId : undefined,
          archivedAt: occurredAt,
        }),
        ctx: { tenantId: context.tenant, occurredAt, actor },
        idempotencyKey: `client_archived:${id}:${occurredAt}`,
      });
    }

    // Contacts the cascade flipped to inactive are real contact.deactivated transitions.


    const updatedPayload = buildClientUpdatedPayload({
      clientId: id,
      before: result.before as any,
      after: result.after as any,
      updatedFieldKeys: result.updatedFieldKeys ?? [],
      updatedAt: occurredAt,
    });

    const updatedFields = (updatedPayload as any).updatedFields;
    const changes = (updatedPayload as any).changes;
    if ((Array.isArray(updatedFields) && updatedFields.length) || (changes && Object.keys(changes).length)) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_UPDATED',
        payload: updatedPayload,
        ctx: { tenantId: context.tenant, occurredAt, actor },
        idempotencyKey: `client_updated:${id}:${occurredAt}`,
      });
    }

    const previousBillingContactId = (result.before as any)?.billing_contact_id;
    const newBillingContactId = (result.after as any)?.billing_contact_id;
    if (
      previousBillingContactId !== newBillingContactId &&
      typeof newBillingContactId === 'string' &&
      newBillingContactId
    ) {
      await publishWorkflowEvent({
        eventType: 'CONTACT_PRIMARY_SET',
        payload: buildContactPrimarySetPayload({
          clientId: id,
          contactId: newBillingContactId,
          previousPrimaryContactId:
            typeof previousBillingContactId === 'string' && previousBillingContactId ? previousBillingContactId : undefined,
          setByUserId: typeof context.userId === 'string' ? context.userId : undefined,
          setAt: occurredAt,
        }),
        ctx: { tenantId: context.tenant, occurredAt, actor },
        idempotencyKey: `contact_primary_set:${id}:${newBillingContactId}:${occurredAt}`,
      });
    }

    const responseRow = withClientSinceDateString(stripLegacyClientTaxId(result.after as IClient) as Record<string, any>) as IClient;
    const billingVisible = await this.clientBillingVisible(context, knex);
    return billingVisible ? responseRow : omitClientBillingColumns(responseRow);
  }

  /**
   * Get client locations
   */
  async getClientLocations(clientId: string, context: ServiceContext): Promise<IClientLocation[]> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.assertClientInScope(trx, clientId, context);
      const locations = await scopedTable<IClientLocation>(trx, context.tenant, 'client_locations')
        .where({
          client_id: clientId
        })
        .orderBy('is_default', 'desc')
        .orderBy('location_name', 'asc');

      // contact_count tells an API caller (and the MCP agent) how many people work at each site,
      // and therefore why a delete would be refused. One batched read for the whole list.
      const counts = await getContactCountsByLocation(
        trx,
        context.tenant,
        locations.map((location) => location.location_id),
      );

      return locations.map((location) => ({
        ...location,
        contact_count: counts.get(location.location_id) ?? 0,
      }));
    });
  }

  /**
   * Create client location   */
  async createLocation(
    clientId: string,
    data: CreateClientLocationData,
    context: ServiceContext
  ): Promise<IClientLocation> {
    const { knex } = await this.getKnex();
    try {
      return await withTransaction(knex, async (trx) => {
        // Verify client exists (and is in the caller's scope) before entering the shared mutation layer.
        await this.authorizeClientWrite(trx, clientId, context);
        const client = await scopedTable(trx, context.tenant, 'clients')
          .where({ client_id: clientId })
          .first();

        if (!client) {
          throw new NotFoundError('Client not found');
        }

        return createClientLocation(trx, context.tenant, clientId, data, { actorUserId: context.userId });
      });
    } catch (error) {
      throwClientLocationApiError(error);
    }
  }

  /**
   * Update client location   */
  async updateLocation(
    clientId: string,
    locationId: string,
    data: UpdateClientLocationData,
    context: ServiceContext
  ): Promise<IClientLocation> {
    const { knex } = await this.getKnex();
    try {
      return await withTransaction(knex, async (trx) => {
        await this.authorizeClientWrite(trx, clientId, context);
        return updateClientLocation(trx, context.tenant, clientId, locationId, data, { actorUserId: context.userId });
      });
    } catch (error) {
      throwClientLocationApiError(error);
    }
  }

  /**
   * Delete client location   */
  async deleteLocation(
    clientId: string,
    locationId: string,
    context: ServiceContext
  ): Promise<void> {
    const { knex } = await this.getKnex();
    try {
      await withTransaction(knex, async (trx) => {
        await this.authorizeClientWrite(trx, clientId, context);
        await deleteClientLocation(trx, context.tenant, clientId, locationId, { actorUserId: context.userId });
      });
    } catch (error) {
      throwClientLocationApiError(error);
    }
  }

  /**
   * Get client statistics
   */
  async getClientStats(context: ServiceContext): Promise<any> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      // Resolve visibility before issuing any query: when unauthorized the billing aggregates are
      // neither computed nor returned, so a zero cannot imply "no billing data".
      const billingVisible = await this.clientBillingVisible(context, trx);
      const clientsTable = scopedTable(trx, context.tenant, 'clients');
      // Statistics are computed over the clients the caller may read.
      (await this.clientNarrowing(trx, context, 'clients')).apply(clientsTable);

      const [totalStats, clientTypeStats] = await Promise.all([
        // Total and active/inactive counts
        clientsTable.clone()
          .select(
            trx.raw('COUNT(*) as total_clients'),
            trx.raw('COUNT(CASE WHEN is_inactive = false THEN 1 END) as active_clients'),
            trx.raw('COUNT(CASE WHEN is_inactive = true THEN 1 END) as inactive_clients')
          )
          .first(),

        // Clients by client type
        clientsTable.clone()
          .whereNotNull('client_type')
          .groupBy('client_type')
          .select('client_type', trx.raw('COUNT(*) as count')),
      ]);

      const stats: Record<string, unknown> = {
        total_clients: parseInt(totalStats.total_clients),
        active_clients: parseInt(totalStats.active_clients),
        inactive_clients: parseInt(totalStats.inactive_clients),
        clients_by_client_type: clientTypeStats.reduce((acc: any, row: any) => {
          acc[row.client_type] = parseInt(row.count);
          return acc;
        }, {}),
      };

      if (!billingVisible) return stats;

      const [billingCycleStats, creditStats] = await Promise.all([
        // Clients by billing cycle
        clientsTable.clone()
          .groupBy('billing_cycle')
          .select('billing_cycle', trx.raw('COUNT(*) as count')),

        // Credit balance statistics (derived from credit_tracking)
        clientsTable.clone()
          .select(
            trx.raw(`SUM(${availableCreditSubquerySql('clients')}) as total_credit_balance`),
            trx.raw(`AVG(${availableCreditSubquerySql('clients')}) as average_credit_balance`)
          )
          .first(),
      ]);

      stats.clients_by_billing_cycle = billingCycleStats.reduce((acc: any, row: any) => {
        acc[row.billing_cycle] = parseInt(row.count);
        return acc;
      }, {});
      stats.total_credit_balance = parseFloat(creditStats.total_credit_balance || '0');
      stats.average_credit_balance = parseFloat(creditStats.average_credit_balance || '0');

      return stats;
    });
  }

  /**
   * Apply client-specific filters
   */
  private applyClientFilters(query: Knex.QueryBuilder, filters: ClientFilterData): Knex.QueryBuilder {
    Object.entries(filters).forEach(([key, value]) => {
      if (value === undefined || value === null) return;

      switch (key) {
        case 'client_name':
          query.whereILike('c.client_name', `%${value}%`);
          break;
        case 'email':
          query.whereILike('cl.email', `%${value}%`);
          break;
        case 'client_type':
          query.where('c.client_type', value);
          break;
        case 'billing_cycle':
          query.where('c.billing_cycle', value);
          break;
        case 'is_inactive':
          query.where('c.is_inactive', value);
          break;
        case 'is_tax_exempt':
          query.where('c.is_tax_exempt', value);
          break;
        case 'account_manager_id':
          query.where('c.account_manager_id', value);
          break;
        case 'region_code':
          query.where('c.region_code', value);
          break;
        case 'credit_balance_min':
          query.whereRaw(`${availableCreditSubquerySql('c')} >= ?`, [value]);
          break;
        case 'credit_balance_max':
          query.whereRaw(`${availableCreditSubquerySql('c')} <= ?`, [value]);
          break;
        case 'has_credit_limit':
          if (value) {
            query.whereNotNull('c.credit_limit');
          } else {
            query.whereNull('c.credit_limit');
          }
          break;
        case 'industry':
          query.whereRaw("c.properties->>'industry' = ?", [value]);
          break;
        case 'company_size':
          query.whereRaw("c.properties->>'company_size' = ?", [value]);
          break;
        case 'search':
          if (this.searchableFields.length > 0) {
            query.where(subQuery => {
              this.searchableFields.forEach((field, index) => {
                if (field === 'email') {
                  if (index === 0) {
                    subQuery.whereILike('cl.email', `%${value}%`);
                  } else {
                    subQuery.orWhereILike('cl.email', `%${value}%`);
                  }
                } else if (field === 'phone_no') {
                  if (index === 0) {
                    subQuery.whereILike('cl.phone', `%${value}%`);
                  } else {
                    subQuery.orWhereILike('cl.phone', `%${value}%`);
                  }
                } else if (field === 'address') {
                  if (index === 0) {
                    subQuery.where(addressSubQuery => {
                      addressSubQuery.whereILike('cl.address_line1', `%${value}%`)
                        .orWhereILike('cl.address_line2', `%${value}%`)
                        .orWhereILike('cl.city', `%${value}%`)
                        .orWhereILike('cl.state_province', `%${value}%`)
                        .orWhereILike('cl.postal_code', `%${value}%`);
                    });
                  } else {
                    subQuery.orWhere(addressSubQuery => {
                      addressSubQuery.whereILike('cl.address_line1', `%${value}%`)
                        .orWhereILike('cl.address_line2', `%${value}%`)
                        .orWhereILike('cl.city', `%${value}%`)
                        .orWhereILike('cl.state_province', `%${value}%`)
                        .orWhereILike('cl.postal_code', `%${value}%`);
                    });
                  }
                } else {
                  if (index === 0) {
                    subQuery.whereILike(`c.${field}`, `%${value}%`);
                  } else {
                    subQuery.orWhereILike(`c.${field}`, `%${value}%`);
                  }
                }
              });
            });
          }
          break;
        case 'created_from':
          query.where('c.created_at', '>=', value);
          break;
        case 'created_to':
          query.where('c.created_at', '<=', value);
          break;
        case 'updated_from':
          query.where('c.updated_at', '>=', value);
          break;
        case 'updated_to':
          query.where('c.updated_at', '<=', value);
          break;
      }
    });

    return query;
  }

  /**
   * Dry run of absorbing `sourceClientId` into `clientId` as a billing profile.
   *
   * Writes nothing. Everything the caller needs to make the per-row decisions
   * the merge asks for — profiles, contacts, contracts, counts, blockers — comes
   * back here, so an API client can present the same choices the wizard does
   * instead of guessing and discovering the answer afterwards.
   */
  async previewMerge(
    clientId: string,
    sourceClientId: string,
    context: ServiceContext
  ): Promise<ClientMergePreview> {
    const { knex } = await this.getKnex();
    return withTransaction(knex, async (trx) => {
      await this.assertClientInScope(trx, canonicalUuid(sourceClientId), context);
      await this.assertClientInScope(trx, canonicalUuid(clientId), context);
      return previewClientMerge(trx, context.tenant, {
        sourceClientId,
        targetClientId: clientId,
      });
    });
  }

  async mergeClient(
    clientId: string,
    input: {
      sourceClientId: string;
      contactAssignments?: Array<{
        contactNameId: string;
        billingProfileId: string;
        isManager?: boolean;
        canViewProfileTickets?: boolean;
      }>;
      contractDecisions?: Array<{
        clientContractId: string;
        choice: 'original' | 'cutover';
        cutoverDate?: string | null;
      }>;
      pinPortalGrants?: boolean;
      externalRemapChoices?: Array<{ mappingId: string; apply: boolean }>;
      /** FR-G2: source_profile (default) | target_default. */
      billingStrategy?: 'source_profile' | 'target_default';
    },
    context: ServiceContext
  ): Promise<ClientMergeResult> {
    const { knex } = await this.getKnex();
    const targetClientId = canonicalUuid(clientId);
    const sourceClientId = canonicalUuid(input.sourceClientId);
    let result: ClientMergeResult;
    try {
      result = await withTransaction(knex, async (trx) => {
        await lockTenantBilling(trx, context.tenant);
        const requestCache = new RequestLocalAuthorizationCache();
        await this.authorizeClientWrite(trx, sourceClientId, context, 'delete', requestCache);
        await this.authorizeClientWrite(trx, targetClientId, context, 'update', requestCache);
        await authorizeContactReparenting(trx, {
          tenant: context.tenant, user: subjectFromServiceContext(context),
          sourceClientId, targetClientId, requestCache,
        });
        return executeClientMerge(trx, context.tenant, context.userId ?? null, {
          sourceClientId,
          targetClientId,
          contactAssignments: input.contactAssignments,
          contractDecisions: input.contractDecisions,
          pinPortalGrants: input.pinPortalGrants,
          externalRemapChoices: input.externalRemapChoices,
          billingStrategy: input.billingStrategy,
        });
      });
    } catch (error) {
      if (error instanceof RecordMutationNotFoundError) throw new NotFoundError('Client not found');
      // A refused merge is the caller asking for something impossible, not a
      // server fault; the blockers carry the reason.
      if (error instanceof ClientMergeBlockedError) {
        throw new ValidationError(error.message, error.blockers);
      }
      throw error;
    }

    const mergedAt = new Date().toISOString();
    await runWithTenant(context.tenant, async () => {
      await publishWorkflowEvent({
        eventType: 'CLIENT_MERGED',
        payload: buildClientMergedPayload({
          sourceClientId: result.sourceClientId,
          targetClientId: result.targetClientId,
          mergedByUserId: typeof context.userId === 'string' ? context.userId : undefined,
          mergedAt,
          strategy: 'merge_into_billing_profile',
        }),
        ctx: {
          tenantId: context.tenant,
          occurredAt: mergedAt,
          actor: maybeUserActorFromContext(context),
        },
        idempotencyKey: `client_merged:${result.mergeId}`,
      });
    });

    // Same telemetry the server action sends, so a merge driven through the API
    // or the MCP is not invisible next to one driven from the UI.
    analytics.capture(AnalyticsEvents.CLIENT_MERGED, {
      merge_id: result.mergeId,
      source_client_id: result.sourceClientId,
      target_client_id: result.targetClientId,
      moved_profile_count: result.movedProfileIds.length,
      moved_counts: result.counts,
      pinned_portal_grants: input.pinPortalGrants !== false,
      contract_decision_count: input.contractDecisions?.length ?? 0,
      via: 'api',
    }, typeof context.userId === 'string' ? context.userId : undefined);

    return result;
  }

  /**
   * The contacts attached to a billing profile, with the manager label and the
   * ticket-visibility grant.
   */
  async getBillingProfileContacts(
    clientId: string,
    billingProfileId: string,
    context: ServiceContext
  ): Promise<Array<{
    contact_name_id: string;
    full_name: string;
    email: string | null;
    is_manager: boolean;
    can_view_profile_tickets: boolean;
  }>> {
    const { knex } = await this.getKnex();
    return withTransaction(knex, async (trx) => {
      await this.assertProfileBelongsToClient(trx, clientId, billingProfileId, context);

      const db = tenantDb(trx, context.tenant);
      const query = db.table('billing_profile_contacts as bpc');
      db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'bpc.contact_name_id');
      const rows = await query
        .where({ 'bpc.billing_profile_id': billingProfileId })
        .orderBy('c.full_name', 'asc')
        .select(
          'bpc.contact_name_id',
          'bpc.is_manager',
          'bpc.can_view_profile_tickets',
          'c.full_name',
          'c.email'
        );

      return rows.map((row: any) => ({
        contact_name_id: row.contact_name_id,
        full_name: row.full_name ?? '',
        email: row.email ?? null,
        is_manager: Boolean(row.is_manager),
        can_view_profile_tickets: Boolean(row.can_view_profile_tickets),
      }));
    });
  }

  /**
   * Billing profiles of a client, default first, then by name. Inactive profiles are included.
   * 404 for a missing or out-of-scope client.
   */
  async listBillingProfiles(clientId: string, context: ServiceContext): Promise<ClientBillingProfileResponse[]> {
    const { knex } = await this.getKnex();
    return withTransaction(knex, async (trx) => {
      await this.assertClientInScope(trx, clientId, context);
      // Scope checks answer "may the caller see this client", not "does it exist": an unscoped
      // caller passes for any id, so an unknown client must be rejected here, not listed as [].
      const client = await tenantDb(trx, context.tenant)
        .table('clients')
        .where({ client_id: clientId })
        .first('client_id');
      if (!client) {
        throw new NotFoundError('Client not found');
      }
      const rows = await this.billingProfileQuery(trx, context)
        .where({ 'cbp.client_id': clientId })
        .orderBy('cbp.is_default', 'desc')
        .orderBy('cbp.name', 'asc')
        .orderBy('cbp.billing_profile_id', 'asc');
      const billingVisible = await this.clientBillingVisible(context, trx);
      return rows.map((row: any) => this.mapBillingProfileRow(row, billingVisible));
    });
  }

  /**
   * One billing profile. A profile of another (or out-of-scope) client is a 404, never a 403,
   * so callers cannot probe which profiles exist under other clients.
   */
  async getBillingProfile(
    clientId: string,
    billingProfileId: string,
    context: ServiceContext
  ): Promise<ClientBillingProfileResponse> {
    const { knex } = await this.getKnex();
    return withTransaction(knex, async (trx) => {
      await this.assertProfileBelongsToClient(trx, clientId, billingProfileId, context);
      return this.readBillingProfile(trx, clientId, billingProfileId, context);
    });
  }

  private async readBillingProfile(
    trx: Knex.Transaction,
    clientId: string,
    billingProfileId: string,
    context: ServiceContext
  ): Promise<ClientBillingProfileResponse> {
    const row = await this.billingProfileQuery(trx, context)
      .where({ 'cbp.client_id': clientId, 'cbp.billing_profile_id': billingProfileId })
      .first();
    if (!row) {
      throw new NotFoundError('Billing profile not found for this client');
    }
    return this.mapBillingProfileRow(row, await this.clientBillingVisible(context, trx));
  }

  async createBillingProfile(
    clientId: string,
    data: CreateClientBillingProfileData,
    context: ServiceContext
  ): Promise<ClientBillingProfileResponse> {
    return this.withBillingProfileWrite(clientId, billingProfileSettingsFrom(data), context, async (trx, settings) => {
      const created = await createBillingProfile(trx, context.tenant, {
        clientId, name: data.name, settings, actorUserId: context.userId,
      });
      return this.readBillingProfile(trx, clientId, created.billing_profile_id, context);
    });
  }

  async updateBillingProfile(
    clientId: string,
    billingProfileId: string,
    data: UpdateClientBillingProfileData,
    context: ServiceContext
  ): Promise<ClientBillingProfileResponse> {
    return this.withBillingProfileWrite(clientId, billingProfileSettingsFrom(data), context, async (trx, settings) => {
      await updateBillingProfile(trx, context.tenant, {
        clientId,
        billingProfileId,
        name: data.name,
        isDefault: data.is_default,
        isActive: data.is_active,
        settings,
        actorUserId: context.userId,
      });
      return this.readBillingProfile(trx, clientId, billingProfileId, context);
    });
  }

  async deleteBillingProfile(clientId: string, billingProfileId: string, context: ServiceContext): Promise<void> {
    await this.withBillingProfileWrite(clientId, {}, context, (trx) =>
      deleteBillingProfile(trx, context.tenant, { clientId, billingProfileId }));
  }

  /**
   * One transaction holding the tenant billing lock and then update on the client, permission checks,
   * and the shared rules' refusals as API errors. Profiles are billing settings: every write needs
   * `billing:update` on top of the client permission the controller checks.
   */
  private async withBillingProfileWrite<T>(
    clientId: string,
    settings: ClientBillingProfileSettingsInput,
    context: ServiceContext,
    write: (trx: Knex.Transaction, settings: ClientBillingProfileSettingsInput) => Promise<T>
  ): Promise<T> {
    const { knex } = await this.getKnex();
    try {
      return await withTransaction(knex, async (trx) => {
        await lockTenantBilling(trx, context.tenant);
        await this.authorizeClientWrite(trx, clientId, context);
        if (!(await this.clientBillingWritable(context, trx))) {
          throw new ForbiddenError('Permission denied: Cannot manage billing profiles without billing:update');
        }
        return write(trx, settings);
      });
    } catch (error) {
      return throwBillingProfileApiError(error);
    }
  }

  /**
   * Shared select for the billing profile read endpoints. Display names come from tenant-safe
   * LEFT joins. invoice_template_id only ever names a tenant-owned invoice_templates row (standard
   * templates are addressed by code in the global standard_invoice_templates table, not by uuid).
   */
  private billingProfileQuery(trx: Knex.Transaction, context: ServiceContext) {
    const db = tenantDb(trx, context.tenant);
    const query = db.table('client_billing_profiles as cbp');
    db.tenantJoin(query, 'client_locations as loc', 'cbp.bill_to_location_id', 'loc.location_id', { type: 'left' });
    db.tenantJoin(query, 'contacts as bc', 'cbp.billing_contact_id', 'bc.contact_name_id', { type: 'left' });
    db.tenantJoin(query, 'invoice_templates as it', 'cbp.invoice_template_id', 'it.template_id', { type: 'left' });
    return query.select(
      'cbp.billing_profile_id',
      'cbp.client_id',
      'cbp.name',
      'cbp.is_default',
      'cbp.is_system_managed_default',
      'cbp.is_active',
      'cbp.bills_separately',
      'cbp.bill_to_name',
      'cbp.bill_to_location_id',
      'loc.location_name as bill_to_location_name',
      'cbp.billing_contact_id',
      'bc.full_name as billing_contact_name',
      'cbp.billing_email',
      'cbp.is_tax_exempt',
      'cbp.tax_exemption_certificate',
      'cbp.tax_id_number',
      'cbp.po_number',
      'cbp.po_required',
      'cbp.invoice_delivery_method',
      'cbp.invoice_template_id',
      'it.name as invoice_template_name',
      'cbp.billing_cycle',
      'cbp.payment_terms',
      'cbp.preferred_payment_method',
      'cbp.no_invoice_copies',
      'cbp.created_at',
      'cbp.updated_at'
    );
  }

  private mapBillingProfileRow(row: any, billingVisible: boolean): ClientBillingProfileResponse {
    const iso = (value: unknown): string | null =>
      value == null ? null : value instanceof Date ? value.toISOString() : String(value);
    const profile: ClientBillingProfileResponse = {
      billing_profile_id: row.billing_profile_id,
      client_id: row.client_id,
      name: row.name,
      is_default: Boolean(row.is_default),
      is_system_managed_default: Boolean(row.is_system_managed_default),
      is_active: Boolean(row.is_active),
      bills_separately: Boolean(row.bills_separately),
      bill_to_name: row.bill_to_name ?? null,
      bill_to_location_id: row.bill_to_location_id ?? null,
      bill_to_location_name: row.bill_to_location_name ?? null,
      billing_contact_id: row.billing_contact_id ?? null,
      billing_contact_name: row.billing_contact_name ?? null,
      billing_email: row.billing_email ?? null,
      is_tax_exempt: row.is_tax_exempt ?? null,
      tax_exemption_certificate: row.tax_exemption_certificate ?? null,
      tax_id_number: row.tax_id_number ?? null,
      po_number: row.po_number ?? null,
      po_required: row.po_required ?? null,
      invoice_delivery_method: row.invoice_delivery_method ?? null,
      invoice_template_id: row.invoice_template_id ?? null,
      invoice_template_name: row.invoice_template_name ?? null,
      billing_cycle: row.billing_cycle ?? null,
      payment_terms: row.payment_terms ?? null,
      preferred_payment_method: row.preferred_payment_method ?? null,
      no_invoice_copies: Boolean(row.no_invoice_copies),
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    };
    if (!billingVisible) {
      for (const field of BILLING_PROFILE_PERMISSIONED_FIELDS) delete profile[field];
    }
    return profile;
  }

  /** Replaces the profile's contact list; omitting a contact removes it. */
  async setBillingProfileContacts(
    clientId: string,
    billingProfileId: string,
    contacts: Array<{
      contact_name_id: string;
      is_manager?: boolean;
      can_view_profile_tickets?: boolean;
    }>,
    context: ServiceContext
  ): Promise<void> {
    const { knex } = await this.getKnex();
    await withTransaction(knex, async (trx) => {
      const requestCache = new RequestLocalAuthorizationCache();
      await this.authorizeClientWrite(trx, clientId, context, 'update', requestCache);
      await this.assertProfileBelongsToClient(trx, clientId, billingProfileId, context, requestCache);

      const db = tenantDb(trx, context.tenant);
      const requested = [...new Map(contacts.map((entry) => [
        canonicalUuid(entry.contact_name_id), { ...entry, contact_name_id: canonicalUuid(entry.contact_name_id) },
      ])).values()];

      if (requested.filter((entry) => entry.is_manager).length > 1) {
        throw new ValidationError('A billing profile can only have one manager');
      }

      if (requested.length > 0) {
        const owned = await db.table('contacts')
          .where({ client_id: clientId })
          .whereIn('contact_name_id', requested.map((entry) => entry.contact_name_id))
          .select('contact_name_id');
        if (owned.length !== requested.length) {
          throw new ValidationError('One of the selected contacts does not belong to this client');
        }
      }

      await authorizeBillingProfileContactWrites(
        trx, context.tenant, subjectFromServiceContext(context), clientId, billingProfileId,
        requested.map((entry) => entry.contact_name_id), requestCache,
      );
      await db.table('billing_profile_contacts')
        .where({ billing_profile_id: billingProfileId })
        .del();
      if (requested.length > 0) {
        await db.table('billing_profile_contacts').insert(requested.map((entry) => ({
          tenant: context.tenant,
          billing_profile_id: billingProfileId,
          contact_name_id: entry.contact_name_id,
          is_manager: Boolean(entry.is_manager),
          can_view_profile_tickets: Boolean(entry.can_view_profile_tickets),
          created_by: context.userId,
        })));
      }
    }).catch((error: unknown) => {
      if (error instanceof RecordMutationNotFoundError) throw new NotFoundError(error.message);
      throw error;
    });
  }

  /** Who gets a copy of the client's invoices: the client's own list, as stored. */
  async getInvoiceCopyRecipients(clientId: string, context: ServiceContext): Promise<InvoiceCopyRecipientsResponse> {
    return this.withCopyRecipientList('read', clientId, null, context, async (trx) =>
      listInvoiceCopyRecipients(trx, context.tenant, { clientId }));
  }

  /** Replaces the client's own list. */
  async setInvoiceCopyRecipients(
    clientId: string,
    recipients: InvoiceCopyRecipientInput[],
    context: ServiceContext
  ): Promise<InvoiceCopyRecipientsResponse> {
    return this.withCopyRecipientList('update', clientId, null, context, async (trx) =>
      replaceInvoiceCopyRecipients(trx, context.tenant, {
        clientId, rows: recipients, actorUserId: context.userId,
      }));
  }

  /** One profile's own list. Empty with `no_copies: false` means the profile uses the client's list. */
  async getBillingProfileInvoiceCopyRecipients(
    clientId: string,
    billingProfileId: string,
    context: ServiceContext
  ): Promise<BillingProfileInvoiceCopyRecipientsResponse> {
    let noCopies = false;
    const list = await this.withCopyRecipientList('read', clientId, billingProfileId, context, async (trx) => {
      const profile = await tenantDb(trx, context.tenant).table('client_billing_profiles')
        .where({ billing_profile_id: billingProfileId, client_id: clientId })
        .first('no_invoice_copies');
      noCopies = Boolean(profile?.no_invoice_copies);
      return listInvoiceCopyRecipients(trx, context.tenant, { clientId, billingProfileId });
    });
    return { ...list, no_copies: noCopies };
  }

  /** Replaces one profile's list and its "no copies" switch; an omitted switch is off. */
  async setBillingProfileInvoiceCopyRecipients(
    clientId: string,
    billingProfileId: string,
    input: { recipients: InvoiceCopyRecipientInput[]; no_copies?: boolean },
    context: ServiceContext
  ): Promise<BillingProfileInvoiceCopyRecipientsResponse> {
    const noCopies = input.no_copies ?? false;
    const list = await this.withCopyRecipientList('update', clientId, billingProfileId, context, async (trx) =>
      replaceInvoiceCopyRecipients(trx, context.tenant, {
        clientId, billingProfileId, rows: input.recipients, noCopies, actorUserId: context.userId,
      }));
    return { ...list, no_copies: noCopies };
  }

  /**
   * Billing permission, scope and ownership checks, one transaction, and the shared model's refusals as
   * API errors. The lists are billing data like `billing_contact_id` and `billing_email`, so they need
   * the same billing permission on top of the client permission the controller checks.
   */
  private async withCopyRecipientList(
    access: 'read' | 'update',
    clientId: string,
    billingProfileId: string | null,
    context: ServiceContext,
    run: (trx: Knex.Transaction) => Promise<InvoiceCopyRecipientRow[]>
  ): Promise<InvoiceCopyRecipientsResponse> {
    const { knex } = await this.getKnex();
    try {
      const rows = await withTransaction(knex, async (trx) => {
        const allowed = access === 'read'
          ? await this.clientBillingVisible(context, trx)
          : await this.clientBillingWritable(context, trx);
        if (!allowed) {
          throw new ForbiddenError(`Permission denied: Cannot ${access} invoice copy recipients without billing:${access}`);
        }
        const requestCache = new RequestLocalAuthorizationCache();
        if (access === 'update') await this.authorizeClientWrite(trx, clientId, context, 'update', requestCache);
        if (billingProfileId) {
          await this.assertProfileBelongsToClient(trx, clientId, billingProfileId, context, requestCache);
        } else {
          await this.assertClientInScope(trx, clientId, context, requestCache);
          // An unscoped caller passes the scope check for any id; an unknown client is still a 404.
          const client = await tenantDb(trx, context.tenant).table('clients')
            .where({ client_id: clientId })
            .first('client_id');
          if (!client) throw new NotFoundError('Client not found');
        }
        return run(trx);
      });
      return {
        recipients: rows.map((row) => ({
          recipient_id: row.recipientId,
          contact_name_id: row.contactNameId,
          contact_email_address: row.contactEmailAddress,
          name: row.name,
          email: row.email,
          status: row.status,
          // 'same_as_to' depends on an invoice's recipient, so a stored list never carries it.
          skip_reason: row.skipReason && row.skipReason !== 'same_as_to' ? row.skipReason : null,
        })),
      };
    } catch (error) {
      if (!(error instanceof InvoiceCopyRecipientError)) throw error;
      if (error.code === 'client_not_found' || error.code === 'profile_not_on_client') {
        throw new NotFoundError(error.message);
      }
      throw new ValidationError(error.message, { code: error.code, ...error.params });
    }
  }

  private async assertProfileBelongsToClient(
    trx: Knex.Transaction,
    clientId: string,
    billingProfileId: string,
    context: ServiceContext,
    requestCache?: AuthorizationRequestCache,
  ): Promise<void> {
    await this.assertClientInScope(trx, canonicalUuid(clientId), context, requestCache);
    const profile = await tenantDb(trx, context.tenant)
      .table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId })
      .first('client_id');
    if (!profile || profile.client_id !== canonicalUuid(clientId)) {
      throw new NotFoundError('Billing profile not found for this client');
    }
  }

  /**
   * Handle tag associations
   */
  private async handleTags(
    clientId: string,
    tags: string[],
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    const db = tenantDb(trx, context.tenant);
    // Remove existing tag mappings for this client
    const existingMappings = await db.table('tag_mappings')
      .where({
        tagged_id: clientId,
        tagged_type: 'client'
      })
      .select('tag_id');

    if (existingMappings.length > 0) {
      await db.table('tag_mappings')
        .where({
          tagged_id: clientId,
          tagged_type: 'client'
        })
        .delete();
    }

    // One mapping per distinct tag: a repeated text ("vip", " vip") names the same tag, and a second mapping
    // for it would violate tag_mappings (tenant, tag_id, tagged_id).
    const tagTexts = [...new Set(tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0))];
    if (tagTexts.length > 0) {
      for (const tagText of tagTexts) {
        // First, ensure the tag definition exists
        let tagDef = await db.table('tag_definitions')
          .where({
            tag_text: tagText,
            tagged_type: 'client'
          })
          .first();

        if (!tagDef) {
          // Create the tag definition
          const [newTagDef] = await db.table('tag_definitions')
            .insert({
              tenant: context.tenant,
              tag_text: tagText,
              tagged_type: 'client',
              created_at: trx.raw('now()')
            })
            .returning('*');
          tagDef = newTagDef;
        }

        const tagId = tagDef?.tag_id;
        if (!tagId) {
          throw new Error('Tag definition upsert completed without returning a tag ID.');
        }

        // Create the mapping
        await db.table('tag_mappings')
          .insert({
            tenant: context.tenant,
            tag_id: tagId,
            tagged_id: clientId,
            tagged_type: 'client',
            created_by: context.userId,
            created_at: trx.raw('now()')
          });
      }
    }
  }
}
