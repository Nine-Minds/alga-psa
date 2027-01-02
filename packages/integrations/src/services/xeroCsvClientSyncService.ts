/**
 * Xero CSV Client Sync Service
 *
 * Provides CSV-based export/import for syncing Alga clients with Xero contacts.
 * This service is used when OAuth-based integration is not available.
 *
 * Key features:
 * - Export Alga clients to Xero Contacts CSV format
 * - Import Xero Contacts CSV back into Alga (match/update/create)
 * - Persist external ID mappings per tenant + adapter type
 */

import { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, registerAfterCommit, tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import { unparseCSV, parseCSV } from '@alga-psa/core';
import { canWriteClientBilling, gateClientBillingOnCreate, type ClientBillingColumn, partitionClientBillingWrite } from '@alga-psa/auth/lib/clientBillingProjection';
import { resolveProductCode, type IClient, type IClientLocation } from '@alga-psa/types';
import {
  createClientWithDefaults,
  type CreateClientWithDefaultsData,
} from '@alga-psa/shared/models/clientCreation';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildClientCreatedPayload,
  buildClientLocationCreatedPayload,
  buildClientLocationUpdatedPayload,
} from '@alga-psa/workflow-streams';

const ADAPTER_TYPE = 'xero_csv';
const CLIENT_NAME_UNIQUE_CONSTRAINT_RE = /^clients_tenant_client_name_unique(?:_\d+)?$/;
const CLIENT_NAME_UNIQUE_MESSAGE_RE = /unique constraint ["']clients_tenant_client_name_unique(?:_\d+)?["']/i;

function normalizeEmail(email: string | null | undefined): string | null {
  const normalized = email?.trim().toLowerCase();
  return normalized ? normalized : null;
}

function normalizeClientName(name: string | null | undefined): string | null {
  const normalized = name?.trim().toLowerCase();
  return normalized ? normalized : null;
}

function isDuplicateClientNameError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }

  const candidates: Array<Record<string, unknown>> = [err as Record<string, unknown>];
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    candidates.push(cause as Record<string, unknown>);
  }

  for (const candidate of candidates) {
    if (candidate.code !== '23505') {
      continue;
    }
    if (typeof candidate.constraint === 'string' && CLIENT_NAME_UNIQUE_CONSTRAINT_RE.test(candidate.constraint)) {
      return true;
    }
    if (typeof candidate.message === 'string' && CLIENT_NAME_UNIQUE_MESSAGE_RE.test(candidate.message)) {
      return true;
    }
  }

  return false;
}

function addClientToEmailBucket(
  bucket: Map<string, Map<string, DbClient>>,
  email: string | null | undefined,
  client: DbClient,
): void {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    return;
  }
  let matches = bucket.get(normalized);
  if (!matches) {
    matches = new Map<string, DbClient>();
    bucket.set(normalized, matches);
  }
  matches.set(client.client_id, client);
}

function removeClientFromEmailBucket(
  bucket: Map<string, Map<string, DbClient>>,
  email: string | null | undefined,
  clientId: string,
): void {
  const normalized = normalizeEmail(email);
  if (!normalized) {
    return;
  }
  const matches = bucket.get(normalized);
  if (!matches) {
    return;
  }
  matches.delete(clientId);
  if (matches.size === 0) {
    bucket.delete(normalized);
  }
}

interface ClientLookupIndex {
  clientByName: Map<string, DbClient>;
  clientById: Map<string, DbClient>;
  billingEmailMatches: Map<string, Map<string, DbClient>>;
  locationEmailMatches: Map<string, Map<string, DbClient>>;
  defaultLocationEmailsByClientId: Map<string, Set<string>>;
}

type ClientMatchResult =
  | { status: 'matched'; client: DbClient; source: 'xero_id' | 'name' | 'billing_email' | 'location_email' }
  | { status: 'ambiguous'; email: string; source: 'billing_email' | 'location_email'; matchCount: number }
  | { status: 'unmatched' };

/** A client this import created, kept for the post-commit CLIENT_CREATED publish. */
interface CreatedXeroClient {
  clientId: string;
  clientName: string;
  createdAt: string;
  status: string;
}

// LEVERAGE: pattern client-location-event-publish — this package cannot import @alga-psa/clients
// (it would be circular), so it re-states the after-commit publish that
// packages/clients/src/lib/clientLocationEvents.ts owns for every other client_locations writer.
function queueXeroLocationCreated(trx: Knex.Transaction, tenant: string, userId: string | undefined, location: IClientLocation): void {
  const occurredAt = new Date().toISOString();
  registerAfterCommit(trx, () => publishWorkflowEvent({
    eventType: 'CLIENT_LOCATION_CREATED',
    payload: buildClientLocationCreatedPayload({
      locationId: location.location_id,
      clientId: location.client_id,
      isDefault: Boolean(location.is_default),
      createdByUserId: userId,
      createdAt: occurredAt,
    }),
    ctx: { tenantId: tenant, occurredAt, ...(userId ? { actor: { actorType: 'USER' as const, actorUserId: userId } } : {}) },
    idempotencyKey: `client_location_created:${location.location_id}`,
  }), `CLIENT_LOCATION_CREATED location=${location.location_id}`);
}

function queueXeroLocationUpdated(trx: Knex.Transaction, tenant: string, userId: string | undefined, before: IClientLocation, after: IClientLocation): void {
  const occurredAt = new Date().toISOString();
  const payload = buildClientLocationUpdatedPayload({
    locationId: after.location_id,
    clientId: after.client_id,
    before: before as unknown as Record<string, unknown>,
    after: after as unknown as Record<string, unknown>,
    updatedByUserId: userId,
    updatedAt: occurredAt,
  });
  if (!((payload as { updatedFields?: string[] }).updatedFields ?? []).length) return;
  registerAfterCommit(trx, () => publishWorkflowEvent({
    eventType: 'CLIENT_LOCATION_UPDATED',
    payload,
    ctx: { tenantId: tenant, occurredAt, ...(userId ? { actor: { actorType: 'USER' as const, actorUserId: userId } } : {}) },
    idempotencyKey: `client_location_updated:${after.location_id}:${occurredAt}`,
  }), `CLIENT_LOCATION_UPDATED location=${after.location_id}`);
}

