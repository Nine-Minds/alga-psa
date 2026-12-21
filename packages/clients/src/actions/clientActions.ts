'use server'

import { assertPaymentTermAssignment, InvalidPaymentTermError } from '@alga-psa/shared/billingClients/paymentTermValidation';
import { lockTenantBilling } from '@alga-psa/shared/billingClients/billingMutationLock';
import { listPaymentTerms } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { CLIENT_BILLING_PERMISSION, canReadClientBilling, omitClientBillingColumns, projectClientForSubject, projectClientsForSubject } from '@alga-psa/auth/lib/clientBillingProjection';
import { trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import { deactivateClientScopedChecklistTemplates } from '@alga-psa/shared/lib/ticketChecklists';
import { deactivateClientScopedTicketTemplates } from '@alga-psa/shared/lib/ticketTemplates';
import type { DeletionValidationResult, IClient, IClientWithLocation, IUserWithRoles } from '@alga-psa/types';
import { createTenantKnex, registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { unparseCSV, isEnterprise } from '@alga-psa/core';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { assertClientPatchKeepsSeatArrangement, ClientSeatArrangementError } from '@alga-psa/core/config/deletion';
import { preCheckDeletion } from '@alga-psa/auth';
import { parseClientCsvBoolean } from '../lib/clientCsvFields';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { revalidatePath } from 'next/cache';
import { localizeActionError, withAuth } from '@alga-psa/auth';
import {
  assertMspOrClientPortalOwnClientPermission,
  assertMspPermission,
  hasMspOrClientPortalOwnClientPermission,
  hasMspPermission,
  hasMspPermissions,
  isClientPortalUser,
} from '../lib/authHelpers';
import { getClientLogoUrlAsync, getClientLogoUrlsBatchAsync, getClientWideLogoUrlAsync } from '../lib/documentsHelpers';
import { uploadEntityImage, deleteEntityImage, recropEntityLogo, parseLogoCrop } from '@alga-psa/storage';
import type { LogoCropRect } from '@alga-psa/storage';
import { Knex } from 'knex';
import { createTag, findTagsByEntityId } from '@alga-psa/tags/actions/tagActions';
import { deleteEntityTags } from '@alga-psa/tags/lib/tagCleanup';
import { ClientModel } from '@alga-psa/shared/models/clientModel';
import { assertContactGroupBelongsToClient } from '@alga-psa/shared/models/contactGroups';
import { applyClientDefaultContactProperties } from '@alga-psa/shared/models/clientDefaultContact';
import { publishWorkflowEvent, publishNonCatalogWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildClientArchivedPayload,
  buildClientCreatedPayload,
  buildClientOwnerAssignedPayload,
  buildClientStatusChangedPayload,
  buildClientUpdatedPayload,
} from '@alga-psa/workflow-streams';
import { buildContactPrimarySetPayload, buildContactArchivedPayload } from '@alga-psa/workflow-streams';
import {
  createClientWithDefaults,
  type CreateClientWithDefaultsData,
} from '@alga-psa/shared/models/clientCreation';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { applyClientListIndexedSearchFilter } from '../lib/listSearchSql';
import { CLIENT_SINCE_FORMAT_MESSAGE, toClientSinceDate, withClientSinceDateString } from '../lib/clientSince';
import { normalizeClientType } from '../lib/normalizeClientType';
import { clientCoreFieldsSchema, normalizePhone, parseSubmittedFields } from '@alga-psa/validation';
import { isStructuralFailure, type StructuralResult } from '../lib/structuralResult';
import { resolveTenantDefaultCountry } from '@alga-psa/tenancy/lib/tenantDefaultCountry';
import { queueClientLocationCreated, queueClientLocationUpdated } from '../lib/clientLocationEvents';
import { mergeClientWebsiteUpdate } from '../lib/clientWebsiteUpdate';

const CLIENT_PORTAL_MUTABLE_CLIENT_PROPERTIES = new Set([
  'website',
  'industry',
  'company_size',
  'annual_revenue',
]);
type ClientUpdateActionError = ActionMessageError | ActionPermissionError;

/** Carries a structural failure out of the transaction without rolling into a 500. */
class ClientStructuralError extends Error {}

/**
 * Structural validation, applied on write only. Existing rows are grandfathered:
 * pass `existing` on an update so a field that arrives unchanged is skipped rather
 * than re-validated, and a legacy record stays editable on the fields the user did
 * touch. Forms round-trip the whole record, so "submitted" alone is not enough.
 */
function applyClientStructuralSchema<T extends Record<string, any>>(
  payload: T,
  options: { partial?: boolean; existing?: Record<string, unknown> | null } = {}
): StructuralResult<T> {
  const result = parseSubmittedFields(clientCoreFieldsSchema, payload, options);
  if (!result.success) {
    return { ok: false, error: result.error ?? 'Invalid client data' };
  }
  return { ok: true, data: { ...payload, ...(result.data ?? {}) } };
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

function updateClientExpectedErrorFrom(error: unknown, clientName?: string | null): ClientUpdateActionError | null {
  if (error instanceof InvalidPaymentTermError) return actionError(error.message, 'msp/clients:errors.billingProfile.invalidPaymentTerms');
  if (error instanceof ClientSeatArrangementError) {
    return actionError(error.message, error.i18nKey);
  }
  if (error instanceof Error) {
    if (error.message.includes('Permission denied')) {
      return permissionError(error.message);
    }
    if (/unauthorized|not authenticated|must sign in/i.test(error.message)) {
      return permissionError('You must be signed in to manage clients.', 'msp/clients:errors.client.signInRequired');
    }
    if (error.message === 'Client not found') {
      return actionError('Client not found', 'msp/clients:errors.client.notFound');
    }
  }

  const dbError = error as { code?: string; constraint?: string; column?: string; message?: string };
  if (dbError?.code === '23505') {
    if (dbError.constraint?.includes('clients_tenant_client_name_unique')) {
      return actionError(
        `A client with the name "${clientName || 'this name'}" already exists. Please choose a different name.`,
        'msp/clients:errors.client.duplicateName',
        { name: clientName || 'this name' },
      );
    }
    return actionError('A client with these details already exists. Please check the client name.', 'msp/clients:errors.client.duplicate');
  }
  if (dbError?.code === '23503') {
    return actionError('Referenced data not found. Please check account manager, billing contact, and related client settings.', 'msp/clients:errors.client.referencedDataMissing');
  }
  if (dbError?.code === '22P02') {
    return actionError('One of the selected client values is invalid. Please refresh and try again.', 'msp/clients:errors.client.invalidValue');
  }
  if (dbError?.code === '23514') {
    return actionError('Invalid client data provided. Please check all fields and try again.', 'msp/clients:errors.client.invalidData');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required client field: ${dbError.column}.`,
          'msp/clients:errors.client.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required client field.', 'msp/clients:errors.client.missingField');
  }

  return null;
}

// Callers here report failure as a bare string instead of returning the payload,
// so withAuth's boundary never sees the messageKey. Localize before flattening,
// otherwise the key travels the whole way and is discarded at the last step.
async function clientActionMessageFrom(error: unknown, fallback: string, clientName?: string | null): Promise<string> {
  const expected = updateClientExpectedErrorFrom(error, clientName);
  if (expected) {
    const candidate = (await localizeActionError(expected)) as unknown as {
      actionError?: unknown;
      permissionError?: unknown;
    };
    return typeof candidate.actionError === 'string'
      ? candidate.actionError
      : String(candidate.permissionError ?? fallback);
  }

  return fallback;
}
function maybeUserActor(currentUser: any) {
  const userId = currentUser?.user_id;
  if (typeof userId !== 'string' || !userId) return undefined;
  return { actorType: 'USER' as const, actorUserId: userId };
}

function sanitizeClientPortalClientUpdate(
  updateData: Partial<Omit<IClient, 'account_manager_full_name'>>
): Partial<Omit<IClient, 'account_manager_full_name'>> {
  const sanitized: Partial<Omit<IClient, 'account_manager_full_name'>> = {};

  if (Object.prototype.hasOwnProperty.call(updateData, 'client_name')) {
    sanitized.client_name = updateData.client_name;
  }

  if (Object.prototype.hasOwnProperty.call(updateData, 'url')) {
    sanitized.url = updateData.url;
  }

  if (updateData.properties && typeof updateData.properties === 'object' && !Array.isArray(updateData.properties)) {
    const sanitizedProperties: Record<string, unknown> = {};
    for (const propertyName of CLIENT_PORTAL_MUTABLE_CLIENT_PROPERTIES) {
      if (Object.prototype.hasOwnProperty.call(updateData.properties, propertyName)) {
        sanitizedProperties[propertyName] = (updateData.properties as Record<string, unknown>)[propertyName];
      }
    }

    if (Object.keys(sanitizedProperties).length > 0) {
      sanitized.properties = sanitizedProperties as IClient['properties'];
    }
  }

  return sanitized;
}

async function getExistingPublicTables(
  trx: Knex.Transaction,
  tableNames: string[]
): Promise<Set<string>> {
  const rows = await trx('information_schema.tables')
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
  const existingTables = await getExistingPublicTables(trx, tableNames);
  if (existingTables.size === 0) {
    return;
  }

  const now = trx.fn.now();

  if (existingTables.has('entra_sync_run_tenants')) {
    await tenantScopedTable(trx, 'entra_sync_run_tenants', tenantId)
      .where({ client_id: clientId })
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_contact_links')) {
    await tenantScopedTable(trx, 'entra_contact_links', tenantId)
      .where({ client_id: clientId })
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_contact_reconciliation_queue')) {
    await tenantScopedTable(trx, 'entra_contact_reconciliation_queue', tenantId)
      .where({ client_id: clientId })
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_client_tenant_mappings')) {
    const activeMappings = await tenantScopedTable(trx, 'entra_client_tenant_mappings', tenantId)
      .where({
        client_id: clientId,
        is_active: true,
      })
      .select('managed_tenant_id');

    if (activeMappings.length > 0) {
      await tenantScopedTable(trx, 'entra_client_tenant_mappings', tenantId)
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

      await tenantScopedTable(trx, 'entra_client_tenant_mappings', tenantId).insert(unmappedRows);
    }

    await tenantScopedTable(trx, 'entra_client_tenant_mappings', tenantId)
      .where({ client_id: clientId })
      .update({ client_id: null, updated_at: now });
  }
}

export const updateClient = withAuth(async (user, { tenant }, clientId: string, updateData: Partial<Omit<IClient, 'account_manager_full_name'>>): Promise<IClient | ClientUpdateActionError> => {
  try {
    await assertMspOrClientPortalOwnClientPermission(
      user,
      tenant,
      clientId,
      'client',
      'update',
      'Permission denied: Cannot update clients. Please contact your administrator if you need additional access.'
    );
  } catch (error) {
    const expected = updateClientExpectedErrorFrom(error, updateData.client_name);
    if (expected) return expected;
    throw error;
  }

  const isClientPortalUpdate = isClientPortalUser(user);
  const sanitizedUpdateData = isClientPortalUpdate
    ? sanitizeClientPortalClientUpdate(updateData)
    : updateData;

  let permittedUpdateData = sanitizedUpdateData;

  const { knex: db } = await createTenantKnex();

  try {
    console.log('Updating client in database:', clientId, sanitizedUpdateData);

    const updateResult = await withTransaction(db, async (trx: Knex.Transaction) => {
      // Build update object with explicit null handling
      const updateObject: any = {
        updated_at: new Date().toISOString()
      };

      // First, get the current client data to properly merge properties
      const currentClient = await tenantScopedTable(trx, 'clients', tenant)
        .where({ client_id: clientId })
        .first();

      if (!currentClient) {
        throw new Error('Client not found');
      }

      // Structural rules apply to what the caller is actually changing. Anything
      // that comes back identical to the stored value is grandfathered.
      const structural = applyClientStructuralSchema(sanitizedUpdateData, { existing: currentClient });
      if (isStructuralFailure(structural)) {
        throw new ClientStructuralError(structural.error);
      }
      permittedUpdateData = structural.data;

      // Preserve partial property updates and only synchronize website copies
      // when url or properties.website was explicitly provided.
      Object.assign(updateObject, mergeClientWebsiteUpdate(
        currentClient.url,
        currentClient.properties,
        permittedUpdateData
      ));

      // Handle all other fields
      // Callers spread whole fetched records back in, and the read queries join
      // location, account-manager and default-client columns onto clients. Only
      // keys that exist on the stored row are real columns; anything else would
      // fail the UPDATE (alga-2026-0002617).
      const clientColumns = new Set(Object.keys(currentClient));
      Object.entries(permittedUpdateData).forEach(([key, value]) => {
        // Exclude properties, url, tax_region, account_manager_id, logoUrl (computed field), location fields, and partition keys (tenant, client_id)
        const excludedFields = ['properties', 'url', 'tax_region', 'account_manager_id', 'logoUrl', 'logoWideUrl', 'tenant', 'client_id', 'phone', 'email', 'address', 'location_email', 'location_phone', 'location_phone_extension', 'location_country_code', 'location_address', 'address_line1', 'address_line2', 'city', 'state_province', 'postal_code', 'country_name'];
        if (!excludedFields.includes(key) && clientColumns.has(key)) {
          // Always include the field in the update, setting null for undefined/empty values
          updateObject[key] = (value === undefined || value === '') ? null : value;
        }
      });

      // Explicitly set fields to null if they're not in updateData but should be cleared.
      // Absence only means "cleared" for a subject who was shown these columns: a subject without billing
      // permission reads the client without them (clientBillingProjection), so saving that row back must
      // leave them untouched.
      const billingColumnsWereVisible = !isClientPortalUpdate && await canReadClientBilling(user, trx);
      if (billingColumnsWereVisible && !permittedUpdateData.hasOwnProperty('billing_contact_id')) {
        updateObject.billing_contact_id = null;
      }
      if (billingColumnsWereVisible && !permittedUpdateData.hasOwnProperty('billing_email')) {
        updateObject.billing_email = null;
      }
      if (billingColumnsWereVisible && !permittedUpdateData.hasOwnProperty('billing_contact_group_id')) {
        updateObject.billing_contact_group_id = null;
      }

      // A billing contact group stands in for the billing contact and the
      // billing email, so it must be this client's group and the only one set.
      if (updateObject.billing_contact_group_id) {
        try {
          await assertContactGroupBelongsToClient(trx, tenant, updateObject.billing_contact_group_id, clientId);
        } catch (error) {
          throw new ClientStructuralError(error instanceof Error ? error.message : String(error));
        }
        const finalBillingContactId = updateObject.hasOwnProperty('billing_contact_id')
          ? updateObject.billing_contact_id
          : currentClient.billing_contact_id;
        const finalBillingEmail = updateObject.hasOwnProperty('billing_email')
          ? updateObject.billing_email
          : currentClient.billing_email;
        if (finalBillingContactId || finalBillingEmail) {
          throw new ClientStructuralError(
            'A billing contact group replaces the billing contact and billing email; clear them before choosing a group.',
          );
        }
      }

      // The default contact is one contact or one of this client's contact groups, never both.
      try {
        await applyClientDefaultContactProperties(
          trx,
          tenant,
          clientId,
          permittedUpdateData.properties,
          updateObject.properties,
        );
      } catch (error) {
        throw new ClientStructuralError(error instanceof Error ? error.message : String(error));
      }

      if (permittedUpdateData.hasOwnProperty('account_manager_id')) {
          updateObject.account_manager_id = permittedUpdateData.account_manager_id === '' ? null : permittedUpdateData.account_manager_id;
      }

      // client_since is a DATE. Forms round-trip whatever the driver handed
      // them — including a local-midnight Date — and sending that back would
      // let the database session timezone cast it to the previous day.
      if (permittedUpdateData.hasOwnProperty('client_since')) {
        const clientSince = toClientSinceDate(permittedUpdateData.client_since);
        if (clientSince === undefined) {
          throw new ClientStructuralError(`${CLIENT_SINCE_FORMAT_MESSAGE}.`);
        }
        updateObject.client_since = clientSince;
      }

      console.log('Final updateObject being sent to database:', JSON.stringify(updateObject, null, 2));
      console.log('Update contains is_inactive:', 'is_inactive' in updateObject, 'value:', updateObject.is_inactive);

      // LEVERAGE: pattern client-inactive-write — every clients.is_inactive write asks the seat arrangement guard in its transaction
      await assertPaymentTermAssignment(trx, tenant, updateObject.payment_terms, currentClient.payment_terms);
      await assertClientPatchKeepsSeatArrangement(trx, tenant, clientId, updateObject);

      const [updatedClient] = await tenantScopedTable(trx, 'clients', tenant)
        .where({ client_id: clientId })
        .update(updateObject)
        .returning('*');

      if (!updatedClient) {
        throw new Error('Client update completed without returning the updated record.');
      }

      return {
        before: currentClient,
        after: updatedClient,
        updatedFieldKeys: Object.keys(updateObject),
        occurredAt: updateObject.updated_at,
      };
    });

    // Email suffix functionality removed for security

    // Add logo URLs to the updated client data
    const [logoUrl, logoWideUrl] = await Promise.all([
      getClientLogoUrlAsync(clientId, tenant),
      getClientWideLogoUrlAsync(clientId, tenant),
    ]);
    const updatedClientWithLogo = withClientSinceDateString({
      ...updateResult.after,
      logoUrl,
      logoWideUrl,
    }) as IClientWithLocation;

    const occurredAt = updateResult.occurredAt ?? updatedClientWithLogo.updated_at ?? new Date().toISOString();
    const actor = maybeUserActor(user);

    const previousLifecycleStatus = (updateResult.before as any)?.properties?.status;
    const newLifecycleStatus = (updateResult.after as any)?.properties?.status;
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
          clientId,
          previousStatus: previousLifecycleStatus,
          newStatus: newLifecycleStatus,
          changedAt: occurredAt,
        }),
        ctx: { tenantId: tenant, occurredAt, actor },
        idempotencyKey: `client_status_changed:${clientId}:${occurredAt}`,
      });
    }

    const previousClientLifecycleStatus = (updateResult.before as any)?.lifecycle_status;
    const newClientLifecycleStatus = (updateResult.after as any)?.lifecycle_status;
    if (
      typeof previousClientLifecycleStatus === 'string' &&
      typeof newClientLifecycleStatus === 'string' &&
      previousClientLifecycleStatus !== newClientLifecycleStatus
    ) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_STATUS_CHANGED',
        payload: buildClientStatusChangedPayload({
          clientId,
          previousStatus: previousClientLifecycleStatus,
          newStatus: newClientLifecycleStatus,
          changedAt: occurredAt,
        }),
        ctx: { tenantId: tenant, occurredAt, actor },
        idempotencyKey: `client_lifecycle_status_changed:${clientId}:${occurredAt}`,
      });
    }

    const previousOwnerUserId = (updateResult.before as any)?.account_manager_id;
    const newOwnerUserId = (updateResult.after as any)?.account_manager_id;
    if (previousOwnerUserId !== newOwnerUserId && typeof newOwnerUserId === 'string' && newOwnerUserId) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_OWNER_ASSIGNED',
        payload: buildClientOwnerAssignedPayload({
          clientId,
          previousOwnerUserId: typeof previousOwnerUserId === 'string' ? previousOwnerUserId : undefined,
          newOwnerUserId,
          assignedByUserId: user.user_id,
          assignedAt: occurredAt,
        }),
        ctx: { tenantId: tenant, occurredAt, actor },
        idempotencyKey: `client_owner_assigned:${clientId}:${occurredAt}`,
      });
    }

    const wasInactive = Boolean((updateResult.before as any)?.is_inactive);
    const isInactive = Boolean((updateResult.after as any)?.is_inactive);
    if (!wasInactive && isInactive) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_ARCHIVED',
        payload: buildClientArchivedPayload({
          clientId,
          archivedByUserId: user.user_id,
          archivedAt: occurredAt,
        }),
        ctx: { tenantId: tenant, occurredAt, actor },
        idempotencyKey: `client_archived:${clientId}:${occurredAt}`,
      });
    }

    const updatedPayload = buildClientUpdatedPayload({
      clientId,
      before: updateResult.before as any,
      after: updateResult.after as any,
      updatedFieldKeys: updateResult.updatedFieldKeys ?? [],
      updatedAt: occurredAt,
    });

    const updatedFields = (updatedPayload as any).updatedFields;
    const changes = (updatedPayload as any).changes;
    if ((Array.isArray(updatedFields) && updatedFields.length) || (changes && Object.keys(changes).length)) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_UPDATED',
        payload: updatedPayload,
        ctx: { tenantId: tenant, occurredAt, actor },
        idempotencyKey: `client_updated:${clientId}:${occurredAt}`,
      });
    }

    const previousBillingContactId = (updateResult.before as any)?.billing_contact_id;
    const newBillingContactId = (updateResult.after as any)?.billing_contact_id;
    if (
      previousBillingContactId !== newBillingContactId &&
      typeof newBillingContactId === 'string' &&
      newBillingContactId
    ) {
      await publishWorkflowEvent({
        eventType: 'CONTACT_PRIMARY_SET',
        payload: buildContactPrimarySetPayload({
          clientId,
          contactId: newBillingContactId,
          previousPrimaryContactId:
            typeof previousBillingContactId === 'string' && previousBillingContactId ? previousBillingContactId : undefined,
          setByUserId: user.user_id,
          setAt: occurredAt,
        }),
        ctx: { tenantId: tenant, occurredAt, actor },
        idempotencyKey: `contact_primary_set:${clientId}:${newBillingContactId}:${occurredAt}`,
      });
    }

    console.log('Updated client data:', updatedClientWithLogo);
    // Client-portal updates return the portal user's own client unchanged; MSP callers get the billing projection.
    return isClientPortalUpdate ? updatedClientWithLogo : projectClientForSubject(user, updatedClientWithLogo, db);
  } catch (error) {
    console.error('Error updating client:', error);
    if (error instanceof ClientStructuralError) {
      return actionError(error.message);
    }
    const expected = updateClientExpectedErrorFrom(error, permittedUpdateData.client_name);
    if (expected) return expected;
    throw error;
  }
});

export const createClient = withAuth(async (user, { tenant }, client: Omit<IClient, 'client_id' | 'created_at' | 'updated_at' | 'account_manager_full_name'>): Promise<{ success: true; data: IClient } | { success: false; error: string }> => {
  try {
    await assertMspPermission(user, 'client', 'create', 'Permission denied: Cannot create clients');

    const { knex } = await createTenantKnex();

    // Ensure website field is synchronized between properties.website and url
    const clientData = { ...client };

    // If properties.website exists but url doesn't, sync url from properties.website
    if (clientData.properties?.website && !clientData.url) {
      clientData.url = clientData.properties.website;
    }

    // If url exists but properties.website doesn't, sync properties.website from url
    if (clientData.url && (!clientData.properties || !clientData.properties.website)) {
      if (!clientData.properties) {
        clientData.properties = {};
      }
      clientData.properties.website = clientData.url;
    }

    // Validate after the website/url sync so a bad properties.website cannot reach
    // the url column unchecked, and write the normalized values back to both.
    const structural = applyClientStructuralSchema(clientData, { partial: false });
    if (isStructuralFailure(structural)) {
      return { success: false, error: structural.error };
    }
    Object.assign(clientData, structural.data);
    if (clientData.properties?.website) {
      clientData.properties.website = clientData.url ?? clientData.properties.website;
    }
    // Contact groups belong to an existing client, so a new client cannot have a default group yet.
    if (clientData.properties?.primary_contact_group_id) {
      return {
        success: false,
        error: 'A new client cannot have a default contact group; set primary_contact_group_id after the client and its group exist.',
      };
    }

    // The shared seam owns the row insert and every default a client needs:
    // tenant currency, default billing profile, system-managed default contract
    // and default tax settings, all in this transaction.
    const createdClient = await withTransaction(knex, async (trx: Knex.Transaction) =>
      createClientWithDefaults(trx, tenant, clientData as CreateClientWithDefaultsData)
    );

    if (!createdClient) {
      throw new Error('Client insert completed without returning the created record.');
    }

    // Email suffix functionality removed for security

    const createdAt = createdClient.created_at ?? new Date().toISOString();
    const status =
      (createdClient as any)?.properties?.status ??
      (createdClient.is_inactive ? 'inactive' : 'active');
    await publishWorkflowEvent({
      eventType: 'CLIENT_CREATED',
      payload: buildClientCreatedPayload({
        clientId: createdClient.client_id,
        clientName: createdClient.client_name,
        createdByUserId: user.user_id,
        createdAt,
        status,
      }),
      ctx: {
        tenantId: tenant,
        occurredAt: createdAt,
        actor: maybeUserActor(user),
      },
      idempotencyKey: `client_created:${createdClient.client_id}`,
    });

    return { success: true, data: withClientSinceDateString(createdClient) };
  } catch (error: any) {
    console.error('Error creating client:', error);

    const expected = updateClientExpectedErrorFrom(error, client.client_name);
    if (expected) {
      // This action reports failure as a bare string rather than returning the
      // payload, so withAuth's boundary never sees a messageKey to act on.
      // Localize here instead, or the key would be carried all this way and
      // then thrown away.
      const candidate = (await localizeActionError(expected)) as unknown as {
        actionError?: unknown;
        permissionError?: unknown;
      };
      return {
        success: false,
        error: typeof candidate.permissionError === 'string'
          ? candidate.permissionError
          : String(candidate.actionError ?? 'Failed to create client'),
      };
    }

    // Handle specific database constraint violations
    if (error.code === '23505') { // PostgreSQL unique constraint violation
      if (error.constraint && error.constraint.includes('clients_tenant_client_name_unique')) {
        return { success: false, error: `A client with the name "${client.client_name}" already exists. Please choose a different name.` };
      } else {
        return { success: false, error: 'A client with these details already exists. Please check the client name.' };
      }
    }

    // Handle other database errors
    if (error.code === '23514') { // Check constraint violation
      return { success: false, error: 'Invalid data provided. Please check all fields and try again.' };
    }

    if (error.code === '23503') { // Foreign key constraint violation
      return { success: false, error: 'Referenced data not found. Please check account manager selection.' };
    }


    // Re-throw system errors (these should still be 500)
    if (error.message && !error.code) {
      throw error;
    }

    // Default fallback for system errors
    throw error;
  }
});

// Pagination interface
export interface ClientPaginationParams {
  page?: number;
  pageSize?: number;
  includeInactive?: boolean;
  searchTerm?: string;
  clientTypeFilter?: 'all' | 'company' | 'individual';
  lifecycleFilter?: 'all' | 'prospect' | 'active' | 'former';
  loadLogos?: boolean; // Option to load logos or not
  selectedTags?: string[]; // Filter by tags
  /**
   * Optional status filter. Overrides includeInactive if provided.
   *  - 'active'   -> only active clients
   *  - 'inactive' -> only inactive clients
   *  - 'all'      -> include both active and inactive
   */
  statusFilter?: 'all' | 'active' | 'inactive';
  sortBy?: string;
  sortDirection?: 'asc' | 'desc';
}

export interface PaginatedClientsResponse {
  clients: IClient[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface BillingCycleDateRange {
  from?: string;
  to?: string;
}

function buildDefaultClientLocationSubquery(trx: Knex.Transaction, tenant: string): Knex.QueryBuilder {
  return tenantScopedTable(trx, 'client_locations', tenant)
    .select(
      'tenant',
      'client_id',
      'phone',
      'phone_extension',
      'country_code',
      'email',
      'address_line1',
      'address_line2',
      'city',
      'state_province',
      'postal_code',
      'country_name'
    )
    .select(
      trx.raw(`
        ROW_NUMBER() OVER (
          PARTITION BY tenant, client_id
          ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, location_id
        ) as rn
      `)
    )
    .where({ is_default: true })
    .as('cl');
}

/**
 * Which record kinds the client-list search may match through. Asked only when
 * there is a search term: an unfiltered list never reads these permissions.
 */
async function clientListSearchPermissions(user: IUserWithRoles, searchTerm: string | undefined): Promise<string[]> {
  if (!searchTerm?.trim()) return [];
  const permissions = ['client:read'];
  if (await hasMspPermission(user, 'document', 'read')) permissions.push('document:read');
  if (await hasMspPermission(user, 'interaction', 'read')) permissions.push('interaction:read');
  return permissions;
}

export const getAllClientsPaginated = withAuth(async (user, { tenant }, params: ClientPaginationParams = {}): Promise<PaginatedClientsResponse> => {
  // One roles load answers the read check and the billing projection, so the projection costs the
  // client list (a budgeted hot path) no extra statement.
  // LEVERAGE: pattern request-scoped-permissions — each hasPermission reloads the user's roles; hot paths batch by hand (here, getConsolidatedTicketData). A per-request permission set would make every later check free.
  const [canReadClients, billingVisible] = await hasMspPermissions(user, [
    { resource: 'client', action: 'read' },
    CLIENT_BILLING_PERMISSION,
  ]);
  if (!canReadClients) {
    throw new Error('Permission denied: Cannot read clients');
  }

  const {
    page = 1,
    pageSize = 10,
    includeInactive = true,
    searchTerm,
    clientTypeFilter = 'all',
    lifecycleFilter = 'all',
    loadLogos = true,
    statusFilter,
    selectedTags,
    sortBy = 'client_name',
    sortDirection = 'asc'
  } = params;

  const searchPermissions = await clientListSearchPermissions(user, searchTerm);
  const { knex: db } = await createTenantKnex();

  try {
    const offset = (page - 1) * pageSize;

    // Use a transaction to get paginated client data
    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      // Build the base query with client_locations join
      const scopedDb = tenantDb(trx, tenant);
      let baseQuery = scopedDb.table('clients as c');
      // Bundle client scope: part of the query, so the count and the page agree.
      (await (await createClientScopeContext(trx, tenant, user)).narrowing('client', 'c')).apply(baseQuery);
      scopedDb.tenantJoin(baseQuery, 'users as u', 'c.account_manager_id', 'u.user_id', { type: 'left' });
      scopedDb.tenantJoinSubquery(baseQuery, buildDefaultClientLocationSubquery(trx, tenant), 'c.client_id', 'cl.client_id', {
        type: 'left',
        rootTenantColumn: 'c.tenant',
        joinedTenantColumn: 'cl.tenant',
        on(join) {
          join.andOn('cl.rn', '=', trx.raw('1'));
        },
      });

      if (statusFilter === 'active') {
        baseQuery = baseQuery.andWhere('c.is_inactive', false);
      } else if (statusFilter === 'inactive') {
        baseQuery = baseQuery.andWhere('c.is_inactive', true);
      } else if (!statusFilter && !includeInactive) {
        baseQuery = baseQuery.andWhere('c.is_inactive', false);
      }

      // Apply filters
      baseQuery = applyClientListIndexedSearchFilter(trx, baseQuery, tenant, user, searchTerm, searchPermissions);

      if (clientTypeFilter !== 'all') {
        baseQuery = baseQuery.where('c.client_type', clientTypeFilter);
      }

      if (lifecycleFilter !== 'all') {
        baseQuery = baseQuery.where('c.lifecycle_status', lifecycleFilter);
      }

      // Apply tag filter using new tag structure
      if (selectedTags && selectedTags.length > 0) {
        const tagSubquery = scopedDb.table('tag_mappings as tm')
          .select('tm.tagged_id');
        scopedDb.tenantJoin(tagSubquery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
        tagSubquery
          .where('tm.tagged_type', 'client')
          .whereIn('td.tag_text', selectedTags);
        baseQuery = baseQuery.whereIn('c.client_id', tagSubquery);
      }

      // The total is counted from the same scoped, filtered base (before the display-only join below).
      // It runs after the page read so a short first page can skip it.
      const countQuery = baseQuery.clone();

      // Get paginated clients with location data and default flag
      let clientsQuery = scopedDb
        .tenantJoin(baseQuery, 'tenant_companies as tc', 'c.client_id', 'tc.client_id', { type: 'left' })
        .select(
          // LEVERAGE: friction client-list-columns — the list select takes every clients column ('c.*'); callers share this query, so a list-only projection needs its own layer
          'c.*',
          'tc.is_default',
          trx.raw(`CASE WHEN u.first_name IS NOT NULL AND u.last_name IS NOT NULL THEN CONCAT(u.first_name, ' ', u.last_name) ELSE NULL END as account_manager_full_name`),
          'cl.phone as location_phone',
          'cl.phone_extension as location_phone_extension',
          'cl.country_code as location_country_code',
          'cl.email as location_email',
          'cl.address_line1',
          'cl.address_line2',
          'cl.city',
          'cl.state_province',
          'cl.postal_code',
          'cl.country_name'
        );

      // Apply sorting based on the column name
      if (sortBy) {
        // Map frontend column names to database column names
        const sortColumnMap: Record<string, string> = {
          'client_name': 'c.client_name',
          'client_type': 'c.client_type',
          'phone_no': 'cl.phone',
          'address': 'cl.address_line1',
          'account_manager_full_name': 'account_manager_full_name',
          'url': 'c.url',
          'created_at': 'c.created_at'
        };

        const sortColumn = sortColumnMap[sortBy] || 'c.client_name';
        // Validate sortDirection to prevent SQL injection
        const validSortDirection = sortDirection === 'desc' ? 'desc' : 'asc';

        // Use case-insensitive sorting with LOWER() function
        // This is compatible with both PostgreSQL and Citus distributed tables
        const textColumns = ['client_name', 'client_type', 'address', 'account_manager_full_name', 'url'];
        if (textColumns.includes(sortBy)) {
          // Using LOWER() is Citus-compatible and provides case-insensitive sorting
          clientsQuery = clientsQuery.orderByRaw(`LOWER(${sortColumn}) ${validSortDirection}`);
        } else {
          // Non-text columns use standard ordering (including created_at which is a timestamp)
          clientsQuery = clientsQuery.orderBy(sortColumn, validSortDirection);
        }
      } else {
        // Default case-insensitive sorting by client name
        clientsQuery = clientsQuery.orderByRaw('LOWER(c.client_name) asc');
      }

      const clients = await clientsQuery
        .limit(pageSize)
        .offset(offset);

      // A first page that is not full holds the whole scoped result, so its distinct ids are the total and
      // the count statement is skipped; a full first page, or any later page, counts as before.
      let totalCount: number;
      if (offset === 0 && pageSize > 0 && clients.length < pageSize) {
        totalCount = new Set(clients.map((client: { client_id: string }) => client.client_id)).size;
      } else {
        const countResult = await countQuery.countDistinct('c.client_id as count').first();
        totalCount = parseInt(countResult?.count as string || '0', 10);
      }

      return { clients, totalCount };
    });

    // Process clients to add logoUrl if requested
    let clientsWithLogos = result.clients as IClientWithLocation[];

    if (loadLogos && clientsWithLogos.length > 0) {
      const clientIds = clientsWithLogos.map((c: IClientWithLocation) => c.client_id);
      const logoUrlsMap = await getClientLogoUrlsBatchAsync(clientIds, tenant);

      clientsWithLogos = clientsWithLogos.map((client: IClientWithLocation) => ({
        ...client,
        properties: client.properties || {},
        logoUrl: logoUrlsMap.get(client.client_id) || null,
      }));
    } else {
      // If not loading logos, ensure logoUrl is null
      clientsWithLogos = clientsWithLogos.map((client: IClientWithLocation) => ({
        ...client,
        properties: client.properties || {},
        logoUrl: null,
      }));
    }

    return {
      clients: (billingVisible ? clientsWithLogos : clientsWithLogos.map(omitClientBillingColumns)) as IClient[],
      totalCount: result.totalCount,
      page,
      pageSize,
      totalPages: Math.ceil(result.totalCount / pageSize)
    };
  } catch (error) {
    console.error('Error fetching paginated clients:', error);
    throw error;
  }
});

export const getClientsWithBillingCycleRangePaginated = withAuth(async (
  user,
  { tenant },
  params: ClientPaginationParams & { dateRange?: BillingCycleDateRange }
): Promise<PaginatedClientsResponse> => {
  await assertMspPermission(user, 'client', 'read', 'Permission denied: Cannot read clients');

  const {
    page = 1,
    pageSize = 10,
    includeInactive = true,
    searchTerm,
    clientTypeFilter = 'all',
    loadLogos = true,
    statusFilter,
    selectedTags,
    sortBy = 'client_name',
    sortDirection = 'asc',
    dateRange
  } = params;

  const searchPermissions = await clientListSearchPermissions(user, searchTerm);
  const { knex: db } = await createTenantKnex();

  try {
    const offset = (page - 1) * pageSize;

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      let baseQuery = scopedDb.table('clients as c');
      // Bundle client scope: part of the query, so the count and the page agree.
      (await (await createClientScopeContext(trx, tenant, user)).narrowing('client', 'c')).apply(baseQuery);
      scopedDb.tenantJoin(baseQuery, 'users as u', 'c.account_manager_id', 'u.user_id', { type: 'left' });
      scopedDb.tenantJoinSubquery(baseQuery, buildDefaultClientLocationSubquery(trx, tenant), 'c.client_id', 'cl.client_id', {
        type: 'left',
        rootTenantColumn: 'c.tenant',
        joinedTenantColumn: 'cl.tenant',
        on(join) {
          join.andOn('cl.rn', '=', trx.raw('1'));
        },
      });

      if (statusFilter === 'active') {
        baseQuery = baseQuery.andWhere('c.is_inactive', false);
      } else if (statusFilter === 'inactive') {
        baseQuery = baseQuery.andWhere('c.is_inactive', true);
      } else if (!statusFilter && !includeInactive) {
        baseQuery = baseQuery.andWhere('c.is_inactive', false);
      }

      baseQuery = applyClientListIndexedSearchFilter(trx, baseQuery, tenant, user, searchTerm, searchPermissions);

      if (clientTypeFilter !== 'all') {
        baseQuery = baseQuery.where('c.client_type', clientTypeFilter);
      }

      if (selectedTags && selectedTags.length > 0) {
        const tagSubquery = scopedDb.table('tag_mappings as tm')
          .select('tm.tagged_id');
        scopedDb.tenantJoin(tagSubquery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
        tagSubquery
          .where('tm.tagged_type', 'client')
          .whereIn('td.tag_text', selectedTags);
        baseQuery = baseQuery.whereIn('c.client_id', tagSubquery);
      }

      if (dateRange?.from || dateRange?.to) {
        const billingCycleSubquery = tenantScopedTable(trx, 'client_billing_cycles as cbc', tenant)
          .select('cbc.client_id');

        if (dateRange?.from) {
          const rangeFrom = dateRange.from;
          billingCycleSubquery.andWhere(function() {
            this.whereNull('cbc.period_end_date')
              .orWhereRaw('cbc.period_end_date >= ?', [rangeFrom]);
          });
        }

        if (dateRange?.to) {
          billingCycleSubquery.andWhere('cbc.period_start_date', '<=', dateRange.to);
        }

        baseQuery = baseQuery.whereIn('c.client_id', billingCycleSubquery);
      }

      const countResult = await baseQuery.clone().countDistinct('c.client_id as count').first();
      const totalCount = parseInt(countResult?.count as string || '0', 10);

      let clientsQuery = scopedDb
        .tenantJoin(baseQuery, 'tenant_companies as tc', 'c.client_id', 'tc.client_id', { type: 'left' })
        .select(
          'c.*',
          'tc.is_default',
          trx.raw(`CASE WHEN u.first_name IS NOT NULL AND u.last_name IS NOT NULL THEN CONCAT(u.first_name, ' ', u.last_name) ELSE NULL END as account_manager_full_name`),
          'cl.phone as location_phone',
          'cl.phone_extension as location_phone_extension',
          'cl.country_code as location_country_code',
          'cl.email as location_email',
          'cl.address_line1',
          'cl.address_line2',
          'cl.city',
          'cl.state_province',
          'cl.postal_code',
          'cl.country_name'
        );

      if (sortBy) {
        const sortColumnMap: Record<string, string> = {
          'client_name': 'c.client_name',
          'client_type': 'c.client_type',
          'phone_no': 'cl.phone',
          'address': 'cl.address_line1',
          'account_manager_full_name': 'account_manager_full_name',
          'url': 'c.url',
          'created_at': 'c.created_at'
        };

        const sortColumn = sortColumnMap[sortBy] || 'c.client_name';
        const validSortDirection = sortDirection === 'desc' ? 'desc' : 'asc';

        const textColumns = ['client_name', 'client_type', 'address', 'account_manager_full_name', 'url'];
        if (textColumns.includes(sortBy)) {
          clientsQuery = clientsQuery.orderByRaw(`LOWER(${sortColumn}) ${validSortDirection}`);
        } else {
          clientsQuery = clientsQuery.orderBy(sortColumn, validSortDirection);
        }
      } else {
        clientsQuery = clientsQuery.orderByRaw('LOWER(c.client_name) asc');
      }

      const clients = await clientsQuery
        .limit(pageSize)
        .offset(offset);

      return { clients, totalCount };
    });

    let clientsWithLogos = result.clients as IClientWithLocation[];

    if (loadLogos && clientsWithLogos.length > 0) {
      const clientIds = clientsWithLogos.map((c: IClientWithLocation) => c.client_id);
      const logoUrlsMap = await getClientLogoUrlsBatchAsync(clientIds, tenant);

      clientsWithLogos = clientsWithLogos.map((client: IClientWithLocation) => ({
        ...client,
        properties: client.properties || {},
        logoUrl: logoUrlsMap.get(client.client_id) || null,
      }));
    } else {
      clientsWithLogos = clientsWithLogos.map((client: IClientWithLocation) => ({
        ...client,
        properties: client.properties || {},
        logoUrl: null,
      }));
    }

    return {
      clients: (await projectClientsForSubject(user, clientsWithLogos)) as IClient[],
      totalCount: result.totalCount,
      page,
      pageSize,
      totalPages: Math.ceil(result.totalCount / pageSize)
    };
  } catch (error) {
    console.error('Error fetching paginated clients with billing cycles:', error);
    throw error;
  }
});

export const validateClientDeletion = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<DeletionValidationResult> => {
  if (!await hasMspPermission(user, 'client', 'delete')) {
    return {
      canDelete: false,
      code: 'PERMISSION_DENIED',
      message: 'Permission denied: Cannot delete clients.',
      dependencies: [],
      alternatives: []
    };
  }

  const { knex: db } = await createTenantKnex();

  const client = await withTransaction(db, async (trx: Knex.Transaction) => {
    return await tenantScopedTable(trx, 'clients', tenant)
      .where({ client_id: clientId })
      .first();
  });

  if (!client) {
    return {
      canDelete: false,
      code: 'NOT_FOUND',
      message: 'Client not found.',
      dependencies: [],
      alternatives: []
    };
  }

  const isDefaultClient = await withTransaction(db, async (trx: Knex.Transaction) => {
    const tenantClient = await tenantScopedTable(trx, 'tenant_companies', tenant)
      .where({
        client_id: clientId,
        is_default: true
      })
      .first();
    return !!tenantClient;
  });

  if (isDefaultClient) {
    return {
      canDelete: false,
      code: 'IS_DEFAULT',
      message: 'Cannot delete the default client. Please set another client as default in General Settings first.',
      dependencies: [],
      alternatives: []
    };
  }

  const result = await preCheckDeletion('client', clientId);
  return tailorClientDeleteAlternatives(result, client.is_inactive);
});

// Tailor the generic "Mark as Inactive" alternative for client-specific UX:
// - drop it when the client is already inactive (no-op)
// - split into "Client Only" + "Client & Contacts" when active contacts exist
// Applied to both validateClientDeletion (precheck) and deleteClient (post-check)
// so dependency surfaces always get the right buttons.
function tailorClientDeleteAlternatives(
  result: DeletionValidationResult,
  clientIsInactive: boolean
): DeletionValidationResult {
  const contactDependency = result.dependencies.find((d) => d.type === 'contact');
  const hasContacts = (contactDependency?.count ?? 0) > 0;

  // A live seat arrangement refuses inactivation too, so it is not offered as the way out.
  const hasSeatArrangement = result.dependencies.some((d) => d.type === 'co_managed_seat_arrangement' && d.count > 0);

  const alternatives = result.alternatives.flatMap((alt) => {
    if (alt.action !== 'deactivate') return [alt];
    if (clientIsInactive || hasSeatArrangement) return [];
    if (hasContacts) {
      return [
        {
          action: 'deactivate_client_only',
          label: 'Client Only',
          description: 'Deactivate the client but leave its contacts active.',
          warning: alt.warning
        },
        { ...alt, label: 'Client & Contacts' }
      ];
    }
    return [alt];
  });

  return { ...result, alternatives };
}

export const deleteClient = withAuth(async (user, { tenant }, clientId: string): Promise<DeletionValidationResult & {
  success: boolean;
  deleted?: boolean;
  counts?: Record<string, number>;
}> => {
  if (!await hasMspPermission(user, 'client', 'delete')) {
    return {
      success: false,
      canDelete: false,
      code: 'PERMISSION_DENIED',
      message: 'Permission denied: Cannot delete clients',
      dependencies: [],
      alternatives: []
    };
  }

  try {
    const { knex: db } = await createTenantKnex();

    const client = await withTransaction(db, async (trx: Knex.Transaction) => {
      return await tenantScopedTable(trx, 'clients', tenant)
        .where({ client_id: clientId })
        .first();
    });

    if (!client) {
      return {
        success: false,
        canDelete: false,
        code: 'NOT_FOUND',
        message: 'Client not found.',
        dependencies: [],
        alternatives: []
      };
    }

    const isDefaultClient = await withTransaction(db, async (trx: Knex.Transaction) => {
      const tenantClient = await tenantScopedTable(trx, 'tenant_companies', tenant)
        .where({
          client_id: clientId,
          is_default: true
        })
        .first();
      return !!tenantClient;
    });

    if (isDefaultClient) {
      return {
        success: false,
        canDelete: false,
        code: 'IS_DEFAULT',
        message: 'Cannot delete the default client. Please set another client as default in General Settings first.',
        dependencies: [],
        alternatives: []
      };
    }

    const removeClient = async (trx: Knex.Transaction, tenantId: string) => {
      await deleteEntityTags(trx, clientId, 'client');

      // A knowledge base article restricted to this client loses the client, not the
      // restriction: it stays `restricted` with one fewer client — hidden — rather than
      // becoming readable by everyone. Deleted explicitly because a foreign key does not
      // act on its own on Citus.
      const deletedArticleRestrictions = await tenantScopedTable(trx, 'kb_article_clients', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (deletedArticleRestrictions > 0) {
        console.log(`Deleted ${deletedArticleRestrictions} knowledge base article client restrictions`);
      }

      const deletedTaxSettings = await tenantScopedTable(trx, 'client_tax_settings', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (deletedTaxSettings > 0) {
        console.log(`Deleted ${deletedTaxSettings} client tax settings records`);
      }

      const deletedTaxRates = await tenantScopedTable(trx, 'client_tax_rates', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (deletedTaxRates > 0) {
        console.log(`Deleted ${deletedTaxRates} client tax rate records`);
      }

      const deletedContracts = await tenantScopedTable(trx, 'client_contracts', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (deletedContracts > 0) {
        console.log(`Deleted ${deletedContracts} client contract records`);
      }

      const deletedBillingCycles = await tenantScopedTable(trx, 'client_billing_cycles', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (deletedBillingCycles > 0) {
        console.log(`Deleted ${deletedBillingCycles} client billing cycle records`);
      }

      const deletedBillingSettings = await tenantScopedTable(trx, 'client_billing_settings', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (deletedBillingSettings > 0) {
        console.log(`Deleted ${deletedBillingSettings} client billing settings records`);
      }

      // Billing profiles go after everything that references them — tax
      // settings, cycles, contracts, locations — and before the client itself.
      // A restrict-mode FK means a missed reference surfaces here rather than
      // leaving an orphan.
      // RMM organisations stay mapped to nothing; the client's maintenance
      // windows go with it. Neither foreign key acts on its own on Citus.
      await tenantScopedTable(trx, 'rmm_organization_mappings', tenantId)
        .where({ client_id: clientId })
        .update({ client_id: null, billing_profile_id: null, updated_at: new Date().toISOString() });
      await tenantScopedTable(trx, 'rmm_maintenance_windows', tenantId)
        .where({ client_id: clientId })
        .delete();

      const deletedBillingProfiles = await tenantScopedTable(trx, 'client_billing_profiles', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (deletedBillingProfiles > 0) {
        console.log(`Deleted ${deletedBillingProfiles} client billing profile records`);
      }

      if (isEnterprise) {
        const deletedPaymentCustomers = await tenantScopedTable(trx, 'client_payment_customers', tenantId)
          .where({ client_id: clientId })
          .delete();

        if (deletedPaymentCustomers > 0) {
          console.log(`Deleted ${deletedPaymentCustomers} client payment customer records`);
        }
      }

      const deletedLocations = await tenantScopedTable(trx, 'client_locations', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (deletedLocations > 0) {
        console.log(`Deleted ${deletedLocations} client location records`);
      }

      const clientRecord = await tenantScopedTable(trx, 'clients', tenantId)
        .where({ client_id: clientId })
        .select('notes_document_id')
        .first();

      if (clientRecord?.notes_document_id) {
        console.log(`Cleaning up notes document: ${clientRecord.notes_document_id}`);

        await tenantScopedTable(trx, 'document_block_content', tenantId)
          .where({ document_id: clientRecord.notes_document_id })
          .delete();

        await tenantScopedTable(trx, 'document_associations', tenantId)
          .where({ document_id: clientRecord.notes_document_id })
          .delete();

        await tenantScopedTable(trx, 'documents', tenantId)
          .where({ document_id: clientRecord.notes_document_id })
          .delete();
      }

      await cleanupEntraReferencesBeforeClientDelete(trx, tenantId, clientId);

      // Client-scoped checklist and ticket templates are deactivated and detached first (no SET NULL on Citus).
      await deactivateClientScopedChecklistTemplates(trx, tenantId, clientId);
      await deactivateClientScopedTicketTemplates(trx, tenantId, clientId);

      const deleted = await tenantScopedTable(trx, 'clients', tenantId)
        .where({ client_id: clientId })
        .delete();

      if (!deleted || deleted === 0) {
        throw new Error('Client record not found or could not be deleted');
      }
    };
    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      // Billing writers lock billing, then reference the client. Deletion locks
      // the client row, so it must take the billing lock first or they deadlock.
      await lockTenantBilling(trx, tenant);
      return deleteEntityWithValidation('client', clientId, trx, tenant, removeClient);
    });

    const counts = result.dependencies.reduce<Record<string, number>>((acc, dependency) => {
      acc[dependency.type] = dependency.count;
      return acc;
    }, {});

    const tailored = tailorClientDeleteAlternatives(result, client.is_inactive);
    if (result.deleted) {
      const occurredAt = new Date().toISOString();
      await publishNonCatalogWorkflowEvent({
        eventType: 'CLIENT_DELETED',
        payload: {
          clientId,
          deletedByUserId: user.user_id,
          deletedAt: occurredAt,
        },
        ctx: {
          tenantId: tenant,
          occurredAt,
          actor: maybeUserActor(user),
        },
        idempotencyKey: `client_deleted:${clientId}:${occurredAt}`,
      });
    }

    return {
      ...tailored,
      deleted: result.deleted,
      success: result.deleted === true,
      counts
    };
  } catch (error) {
    console.error('Error deleting client:', error);
    return {
      success: false,
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message: await clientActionMessageFrom(error, 'Failed to delete client'),
      dependencies: [],
      alternatives: []
    };
  }
});

export const exportClientsToCSV = withAuth(async (user, { tenant }, clients: IClient[]): Promise<string | ClientUpdateActionError> => {
  try {
    await assertMspPermission(user, 'client', 'read', 'Permission denied: Cannot export clients');
  } catch (error) {
    const expected = updateClientExpectedErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex } = await createTenantKnex();

  const exportData = await withTransaction(knex, async (trx: Knex.Transaction) => {
    // The browser names WHICH clients to export; it is never trusted for WHAT they contain or whether the caller
    // may read them. Re-read the requested clients through the same narrowed client query the list uses: an id
    // outside the caller's client scope (or one that does not exist) is dropped, and every exported value comes
    // from the database. Rows keep the order the caller asked for.
    const requestedIds = Array.from(new Set(
      (Array.isArray(clients) ? clients : [])
        .map((client) => client?.client_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ));
    const readableQuery = tenantDb(trx, tenant).table('clients as c').whereIn('c.client_id', requestedIds);
    (await (await createClientScopeContext(trx, tenant, user)).narrowing('client', 'c')).apply(readableQuery);
    const readableRows: IClient[] = requestedIds.length > 0 ? await readableQuery.select('c.*') : [];
    const readableById = new Map(readableRows.map((row) => [row.client_id, row]));
    const exportClients = requestedIds
      .map((id) => readableById.get(id))
      .filter((client): client is IClient => Boolean(client));

    // Fetch location data for the readable clients
    const clientIds = exportClients.map(c => c.client_id);
    const locations = await tenantScopedTable(trx, 'client_locations', tenant)
      .whereIn('client_id', clientIds)
      .andWhere('is_default', true);

    // Create a map of client_id to location
    const locationMap = new Map();
    locations.forEach((loc: { client_id: string }) => {
      locationMap.set(loc.client_id, loc);
    });

    // Fetch tags for all clients
    const { findTagsByEntityIds, isTagActionError: isImportedTagActionError } = await import('@alga-psa/tags/actions');
    const tags = await findTagsByEntityIds(clientIds, 'client');
    const safeTags = isImportedTagActionError(tags) ? [] : tags;
    if (isImportedTagActionError(tags)) {
      console.warn('[exportClientsToCSV] Failed to load client tags:', tags);
    }

    // Create a map of client_id to tags
    const tagMap = new Map<string, string[]>();
    safeTags.forEach(tag => {
      if (!tagMap.has(tag.tagged_id)) {
        tagMap.set(tag.tagged_id, []);
      }
      tagMap.get(tag.tagged_id)!.push(tag.tag_text);
    });

    // Prepare export data with location fields
    return exportClients.map(client => {
      const location = locationMap.get(client.client_id) || {};
      const clientTags = tagMap.get(client.client_id) || [];
      const tagNames = clientTags.join(', ');

      return {
        client_name: client.client_name,
        website: client.url || '',
        client_type: client.client_type || 'company',
        is_inactive: client.is_inactive ? 'true' : 'false',
        notes: client.notes || '',
        client_since: toClientSinceDate(client.client_since) || '',
        tags: tagNames,
        // Location fields
        location_name: location.location_name || '',
        email: location.email || '',
        phone_number: location.phone || '',
        address_line1: location.address_line1 || '',
        address_line2: location.address_line2 || '',
        city: location.city || '',
        state_province: location.state_province || '',
        postal_code: location.postal_code || '',
        country: location.country_name || ''
      };
    });
  });

  const fields = [
    'client_name',
    'website',
    'client_type',
    'is_inactive',
    'notes',
    'client_since',
    'tags',
    'location_name',
    'email',
    'phone_number',
    'address_line1',
    'address_line2',
    'city',
    'state_province',
    'postal_code',
    'country'
  ];

  return unparseCSV(exportData, fields);
});

export async function generateClientCSVTemplate(): Promise<string> {
  // Create template with Alice in Wonderland themed sample data
  const templateData = [
    {
      client_name: 'Mad Hatter Tea Client',
      website: 'https://madhatterteaclient.com',
      client_type: 'company',
      is_inactive: 'false',
      notes: 'Specializes in unbirthday party supplies and premium tea blends',
      client_since: '2015-06-01',
      tags: 'Tea, Party Planning, Whimsical',
      location_name: 'The Tea Party Table',
      email: 'hatter@teaparty.wonderland',
      phone_number: '+1 212-555-0106',
      phone_extension: '300',
      address_line1: '6 Impossible Things Lane',
      address_line2: 'Before Breakfast Suite',
      city: 'Wonderland',
      state_province: 'Fantasy',
      postal_code: 'WL001',
      country: 'United States'
    }
  ];

  const fields = [
    'client_name',
    'website',
    'client_type',
    'is_inactive',
    'notes',
    'client_since',
    'tags',
    'location_name',
    'email',
    'phone_number',
    'phone_extension',
    'address_line1',
    'address_line2',
    'city',
    'state_province',
    'postal_code',
    'country'
  ];

  return unparseCSV(templateData, fields);
}

export const getAllClientIds = withAuth(async (user, { tenant }, params: {
  statusFilter?: 'all' | 'active' | 'inactive';
  searchTerm?: string;
  clientTypeFilter?: 'all' | 'company' | 'individual';
  selectedTags?: string[];
} = {}): Promise<string[] | ClientUpdateActionError> => {
  try {
    await assertMspPermission(user, 'client', 'read', 'Permission denied: Cannot read clients');
  } catch (error) {
    const expected = updateClientExpectedErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex: db } = await createTenantKnex();

  const {
    statusFilter = 'all',
    searchTerm,
    clientTypeFilter = 'all',
    selectedTags
  } = params;

  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // Build the base query - same filtering logic as getAllClientsPaginated
      const scopedDb = tenantDb(trx, tenant);
      let baseQuery = scopedDb.table('clients as c');
      // Bundle client scope: part of the query, so the count and the page agree.
      (await (await createClientScopeContext(trx, tenant, user)).narrowing('client', 'c')).apply(baseQuery);

      // Join with locations for search if needed
      if (searchTerm) {
        baseQuery = scopedDb.tenantJoin(baseQuery, 'client_locations as cl', 'c.client_id', 'cl.client_id', {
          type: 'left',
          on: (join) => {
            join.andOn('cl.is_default', '=', trx.raw('true'));
          },
        });
      }

      // Apply status filter
      if (statusFilter === 'active') {
        baseQuery = baseQuery.andWhere('c.is_inactive', false);
      } else if (statusFilter === 'inactive') {
        baseQuery = baseQuery.andWhere('c.is_inactive', true);
      }

      // Apply search filter
      if (searchTerm) {
        baseQuery = baseQuery.where(function() {
          this.where('c.client_name', 'ilike', `%${searchTerm}%`)
              .orWhere('cl.phone', 'ilike', `%${searchTerm}%`)
              .orWhere('cl.address_line1', 'ilike', `%${searchTerm}%`)
              .orWhere('cl.address_line2', 'ilike', `%${searchTerm}%`)
              .orWhere('cl.city', 'ilike', `%${searchTerm}%`);
        });
      }

      // Apply client type filter
      if (clientTypeFilter !== 'all') {
        baseQuery = baseQuery.where('c.client_type', clientTypeFilter);
      }

      // Apply tag filter using new tag structure
      if (selectedTags && selectedTags.length > 0) {
        const tagQuery = scopedDb.table('tag_mappings as tm').select('tm.tagged_id');
        scopedDb.tenantJoin(tagQuery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
        tagQuery
          .where('tm.tagged_type', 'client')
          .whereIn('td.tag_text', selectedTags);
        baseQuery = baseQuery.whereIn('c.client_id', tagQuery);
      }

      // Get all client IDs
      const clients: Array<{ client_id: string }> = await baseQuery.select({ client_id: 'c.client_id' });
      return clients.map(c => c.client_id);
    });
  } catch (error) {
    console.error('Error fetching all client IDs:', error);
    throw error;
  }
});

export const checkExistingClients = withAuth(async (
  user,
  { tenant },
  clientNames: string[]
): Promise<IClient[] | ClientUpdateActionError> => {
  try {
    await assertMspPermission(user, 'client', 'read', 'Permission denied: Cannot read clients');
  } catch (error) {
    const expected = updateClientExpectedErrorFrom(error);
    if (expected) return expected;
    throw error;
  }

  const { knex: db } = await createTenantKnex();

  const existingClients = await withTransaction(db, async (trx: Knex.Transaction) => {
    return await tenantScopedTable(trx, 'clients', tenant)
      .select('*')
      .whereIn('client_name', clientNames)
  });

  return projectClientsForSubject(user, existingClients);
});

/**
 * Resolve client names (exact, case-sensitive match) to ids. Used by the contacts CSV import so it
 * never needs the whole client list. Returns `{ client_id, client_name }` only.
 */
export const findClientsByNames = withAuth(async (
  user,
  { tenant },
  names: string[]
): Promise<Array<{ client_id: string; client_name: string }>> => {
  await assertMspPermission(user, 'client', 'read', 'Permission denied: Cannot read clients');

  const distinctNames = Array.from(new Set((names ?? []).filter((name) => typeof name === 'string' && name.length > 0)));
  if (distinctNames.length === 0) return [];

  const { knex: db } = await createTenantKnex();
  return await withTransaction(db, async (trx: Knex.Transaction) => {
    return await tenantScopedTable(trx, 'clients', tenant)
      .select('client_id', 'client_name')
      .whereIn('client_name', distinctNames);
  });
});

export interface ImportClientResult {
  success: boolean;
  message: string;
  warnings?: string[];
  client?: IClient;
  originalData: Record<string, any>;
  skipped?: boolean;
}

function clientImportFailureResults(
  clientsData: Array<Record<string, any>> | null | undefined,
  message: string
): ImportClientResult[] {
  const rows = clientsData && clientsData.length > 0 ? clientsData : [{}];
  return rows.map((originalData) => ({
    success: false,
    message,
    originalData,
  }));
}

/**
 * CSV import writes clients directly (not through createClient/updateClient), so it reports its own
 * lifecycle events. Publishing waits for the row's transaction to commit.
 */
function queueImportedClientEvents(
  trx: Knex.Transaction,
  tenant: string,
  userId: string,
  change: { created: true; after: IClient } | { created: false; before: IClient; after: IClient; updatedFieldKeys: string[] },
): void {
  const occurredAt = new Date().toISOString();
  const actor = maybeUserActor({ user_id: userId });
  const clientId = change.after.client_id;
  const ctx = { tenantId: tenant, occurredAt, actor };

  // `in` narrows the union regardless of strictNullChecks (the ee tsconfig is non-strict).
  if (!('before' in change)) {
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_CREATED',
      payload: buildClientCreatedPayload({
        clientId,
        clientName: change.after.client_name,
        createdByUserId: userId,
        createdAt: occurredAt,
        status: change.after.is_inactive ? 'inactive' : 'active',
      }),
      ctx,
      idempotencyKey: `client_created:${clientId}`,
    }), `CLIENT_CREATED client=${clientId}`);
    return;
  }

  if (!change.before.is_inactive && change.after.is_inactive) {
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_ARCHIVED',
      payload: buildClientArchivedPayload({ clientId, archivedByUserId: userId, archivedAt: occurredAt }),
      ctx,
      idempotencyKey: `client_archived:${clientId}:${occurredAt}`,
    }), `CLIENT_ARCHIVED client=${clientId}`);
  }

  const updatedPayload = buildClientUpdatedPayload({
    clientId,
    before: change.before as any,
    after: change.after as any,
    updatedFieldKeys: change.updatedFieldKeys,
    updatedAt: occurredAt,
  });
  if (((updatedPayload as any).updatedFields ?? []).length) {
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_UPDATED',
      payload: updatedPayload,
      ctx,
      idempotencyKey: `client_updated:${clientId}:${occurredAt}`,
    }), `CLIENT_UPDATED client=${clientId}`);
  }
}

export const importClientsFromCSV = withAuth(async (
  user,
  { tenant },
  clientsData: Array<Record<string, any>>,
  updateExisting: boolean = false
): Promise<ImportClientResult[]> => {
  if (!await hasMspPermission(user, 'client', 'create')) {
    return clientImportFailureResults(clientsData, 'Permission denied: Cannot create clients');
  }

  if (updateExisting && !await hasMspPermission(user, 'client', 'update')) {
    return clientImportFailureResults(clientsData, 'Permission denied: Cannot update clients');
  }

  const results: ImportClientResult[] = [];
  const { knex: db } = await createTenantKnex();

  // Resolve the tenant's configured default currency once for the whole import so new
  // clients adopt it instead of inserting null (which downstream resolves to 'USD').
  const tenantDefaultBillingSettings = await tenantScopedTable(db, 'default_billing_settings', tenant)
    .select('default_currency_code')
    .first();
  const tenantDefaultCurrencyCode = tenantDefaultBillingSettings?.default_currency_code || 'USD';

  const terms = clientsData.some(row => String(row.payment_terms ?? '').trim())
    ? await listPaymentTerms(db, tenant) : [];

  type ImportCountry = { code: string; name: string };
  const countries = await tenantScopedTable(db, 'countries', tenant)
    .where({ is_active: true })
    .select('code', 'name') as ImportCountry[];
  const countriesByCode = new Map<string, ImportCountry>(
    countries.map((country) => [country.code.toUpperCase(), country]),
  );
  const countriesByName = new Map<string, ImportCountry>(
    countries.map((country) => [country.name.trim().toLowerCase(), country]),
  );

  // A row that names no country adopts the tenant's own country, and only then US.
  const tenantDefaultCountry = await resolveTenantDefaultCountry(db, tenant);
  const fallbackCountry = (tenantDefaultCountry
    ? countriesByCode.get(tenantDefaultCountry.code.toUpperCase())
    : undefined)
    ?? countriesByCode.get('US');

  const resolveRowCountry = (row: Record<string, any>): ImportCountry => {
    const rawCode = String(row.country_code ?? '').trim();
    const rawName = String(row.country ?? '').trim();
    const country = (rawCode ? countriesByCode.get(rawCode.toUpperCase()) : undefined)
      ?? (rawName ? countriesByName.get(rawName.toLowerCase()) : undefined)
      ?? (!rawCode && !rawName ? fallbackCountry : undefined);

    if (!country) {
      throw new Error(`Unknown country: ${rawCode || rawName}`);
    }

    return country;
  };

  const parseCsvBoolean = parseClientCsvBoolean;

  const hasLocationData = (row: Record<string, any>): boolean =>
    Boolean(row.email || row.phone_number || row.address_line1 || row.city || row.location_name);

  const locationFieldsFromRow = (
    row: Record<string, any>,
    country: { code: string; name: string },
  ) => ({
    location_name: row.location_name || 'Main Office',
    address_line1: row.address_line1 || '',
    address_line2: row.address_line2 || '',
    city: row.city || '',
    state_province: row.state_province || '',
    postal_code: row.postal_code || '',
    country_code: country.code,
    country_name: country.name,
    phone: row.phone_number || '',
    phone_extension: row.phone_extension || '',
    email: row.email || ''
  });

  // Each row gets its own transaction: a failed row rolls back alone instead of
  // aborting a shared transaction and taking every later row down with it.
  // LEVERAGE: pattern csv-import-row-isolation — tickets importer solves the same problem with savepoints (ticketImportActions safeInsert); contacts/phase-tasks/xero importers still share one abortable transaction
  for (const clientData of clientsData) {
    try {
      if (!clientData.client_name) {
        throw new Error('Client name is required');
      }

      const rowCountry = resolveRowCountry(clientData);
      const normalizedPhone = normalizePhone(clientData.phone_number, {
        defaultCountry: rowCountry.code,
        extension: clientData.phone_extension,
      });
      if (normalizedPhone.error) {
        throw new Error(
          normalizedPhone.error === 'extensionInvalid'
            ? 'Please enter a valid phone extension'
            : 'Please enter a valid phone number',
        );
      }
      clientData.phone_number = normalizedPhone.value;
      clientData.phone_extension = normalizedPhone.extension;

      // Same structural authority as the server actions and the REST API, applied
      // per row so one bad row cannot take the import down with it.
      const rowStructural = parseSubmittedFields(clientCoreFieldsSchema, {
        client_name: clientData.client_name,
        url: clientData.website || clientData.url,
        email: clientData.email,
        phone_no: clientData.phone_number
      });
      if (!rowStructural.success) {
        throw new Error(rowStructural.error ?? 'Invalid client data');
      }

      // Store the normalized values, not the raw CSV cells.
      const normalizedRow = rowStructural.data ?? {};
      clientData.client_name = normalizedRow.client_name ?? clientData.client_name;
      if (normalizedRow.url !== undefined) {
        clientData.url = normalizedRow.url;
        clientData.website = normalizedRow.url;
      }
      if (normalizedRow.email !== undefined) {
        clientData.email = normalizedRow.email;
      }
      if (normalizedRow.phone_no !== undefined) {
        clientData.phone_number = normalizedRow.phone_no;
      }

      // Bulk migration is how tenure actually arrives, so a date the source
      // exported in another shape fails this row by itself rather than landing
      // in the column as garbage or vanishing silently.
      const clientSince = toClientSinceDate(clientData.client_since);
      if (clientSince === undefined) {
        throw new Error(CLIENT_SINCE_FORMAT_MESSAGE);
      }

      let savedClient: IClient | undefined;
      let created = false;
      let skipped = false;
      const rawTerm = String(clientData.payment_terms ?? '').trim();
      const key = rawTerm.toLowerCase();
      let termId = terms.find(term => term.id === key)?.id
        ?? terms.find(term => term.name.toLowerCase() === key)?.id;

      await withTransaction(db, async (trx: Knex.Transaction) => {
        const existingClient = await tenantScopedTable(trx, 'clients', tenant)
          .where({ client_name: clientData.client_name })
          .first();

        if (existingClient && !updateExisting) {
          skipped = true;
          return;
        }

        // The catalog may have changed since the batch started. Lock the active
        // assignment for this row, ignoring a term archived in the meantime.
        if (termId) {
          try {
            await assertPaymentTermAssignment(trx, tenant, termId);
          } catch (error) {
            if (!(error instanceof InvalidPaymentTermError)) throw error;
            termId = undefined;
          }
        }

        if (existingClient) {
          // Map CSV fields onto real clients columns only — location data lives
          // in client_locations, and tenant must never be part of the SET list.
          const updateData: Record<string, any> = {
            updated_at: new Date().toISOString()
          };
          if (termId) updateData.payment_terms = termId;
          if (clientData.website !== undefined || clientData.url !== undefined) {
            updateData.url = clientData.website || clientData.url || '';
          }
          if (clientData.client_type !== undefined) {
            updateData.client_type = normalizeClientType(clientData.client_type);
          }
          if (clientData.is_inactive !== undefined) {
            updateData.is_inactive = parseCsvBoolean(clientData.is_inactive);
          }
          if (clientData.is_tax_exempt !== undefined) {
            updateData.is_tax_exempt = parseCsvBoolean(clientData.is_tax_exempt);
          }
          if (clientData.auto_invoice !== undefined) {
            updateData.auto_invoice = parseCsvBoolean(clientData.auto_invoice);
          }
          if (clientData.notes !== undefined) {
            updateData.notes = clientData.notes || '';
          }
          if (clientData.credit_limit !== undefined && clientData.credit_limit !== null && clientData.credit_limit !== '') {
            updateData.credit_limit = Number(clientData.credit_limit);
          }
          if (clientData.account_manager_id !== undefined) {
            updateData.account_manager_id = clientData.account_manager_id === '' ? null : clientData.account_manager_id;
          }
          // Mapped-but-empty clears the date back to the created_at fallback;
          // an unmapped column leaves whatever is already stored alone.
          if (clientData.client_since !== undefined) {
            updateData.client_since = clientSince;
          }

          // LEVERAGE: pattern client-inactive-write — every clients.is_inactive write asks the seat arrangement guard in its transaction
          await assertClientPatchKeepsSeatArrangement(trx, tenant, existingClient.client_id, updateData);
          [savedClient] = await tenantScopedTable(trx, 'clients', tenant)
            .where({ client_id: existingClient.client_id })
            .update(updateData)
            .returning('*');
          queueImportedClientEvents(trx, tenant, user.user_id, {
            created: false,
            before: existingClient as IClient,
            after: savedClient as IClient,
            updatedFieldKeys: Object.keys(updateData),
          });

          if (hasLocationData(clientData)) {
            const defaultLocation = await tenantScopedTable(trx, 'client_locations', tenant)
              .where({ client_id: existingClient.client_id, is_default: true })
              .first();

            if (defaultLocation) {
              const [updatedLocation] = await tenantScopedTable(trx, 'client_locations', tenant)
                .where({ location_id: defaultLocation.location_id })
                .update({
                  ...locationFieldsFromRow(clientData, rowCountry),
                  updated_at: new Date().toISOString()
                })
                .returning('*');
              queueClientLocationUpdated(trx, tenant, defaultLocation, updatedLocation, { actorUserId: user.user_id });
            } else {
              const [insertedLocation] = await tenantScopedTable(trx, 'client_locations', tenant).insert({
                location_id: trx.raw('gen_random_uuid()'),
                client_id: existingClient.client_id,
                tenant: tenant,
                ...locationFieldsFromRow(clientData, rowCountry),
                is_default: true,
                is_billing_address: true,
                is_shipping_address: true,
                is_active: true,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
              }).returning('*');
              queueClientLocationCreated(trx, tenant, insertedLocation, { actorUserId: user.user_id });
            }
          }
        } else {
          created = true;

          // Create new client with synchronized website fields
          const properties = clientData.properties ? { ...clientData.properties } : {};
          const url = clientData.url || '';

          // Sync website and url fields
          if (properties.website && !url) {
            // If only properties.website exists, use it for url
            clientData.url = properties.website;
          } else if (url && !properties.website) {
            // If only url exists, use it for properties.website
            properties.website = url;
          }

          const clientToCreate = {
            client_name: clientData.client_name,
            url: clientData.website || clientData.url || '',
            is_inactive: parseCsvBoolean(clientData.is_inactive),
            is_tax_exempt: clientData.is_tax_exempt || false,
            client_type: normalizeClientType(clientData.client_type),
            tenant: tenant,
            properties: properties,
            account_manager_id: clientData.account_manager_id === '' ? null : clientData.account_manager_id,
            payment_terms: termId ?? '',
            billing_cycle: clientData.billing_cycle || 'monthly',
            credit_limit: clientData.credit_limit || 0,
            preferred_payment_method: clientData.preferred_payment_method || '',
            auto_invoice: clientData.auto_invoice || false,
            invoice_delivery_method: clientData.invoice_delivery_method || '',
            region_code: clientData.region_code || null,
            default_currency_code: clientData.default_currency_code || undefined,
            tax_id_number: clientData.tax_id_number || '',
            tax_exemption_certificate: clientData.tax_exemption_certificate || '',
            notes: clientData.notes || '',
            client_since: clientSince,
          };

          // Imported rows get the same defaults as a hand-created client; the
          // batch's currency lookup is passed through so it is not repeated per row.
          savedClient = await createClientWithDefaults(trx, tenant, clientToCreate as CreateClientWithDefaultsData, {
            defaultCurrencyCode: tenantDefaultCurrencyCode,
          });
          queueImportedClientEvents(trx, tenant, user.user_id, { created: true, after: savedClient as IClient });

          if (hasLocationData(clientData)) {
            const [insertedLocation] = await tenantScopedTable(trx, 'client_locations', tenant).insert({
              location_id: trx.raw('gen_random_uuid()'),
              client_id: savedClient!.client_id,
              tenant: tenant,
              ...locationFieldsFromRow(clientData, rowCountry),
              is_default: true,
              is_billing_address: true,
              is_shipping_address: true,
              is_active: true,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            }).returning('*');
            queueClientLocationCreated(trx, tenant, insertedLocation, { actorUserId: user.user_id });
          }
        }
      });

      if (skipped) {
        results.push({
          success: false,
          skipped: true,
          message: `Client with name ${clientData.client_name} already exists`,
          originalData: clientData
        });
        continue;
      }

      // Imported clients announce themselves exactly as hand-created ones do,
      // after the row commits so a subscriber cannot read a rolled-back client.
      if (created && savedClient) {
        const createdAt = savedClient.created_at ?? new Date().toISOString();
        await publishWorkflowEvent({
          eventType: 'CLIENT_CREATED',
          payload: buildClientCreatedPayload({
            clientId: savedClient.client_id,
            clientName: savedClient.client_name,
            createdByUserId: user.user_id,
            createdAt,
            status: (savedClient as any)?.properties?.status ?? (savedClient.is_inactive ? 'inactive' : 'active'),
          }),
          ctx: {
            tenantId: tenant,
            occurredAt: createdAt,
            actor: maybeUserActor(user),
          },
          idempotencyKey: `client_created:${savedClient.client_id}`,
        });
      }

      // Tags run after the row commits: createTag opens its own connection, so
      // creating them inside the transaction would leak tags for rolled-back rows.
      if (savedClient && clientData.tags) {
        try {
          const tagTexts = clientData.tags.split(',').map((tag: string) => tag.trim()).filter((tag: string) => tag);
          const existingTags = created ? [] : await findTagsByEntityId(savedClient.client_id, 'client');
          const existingTagTexts = new Set(existingTags.map((tag): string => tag.tag_text.toLowerCase()));
          for (const tagText of tagTexts) {
            if (existingTagTexts.has(tagText.toLowerCase())) {
              continue;
            }
            await createTag({
              tag_text: tagText,
              tagged_id: savedClient.client_id,
              tagged_type: 'client',
              created_by: user.user_id
            });
          }
        } catch (tagError) {
          console.error('Failed to create tags during CSV import:', tagError);
          // Don't fail the client import if tag creation fails
        }
      }

      const warning = rawTerm && !termId ? await localizeActionError({
        actionError: `Ignored unknown payment term “${rawTerm}”.`,
        messageKey: 'msp/clients:errors.billingProfile.ignoredPaymentTerm',
        messageParams: { value: rawTerm },
      }) : undefined;
      results.push({
        success: true,
        message: created ? 'Client created' : 'Client updated',
        ...(warning && { warnings: [warning.actionError] }),
        client: savedClient,
        originalData: clientData
      });
    } catch (error) {
      console.error('Error processing client:', clientData, error);
      results.push({
        success: false,
        message: error instanceof InvalidPaymentTermError
          ? await clientActionMessageFrom(error, error.message)
          : error instanceof Error ? error.message : 'Unknown error occurred',
        originalData: clientData
      });
    }
  }

  return results;
});

// Paths that render a client logo somewhere; refreshed after every logo change.
const revalidateClientLogoPaths = (clientId: string) => {
  revalidatePath(`/client-portal/client-settings`);
  revalidatePath(`/clients/${clientId}`);
  revalidatePath(`/msp/clients/${clientId}`);
  revalidatePath(`/msp/clients`);
  revalidatePath(`/settings/general`);
  revalidatePath('/'); // Main dashboard that might show client info
};

export const uploadClientLogo = withAuth(async (
  user,
  { tenant },
  clientId: string,
  formData: FormData
): Promise<{ success: boolean; message?: string; imageUrl?: string | null; wideImageUrl?: string | null }> => {
  const file = formData.get('logo') as File;
  if (!file) {
    return { success: false, message: 'No logo file provided' };
  }

  if (!await hasMspOrClientPortalOwnClientPermission(user, tenant, clientId, 'client', 'update')) {
    return { success: false, message: 'Permission denied: Cannot update client logo' };
  }

  let crop: LogoCropRect | null;
  try {
    crop = parseLogoCrop(formData.get('crop'));
  } catch (error) {
    return { success: false, message: error instanceof Error ? error.message : 'Invalid logo crop' };
  }

  try {
    // A wordmark arrives with the square zone to show in avatars; the full
    // image is kept as the 'wide' variant for the client page and invoices.
    const result = await uploadEntityImage(
      'client',
      clientId,
      file,
      user.user_id,
      tenant,
      undefined,
      true,
      'default',
      { crop: crop ?? undefined, sourceVariant: 'wide' }
    );

    if (!result.success) {
      return { success: false, message: result.message };
    }

    revalidateClientLogoPaths(clientId);

    console.log(`[uploadClientLogo] Upload process finished successfully for client ${clientId}. Returning URL: ${result.imageUrl}`);
    return { success: true, imageUrl: result.imageUrl, wideImageUrl: result.sourceImageUrl ?? null };
  } catch (error) {
    console.error('[uploadClientLogo] Error during upload process:', error);
    const message = await clientActionMessageFrom(error, 'Failed to upload client logo');
    return { success: false, message };
  }
});

/**
 * Cuts a new square mark from the stored wide logo, so the zone shown in
 * avatars can be adjusted without uploading the file again.
 */
export const recropClientLogo = withAuth(async (
  user,
  { tenant },
  clientId: string,
  crop: LogoCropRect
): Promise<{ success: boolean; message?: string; imageUrl?: string | null }> => {
  if (!await hasMspOrClientPortalOwnClientPermission(user, tenant, clientId, 'client', 'update')) {
    return { success: false, message: 'Permission denied: Cannot update client logo' };
  }

  let validCrop: LogoCropRect | null;
  try {
    validCrop = parseLogoCrop(crop);
  } catch (error) {
    return { success: false, message: error instanceof Error ? error.message : 'Invalid logo crop' };
  }
  if (!validCrop) {
    return { success: false, message: 'No crop provided' };
  }

  try {
    const result = await recropEntityLogo('client', clientId, user.user_id, tenant, {
      sourceVariant: 'wide',
      targetVariant: 'default',
      crop: validCrop,
    });

    if (!result.success) {
      return { success: false, message: result.message };
    }

    revalidateClientLogoPaths(clientId);
    return { success: true, imageUrl: result.imageUrl };
  } catch (error) {
    console.error('[recropClientLogo] Error during recrop:', error);
    const message = await clientActionMessageFrom(error, 'Failed to update client logo');
    return { success: false, message };
  }
});

export const deleteClientLogo = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<{ success: boolean; message?: string }> => {
  if (!await hasMspOrClientPortalOwnClientPermission(user, tenant, clientId, 'client', 'update')) {
    return { success: false, message: 'Permission denied: Cannot delete client logo' };
  }

  try {
    console.log(`[deleteClientLogo] Starting deletion process for client ${clientId}, tenant: ${tenant}`);
    // The mark and the wordmark it was cut from go together.
    const result = await deleteEntityImage('client', clientId, user.user_id, tenant);
    console.log(`[deleteClientLogo] deleteEntityImage result:`, result);

    if (!result.success) {
      return { success: false, message: result.message };
    }

    const wideResult = await deleteEntityImage('client', clientId, user.user_id, tenant, undefined, 'wide');
    if (!wideResult.success) {
      return { success: false, message: wideResult.message };
    }

    revalidateClientLogoPaths(clientId);

    console.log(`[deleteClientLogo] Deletion process finished successfully for client ${clientId}.`);
    return { success: true };
  } catch (error) {
    console.error('Error deleting client logo:', error);
    const message = await clientActionMessageFrom(error, 'Failed to delete client logo');
    return { success: false, message };
  }
});

/**
 * Deactivate all active contacts for a client
 */
export const deactivateClientContacts = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<{ success: boolean; contactsDeactivated: number; message?: string }> => {
  if (!await hasMspPermission(user, 'contact', 'update')) {
    return { success: false, contactsDeactivated: 0, message: 'Permission denied: Cannot update contacts. Please contact your administrator if you need additional access.' };
  }

  const { knex } = await createTenantKnex();

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      // Get all active contact IDs for this client
      const activeContacts = await db.table('contacts')
        .select('contact_name_id')
        .where({ client_id: clientId, is_inactive: false });

      const contactIds = activeContacts.map((c: { contact_name_id: string }) => c.contact_name_id);

      if (contactIds.length === 0) {
        return { contactsDeactivated: 0 };
      }

      // Deactivate all contacts (contact.deactivated per contact, queued for after commit)
      await trackContactUpdates(trx, tenant, contactIds, ['is_inactive'], () =>
        db.table('contacts')
          .where({ client_id: clientId, is_inactive: false })
          .update({ is_inactive: true }),
        { actorUserId: user.user_id });

      // Deactivate all users associated with these contacts
      await db.table('users')
        .whereIn('contact_id', contactIds)
        .andWhere({ user_type: 'client' })
        .update({ is_inactive: true });

      return { contactsDeactivated: contactIds.length };
    });

    revalidatePath(`/msp/clients/${clientId}`);
    revalidatePath(`/msp/contacts`);

    return { success: true, contactsDeactivated: result.contactsDeactivated };
  } catch (error) {
    console.error('Error deactivating client contacts:', error);
    const message = await clientActionMessageFrom(error, 'Failed to deactivate client contacts');
    return { success: false, contactsDeactivated: 0, message };
  }
});

/**
 * Mark a client as inactive and optionally deactivate all contacts atomically
 * This ensures both operations succeed or fail together
 */
export const markClientInactiveWithContacts = withAuth(async (
  user,
  { tenant },
  clientId: string,
  deactivateContacts: boolean = true
): Promise<{ success: boolean; contactsDeactivated: number; message?: string }> => {
  if (!await hasMspPermission(user, 'client', 'update')) {
    return { success: false, contactsDeactivated: 0, message: 'Permission denied: Cannot update clients. Please contact your administrator if you need additional access.' };
  }

  // If deactivating contacts, also check contact permission
  if (deactivateContacts && !await hasMspPermission(user, 'contact', 'update')) {
    return { success: false, contactsDeactivated: 0, message: 'Permission denied: Cannot update contacts. Please contact your administrator if you need additional access.' };
  }

  const { knex } = await createTenantKnex();

  try {
    const occurredAt = new Date().toISOString();
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      let contactsDeactivated = 0;
      let deactivatedContactIds: string[] = [];

      // Before the contact cascade, so a refusal leaves the client's contacts and their users alone.
      // LEVERAGE: pattern client-inactive-write — every clients.is_inactive write asks the seat arrangement guard in its transaction
      await assertClientPatchKeepsSeatArrangement(trx, tenant, clientId, { is_inactive: true });

      if (deactivateContacts) {
        // Get all active contact IDs for this client
        const activeContacts = await db.table('contacts')
          .select('contact_name_id')
          .where({ client_id: clientId, is_inactive: false });

        const contactIds = activeContacts.map((c: { contact_name_id: string }) => c.contact_name_id);

        if (contactIds.length > 0) {
          // Deactivate all contacts
          await db.table('contacts')
            .where({ client_id: clientId, is_inactive: false })
            .update({ is_inactive: true });

          // Deactivate all users associated with these contacts
          await db.table('users')
            .whereIn('contact_id', contactIds)
            .andWhere({ user_type: 'client' })
            .update({ is_inactive: true });

          contactsDeactivated = contactIds.length;
          deactivatedContactIds = contactIds;
        }
      }

      // Mark the client as inactive
      await db.table('clients')
        .where({ client_id: clientId })
        .update({ is_inactive: true, updated_at: occurredAt });

      return { contactsDeactivated, deactivatedContactIds };
    });

    revalidatePath(`/msp/clients/${clientId}`);
    revalidatePath(`/msp/contacts`);

    await publishWorkflowEvent({
      eventType: 'CLIENT_ARCHIVED',
      payload: buildClientArchivedPayload({
        clientId,
        archivedByUserId: user.user_id,
        archivedAt: occurredAt,
      }),
      ctx: { tenantId: tenant, occurredAt, actor: maybeUserActor(user) },
      idempotencyKey: `client_archived:${clientId}:${occurredAt}`,
    });

    // Each contact the cascade deactivated is a real contact.deactivated.
    for (const contactId of result.deactivatedContactIds) {
      await publishWorkflowEvent({
        eventType: 'CONTACT_ARCHIVED',
        payload: buildContactArchivedPayload({
          contactId,
          clientId,
          archivedByUserId: user.user_id,
          archivedAt: occurredAt,
        }),
        ctx: { tenantId: tenant, occurredAt, actor: maybeUserActor(user) },
        idempotencyKey: `contact_archived:${contactId}:${occurredAt}`,
      });
    }

    return { success: true, contactsDeactivated: result.contactsDeactivated };
  } catch (error) {
    console.error('Error marking client and contacts as inactive:', error);
    const message = await clientActionMessageFrom(error, 'Failed to mark client as inactive');
    return { success: false, contactsDeactivated: 0, message };
  }
});

/**
 * Mark a client as active and optionally reactivate all contacts atomically
 * This ensures both operations succeed or fail together
 */
export const markClientActiveWithContacts = withAuth(async (
  user,
  { tenant },
  clientId: string,
  reactivateContacts: boolean = false
): Promise<{ success: boolean; contactsReactivated: number; message?: string }> => {
  if (!await hasMspPermission(user, 'client', 'update')) {
    return { success: false, contactsReactivated: 0, message: 'Permission denied: Cannot update clients. Please contact your administrator if you need additional access.' };
  }

  // If reactivating contacts, also check contact permission
  if (reactivateContacts && !await hasMspPermission(user, 'contact', 'update')) {
    return { success: false, contactsReactivated: 0, message: 'Permission denied: Cannot update contacts. Please contact your administrator if you need additional access.' };
  }

  const { knex } = await createTenantKnex();

  try {
    const occurredAt = new Date().toISOString();
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);
      let contactsReactivated = 0;

      // Read the prior state so client.updated[is_inactive] is only emitted on a real inactive -> active flip.
      const existing = await db.table('clients')
        .select('is_inactive')
        .where({ client_id: clientId })
        .first();

      // Mark the client as active first
      await db.table('clients')
        .where({ client_id: clientId })
        .update({ is_inactive: false, updated_at: occurredAt });

      if (existing && existing.is_inactive) {
        const updatedPayload = buildClientUpdatedPayload({
          clientId,
          before: { is_inactive: true } as any,
          after: { is_inactive: false } as any,
          updatedFieldKeys: ['is_inactive'],
          updatedAt: occurredAt,
        });
        if (((updatedPayload as any).updatedFields ?? []).length) {
          registerAfterCommit(trx, () => publishWorkflowEvent({
            eventType: 'CLIENT_UPDATED',
            payload: updatedPayload,
            ctx: { tenantId: tenant, occurredAt, actor: maybeUserActor(user) },
            idempotencyKey: `client_updated:${clientId}:${occurredAt}`,
          }), `CLIENT_UPDATED client=${clientId}`);
        }
      }

      if (reactivateContacts) {
        // Get all inactive contact IDs for this client
        const inactiveContacts = await db.table('contacts')
          .select('contact_name_id')
          .where({ client_id: clientId, is_inactive: true });

        const contactIds = inactiveContacts.map((c: { contact_name_id: string }) => c.contact_name_id);

        if (contactIds.length > 0) {
          // Reactivate all contacts (contact.updated with is_inactive per contact)
          await trackContactUpdates(trx, tenant, contactIds, ['is_inactive'], () =>
            db.table('contacts')
              .where({ client_id: clientId, is_inactive: true })
              .update({ is_inactive: false }),
            { actorUserId: user.user_id });

          // Reactivate all users associated with these contacts
          await db.table('users')
            .whereIn('contact_id', contactIds)
            .andWhere({ user_type: 'client' })
            .update({ is_inactive: false });

          contactsReactivated = contactIds.length;
        }
      }

      return { contactsReactivated };
    });

    revalidatePath(`/msp/clients/${clientId}`);
    revalidatePath(`/msp/contacts`);

    return { success: true, contactsReactivated: result.contactsReactivated };
  } catch (error) {
    console.error('Error marking client and contacts as active:', error);
    const message = await clientActionMessageFrom(error, 'Failed to mark client as active');
    return { success: false, contactsReactivated: 0, message };
  }
});

/**
 * Reactivate all inactive contacts for a client
 */
export const reactivateClientContacts = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<{ success: boolean; contactsReactivated: number; message?: string }> => {
  if (!await hasMspPermission(user, 'contact', 'update')) {
    return { success: false, contactsReactivated: 0, message: 'Permission denied: Cannot update contacts' };
  }

  const { knex } = await createTenantKnex();

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      // Get all inactive contact IDs for this client
      const inactiveContacts = await db.table('contacts')
        .select('contact_name_id')
        .where({ client_id: clientId, is_inactive: true });

      const contactIds = inactiveContacts.map((c: { contact_name_id: string }) => c.contact_name_id);

      if (contactIds.length === 0) {
        return { contactsReactivated: 0 };
      }

      // Reactivate all contacts (contact.updated with is_inactive per contact)
      await trackContactUpdates(trx, tenant, contactIds, ['is_inactive'], () =>
        db.table('contacts')
          .where({ client_id: clientId, is_inactive: true })
          .update({ is_inactive: false }),
        { actorUserId: user.user_id });

      // Reactivate all users associated with these contacts
      await db.table('users')
        .whereIn('contact_id', contactIds)
        .andWhere({ user_type: 'client' })
        .update({ is_inactive: false });

      return { contactsReactivated: contactIds.length };
    });

    revalidatePath(`/msp/clients/${clientId}`);
    revalidatePath(`/msp/contacts`);

    return { success: true, contactsReactivated: result.contactsReactivated };
  } catch (error) {
    console.error('Error reactivating client contacts:', error);
    const message = await clientActionMessageFrom(error, 'Failed to reactivate client contacts');
    return { success: false, contactsReactivated: 0, message };
  }
});