/**
 * Xero Contacts CSV export row structure.
 * Based on Xero's contact import format.
 */
export interface XeroContactCsvRow {
  '*ContactName': string;
  'EmailAddress': string;
  'FirstName': string;
  'LastName': string;
  'POAddressLine1': string;
  'POAddressLine2': string;
  'POCity': string;
  'PORegion': string;
  'POPostalCode': string;
  'POCountry': string;
  'PhoneNumber': string;
  'TaxNumber': string;
  'DefaultAccount': string;
}

/**
 * Result of a client export operation.
 */
export interface ClientExportResult {
  csvContent: string;
  filename: string;
  clientCount: number;
  exportedAt: string;
}

/**
 * Preview row for client import.
 */
export interface ClientImportPreviewRow {
  rowIndex: number;
  contactName: string;
  email: string | null;
  phone: string | null;
  matchedClientId: string | null;
  matchedClientName: string | null;
  action: 'create' | 'update' | 'skip';
  skipReason?: string;
  xeroExternalId?: string;
}

/**
 * Result of previewing a client import.
 */
export interface ClientImportPreviewResult {
  totalRows: number;
  toCreate: number;
  toUpdate: number;
  toSkip: number;
  rows: ClientImportPreviewRow[];
  warnings: string[];
}

/**
 * Result of executing a client import.
 */
export interface ClientImportResult {
  totalProcessed: number;
  created: number;
  updated: number;
  skipped: number;
  errors: Array<{
    rowIndex: number;
    contactName: string;
    error: string;
  }>;
  mappingsCreated: number;
  /** Values that were not saved on clients the import did create. Present only when non-empty. */
  warnings?: string[];
}

/**
 * Options for client import.
 */
export interface ClientImportOptions {
  createNewClients: boolean;
  updateExistingClients: boolean;
  matchBy: 'name' | 'email' | 'xero_id';
}

const DEFAULT_IMPORT_OPTIONS: ClientImportOptions = {
  createNewClients: false,
  updateExistingClients: true,
  matchBy: 'name'
};

interface DbClient {
  client_id: string;
  client_name: string;
  billing_email?: string | null;
  tax_id_number?: string | null;
}

interface DbClientLocation {
  location_id: string;
  client_id: string;
  email?: string | null;
  phone?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
  state_province?: string | null;
  postal_code?: string | null;
  country_name?: string | null;
  is_default: boolean;
}

interface DbClientMapping {
  id: string;
  alga_entity_id: string;
  external_entity_id: string;
  metadata?: Record<string, unknown> | null;
}

interface DbClientMappingSummaryRow {
  clientId: string;
  clientName: string;
  external_entity_id: string;
  metadata?: Record<string, unknown> | null;
  lastSyncedAt: string | null;
}

type ParsedXeroContact = {
  contactName: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null;
  taxNumber: string | null;
  algaClientId: string | null;
};

let serviceInstance: XeroCsvClientSyncService | null = null;

/**
 * Get the singleton instance of XeroCsvClientSyncService.
 */
export function getXeroCsvClientSyncService(): XeroCsvClientSyncService {
  if (!serviceInstance) {
    serviceInstance = new XeroCsvClientSyncService();
  }
  return serviceInstance;
}

/**
 * Xero CSV Client Sync Service implementation.
 */
export class XeroCsvClientSyncService {
  private getClientSummaryEmail(
    client: Pick<DbClient, 'billing_email'>,
    location?: Pick<DbClientLocation, 'email'> | null,
  ): string {
    return client.billing_email ?? location?.email ?? '';
  }

  private async loadClientLookupIndex(db: ReturnType<typeof tenantDb>): Promise<ClientLookupIndex> {
    const existingClients = await db.table<DbClient>('clients')
      .select('client_id', 'client_name', 'billing_email');

    const defaultLocations = await db.table<Pick<DbClientLocation, 'client_id' | 'email'>>('client_locations')
      .select('client_id', 'email')
      .where('is_default', true);

    const clientByName = new Map<string, DbClient>();
    const clientById = new Map<string, DbClient>();
    const billingEmailMatches = new Map<string, Map<string, DbClient>>();
    const locationEmailMatches = new Map<string, Map<string, DbClient>>();
    const defaultLocationEmailsByClientId = new Map<string, Set<string>>();

    for (const client of existingClients) {
      const normalizedName = normalizeClientName(client.client_name);
      if (normalizedName) {
        clientByName.set(normalizedName, client);
      }
      clientById.set(client.client_id, client);
      addClientToEmailBucket(billingEmailMatches, client.billing_email, client);
    }

    for (const location of defaultLocations) {
      const client = clientById.get(location.client_id);
      const normalizedLocationEmail = normalizeEmail(location.email);
      if (!client || !normalizedLocationEmail) {
        continue;
      }
      addClientToEmailBucket(locationEmailMatches, normalizedLocationEmail, client);
      let clientEmails = defaultLocationEmailsByClientId.get(client.client_id);
      if (!clientEmails) {
        clientEmails = new Set<string>();
        defaultLocationEmailsByClientId.set(client.client_id, clientEmails);
      }
      clientEmails.add(normalizedLocationEmail);
    }

    return {
      clientByName,
      clientById,
      billingEmailMatches,
      locationEmailMatches,
      defaultLocationEmailsByClientId,
    };
  }

  private matchContact(
    contact: ParsedXeroContact,
    matchBy: ClientImportOptions['matchBy'],
    lookup: ClientLookupIndex,
  ): ClientMatchResult {
    if (matchBy === 'xero_id') {
      if (!contact.algaClientId) {
        return { status: 'unmatched' };
      }
      const matched = lookup.clientById.get(contact.algaClientId);
      return matched ? { status: 'matched', client: matched, source: 'xero_id' } : { status: 'unmatched' };
    }

    if (matchBy === 'email') {
      const normalizedEmail = normalizeEmail(contact.email);
      if (!normalizedEmail) {
        return { status: 'unmatched' };
      }
      const displayEmail = contact.email?.trim() ?? normalizedEmail;

      const tier1Matches = lookup.billingEmailMatches.get(normalizedEmail);
      if (tier1Matches && tier1Matches.size > 1) {
        return {
          status: 'ambiguous',
          email: displayEmail,
          source: 'billing_email',
          matchCount: tier1Matches.size,
        };
      }
      if (tier1Matches && tier1Matches.size === 1) {
        const matched = tier1Matches.values().next().value;
        if (matched) {
          return {
            status: 'matched',
            client: matched,
            source: 'billing_email',
          };
        }
      }

      const tier2Matches = lookup.locationEmailMatches.get(normalizedEmail);
      if (tier2Matches && tier2Matches.size > 1) {
        return {
          status: 'ambiguous',
          email: displayEmail,
          source: 'location_email',
          matchCount: tier2Matches.size,
        };
      }
      if (tier2Matches && tier2Matches.size === 1) {
        const matched = tier2Matches.values().next().value;
        if (matched) {
          return {
            status: 'matched',
            client: matched,
            source: 'location_email',
          };
        }
      }

      return { status: 'unmatched' };
    }

    const normalizedName = normalizeClientName(contact.contactName);
    const matched = normalizedName ? lookup.clientByName.get(normalizedName) : undefined;
    return matched ? { status: 'matched', client: matched, source: 'name' } : { status: 'unmatched' };
  }

  private registerCreatedClientInLookup(
    lookup: ClientLookupIndex,
    client: DbClient,
    locationEmail: string | null,
  ): void {
    const normalizedName = normalizeClientName(client.client_name);
    if (normalizedName) {
      lookup.clientByName.set(normalizedName, client);
    }
    lookup.clientById.set(client.client_id, client);
    addClientToEmailBucket(lookup.billingEmailMatches, client.billing_email, client);

    const normalizedLocationEmail = normalizeEmail(locationEmail);
    if (normalizedLocationEmail) {
      addClientToEmailBucket(lookup.locationEmailMatches, normalizedLocationEmail, client);
      let clientEmails = lookup.defaultLocationEmailsByClientId.get(client.client_id);
      if (!clientEmails) {
        clientEmails = new Set<string>();
        lookup.defaultLocationEmailsByClientId.set(client.client_id, clientEmails);
      }
      clientEmails.add(normalizedLocationEmail);
    }
  }

  private updateClientBillingEmailInLookup(
    lookup: ClientLookupIndex,
    client: DbClient,
    nextBillingEmail: string | null | undefined,
  ): void {
    removeClientFromEmailBucket(lookup.billingEmailMatches, client.billing_email, client.client_id);
    client.billing_email = nextBillingEmail ?? null;
    addClientToEmailBucket(lookup.billingEmailMatches, client.billing_email, client);
  }

  private updateClientLocationEmailInLookup(
    lookup: ClientLookupIndex,
    client: DbClient,
    previousLocationEmail: string | null,
    nextLocationEmail: string | null,
  ): void {
    const prevNormalized = normalizeEmail(previousLocationEmail);
    const nextNormalized = normalizeEmail(nextLocationEmail);

    if (prevNormalized && prevNormalized !== nextNormalized) {
      removeClientFromEmailBucket(lookup.locationEmailMatches, prevNormalized, client.client_id);
      const clientEmails = lookup.defaultLocationEmailsByClientId.get(client.client_id);
      if (clientEmails) {
        clientEmails.delete(prevNormalized);
        if (clientEmails.size === 0) {
          lookup.defaultLocationEmailsByClientId.delete(client.client_id);
        }
      }
    }

    if (nextNormalized) {
      addClientToEmailBucket(lookup.locationEmailMatches, nextNormalized, client);
      let clientEmails = lookup.defaultLocationEmailsByClientId.get(client.client_id);
      if (!clientEmails) {
        clientEmails = new Set<string>();
        lookup.defaultLocationEmailsByClientId.set(client.client_id, clientEmails);
      }
      clientEmails.add(nextNormalized);
    }
  }

  private buildAmbiguousEmailMessage(email: string, matchCount: number): string {
    return `Multiple existing clients (${matchCount}) share the email address "${email}". Resolve the duplicate client email addresses or match by Contact name or Alga client ID instead.`;
  }

  private buildDuplicateClientNameMessage(contactName: string): string {
    return `A client named "${contactName}" already exists. Match by Contact name to update the existing client, update the client's email address first, or rename the contact in the CSV.`;
  }

  private buildIntraCsvDuplicateClientNameMessage(contactName: string): string {
    return `A client named "${contactName}" is already queued for creation by an earlier row in this CSV. Remove the duplicate row or rename the contact in the CSV.`;
  }

  /**
   * Export Alga clients to Xero Contacts CSV format.
   *
   * @param clientIds Optional array of specific client IDs to export. If not provided, exports all active clients.
   * @returns Export result with CSV content and metadata.
   */
  async exportClientsToXeroCsv(clientIds?: string[]): Promise<ClientExportResult> {
    const { knex, tenant } = await createTenantKnex();

    if (!tenant) {
      throw new Error('Tenant not found');
    }

    logger.info('[XeroCsvClientSync] Starting client export', {
      tenant,
      clientIdsCount: clientIds?.length ?? 'all'
    });

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      // Load clients
      let clientsQuery = db.table<DbClient>('clients')
        .select('client_id', 'client_name', 'billing_email', 'tax_id_number')
        .where('is_inactive', false);

      if (clientIds && clientIds.length > 0) {
        clientsQuery = clientsQuery.whereIn('client_id', clientIds);
      }

      const clients = await clientsQuery.orderBy('client_name', 'asc');

      if (clients.length === 0) {
        throw new Error('No clients found to export');
      }

      // Load default locations for all clients
      const clientIdList = clients.map(c => c.client_id);
      const locations = await db.table<DbClientLocation>('client_locations')
        .select(
          'location_id',
          'client_id',
          'email',
          'phone',
          'address_line1',
          'address_line2',
          'city',
          'state_province',
          'postal_code',
          'country_name',
          'is_default'
        )
        .whereIn('client_id', clientIdList)
        .where('is_default', true);

      const locationsByClientId = new Map<string, DbClientLocation>();
      for (const loc of locations) {
        locationsByClientId.set(loc.client_id, loc);
      }

      // Build CSV rows
      const csvRows: XeroContactCsvRow[] = clients.map(client => {
        const location = locationsByClientId.get(client.client_id);

        return {
          '*ContactName': client.client_name,
          'EmailAddress': this.getClientSummaryEmail(client, location),
          'FirstName': '',
          'LastName': '',
          'POAddressLine1': location?.address_line1 ?? '',
          'POAddressLine2': location?.address_line2 ?? '',
          'POCity': location?.city ?? '',
          'PORegion': location?.state_province ?? '',
          'POPostalCode': location?.postal_code ?? '',
          'POCountry': location?.country_name ?? '',
          'PhoneNumber': location?.phone ?? '',
          'TaxNumber': client.tax_id_number ?? '',
          'DefaultAccount': ''
        };
      });

      return { csvRows, clientCount: clients.length };
    });

    const csvHeaders = [
      '*ContactName',
      'EmailAddress',
      'FirstName',
      'LastName',
      'POAddressLine1',
      'POAddressLine2',
      'POCity',
      'PORegion',
      'POPostalCode',
      'POCountry',
      'PhoneNumber',
      'TaxNumber',
      'DefaultAccount'
    ];

    const csvContent = unparseCSV(result.csvRows, csvHeaders);

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `xero-contacts-export-${timestamp}.csv`;

    logger.info('[XeroCsvClientSync] Client export completed', {
      tenant,
      clientCount: result.clientCount,
      fileSize: csvContent.length
    });

    return {
      csvContent,
      filename,
      clientCount: result.clientCount,
      exportedAt: new Date().toISOString()
    };
  }

  /**
   * Preview importing Xero Contacts CSV into Alga.
   *
   * @param csvContent The CSV file content.
   * @param options Import options controlling matching and creation behavior.
   * @returns Preview result showing what actions will be taken.
   */
  async previewClientImport(
    csvContent: string,
    options: Partial<ClientImportOptions> = {}
  ): Promise<ClientImportPreviewResult> {
    const { knex, tenant } = await createTenantKnex();

    if (!tenant) {
      throw new Error('Tenant not found');
    }

    const mergedOptions = { ...DEFAULT_IMPORT_OPTIONS, ...options };

    logger.info('[XeroCsvClientSync] Starting client import preview', {
      tenant,
      options: mergedOptions
    });

    const parsedContacts = this.parseXeroContactsCsv(csvContent);

    if (parsedContacts.length === 0) {
      return {
        totalRows: 0,
        toCreate: 0,
        toUpdate: 0,
        toSkip: 0,
        rows: [],
        warnings: ['No valid contacts found in CSV']
      };
    }

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      const lookup = await this.loadClientLookupIndex(db);

      // Load existing Xero CSV mappings
      const existingMappings = await db.table<DbClientMapping>('tenant_external_entity_mappings')
        .select('id', 'alga_entity_id', 'external_entity_id', 'metadata')
        .where('integration_type', ADAPTER_TYPE)
        .where('alga_entity_type', 'client');

      const mappingByAlgaId = new Map<string, DbClientMapping>();
      for (const mapping of existingMappings) {
        mappingByAlgaId.set(mapping.alga_entity_id, mapping);
      }

      const previewRows: ClientImportPreviewRow[] = [];
      const warnings: string[] = [];
      const queuedCreateNames = new Set<string>();
      let toCreate = 0;
      let toUpdate = 0;
      let toSkip = 0;

      for (let i = 0; i < parsedContacts.length; i++) {
        const contact = parsedContacts[i];
        const rowIndex = i + 2; // Account for header row + 0-indexing

        let matchedClient: DbClient | undefined;
        let action: 'create' | 'update' | 'skip' = 'skip';
        let skipReason: string | undefined;

        const match = this.matchContact(contact, mergedOptions.matchBy, lookup);

        if (match.status === 'ambiguous') {
          action = 'skip';
          skipReason = 'Ambiguous email match (multiple clients)';
          warnings.push(`Row ${rowIndex}: ${this.buildAmbiguousEmailMessage(match.email, match.matchCount)}`);
          toSkip++;
        } else if (match.status === 'matched') {
          matchedClient = match.client;
          if (mergedOptions.updateExistingClients) {
            action = 'update';
            toUpdate++;
          } else {
            action = 'skip';
            skipReason = 'Update disabled';
            toSkip++;
          }
        } else {
          if (mergedOptions.matchBy === 'xero_id' && contact.algaClientId) {
            warnings.push(`Row ${rowIndex}: AlgaClientID "${contact.algaClientId}" not found in system`);
          }

          if (mergedOptions.createNewClients) {
            const normalizedName = normalizeClientName(contact.contactName);
            if (normalizedName && lookup.clientByName.has(normalizedName)) {
              action = 'skip';
              skipReason = 'Client name already exists';
              warnings.push(`Row ${rowIndex}: ${this.buildDuplicateClientNameMessage(contact.contactName)}`);
              toSkip++;
            } else if (normalizedName && queuedCreateNames.has(normalizedName)) {
              action = 'skip';
              skipReason = 'Duplicate contact name in CSV';
              warnings.push(`Row ${rowIndex}: ${this.buildIntraCsvDuplicateClientNameMessage(contact.contactName)}`);
              toSkip++;
            } else {
              action = 'create';
              toCreate++;
              if (normalizedName) {
                queuedCreateNames.add(normalizedName);
              }
            }
          } else {
            action = 'skip';
            skipReason = 'Create disabled';
            toSkip++;
          }
        }

        // Check for existing mapping
        const existingMapping = matchedClient
          ? mappingByAlgaId.get(matchedClient.client_id)
          : undefined;

        previewRows.push({
          rowIndex,
          contactName: contact.contactName,
          email: contact.email,
          phone: contact.phone,
          matchedClientId: matchedClient?.client_id ?? null,
          matchedClientName: matchedClient?.client_name ?? null,
          action,
          skipReason,
          xeroExternalId: existingMapping?.external_entity_id
        });
      }

      return {
        totalRows: parsedContacts.length,
        toCreate,
        toUpdate,
        toSkip,
        rows: previewRows,
        warnings
      };
    });

    logger.info('[XeroCsvClientSync] Client import preview completed', {
      tenant,
      totalRows: result.totalRows,
      toCreate: result.toCreate,
      toUpdate: result.toUpdate,
      toSkip: result.toSkip
    });

    return result;
  }

  /**
   * Execute importing Xero Contacts CSV into Alga.
   *
   * @param csvContent The CSV file content.
   * @param options Import options controlling matching and creation behavior.
   * @param userId The ID of the user performing the import.
   * @returns Import result with counts and any errors.
   */
  async importClients(
    csvContent: string,
    options: Partial<ClientImportOptions> = {},
    userId: string
  ): Promise<ClientImportResult> {
    const { knex, tenant } = await createTenantKnex();

    if (!tenant) {
      throw new Error('Tenant not found');
    }

    const mergedOptions = { ...DEFAULT_IMPORT_OPTIONS, ...options };

    logger.info('[XeroCsvClientSync] Starting client import', {
      tenant,
      userId,
      options: mergedOptions
    });

    const parsedContacts = this.parseXeroContactsCsv(csvContent);

    if (parsedContacts.length === 0) {
      return {
        totalProcessed: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        errors: [],
        mappingsCreated: 0
      };
    }

    const { createdClients, ...result } = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      // Resolve the per-tenant creation defaults once for the whole import
      // rather than once per created client.
      const billingSettings = await db.table('default_billing_settings')
        .select('default_currency_code')
        .first();
      const tenantRow = await db.table('tenants').first('product_code');
      const creationDefaults = {
        defaultCurrencyCode: billingSettings?.default_currency_code || 'USD',
        skipTaxSettings: resolveProductCode(tenantRow?.product_code).productCode === 'algadesk',
      };

      const lookup = await this.loadClientLookupIndex(db);

      // Load existing Xero CSV mappings
      const existingMappings = await db.table<DbClientMapping>('tenant_external_entity_mappings')
        .select('id', 'alga_entity_id', 'external_entity_id', 'metadata')
        .where('integration_type', ADAPTER_TYPE)
        .where('alga_entity_type', 'client');

      const mappingByAlgaId = new Map<string, DbClientMapping>();
      for (const mapping of existingMappings) {
        mappingByAlgaId.set(mapping.alga_entity_id, mapping);
      }

      // Billing columns (billing_email) change only for a subject holding billing:update. Resolved once, lazily.
      let billingWriteAllowed: boolean | undefined;
      const canWriteBilling = async (): Promise<boolean> => {
        if (billingWriteAllowed === undefined) {
          const importer = await db.table('users').where({ user_id: userId }).first();
          billingWriteAllowed = importer ? await canWriteClientBilling(importer, trx) : false;
        }
        return billingWriteAllowed;
      };

      let created = 0;
      let updated = 0;
      let skipped = 0;
      let mappingsCreated = 0;
      const errors: Array<{ rowIndex: number; contactName: string; error: string }> = [];
      // CLIENT_CREATED is published after the transaction commits, as the client
      // actions do, so a subscriber cannot read a rolled-back client.
      const createdClients: CreatedXeroClient[] = [];
      const warnings: string[] = [];

      for (let i = 0; i < parsedContacts.length; i++) {
        const contact = parsedContacts[i];
        const rowIndex = i + 2;

        try {
          const match = this.matchContact(contact, mergedOptions.matchBy, lookup);

          if (match.status === 'ambiguous') {
            errors.push({
              rowIndex,
              contactName: contact.contactName,
              error: this.buildAmbiguousEmailMessage(match.email, match.matchCount),
            });
            continue;
          }

          if (match.status === 'matched') {
            const matchedClient = match.client;
            // Update existing client
            if (mergedOptions.updateExistingClients) {
              const updateData: Partial<IClient> = {};
              const normalizedContactEmail = normalizeEmail(contact.email);
              const normalizedExistingBillingEmail = normalizeEmail(matchedClient.billing_email);

              if (contact.email && contact.email !== matchedClient.billing_email) {
                const matchedUnsetBillingViaLocation =
                  match.source === 'location_email' &&
                  !normalizedExistingBillingEmail &&
                  normalizedContactEmail !== null &&
                  lookup.defaultLocationEmailsByClientId
                    .get(matchedClient.client_id)
                    ?.has(normalizedContactEmail) === true;

                if (matchedUnsetBillingViaLocation) {
                  if (await canWriteBilling()) {
                    updateData.billing_email = contact.email;
                  }
                } else if (
                  match.source === 'billing_email' &&
                  normalizedContactEmail !== null &&
                  normalizedContactEmail === normalizedExistingBillingEmail &&
                  !(await canWriteBilling())
                ) {
                  // Case-only difference on an already-matched billing email without billing:update.
                } else {
                  updateData.billing_email = contact.email;
                }
              }
              if (contact.taxNumber) {
                updateData.tax_id_number = contact.taxNumber;
              }

              const { changedBillingFields } = partitionClientBillingWrite(
                updateData as Record<string, unknown>,
                matchedClient as unknown as Record<string, unknown>
              );
              if (changedBillingFields.length > 0 && !(await canWriteBilling())) {
                throw new Error('Permission denied: Cannot update client billing settings');
              }

              const updateOutcome = await withSavepoint(trx, async (rowTrx) => {
                const rowDb = tenantDb(rowTrx, tenant);

                if (Object.keys(updateData).length > 0) {
                  await rowDb.table('clients')
                    .where('client_id', matchedClient.client_id)
                    .update({
                      ...updateData,
                      updated_at: new Date().toISOString(),
                    });
                }

                // Update location if we have address data
                let locationEmailUpdate: { previousEmail: string | null; nextEmail: string | null } | null = null;
                if (contact.addressLine1 || contact.phone) {
                  locationEmailUpdate = await this.updateClientLocation(rowTrx, tenant, matchedClient.client_id, contact, userId);
                }

                // Create/update mapping
                let createdMapping = false;
                if (!mappingByAlgaId.has(matchedClient.client_id)) {
                  await this.createClientMapping(rowTrx, tenant, matchedClient.client_id, contact.contactName);
                  createdMapping = true;
                }

                return { createdMapping, locationEmailUpdate };
              });

              if (updateData.billing_email !== undefined) {
                this.updateClientBillingEmailInLookup(lookup, matchedClient, updateData.billing_email);
              }
              if (updateOutcome.locationEmailUpdate) {
                this.updateClientLocationEmailInLookup(
                  lookup,
                  matchedClient,
                  updateOutcome.locationEmailUpdate.previousEmail,
                  updateOutcome.locationEmailUpdate.nextEmail,
                );
              }
              if (updateOutcome.createdMapping) {
                mappingByAlgaId.set(matchedClient.client_id, {
                  id: '',
                  alga_entity_id: matchedClient.client_id,
                  external_entity_id: `xero_contact:${contact.contactName}`,
                });
                mappingsCreated++;
              }

              updated++;
            } else {
              skipped++;
            }
          } else {
            // Create new client
            if (mergedOptions.createNewClients) {
              const normalizedName = normalizeClientName(contact.contactName);
              if (normalizedName && lookup.clientByName.has(normalizedName)) {
                errors.push({
                  rowIndex,
                  contactName: contact.contactName,
                  error: this.buildDuplicateClientNameMessage(contact.contactName),
                });
                continue;
              }

              const newClient = await withSavepoint(trx, async (rowTrx) => {
                const createdClient = await this.createClient(
                  rowTrx,
                  tenant,
                  contact,
                  userId,
                  creationDefaults,
                  canWriteBilling
                );

                // Create mapping
                await this.createClientMapping(rowTrx, tenant, createdClient.clientId, contact.contactName);
                return createdClient;
              });

              createdClients.push({
                clientId: newClient.clientId,
                clientName: newClient.clientName,
                createdAt: newClient.createdAt,
                status: newClient.status,
              });
              if (newClient.refused.length > 0) {
                warnings.push(
                  `Row ${rowIndex}: ${contact.contactName} was created with default billing settings. You do not have permission to set: ${newClient.refused.join(', ')}.`
                );
              }

              this.registerCreatedClientInLookup(
                lookup,
                {
                  client_id: newClient.clientId,
                  client_name: newClient.clientName,
                  billing_email: newClient.billingEmail,
                },
                newClient.locationEmail,
              );
              mappingByAlgaId.set(newClient.clientId, {
                id: '',
                alga_entity_id: newClient.clientId,
                external_entity_id: `xero_contact:${contact.contactName}`,
              });
              mappingsCreated++;

              created++;
            } else {
              skipped++;
            }
          }
        } catch (err) {
          const rawMessage = err instanceof Error ? err.message : 'Unknown error';
          const message = isDuplicateClientNameError(err)
            ? this.buildDuplicateClientNameMessage(contact.contactName)
            : rawMessage;
          errors.push({
            rowIndex,
            contactName: contact.contactName,
            error: message
          });
          logger.error('[XeroCsvClientSync] Error processing contact', {
            tenant,
            rowIndex,
            contactName: contact.contactName,
            error: rawMessage
          });
        }
      }

      return {
        totalProcessed: parsedContacts.length,
        created,
        updated,
        skipped,
        errors,
        mappingsCreated,
        ...(warnings.length > 0 ? { warnings } : {}),
        createdClients
      };
    });

    for (const createdClient of createdClients) {
      await publishWorkflowEvent({
        eventType: 'CLIENT_CREATED',
        payload: buildClientCreatedPayload({
          clientId: createdClient.clientId,
          clientName: createdClient.clientName,
          createdByUserId: userId,
          createdAt: createdClient.createdAt,
          status: createdClient.status,
        }),
        ctx: {
          tenantId: tenant,
          occurredAt: createdClient.createdAt,
          actor: userId ? { actorType: 'USER' as const, actorUserId: userId } : undefined,
        },
        idempotencyKey: `client_created:${createdClient.clientId}`,
      });
    }

    logger.info('[XeroCsvClientSync] Client import completed', {
      tenant,
      totalProcessed: result.totalProcessed,
      created: result.created,
      updated: result.updated,
      skipped: result.skipped,
      errors: result.errors.length,
      mappingsCreated: result.mappingsCreated
    });

    return result;
  }

  /**
   * Parse Xero Contacts CSV content.
   */
  private parseXeroContactsCsv(csvContent: string): ParsedXeroContact[] {
    const parsed = parseCSV(csvContent, { header: true }) as Record<string, string>[];

    if (!parsed || parsed.length === 0) {
      return [];
    }

    const contacts: ParsedXeroContact[] = [];

    for (const row of parsed) {
      const contactName = this.getField(row, ['*ContactName', 'ContactName', 'Name']);
      if (!contactName) {
        continue; // Skip rows without a contact name
      }

      // Check for embedded Alga client ID in tracking category
      let algaClientId: string | null = null;
      const trackingName1 = this.getField(row, ['TrackingName1']);
      const trackingOption1 = this.getField(row, ['TrackingOption1']);
      if (trackingName1 === 'AlgaClientID' && trackingOption1) {
        algaClientId = trackingOption1;
      }

      contacts.push({
        contactName,
        email: this.getField(row, ['EmailAddress', 'Email']),
        firstName: this.getField(row, ['FirstName']),
        lastName: this.getField(row, ['LastName']),
        phone: this.getField(row, ['PhoneNumber', 'Phone']),
        addressLine1: this.getField(row, ['POAddressLine1', 'AddressLine1']),
        addressLine2: this.getField(row, ['POAddressLine2', 'AddressLine2']),
        city: this.getField(row, ['POCity', 'City']),
        region: this.getField(row, ['PORegion', 'Region', 'State']),
        postalCode: this.getField(row, ['POPostalCode', 'PostalCode', 'PostCode']),
        country: this.getField(row, ['POCountry', 'Country']),
        taxNumber: this.getField(row, ['TaxNumber', 'TaxID']),
        algaClientId
      });
    }

    return contacts;
  }

  /**
   * Get a field value from a row, trying multiple possible column names.
   */
  private getField(row: Record<string, string>, possibleNames: string[]): string | null {
    for (const name of possibleNames) {
      const value = row[name];
      if (value !== undefined && value !== null && value.trim() !== '') {
        return value.trim();
      }
    }
    return null;
  }

  /**
   * Create a new client from Xero contact data.
   */
  private async createClient(
    trx: Knex.Transaction,
    tenant: string,
    contact: ParsedXeroContact,
    userId: string,
    defaults: { defaultCurrencyCode: string; skipTaxSettings: boolean },
    canWriteBilling: () => Promise<boolean>
  ): Promise<CreatedXeroClient & { refused: ClientBillingColumn[]; billingEmail: string | null; locationEmail: string | null }> {
    const now = new Date().toISOString();
    const clientId = await trx.raw('SELECT gen_random_uuid() as id').then(r => r.rows[0].id);
    const db = tenantDb(trx, tenant);

    // The shared seam adds the tenant default currency, the default billing
    // profile, the default contract and default tax settings to every row. The
    // import resolved the currency and product code once, so neither is
    // re-read per contact.
    const { data, refused } = await gateClientBillingOnCreate(
      {
        client_id: clientId,
        client_name: contact.contactName,
        client_type: 'company',
        billing_email: contact.email,
        tax_id_number: contact.taxNumber,
        is_inactive: false,
        is_tax_exempt: false,
        url: '',
        billing_cycle: 'monthly',
      },
      canWriteBilling
    );
    // The email still reaches the default location below when it is not a billing setting.
    const created = await createClientWithDefaults(trx, tenant, data as CreateClientWithDefaultsData, defaults);

    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_CREATED',
      payload: buildClientCreatedPayload({
        clientId,
        clientName: contact.contactName,
        createdByUserId: userId,
        createdAt: now,
        status: 'active',
      }),
      ctx: { tenantId: tenant, occurredAt: now, actor: { actorType: 'USER' as const, actorUserId: userId } },
      idempotencyKey: `client_created:${clientId}`,
    }), `CLIENT_CREATED client=${clientId}`);

    // Create default location if we have address data
    if (contact.addressLine1 || contact.phone || contact.email) {
      const locationId = await trx.raw('SELECT gen_random_uuid() as id').then(r => r.rows[0].id);

      const [insertedLocation] = await db.table('client_locations').insert({
        tenant,
        location_id: locationId,
        client_id: clientId,
        location_name: 'Main Office',
        address_line1: contact.addressLine1 ?? '',
        city: contact.city ?? '',
        state_province: contact.region,
        postal_code: contact.postalCode,
        country_code: this.guessCountryCode(contact.country),
        country_name: contact.country ?? '',
        phone: contact.phone,
        email: contact.email,
        is_default: true,
        is_billing_address: true,
        is_shipping_address: true,
        is_active: true,
        created_at: now,
        updated_at: now
      }).returning('*');
      queueXeroLocationCreated(trx, tenant, userId, insertedLocation);
    }

    return {
      refused,
      clientId,
      clientName: created.client_name,
      billingEmail: created.billing_email ?? null,
      locationEmail: (contact.addressLine1 || contact.phone || contact.email) ? contact.email : null,
      // The event contract requires an ISO-8601 string; `returning('*')` hands
      // back a pg Date, whose default stringification is not that.
      createdAt: created.created_at ? new Date(created.created_at).toISOString() : now,
      status: (created as { properties?: { status?: string } }).properties?.status
        ?? (created.is_inactive ? 'inactive' : 'active'),
    };
  }

  /**
   * Update an existing client's location with Xero contact data.
   */
  private async updateClientLocation(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string,
    contact: ParsedXeroContact,
    userId?: string
  ): Promise<{ previousEmail: string | null; nextEmail: string | null }> {
    const now = new Date().toISOString();
    const db = tenantDb(trx, tenant);

    // Find existing default location
    const existingLocation = await db.table<DbClientLocation>('client_locations')
      .where('client_id', clientId)
      .where('is_default', true)
      .first();

    const locationData: Partial<IClientLocation> = {
      updated_at: now
    };

    if (contact.addressLine1) locationData.address_line1 = contact.addressLine1;
    if (contact.addressLine2) locationData.address_line2 = contact.addressLine2;
    if (contact.city) locationData.city = contact.city;
    if (contact.region) locationData.state_province = contact.region;
    if (contact.postalCode) locationData.postal_code = contact.postalCode;
    if (contact.country) locationData.country_name = contact.country;
    if (contact.phone) locationData.phone = contact.phone;
    if (contact.email) locationData.email = contact.email;

    if (existingLocation) {
      const [updatedLocation] = await db.table('client_locations')
        .where('location_id', existingLocation.location_id)
        .update(locationData)
        .returning('*');
      queueXeroLocationUpdated(trx, tenant, userId, existingLocation as unknown as IClientLocation, updatedLocation);
      return {
        previousEmail: existingLocation.email ?? null,
        nextEmail: updatedLocation?.email ?? contact.email ?? existingLocation.email ?? null,
      };
    } else {
      // Create a new default location
      const locationId = await trx.raw('SELECT gen_random_uuid() as id').then(r => r.rows[0].id);

      const [insertedLocation] = await db.table('client_locations').insert({
        tenant,
        location_id: locationId,
        client_id: clientId,
        location_name: 'Main Office',
        address_line1: contact.addressLine1 ?? '',
        city: contact.city ?? '',
        state_province: contact.region,
        postal_code: contact.postalCode,
        country_code: this.guessCountryCode(contact.country),
        country_name: contact.country ?? '',
        phone: contact.phone,
        email: contact.email,
        is_default: true,
        is_billing_address: true,
        is_shipping_address: true,
        is_active: true,
        created_at: now,
        updated_at: now
      }).returning('*');
      queueXeroLocationCreated(trx, tenant, userId, insertedLocation);
      return {
        previousEmail: null,
        nextEmail: insertedLocation?.email ?? contact.email ?? null,
      };
    }
  }

  /**
   * Create a client mapping for Xero CSV integration.
   */
  private async createClientMapping(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string,
    xeroContactName: string
  ): Promise<void> {
    const now = new Date().toISOString();
    const db = tenantDb(trx, tenant);

    // Use the client ID as the external ID since we embed it in tracking categories
    // and use it for reconciliation
    const externalId = `xero_contact:${xeroContactName}`;

    try {
      await db.table('tenant_external_entity_mappings').insert({
        id: trx.raw('gen_random_uuid()'),
        tenant,
        integration_type: ADAPTER_TYPE,
        alga_entity_type: 'client',
        alga_entity_id: clientId,
        external_entity_id: externalId,
        external_realm_id: null,
        sync_status: 'synced',
        metadata: { contactName: xeroContactName },
        created_at: now,
        updated_at: now
      });
    } catch (err: any) {
      // Ignore duplicate key errors
      if (err?.code !== '23505') {
        throw err;
      }
    }
  }

  /**
   * Guess ISO country code from country name.
   */
  private guessCountryCode(countryName: string | null): string {
    if (!countryName) return 'US';

    const normalized = countryName.toLowerCase().trim();
    const countryMap: Record<string, string> = {
      'united states': 'US',
      'usa': 'US',
      'us': 'US',
      'united kingdom': 'GB',
      'uk': 'GB',
      'great britain': 'GB',
      'australia': 'AU',
      'new zealand': 'NZ',
      'canada': 'CA',
      'germany': 'DE',
      'france': 'FR',
      'japan': 'JP',
      'china': 'CN',
      'india': 'IN',
      'brazil': 'BR',
      'mexico': 'MX',
      'spain': 'ES',
      'italy': 'IT',
      'netherlands': 'NL',
      'singapore': 'SG',
      'ireland': 'IE'
    };

    return countryMap[normalized] ?? normalized.substring(0, 2).toUpperCase();
  }

  /**
   * Get all client mappings for Xero CSV.
   */
  async getClientMappings(): Promise<Array<{
    clientId: string;
    clientName: string;
    xeroContactName: string;
    lastSyncedAt: string | null;
  }>> {
    const { knex, tenant } = await createTenantKnex();

    if (!tenant) {
      throw new Error('Tenant not found');
    }

    const db = tenantDb(knex, tenant);
    const rowsQuery = db.table('tenant_external_entity_mappings as m');
    db.tenantJoin(rowsQuery, 'clients as c', 'm.alga_entity_id', 'c.client_id');

    const rows = (await rowsQuery
      .select(
        'c.client_id as clientId',
        'c.client_name as clientName',
        'm.external_entity_id',
        'm.metadata',
        'm.last_synced_at as lastSyncedAt'
      )
      .where('m.integration_type', ADAPTER_TYPE)
      .where('m.alga_entity_type', 'client')) as unknown as DbClientMappingSummaryRow[];

    return rows.map(row => ({
      clientId: row.clientId,
      clientName: row.clientName,
      xeroContactName: (row.metadata as { contactName?: string })?.contactName ??
                       row.external_entity_id.replace('xero_contact:', ''),
      lastSyncedAt: row.lastSyncedAt
    }));
  }
}

export default XeroCsvClientSyncService;
