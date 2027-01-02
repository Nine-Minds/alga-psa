import { ticketIndexer } from '@alga-psa/search/indexers/ticket';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { WORKSPACE_APPLIERS } from './workspaceAppliers';
import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { assertHumanWorkAssignee, HumanWorkAssigneeInvalidError } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import { assertCanActOnBehalf } from '@alga-psa/scheduling/lib/timeEntryDelegationCore';
import { assertTimeEntryCreateInScope } from '@alga-psa/scheduling/lib/timeEntryCreateScope';
import { assertTimeEntryWorkItemAccess } from '@alga-psa/scheduling/lib/timeEntryAuthorization';
import { silentTicketCreation } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { auditCloseRulesBypassIfGated } from '@alga-psa/shared/lib/ticketCloseRules';
import { TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE } from '@alga-psa/shared/lib/ticketActivity';
import {
  AMP_BILLING_FREQUENCY_TEXT_EXTENSION_KEY,
  AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY,
  normalizeContractBillingFrequency,
  type AmpAssetRecord,
  type AmpCheckoutRecord,
  type AmpContractRecord,
  type AmpTimeEntryRecord,
  type AmpContactRecord,
  type AmpLicenseRecord,
  type AmpProductStockRecord,
  type AmpStockLocationRecord,
  type AmpEntityType,
  type AmpLocationRecord,
  type AmpOrganizationRecord,
  type AmpCatalogPriceRecord,
  type AmpProductRecord,
  type AmpServiceRecord,
  type AmpVendorProductRecord,
  AMP_PRICE_ERROR_EXTENSION_KEY,
  AMP_PRICE_TEXT_EXTENSION_KEY,
  AMP_ASSUMED_CURRENCY_EXTENSION_KEY,
  type AmpTicketCommentRecord,
  type AmpTicketRecord,
} from '@alga-psa/migration-spec';
import { isLicensedUserType } from '@alga-psa/types';
import { checkOut, recordHistoricalCheckout } from '@alga-psa/shared/models/assetCheckoutModel';
import { createLicenseService } from '@alga-psa/assets/lib/licenses';
import { adjustStockCore } from '@alga-psa/inventory/lib/adjust';
import { lockStockLevel } from '@alga-psa/shared/lib/inventory/stockMovements';
import { computeWorkDateFields, registerAfterCommit, resolveUserTimeZone, tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildClientCreatedPayload } from '@alga-psa/workflow-streams';
import { createLocation, replaceContactLocations } from '@alga-psa/clients/models';
import { ClientModel } from '@alga-psa/shared/models/clientModel';
import { createContactAs } from '@alga-psa/shared/models/contactCreateCommand';
import {
  HISTORICAL_COMMENT_ERROR_PREFIX,
  HISTORICAL_TICKET_ERROR_PREFIX,
  TicketModel,
} from '@alga-psa/shared/models/ticketModel';
import {
  carriedCommentAuthor,
  carriedSourceNumber,
  carriedTimestamp,
  recordSourceTicketNumber,
} from './carriedHistory';
import { createAssetInTransaction } from '@alga-psa/assets/lib/assetCreateCore';
// LEVERAGE: pattern asset-attribute-coercion — same coercion used by planner validation.
import { coerceAttributeValue } from '@alga-psa/assets/lib/assetTypeAttributes';
import { setAssetAssignee } from '@alga-psa/shared/models/assetAssignmentModel';
import {
  assetTagClaimsRequired,
  claimAssetTag,
  effectiveAssetTagSql,
  normalizeAssetTag,
} from '@alga-psa/shared/services/assetNumbering';
import {
  createProductCore,
  findProductBySkuCore,
  normalizeProductSku,
} from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { resolveConfiguredTenantCurrency } from '@alga-psa/inventory/lib/tenantCurrency';
import { createOrMatchVendorCore, findVendorByNameCore } from '@alga-psa/inventory/lib/vendors';
import { isExternalPsaSource } from '../sourceTypes';
import { upsertVendorProductCore } from '@alga-psa/inventory/lib/vendorProducts';
import { isSupportedCurrency } from '@alga-psa/core/formatters';
import { createClientContractAssignment, getTenantLocalToday, resolveClientContractCurrency } from '@alga-psa/shared/billingClients';
import { toCalendarDate } from '@alga-psa/shared/billingClients/resolveFixedLineRate';
import { createServiceCore } from '@alga-psa/billing/lib/catalog/serviceCatalogCore';
import {
  describeCatalogCandidate,
  resolveCatalogItemKey,
  type CatalogItemKeyRow,
} from '@alga-psa/billing/lib/catalog/catalogItemKey';
import { loadCatalogIndex } from '@alga-psa/billing/lib/catalog/catalogItemIndex';
import {
  todayCalendarDate,
} from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { getPriceBook, onlyPublishedPriceBookRows } from '@alga-psa/billing/lib/catalog/priceBooks';
import {
  extractCheckoutUserHolderIdentity,
  lookupMappedCheckoutUserId,
} from '../checkoutUserMapping';
import { activeMspTechnicians, lookupMappedTechnicianUserId, UnmappedTechnicianError } from '../technicianUserMapping';
import type { ApplierContext } from './context';
import {
  asNonEmptyString,
  computeAssetEnrichment,
  computeContactEnrichment,
  computeLocationEnrichment,
  computeOrganizationEnrichment,
  extractAssetAssigneeRef,
  extractPurchaseExtensionFields,
  extractSuppliedAssetTag,
  parseImporterWinsFields,
  parseJsonObject,
  type ExistingAssetEnrichmentRow,
  type ExistingClientEnrichmentRow,
  type ExistingContactEnrichmentRow,
  type ExistingLocationEnrichmentRow,
} from '../reconciliationEnrichment';
import {
  CATALOG_PRICE_ALREADY_EFFECTIVE,
  CATALOG_PRICE_OUTCOME_PREFIX,
  billingFrequencyDefaultedWarning,
  skuMatchWarning,
  type MigrationConflictResolution,
  type MigrationMatchKey,
  type MigrationPlannedFieldDifference,
  type MigrationPlannedOutcome,
} from '../types';

export interface AppliedTarget {
  targetEntityType: string;
  targetEntityId: string;
  warnings?: string[];
  /**
   * The record matched an existing tenant row instead of creating one. The
   * identity mapping is still written (so references and re-runs resolve), but
   * the outcome is recorded as `skipped`, never `created`.
   */
  matchedExisting?: boolean;
}

/**
 * FR-B2 / FR-J J2: an imported asset resolves its lifecycle state in order:
 * 1. Explicit operator-confirmed `statusMapping[sourceStatus]`
 * 2. Case-insensitive slug or label match in active `asset_statuses`
 * 3. Carried source `status_kind` (`deployable` | `pending` | `undeployable` | `archived`)
 *    matched to the tenant's first active status of that kind
 * 4. Fallback to `'active'` rather than creating statuses behind the operator's back.
 */
async function resolveImportedAssetStatus(
  trx: Knex.Transaction,
  tenant: string,
  sourceStatus?: string | null,
  statusKind?: string | null,
  statusMapping?: Record<string, string>
): Promise<string> {
  const raw = String(sourceStatus ?? '').trim();
  if (raw && statusMapping && Object.prototype.hasOwnProperty.call(statusMapping, raw) && statusMapping[raw]) {
    return statusMapping[raw];
  }

  const db = tenantDb(trx, tenant);
  if (raw) {
    const slugCandidate = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const match = await db.table('asset_statuses')
      .where({ is_active: true })
      .where((builder: Knex.QueryBuilder) => {
        builder.whereRaw('lower(slug) = ?', [slugCandidate]).orWhereRaw('lower(label) = ?', [raw.toLowerCase()]);
      })
      .first<{ slug: string }>('slug');
    if (match?.slug) return match.slug;
  }

  const normalizedKind = String(statusKind ?? '').trim().toLowerCase();
  if (normalizedKind && ['deployable', 'pending', 'undeployable', 'archived'].includes(normalizedKind)) {
    const kindMatch = await db.table('asset_statuses')
      .where({ is_active: true })
      .whereRaw('lower(kind) = ?', [normalizedKind])
      .orderBy('display_order', 'asc')
      .first<{ slug: string }>('slug');
    if (kindMatch?.slug) return kindMatch.slug;
  }

  return 'active';
}

/** Build BlockNote paragraph blocks from plain-text notes (e.g., Snipe-IT hardware notes). */
function plainTextToBlockNoteJson(plainText: string): string {
  const lines = plainText.replace(/\r\n?/g, '\n').split('\n');
  const blocks = lines.map((line) => ({
    type: 'paragraph',
    props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default' },
    content: line.length > 0 ? [{ type: 'text', text: line, styles: {} }] : [],
  }));
  return JSON.stringify(blocks);
}

/**
 * Create (or update when an existing asset notes document is already linked) a
 * BlockNote notes document for an asset inside the current savepoint transaction,
 * mirroring `packages/assets/src/actions/assetNoteActions.ts`.
 */
async function upsertPlainTextAssetNotesDocument(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string,
  assetId: string,
  assetName: string,
  plainText: string,
  existingNotesDocumentId: string | null = null,
): Promise<string> {
  const db = tenantDb(trx, tenant);
  const blockData = plainTextToBlockNoteJson(plainText);

  if (existingNotesDocumentId) {
    const existingDoc = await db
      .table('documents')
      .where({ document_id: existingNotesDocumentId })
      .first<{ document_id: string }>('document_id');
    if (existingDoc) {
      const existingContent = await db
        .table('document_block_content')
        .where({ document_id: existingDoc.document_id })
        .first('content_id');
      if (existingContent) {
        await db
          .table('document_block_content')
          .where({ document_id: existingDoc.document_id })
          .update({ block_data: blockData, updated_at: trx.fn.now() });
      } else {
        await db.table('document_block_content').insert({
          content_id: randomUUID(),
          document_id: existingDoc.document_id,
          block_data: blockData,
          tenant,
          created_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        });
      }
      await db
        .table('documents')
        .where({ document_id: existingDoc.document_id })
        .update({ updated_at: trx.fn.now(), edited_by: actorUserId });
      return existingDoc.document_id;
    }
  }

  const documentId = randomUUID();
  await db.table('documents').insert({
    document_id: documentId,
    document_name: `${assetName} Notes`,
    user_id: actorUserId,
    created_by: actorUserId,
    tenant,
    type_id: null,
    order_number: 0,
  });
  await db.table('document_block_content').insert({
    content_id: randomUUID(),
    document_id: documentId,
    block_data: blockData,
    tenant,
    created_at: trx.fn.now(),
    updated_at: trx.fn.now(),
  });
  await db.table('document_associations').insert({
    association_id: randomUUID(),
    document_id: documentId,
    entity_id: assetId,
    entity_type: 'asset',
    tenant,
    created_at: trx.fn.now(),
  });
  await db
    .table('assets')
    .where({ asset_id: assetId })
    .update({ notes_document_id: documentId, updated_at: trx.fn.now() });
  return documentId;
}

async function resolveAssetVendorId(
  trx: Knex.Transaction,
  tenant: string,
  purchaseExt: ReturnType<typeof extractPurchaseExtensionFields>,
  vendorMapping?: Record<string, string>,
): Promise<string | undefined> {
  const db = tenantDb(trx, tenant);
  if (purchaseExt.vendor_name && vendorMapping && Object.prototype.hasOwnProperty.call(vendorMapping, purchaseExt.vendor_name)) {
    const mappedId = vendorMapping[purchaseExt.vendor_name];
    if (mappedId) {
      const existing = await db.table('vendors').where({ vendor_id: mappedId }).first<{ vendor_id: string }>('vendor_id');
      if (existing) return existing.vendor_id;
    }
  }
  if (purchaseExt.vendor_id) {
    const existing = await db.table('vendors').where({ vendor_id: purchaseExt.vendor_id }).first<{ vendor_id: string }>('vendor_id');
    if (existing) return existing.vendor_id;
  }
  if (purchaseExt.vendor_name) {
    const { vendor } = await createOrMatchVendorCore(trx, tenant, purchaseExt.vendor_name);
    return vendor.vendor_id;
  }
  return undefined;
}

export interface StagedApplierMetadata {
  migrationStagedRecordId?: string;
  customFieldValues: Record<string, unknown>;
  plannedOutcome?: MigrationPlannedOutcome | null;
  plannedMatchKey?: MigrationMatchKey | null;
  plannedTargetEntityType?: string | null;
  plannedTargetEntityId?: string | null;
  importerWinsFields?: string[];
  conflictResolution?: MigrationConflictResolution | null;
}

export interface EntityApplier {
  readonly entityType: AmpEntityType;
  readonly targetEntityType: string;
  apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>,
    staged?: StagedApplierMetadata
  ): Promise<AppliedTarget>;
}

async function persistAppliedFieldDifferences(
  trx: Knex.Transaction,
  tenant: string,
  stagedRecordId: string | undefined,
  differences: readonly MigrationPlannedFieldDifference[]
): Promise<void> {
  if (!stagedRecordId) return;
  await tenantDb(trx, tenant)
    .table('migration_staged_records')
    .where({ migration_staged_record_id: stagedRecordId })
    .update({ planned_field_differences: JSON.stringify(differences) });
}

/** Leading calendar date of an AMP timestamp, or undefined if it has none. */
function sourceCreatedDate(value?: string | null): string | undefined {
  const match = typeof value === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(value.trim()) : null;
  return match ? match[0] : undefined;
}

/**
 * Organizations → clients through the transaction-scoped shared model. This
 * keeps the target mutation in the same transaction as the AMP identity and
 * outcome ledger rows.
 */
export class OrganizationMigrationApplier implements EntityApplier {
  readonly entityType = 'organizations' as const;
  readonly targetEntityType = 'client';

  async apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>,
    staged?: StagedApplierMetadata
  ): Promise<AppliedTarget> {
    if (staged?.plannedOutcome === 'matched' && staged.plannedTargetEntityId) {
      const db = tenantDb(trx, context.tenant);
      const existing = await db
        .table<ExistingClientEnrichmentRow>('clients')
        .where({ client_id: staged.plannedTargetEntityId })
        .forUpdate()
        .first('client_id', 'client_name', 'url', 'client_since', 'properties');
      if (!existing) {
        throw new Error(`Matched client ${staged.plannedTargetEntityId} was not found in this tenant.`);
      }
      const plan = computeOrganizationEnrichment(
        existing,
        payload,
        parseImporterWinsFields(staged.importerWinsFields)
      );
      const updates: Record<string, unknown> = { ...plan.columnUpdates };
      if (plan.mergedProperties) {
        updates.properties = JSON.stringify(plan.mergedProperties);
      }
      if (Object.keys(updates).length > 0) {
        await db
          .table('clients')
          .where({ client_id: existing.client_id })
          .update({ ...updates, updated_at: trx.fn.now() });
      }
      await persistAppliedFieldDifferences(
        trx,
        context.tenant,
        staged.migrationStagedRecordId,
        plan.differences
      );
      return { targetEntityType: this.targetEntityType, targetEntityId: existing.client_id };
    }

    const record = payload as unknown as AmpOrganizationRecord;
    const client = await ClientModel.createClient({
      client_name: record.name,
      url: record.website ?? undefined,
      phone_no: record.phone ?? undefined,
      // Tenure carried over from the source PSA: when the organization was
      // created there, not when this row lands here. An unreadable timestamp
      // falls back to created_at rather than failing the whole organization.
      client_since: sourceCreatedDate(record.created_at),
      properties: {
        ...(record.website ? { website: record.website } : {}),
        ...(record.phone ? { phone: record.phone } : {}),
      },
    }, context.tenant, trx);

    // A migrated organization is a real new client; publish client.created once the batch commits.
    const occurredAt = new Date().toISOString();
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_CREATED',
      payload: buildClientCreatedPayload({
        clientId: client.client_id,
        clientName: client.client_name,
        createdAt: occurredAt,
        status: client.is_inactive ? 'inactive' : 'active',
      }),
      ctx: { tenantId: context.tenant, occurredAt },
      idempotencyKey: `client_created:${client.client_id}`,
    }), `CLIENT_CREATED client=${client.client_id}`);

    return { targetEntityType: this.targetEntityType, targetEntityId: client.client_id };
  }
}

/** Locations → client_locations via the transaction-scoped model API. */
export class LocationMigrationApplier implements EntityApplier {
  readonly entityType = 'locations' as const;
  readonly targetEntityType = 'client_location';

  async apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>,
    staged?: StagedApplierMetadata
  ): Promise<AppliedTarget> {
    if (staged?.plannedOutcome === 'matched' && staged.plannedTargetEntityId) {
      const db = tenantDb(trx, context.tenant);
      const existing = await db
        .table<ExistingLocationEnrichmentRow>('client_locations')
        .where({ location_id: staged.plannedTargetEntityId })
        .forUpdate()
        .first(
          'location_id',
          'client_id',
          'location_name',
          'address_line2',
          'state_province',
          'postal_code',
          'phone'
        );
      if (!existing) {
        throw new Error(
          `Matched client location ${staged.plannedTargetEntityId} was not found in this tenant.`
        );
      }
      const plan = computeLocationEnrichment(
        existing,
        payload,
        parseImporterWinsFields(staged.importerWinsFields)
      );
      if (Object.keys(plan.columnUpdates).length > 0) {
        await db
          .table('client_locations')
          .where({ location_id: existing.location_id })
          .update({ ...plan.columnUpdates, updated_at: trx.fn.now() });
      }
      await persistAppliedFieldDifferences(
        trx,
        context.tenant,
        staged.migrationStagedRecordId,
        plan.differences
      );
      return { targetEntityType: this.targetEntityType, targetEntityId: existing.location_id };
    }

    const record = payload as unknown as AmpLocationRecord;
    const clientId = await context.resolveReference(
      trx,
      'organizations',
      record.organization_package_record_id
    );
    if (!clientId) {
      throw new Error(
        `Owning organization ${record.organization_package_record_id} has not been applied; the location cannot be placed.`
      );
    }

    const countryCode = record.country_code?.trim().toUpperCase() ?? '';
    const countryName = countryNameForCode(countryCode);
    if (!record.address_line1?.trim() || !record.city?.trim() || !countryCode || !countryName) {
      // This should have been caught by preflight. Keep the domain invariant
      // explicit here too so a manually altered staging row cannot create an
      // invalid location mid-apply.
      throw new Error('Location requires address line 1, city, country code, and country name.');
    }
    const location = await createLocation(trx, context.tenant, clientId, {
      location_name: record.name,
      address_line1: record.address_line1,
      address_line2: record.address_line2 ?? undefined,
      city: record.city,
      state_province: record.region ?? undefined,
      postal_code: record.postal_code ?? undefined,
      country_code: countryCode,
      country_name: countryName,
      phone: record.phone ?? undefined,
      is_active: true,
    });

    return { targetEntityType: this.targetEntityType, targetEntityId: location.location_id };
  }
}

function countryNameForCode(countryCode: string): string | null {
  if (!/^[A-Z]{2}$/.test(countryCode)) return null;
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(countryCode) ?? null;
  } catch {
    return null;
  }
}

/** Contacts via the actor create command, as the user who started the run (transaction-scoped). */
export class ContactMigrationApplier implements EntityApplier {
  readonly entityType = 'contacts' as const;
  readonly targetEntityType = 'contact';

  async apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>,
    staged?: StagedApplierMetadata
  ): Promise<AppliedTarget> {
    const record = payload as unknown as AmpContactRecord;
    const warnings: string[] = [];

    if (staged?.plannedOutcome === 'matched' && staged.plannedTargetEntityId) {
      const db = tenantDb(trx, context.tenant);
      const existingRow = await db
        .table<{ contact_name_id: string; client_id: string | null; role: string | null }>('contacts')
        .where({ contact_name_id: staged.plannedTargetEntityId })
        .forUpdate()
        .first('contact_name_id', 'client_id', 'role');
      if (!existingRow) {
        throw new Error(`Matched contact ${staged.plannedTargetEntityId} was not found in this tenant.`);
      }

      const [phoneRows, locationRows] = await Promise.all([
        db
          .table<{
            contact_name_id: string;
            canonical_type: string | null;
            phone_number: string;
            is_default: boolean;
            display_order: number;
          }>('contact_phone_numbers')
          .where({ contact_name_id: existingRow.contact_name_id })
          .select('canonical_type', 'phone_number', 'is_default', 'display_order'),
        db
          .table<{ contact_name_id: string; location_id: string; is_primary: boolean }>('contact_locations')
          .where({ contact_name_id: existingRow.contact_name_id })
          .select('location_id', 'is_primary'),
      ]);

      const existingContact: ExistingContactEnrichmentRow = {
        contact_name_id: existingRow.contact_name_id,
        client_id: existingRow.client_id,
        role: existingRow.role,
        hasWorkPhone: phoneRows.some((p) => p.canonical_type === 'work'),
        workPhone: phoneRows.find((p) => p.canonical_type === 'work')?.phone_number ?? null,
        hasMobilePhone: phoneRows.some((p) => p.canonical_type === 'mobile'),
        mobilePhone: phoneRows.find((p) => p.canonical_type === 'mobile')?.phone_number ?? null,
        hasLocation: locationRows.length > 0,
        primaryLocationId:
          locationRows.find((l) => l.is_primary)?.location_id ?? locationRows[0]?.location_id ?? null,
      };

      let resolvedLocationId: string | null = null;
      if (record.location_package_record_id) {
        const candidateLocationId = await context.resolveReference(
          trx,
          'locations',
          record.location_package_record_id
        );
        if (!candidateLocationId) {
          warnings.push(
            JSON.stringify({
              code: 'CONTACT_LOCATION_NOT_APPLIED',
              context: { locationId: record.location_package_record_id },
            })
          );
        } else if (existingRow.client_id) {
          const validLoc = await db
            .table('client_locations')
            .where({ location_id: candidateLocationId, client_id: existingRow.client_id })
            .first('location_id');
          if (validLoc) {
            resolvedLocationId = candidateLocationId;
          }
        }
      }

      const plan = computeContactEnrichment({
        existing: existingContact,
        payload,
        customFieldValues: staged.customFieldValues ?? {},
        importerWinsFields: parseImporterWinsFields(staged.importerWinsFields),
        resolvedLocationId,
      });

      if (plan.applyRole !== null) {
        await db
          .table('contacts')
          .where({ contact_name_id: existingRow.contact_name_id })
          .update({ role: plan.applyRole, updated_at: trx.fn.now() });
      }

      let hasDefaultPhone = phoneRows.some((p) => p.is_default);
      let nextOrder = phoneRows.reduce((max, p) => Math.max(max, Number(p.display_order ?? 0) + 1), 0);
      if (plan.addWorkPhone) {
        await db.table('contact_phone_numbers').insert({
          tenant: context.tenant,
          contact_phone_number_id: randomUUID(),
          contact_name_id: existingRow.contact_name_id,
          phone_number: plan.addWorkPhone,
          canonical_type: 'work',
          is_default: !hasDefaultPhone,
          display_order: nextOrder++,
        });
        hasDefaultPhone = true;
      }
      if (plan.addMobilePhone) {
        await db.table('contact_phone_numbers').insert({
          tenant: context.tenant,
          contact_phone_number_id: randomUUID(),
          contact_name_id: existingRow.contact_name_id,
          phone_number: plan.addMobilePhone,
          canonical_type: 'mobile',
          is_default: !hasDefaultPhone,
          display_order: nextOrder++,
        });
      }

      if (plan.addPrimaryLocationId) {
        await replaceContactLocations(
          trx,
          context.tenant,
          existingRow.contact_name_id,
          [{ location_id: plan.addPrimaryLocationId, is_primary: true }],
          { createdBy: context.actorUserId }
        );
      }

      await persistAppliedFieldDifferences(
        trx,
        context.tenant,
        staged.migrationStagedRecordId,
        plan.differences
      );

      return {
        targetEntityType: this.targetEntityType,
        targetEntityId: existingRow.contact_name_id,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const carriedClientName = readCarriedClientName(record);

    let clientId: string | null = null;
    if (record.organization_package_record_id) {
      clientId = await context.resolveReference(
        trx,
        'organizations',
        record.organization_package_record_id
      );
      if (!clientId) {
        throw new Error(
          `Owning organization ${record.organization_package_record_id} has not been applied; the contact cannot be placed.`
        );
      }
    } else if (carriedClientName) {
      // A single-sheet contacts import has no organizations table to resolve
      // against, so the carried name is matched against existing tenant clients
      // and the configured default is the fallback. An unmatched name is a
      // diagnostic, never a rejection.
      clientId = await context.resolveClientByName(trx, carriedClientName);
      if (!clientId) {
        const fallback = context.configuration.defaultClientId ?? null;
        if (fallback) {
          clientId = fallback;
          warnings.push(
            `Client "${carriedClientName}" was not matched to an existing client; the configured default client was used.`
          );
        } else {
          warnings.push(
            `Client "${carriedClientName}" was not matched to an existing client and no default client is configured; the contact was created without a client.`
          );
        }
      }
    } else {
      clientId = context.configuration.defaultClientId ?? null;
      if (!clientId) {
        throw new Error('Contact has no organization and no default client is configured.');
      }
    }

    const fullName = [record.first_name, record.last_name]
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join(' ')
      .trim();
    if (!fullName) {
      throw new Error('Contact has no first or last name; a full name is required.');
    }
    if (!record.email) {
      throw new Error('Contact has no email address; the contact model requires one.');
    }

    let locationId: string | null = null;
    if (record.location_package_record_id) {
      locationId = await context.resolveReference(trx, 'locations', record.location_package_record_id);
      // The site may have been skipped by conversion or have failed to apply.
      // The contact itself is complete, so it is imported without the site and
      // its outcome says which site was lost — losing the contact (and every
      // other contact at that site) is worse than losing one reference.
      if (!locationId) {
        warnings.push(JSON.stringify({
          code: 'CONTACT_LOCATION_NOT_APPLIED',
          context: { locationId: record.location_package_record_id },
        }));
      }
    }
    // AMP carries additional source phone columns as custom fields. Preserve
    // mobile numbers in the normal contact phone model, without creating users.
    const mobile = Object.entries(staged?.customFieldValues ?? {}).find(([name]) =>
      ['phonemobile', 'mobilephone', 'mobile'].includes(name.toLowerCase().replace(/[^a-z]/g, '')))?.[1];
    const mobilePhone = typeof mobile === 'string' || typeof mobile === 'number' ? String(mobile).trim() : '';
    const phoneNumbers = [
      ...(record.phone ? [{ phone_number: record.phone, canonical_type: 'work' as const, is_default: true }] : []),
      ...(mobilePhone ? [{ phone_number: mobilePhone, canonical_type: 'mobile' as const, is_default: !record.phone }] : []),
    ];

    // The run's user creates the contact through the one command (RBAC, record-create scope, scope-projected
    // duplicate check, one `contact.created`). The per-record savepoint is a knex savepoint, so a failed record
    // unwinds its queued event with it; the command's default publisher is therefore the only one. A refusal
    // throws and surfaces as this record's failure outcome.
    const actor = await context.contactCreateActor(trx);
    const contact = await createContactAs(trx, {
      tenant: context.tenant,
      actor,
      input: {
        full_name: fullName,
        email: record.email,
        client_id: clientId ?? undefined,
        role: record.title ?? undefined,
        phone_numbers: phoneNumbers.length ? phoneNumbers : undefined,
      },
    });

    if (locationId) {
      // The shared writer enforces tenant and owning-client consistency. This
      // shares the contact's savepoint and identity-ledger transaction.
      await replaceContactLocations(trx, context.tenant, contact.contact_name_id,
        [{ location_id: locationId, is_primary: true }], { createdBy: actor.user_id });
    }

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: contact.contact_name_id,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

/** Read the carried client name stashed by the CSV converter, if any. */
function readCarriedClientName(record: AmpContactRecord): string | null {
  const extensionJson = record.extension_json;
  if (typeof extensionJson !== 'string' || extensionJson.length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(extensionJson) as Record<string, unknown>;
    const value = parsed[AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY];
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  } catch {
    return null;
  }
}

/** Tickets via TicketModel.createTicket with preflight-resolved references. */
export class TicketMigrationApplier implements EntityApplier {
  readonly entityType = 'tickets' as const;
  readonly targetEntityType = 'ticket';

  async apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>
  ): Promise<AppliedTarget> {
    const record = payload as unknown as AmpTicketRecord;
    const ticketConfig = context.configuration.tickets;
    if (!ticketConfig) {
      throw new Error('Ticket configuration is missing; preflight must pass before applying.');
    }

    let clientId: string | null = null;
    if (record.organization_package_record_id) {
      clientId = await context.resolveReference(
        trx,
        'organizations',
        record.organization_package_record_id
      );
    }
    if (!clientId) {
      clientId = ticketConfig.defaultRequesterClientId;
    }

    let contactId: string | undefined;
    if (record.requester_package_record_id) {
      const resolved = await context.resolveReference(
        trx,
        'contacts',
        record.requester_package_record_id
      );
      contactId = resolved ?? undefined;
    }

    let locationId: string | undefined;
    if (record.location_package_record_id) {
      const resolved = await context.resolveReference(
        trx,
        'locations',
        record.location_package_record_id
      );
      locationId = resolved ?? undefined;
    }

    const statusId = record.status_name ? ticketConfig.statusMapping[record.status_name] : ticketConfig.defaultStatusId ?? undefined;
    if (record.status_name && !statusId) {
      throw new Error(`Source status "${record.status_name}" is not mapped.`);
    }
    const priorityId = record.priority_name
      ? ticketConfig.priorityMapping[record.priority_name]
      : ticketConfig.defaultPriorityId ?? undefined;
    if (record.priority_name && !priorityId) {
      throw new Error(`Source priority "${record.priority_name}" is not mapped.`);
    }

    const category = (record.category_name && ticketConfig.categoryMapping?.[record.category_name]) || { categoryId: ticketConfig.defaultCategoryId, subcategoryId: ticketConfig.defaultSubcategoryId };
    // Recheck the selected values after preflight, without traversing every
    // source mapping again for every ticket in a large migration. The run
    // caches each distinct combination, so this is four queries per
    // combination rather than per record.
    const boardErrors = await context.boardSelectionErrors(trx, {
      boardId: ticketConfig.boardId, defaultRequesterClientId: clientId,
      statusMapping: {}, priorityMapping: {}, defaultStatusId: statusId,
      defaultPriorityId: priorityId, defaultCategoryId: category.categoryId,
      defaultSubcategoryId: category.subcategoryId,
    });
    if (boardErrors.length) throw new Error(boardErrors.join(' '));
    const warnings: string[] = [];
    const baseInput = {
      title: record.title,
      description: record.description ?? undefined,
      board_id: ticketConfig.boardId,
      status_id: statusId,
      priority_id: priorityId,
      category_id: category.categoryId ?? undefined,
      subcategory_id: category.subcategoryId ?? undefined,
      client_id: clientId,
      contact_id: contactId,
      location_id: locationId,
      assigned_to: ticketConfig.defaultAssigneeId ?? undefined,
      entered_by: context.actorUserId,
      source: 'migration',
      closed_at: record.closed_at ?? undefined,
      is_closed: Boolean(record.closed_at),
      attributes: record.category_name ? { source_category: record.category_name } : undefined,
    };
    // The source's own opening (and closure) time, so an imported ticket does
    // not claim it was raised at import time. `silentTicketCreation` below is
    // what the model requires before it will backdate: no SLA start, no
    // TICKET_CREATED, no notifications.
    const enteredAt = carriedTimestamp(record.created_at) ?? record.created_at?.trim();
    const closedAt = carriedTimestamp(record.closed_at) ?? record.closed_at?.trim();
    const historical = enteredAt
      ? { entered_at: enteredAt, ...(closedAt ? { closed_at: closedAt } : {}) }
      : undefined;

    const create = (input: typeof baseInput & { historical?: { entered_at: string; closed_at?: string } }) =>
      TicketModel.createTicket(
        input,
        context.tenant,
        trx,
        // Keep the import's R6 default policy; explicit selections were checked above.
        { boardFieldPolicy: 'fallback' },
        silentTicketCreation('data migration'),
        undefined,
        context.actorUserId
      );

    let created: Awaited<ReturnType<typeof create>>;
    let backdated = false;
    if (historical) {
      // A record whose dates break the model's invariants (future date,
      // entered_at after closed_at, a closed status with no closure time, an
      // open status carrying one) must not cost the operator the ticket: it is
      // imported without the backdate and the outcome says so.
      const savepoint = `amp_ticket_${randomUUID().replace(/-/g, '')}`;
      await trx.raw(`SAVEPOINT ${savepoint}`);
      try {
        created = await create({ ...baseInput, historical });
        await trx.raw(`RELEASE SAVEPOINT ${savepoint}`);
        backdated = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.startsWith(HISTORICAL_TICKET_ERROR_PREFIX)) throw error;
        await trx.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        warnings.push(
          'TICKET_SOURCE_DATES_UNUSABLE'
        );
        created = await create(baseInput);
      }
    } else {
      created = await create(baseInput);
    }

    // The funnel leaves off a requester who belongs to another client; the outcome says so.
    if (created.dropped_contact_id) warnings.push('TICKET_REQUESTER_DROPPED');

    // A ticket imported already closed never passed through the close-rule
    // gates; record the bypass on boards that have gates enabled. Only the
    // backdated path actually closes the ticket, so a date that fell back
    // leaves an open ticket and nothing to record.
    // LEVERAGE: pattern historical-import-close-bypass-activity — same "imported closed => audit CLOSE_RULES_BYPASSED" as the REST import (TicketService) and the CSV import (ticketImportActions.ts)
    if (backdated && historical?.closed_at) {
      await auditCloseRulesBypassIfGated(
        trx,
        context.tenant,
        created.ticket_id,
        ticketConfig.boardId,
        'import',
        { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: context.actorUserId },
        TICKET_ACTIVITY_SOURCE.SYSTEM,
      );
    }

    const sourceNumber = carriedSourceNumber(record.source_ticket_number);
    if (sourceNumber) {
      warnings.push(...(await recordSourceTicketNumber(trx, context, created.ticket_id, sourceNumber, record.external_identifier_namespace)));
    }

    // Silent imports bypass event subscribers. Index in the ledger transaction
    // so a committed ticket is immediately searchable without emitting events.
    const searchDoc = await ticketIndexer.loadOne(trx, context.tenant, created.ticket_id);
    if (searchDoc) await upsertSearchDoc(trx, searchDoc);

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: created.ticket_id,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

/** Ticket comments via TicketModel.createComment. */
export class TicketCommentMigrationApplier implements EntityApplier {
  readonly entityType = 'ticket_comments' as const;
  readonly targetEntityType = 'comment';

  async apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>
  ): Promise<AppliedTarget> {
    const record = payload as unknown as AmpTicketCommentRecord;

    const ticketId = await context.resolveReference(
      trx,
      'tickets',
      record.ticket_package_record_id
    );
    if (!ticketId) {
      throw new Error(
        `Owning ticket ${record.ticket_package_record_id} has not been applied; the comment cannot be placed.`
      );
    }

    let contactId: string | null = null;
    if (record.author_package_record_id) {
      contactId = await context.resolveReference(trx, 'contacts', record.author_package_record_id);
    }

    const warnings: string[] = [];
    // A source author with no tenant contact still has a name. It is kept as
    // retained collaboration attribution ("Name (Organization)"), never by
    // creating or guessing an Alga user. Only a genuinely author-less note
    // stays a system comment.
    const authorName = typeof record.author_name === 'string' ? record.author_name.trim() : '';
    const attribution = !contactId && authorName
      ? await carriedCommentAuthor(trx, context, authorName, record.author_organization ?? null)
      : undefined;
    if (record.author_package_record_id && !contactId) {
      warnings.push(attribution ? 'COMMENT_AUTHOR_CONTACT_UNRESOLVED' : 'COMMENT_AUTHOR_UNAVAILABLE');
    }

    const createdAt = carriedTimestamp(record.created_at) ?? record.created_at?.trim();
    const commentInput = {
      ticket_id: ticketId,
      content: record.body,
      is_internal: record.is_internal === 1,
      author_type: contactId ? ('contact' as const) : attribution ? ('internal' as const) : ('system' as const),
      contact_id: contactId ?? undefined,
      // Silence belongs to the import, not to the stamp: a package with no
      // comment dates, and the fallback below when a date cannot be carried,
      // must be as quiet as a backdated one.
      imported: true as const,
      ...(attribution ? { retained_attribution: attribution } : {}),
    };
    // No eventPublisher: an imported comment is silent — no
    // TICKET_COMMENT_ADDED, no notifications, no SLA first response, and no
    // response-state change (so no TICKET_RESPONSE_STATE_CHANGED webhook).
    const create = (createdAtIso?: string) =>
      TicketModel.createComment(
        { ...commentInput, ...(createdAtIso ? { historical: { created_at: createdAtIso } } : {}) },
        context.tenant,
        trx,
        undefined,
        undefined,
        context.actorUserId
      );

    let created: Awaited<ReturnType<typeof create>>;
    if (createdAt) {
      // A stamp the model refuses (in the future, or before the ticket was
      // opened) must not cost the operator the comment: it is imported
      // un-backdated and the outcome says so.
      const savepoint = `amp_comment_${randomUUID().replace(/-/g, '')}`;
      await trx.raw(`SAVEPOINT ${savepoint}`);
      try {
        created = await create(createdAt);
        await trx.raw(`RELEASE SAVEPOINT ${savepoint}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.startsWith(HISTORICAL_COMMENT_ERROR_PREFIX)) throw error;
        await trx.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        warnings.push(
          'COMMENT_SOURCE_DATE_UNUSABLE'
        );
        created = await create();
      }
    } else {
      created = await create();
    }

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: created.comment_id,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

/**
 * Assets use the transaction-scoped core; the legacy createAssetRecord owns a
 * transaction and must never be used by an AMP applier.
 */
export class AssetMigrationApplier implements EntityApplier {
  readonly entityType = 'assets' as const;
  readonly targetEntityType = 'asset';

  async apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>,
    staged?: StagedApplierMetadata
  ): Promise<AppliedTarget> {
    const record = payload as unknown as AmpAssetRecord;
    const assetConfig = context.configuration.assets;

    if (staged?.plannedOutcome === 'matched' && staged.plannedTargetEntityId) {
      return this.enrichMatchedAsset(trx, context, payload, record, staged);
    }

    if (!assetConfig) {
      throw new Error('Asset configuration is missing; preflight must pass before applying.');
    }
    if (!record.asset_type_name) {
      throw new Error('Asset has no asset_type_name; AMP assets must carry a source type to map.');
    }
    const assetTypeSlug = Object.prototype.hasOwnProperty.call(assetConfig.assetTypeMapping, record.asset_type_name)
      ? assetConfig.assetTypeMapping[record.asset_type_name]
      : undefined;
    if (!assetTypeSlug) {
      throw new Error(`Source asset type "${record.asset_type_name}" is not mapped.`);
    }

    let clientId: string | null = null;
    if (record.organization_package_record_id) {
      clientId = await context.resolveReference(
        trx,
        'organizations',
        record.organization_package_record_id
      );
      if (!clientId) {
        throw new Error(
          `Owning organization ${record.organization_package_record_id} has not been applied; the asset cannot be placed.`
        );
      }
    } else {
      clientId = context.configuration.defaultClientId ?? null;
      if (!clientId) {
        throw new Error('Asset has no organization and no default client is configured.');
      }
    }

    let locationId: string | null = null;
    if (record.location_package_record_id) {
      locationId = await context.resolveReference(
        trx,
        'locations',
        record.location_package_record_id
      );
    }

    const fields = await context.assetTypeFields(trx, assetTypeSlug);
    const customFieldMappings = assetConfig.customFieldMapping;
    const sourceMapping = customFieldMappings && Object.prototype.hasOwnProperty.call(customFieldMappings, assetTypeSlug)
      ? customFieldMappings[assetTypeSlug]
      : {};
    const customAttributes: Record<string, unknown> = {};
    for (const [sourceName, targetKey] of Object.entries(sourceMapping)) {
      const values = staged?.customFieldValues;
      const sourceValue = values && Object.prototype.hasOwnProperty.call(values, sourceName) ? values[sourceName] : undefined;
      if (sourceValue === undefined || sourceValue === null || (typeof sourceValue === 'string' && sourceValue.trim() === '')) continue;
      const field = fields.find((candidate) => candidate.key === targetKey);
      if (!field) throw new Error(`Mapped custom asset field "${targetKey}" no longer exists; preflight must pass before applying.`);
      const coerced = coerceAttributeValue(field, sourceValue);
      if (coerced.ok === false) {
        const valueDescription = typeof sourceValue === 'string' ? sourceValue : JSON.stringify(sourceValue) ?? '[value]';
        throw new Error(`Custom asset field "${sourceName}" value "${valueDescription}" ${coerced.reason}.`);
      }
      customAttributes[targetKey] = coerced.value;
    }

    // FR-C3: an imported assignee is recorded with source `import` by
    // createAssetInTransaction, which routes it through setAssetAssignee.
    //
    // The contact is checked against the asset's client here rather than
    // letting the helper throw: a source assignee who belongs to another
    // client would otherwise fail the whole asset import. The device comes in
    // unassigned, and the row says so.
    const assigneeWarnings: string[] = [];
    let assigneeContactId: string | null = null;
    const assigneeRef = extractAssetAssigneeRef(payload);
    if (assigneeRef) {
      assigneeContactId = await context.resolveReference(
        trx,
        'contacts',
        assigneeRef
      );

      if (assigneeContactId) {
        const contact = await tenantDb(trx, context.tenant).table('contacts')
          .where({ contact_name_id: assigneeContactId, client_id: clientId })
          .whereNot({ contact_kind: 'shared_mailbox' })
          .first('contact_name_id');
        if (!contact) {
          assigneeWarnings.push(
            `Assignee "${assigneeRef}" is not a contact of this client; the asset was imported unassigned.`
          );
          assigneeContactId = null;
        }
      }
    }

    const suppliedTag = extractSuppliedAssetTag(payload);
    // When an operator resolved a conflict as `create_new`, check whether the
    // supplied asset_tag still collides with an existing asset, durable claim,
    // or non-skipped sibling staged asset. If so, allocate a fresh tenant tag
    // instead of failing with a unique constraint error.
    let effectiveSuppliedTag: string | null = suppliedTag;
    if (suppliedTag && staged?.conflictResolution?.action === 'create_new') {
      const normalizedTag = normalizeAssetTag(suppliedTag);
      if (normalizedTag) {
        const db = tenantDb(trx, context.tenant);
        const siblingTagSql =
          "COALESCE(NULLIF(translate(btrim(payload ->> 'asset_tag', E' \\t\\r\\n'), 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'), ''), NULLIF(translate(btrim(payload ->> 'tag', E' \\t\\r\\n'), 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'), ''))";
        const [existingAsset, existingClaim, siblingCollision] = await Promise.all([
          db
            .table('assets')
            .whereRaw(`${effectiveAssetTagSql()} = ?`, [normalizedTag])
            .first('asset_id'),
          db
            .table('asset_tag_claims')
            .where({ normalized_tag: normalizedTag })
            .first('owner_id'),
          staged.migrationStagedRecordId
            ? db
                .table('migration_staged_records')
                .where({ migration_job_id: context.migrationJobId, entity_type: 'assets' })
                .whereNot({ migration_staged_record_id: staged.migrationStagedRecordId })
                .where((qb) => qb.whereNull('planned_outcome').orWhereNot('planned_outcome', 'skipped'))
                .whereRaw(`${siblingTagSql} = ?`, [normalizedTag])
                .first('migration_staged_record_id')
            : Promise.resolve(undefined),
        ]);
        if (existingAsset || existingClaim || siblingCollision) {
          effectiveSuppliedTag = null;
          assigneeWarnings.push(
            `Supplied asset tag "${suppliedTag}" collided with another asset; a fresh tenant asset tag was allocated.`
          );
        }
      }
    }

    const purchaseExt = extractPurchaseExtensionFields(payload);
    const validatedVendorId = await resolveAssetVendorId(
      trx,
      context.tenant,
      purchaseExt,
      assetConfig.vendorMapping,
    );
    const resolvedPurchaseCurrency =
      purchaseExt.purchase_cost !== undefined
        ? await resolveMoneyCurrency(
            trx,
            context.tenant,
            purchaseExt.purchase_cost_currency,
            readAssumedCurrency(record.extension_json),
            'Purchase cost',
          )
        : purchaseExt.purchase_cost_currency;

    const assetInput = {
      asset_type: assetTypeSlug,
      client_id: clientId,
      // FR-K K6: keep a supplied AMP asset_tag (or legacy tag) verbatim; when
      // omitted/blank (or cleared after conflict create_new), prepareAssetIdentity
      // allocates from the tenant sequence.
      ...(effectiveSuppliedTag ? { asset_tag: effectiveSuppliedTag } : {}),
      name: record.name,
      // FR-B2 / FR-J J2: keep operator-mapped status, else slug/label match,
      // else status_kind match, else `active`.
      status: await resolveImportedAssetStatus(
        trx,
        context.tenant,
        record.status,
        purchaseExt.status_kind,
        assetConfig.statusMapping,
      ),
      location_id: locationId,
      contact_name_id: assigneeContactId,
      serial_number: record.serial_number ?? undefined,
      purchase_date: record.purchase_date ?? undefined,
      warranty_end_date: record.warranty_ends_on ?? undefined,
      ...(purchaseExt.purchase_cost !== undefined ? { purchase_cost: purchaseExt.purchase_cost } : {}),
      ...(resolvedPurchaseCurrency ? { purchase_cost_currency: resolvedPurchaseCurrency } : {}),
      ...(purchaseExt.order_number ? { order_number: purchaseExt.order_number } : {}),
      ...(validatedVendorId ? { vendor_id: validatedVendorId } : {}),
      // Manufacturer and model are first-class columns (FR-A4), not attributes.
      manufacturer: record.manufacturer ?? null,
      model: record.model ?? null,
      attributes: customAttributes,
    };

    const asset = await createAssetInTransaction(
      trx,
      context.tenant,
      context.actorUserId,
      assetInput,
      { requireCustomAttributes: false, assignmentSource: 'import' }
    );

    if (record.notes_document_package_record_id) {
      const notesDocumentId = await context.resolveReference(
        trx,
        'documents',
        record.notes_document_package_record_id
      );
      if (notesDocumentId) {
        await tenantDb(trx, context.tenant)
          .table('assets')
          .where({ asset_id: asset.asset_id })
          .update({ notes_document_id: notesDocumentId, updated_at: trx.fn.now() });
      }
    } else if (purchaseExt.notes) {
      await upsertPlainTextAssetNotesDocument(
        trx,
        context.tenant,
        context.actorUserId,
        asset.asset_id,
        record.name,
        purchaseExt.notes,
      );
    }

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: asset.asset_id,
      ...(assigneeWarnings.length > 0 ? { warnings: assigneeWarnings } : {}),
    };
  }

  private async enrichMatchedAsset(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>,
    record: AmpAssetRecord,
    staged: StagedApplierMetadata
  ): Promise<AppliedTarget> {
    const db = tenantDb(trx, context.tenant);
    const existing = await db
      .table<ExistingAssetEnrichmentRow>('assets')
      .where({ asset_id: staged.plannedTargetEntityId! })
      .forUpdate()
      .first(
        'asset_id',
        'client_id',
        'asset_type',
        'name',
        'asset_tag',
        'asset_tag_normalized',
        'asset_tag_managed',
        'serial_number',
        'manufacturer',
        'model',
        'status',
        'location_id',
        'location',
        'contact_name_id',
        'purchase_date',
        'warranty_end_date',
        'purchase_cost',
        'purchase_cost_currency',
        'order_number',
        'vendor_id',
        'notes_document_id',
        'attributes',
        'rmm_provider',
        'rmm_device_id'
      );
    if (!existing) {
      throw new Error(`Matched asset ${staged.plannedTargetEntityId} was not found in this tenant.`);
    }

    const warnings: string[] = [];

    let resolvedLocationId: string | null = null;
    let resolvedLocationName: string | null = null;
    if (record.location_package_record_id) {
      const candidateLocId = await context.resolveReference(
        trx,
        'locations',
        record.location_package_record_id
      );
      if (candidateLocId) {
        const loc = await db
          .table<{ location_id: string; client_id: string; location_name: string | null }>('client_locations')
          .where({ location_id: candidateLocId, client_id: existing.client_id })
          .first('location_id', 'location_name');
        if (loc) {
          resolvedLocationId = loc.location_id;
          resolvedLocationName = loc.location_name ?? null;
        }
      }
    }

    let resolvedAssigneeContactId: string | null = null;
    const assigneeRef = extractAssetAssigneeRef(payload);
    if (assigneeRef) {
      const candidateContactId = await context.resolveReference(trx, 'contacts', assigneeRef);
      if (candidateContactId) {
        const contact = await db
          .table('contacts')
          .where({ contact_name_id: candidateContactId, client_id: existing.client_id })
          .whereNot({ contact_kind: 'shared_mailbox' })
          .first('contact_name_id');
        if (contact) {
          resolvedAssigneeContactId = candidateContactId;
        } else {
          warnings.push(
            `Assignee "${assigneeRef}" is not a contact of this client; the asset assignee was not changed.`
          );
        }
      }
    }

    let resolvedNotesDocumentId: string | null = null;
    if (record.notes_document_package_record_id) {
      resolvedNotesDocumentId = await context.resolveReference(
        trx,
        'documents',
        record.notes_document_package_record_id
      );
    }

    const purchaseExt = extractPurchaseExtensionFields(payload);
    const assetConfig = context.configuration.assets;
    const resolvedStatusSlug = asNonEmptyString(record.status)
      ? await resolveImportedAssetStatus(
          trx,
          context.tenant,
          record.status,
          purchaseExt.status_kind,
          assetConfig?.statusMapping,
        )
      : null;

    const resolvedVendorId =
      (await resolveAssetVendorId(trx, context.tenant, purchaseExt, assetConfig?.vendorMapping)) ?? null;
    const resolvedPurchaseCostCurrency =
      purchaseExt.purchase_cost !== undefined
        ? await resolveMoneyCurrency(
            trx,
            context.tenant,
            purchaseExt.purchase_cost_currency,
            readAssumedCurrency(record.extension_json),
            'Purchase cost',
          )
        : purchaseExt.purchase_cost_currency ?? null;

    const targetTypeFields = await context.assetTypeFields(trx, existing.asset_type);
    const mappedSlug =
      record.asset_type_name &&
      assetConfig?.assetTypeMapping &&
      Object.prototype.hasOwnProperty.call(assetConfig.assetTypeMapping, record.asset_type_name)
        ? assetConfig.assetTypeMapping[record.asset_type_name]
        : undefined;
    const customFieldMappings = assetConfig?.customFieldMapping ?? {};
    const sourceMapping =
      (Object.prototype.hasOwnProperty.call(customFieldMappings, existing.asset_type)
        ? customFieldMappings[existing.asset_type]
        : undefined) ??
      (mappedSlug && Object.prototype.hasOwnProperty.call(customFieldMappings, mappedSlug)
        ? customFieldMappings[mappedSlug]
        : undefined) ??
      {};

    // Validate any mapped custom fields present on the target asset's registered type.
    for (const [sourceName, targetKey] of Object.entries(sourceMapping)) {
      const sourceValue =
        staged.customFieldValues &&
        Object.prototype.hasOwnProperty.call(staged.customFieldValues, sourceName)
          ? staged.customFieldValues[sourceName]
          : undefined;
      if (
        sourceValue === undefined ||
        sourceValue === null ||
        (typeof sourceValue === 'string' && sourceValue.trim() === '')
      ) {
        continue;
      }
      const field = targetTypeFields.find((candidate) => candidate.key === targetKey);
      if (!field) continue;
      const coerced = coerceAttributeValue(field, sourceValue);
      if (coerced.ok === false) {
        const valueDescription =
          typeof sourceValue === 'string' ? sourceValue : JSON.stringify(sourceValue) ?? '[value]';
        throw new Error(`Custom asset field "${sourceName}" value "${valueDescription}" ${coerced.reason}.`);
      }
    }

    const plan = computeAssetEnrichment({
      existing,
      payload,
      customFieldValues: staged.customFieldValues ?? {},
      importerWinsFields: parseImporterWinsFields(staged.importerWinsFields),
      customFieldMapping: sourceMapping,
      targetTypeFields,
      resolvedLocationId,
      resolvedAssigneeContactId,
      resolvedStatusSlug,
      resolvedNotesDocumentId,
      resolvedVendorId,
      resolvedPurchaseCostCurrency,
    });

    const assetUpdates: Record<string, unknown> = { ...plan.applyBaseFields };
    if (typeof assetUpdates.vendor_id === 'string') {
      const vendor = await db
        .table('vendors')
        .where({ vendor_id: assetUpdates.vendor_id })
        .first('vendor_id');
      if (!vendor) {
        delete assetUpdates.vendor_id;
      }
    }

    if (plan.applyAssetTag) {
      await claimAssetTag(trx, {
        tenant: context.tenant,
        assetTag: plan.applyAssetTag,
        ownerKind: 'asset',
        ownerId: existing.asset_id,
      });
      assetUpdates.asset_tag = plan.applyAssetTag;
      assetUpdates.asset_tag_normalized = normalizeAssetTag(plan.applyAssetTag);
      assetUpdates.asset_tag_legacy_exempt = false;
      assetUpdates.asset_tag_managed = await assetTagClaimsRequired(trx, context.tenant);
    }

    if (Object.keys(plan.applyCustomAttributes).length > 0) {
      const mergedAttributes = {
        ...parseJsonObject(existing.attributes),
        ...plan.applyCustomAttributes,
      };
      assetUpdates.attributes = JSON.stringify(mergedAttributes);
    }

    let createdOrUpdatedNotesDocId: string | null = null;
    if (plan.applyNotesDocumentId) {
      assetUpdates.notes_document_id = plan.applyNotesDocumentId;
    } else if (plan.applyPlainTextNotes) {
      createdOrUpdatedNotesDocId = await upsertPlainTextAssetNotesDocument(
        trx,
        context.tenant,
        context.actorUserId,
        existing.asset_id,
        asNonEmptyString(assetUpdates.name) ?? asNonEmptyString(existing.name) ?? record.name,
        plan.applyPlainTextNotes,
        asNonEmptyString(existing.notes_document_id),
      );
      assetUpdates.notes_document_id = createdOrUpdatedNotesDocId;
    }

    if (plan.applyLocationId) {
      assetUpdates.location_id = plan.applyLocationId;
      if (!asNonEmptyString(existing.location) && resolvedLocationName) {
        assetUpdates.location = resolvedLocationName;
      }
    }

    if (plan.applyStatus) {
      assetUpdates.status = plan.applyStatus;
    }

    const now = new Date().toISOString();
    const updatedFields = Object.keys(assetUpdates);
    if (updatedFields.length > 0) {
      await db
        .table('assets')
        .where({ asset_id: existing.asset_id })
        .update({ ...assetUpdates, updated_at: now });

      const historyChanges: Record<string, unknown> = {
        source: 'import',
        enrichment: true,
        ...plan.applyBaseFields,
        ...(plan.applyAssetTag ? { asset_tag: plan.applyAssetTag } : {}),
        ...(Object.keys(plan.applyCustomAttributes).length > 0
          ? { attributes: plan.applyCustomAttributes }
          : {}),
        ...(plan.applyNotesDocumentId || createdOrUpdatedNotesDocId
          ? { notes_document_id: plan.applyNotesDocumentId ?? createdOrUpdatedNotesDocId }
          : {}),
        ...(plan.applyLocationId ? { location_id: plan.applyLocationId } : {}),
        ...(plan.applyStatus ? { status: plan.applyStatus } : {}),
      };

      await db.table('asset_history').insert({
        tenant: context.tenant,
        asset_id: existing.asset_id,
        changed_by: context.actorUserId,
        change_type: 'updated',
        changes: historyChanges,
        changed_at: now,
      });
    }

    if (plan.applyAssigneeContactId) {
      await setAssetAssignee(trx, context.tenant, existing.asset_id, plan.applyAssigneeContactId, {
        actorUserId: context.actorUserId,
        source: 'import',
      });
    }

    await persistAppliedFieldDifferences(
      trx,
      context.tenant,
      staged.migrationStagedRecordId,
      plan.differences
    );

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: existing.asset_id,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

function readAssumedCurrency(extensionJson: string | null | undefined): string | null {
  if (!extensionJson) return null;
  try {
    const parsed = JSON.parse(extensionJson) as Record<string, unknown>;
    const value = parsed?.[AMP_ASSUMED_CURRENCY_EXTENSION_KEY];
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}

/**
 * The tenant billing currency, strictly: a tenant with none configured fails
 * the row rather than silently inheriting a hardcoded default.
 */
async function requireTenantCurrency(trx: Knex.Transaction, tenant: string): Promise<string> {
  const currency = await resolveConfiguredTenantCurrency(trx, tenant);
  if (!currency) {
    throw new Error(
      'Money amount has no currency and this tenant has no default billing currency configured; set one in billing settings or add a currency column.'
    );
  }
  return currency;
}

/**
 * Resolve the currency of a minor-unit amount. An explicit code must be a
 * supported ISO 4217 code. A blank code means the tenant currency at apply
 * time; if the producer parsed the amount against an assumed currency, that
 * assumption must still equal the tenant currency, because the minor-unit
 * scale (exponent) is currency-specific and the stored integer would be wrong.
 */
async function resolveMoneyCurrency(
  trx: Knex.Transaction,
  tenant: string,
  explicit: string | null | undefined,
  assumedCurrency: string | null,
  label: string
): Promise<string> {
  if (explicit) {
    if (!isSupportedCurrency(explicit)) throw new Error(`${label} currency "${explicit}" is not a supported ISO 4217 code.`);
    return explicit;
  }
  const tenantCurrency = await requireTenantCurrency(trx, tenant);
  if (assumedCurrency && assumedCurrency !== tenantCurrency) {
    throw new Error(
      `${label} was converted assuming ${assumedCurrency} but the tenant currency is now ${tenantCurrency}; re-import the sheet with a currency column.`
    );
  }
  return tenantCurrency;
}

/**
 * Products go through the transaction-scoped catalog core (never the REST
 * service or a withAuth action). The SKU is the natural duplicate key: a
 * product whose trimmed SKU already exists is MATCHED, left unchanged, and
 * mapped, so a distributor price list can be re-imported safely.
 */
export class ProductMigrationApplier implements EntityApplier {
  readonly entityType = 'products' as const;
  readonly targetEntityType = 'product';

  async apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>,
    staged?: StagedApplierMetadata
  ): Promise<AppliedTarget> {
    const record = payload as unknown as AmpProductRecord;
    const name = record.name?.trim();
    if (!name) throw new Error('Product has no name.');

    const sku = normalizeProductSku(record.sku);

    if (staged?.plannedOutcome === 'matched' && staged.plannedTargetEntityId) {
      const existing = await tenantDb(trx, context.tenant)
        .table<{ service_id: string; service_name: string; item_kind: string }>('service_catalog')
        .where({ service_id: staged.plannedTargetEntityId, item_kind: 'product' })
        .first('service_id', 'service_name');
      if (!existing) {
        throw new Error(`Matched product ${staged.plannedTargetEntityId} was not found in this tenant.`);
      }
      return {
        targetEntityType: this.targetEntityType,
        targetEntityId: existing.service_id,
        matchedExisting: true,
        ...(sku ? { warnings: [skuMatchWarning(existing.service_name, sku)] } : {}),
      };
    }

    if (sku && staged?.plannedOutcome !== 'new') {
      const existing = await findProductBySkuCore(trx, context.tenant, sku);
      if (existing) {
        return {
          targetEntityType: this.targetEntityType,
          targetEntityId: existing.service_id,
          matchedExisting: true,
          warnings: [
            skuMatchWarning(existing.service_name, sku),
            ...inactiveMatchWarning(record.is_active),
          ],
        };
      }
    }

    await context.requirePermission(trx, 'service', 'create');

    const serviceTypeId = context.configuration.products?.serviceTypeId;
    if (!serviceTypeId) {
      throw new Error('Product service type is not configured; preflight must pass before applying.');
    }

    const assumed = readAssumedCurrency(record.extension_json);
    const hasPrice = record.price_minor !== null && record.price_minor !== undefined;
    const hasCost = record.cost_minor !== null && record.cost_minor !== undefined;
    const priceCurrency = hasPrice
      ? await resolveMoneyCurrency(trx, context.tenant, record.price_currency, assumed, 'Price')
      : null;
    // cost_currency is NOT NULL on the catalog row; with no cost it still needs a value.
    const costCurrency = hasCost
      ? await resolveMoneyCurrency(trx, context.tenant, record.cost_currency, assumed, 'Cost')
      : record.cost_currency || (await requireTenantCurrency(trx, context.tenant));

    let effectiveSku: string | null = sku;
    const warnings: string[] = [];
    if (sku && staged?.conflictResolution?.action === 'create_new') {
      const exactCollision = await tenantDb(trx, context.tenant)
        .table('service_catalog')
        .where({ item_kind: 'product', sku })
        .first('service_id');
      if (exactCollision) {
        effectiveSku = null;
        warnings.push(
          `Supplied product SKU "${sku}" collided with an existing product; the product was created without that SKU.`
        );
      }
    }

    const created = await createProductCore(trx, context.tenant, {
      service_name: name,
      custom_service_type_id: serviceTypeId,
      sku: effectiveSku,
      description: record.description ?? null,
      // LEVERAGE: friction product-category-free-text — service_catalog.category_id points at a
      // service category taxonomy the import must not mutate, so the source category lands in the
      // free-text product_category column instead of a category row.
      product_category: record.category_name?.trim() || null,
      unit_of_measure: record.unit_of_measure?.trim() || undefined,
      is_active: context.configuration.priceBook ? false : record.is_active === 0 ? false : true,
      cost: hasCost ? record.cost_minor : null,
      cost_currency: costCurrency,
      ...(hasPrice && !context.configuration.priceBook ? { prices: [{ currency_code: priceCurrency, rate: record.price_minor }] } : {}),
    });

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: created.serviceId,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

/** A matched item keeps its fields (#3778's rule); a CSV that marks it inactive is only reported. */
function inactiveMatchWarning(isActive: number | null | undefined): string[] {
  return isActive === 0
    ? ['The file marks this item inactive, but matched items are left unchanged; only the price was imported.']
    : [];
}

/**
 * Services go through the transaction-scoped service catalog core, the same
 * create path the services REST API uses. Services have no unique key, so the
 * row is matched with `resolveCatalogItemKey`, the function the planner used:
 * one match is mapped and left unchanged, two or more is a failure naming every
 * candidate (never a guess), none creates a service under the job's configured
 * service type and billing method.
 */
export class ServiceMigrationApplier implements EntityApplier {
  readonly entityType = 'services' as const;
  readonly targetEntityType = 'service';

  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    const record = payload as unknown as AmpServiceRecord;
    const name = record.name?.trim();
    if (!name) throw new Error('Service has no name.');

    const key: CatalogItemKeyRow = {
      itemKind: 'service',
      sku: record.sku,
      name,
      serviceTypeName: record.service_type_name,
    };
    const index = await loadCatalogIndex(trx, context.tenant, [key]);
    const resolution = resolveCatalogItemKey(key, index, { allowCreate: true });

    if (resolution.outcome === 'matched') {
      return {
        targetEntityType: this.targetEntityType,
        targetEntityId: resolution.item.serviceId,
        matchedExisting: true,
        warnings: [
          `Matched existing service "${resolution.item.name}" by ${resolution.by === 'service_sku' ? 'SKU' : 'name'}; it was left unchanged.`,
          ...inactiveMatchWarning(record.is_active),
        ],
      };
    }
    if (resolution.outcome === 'ambiguous') {
      throw new Error(
        `More than one service matches "${name}": ${resolution.candidates.map(describeCatalogCandidate).join('; ')}. Add an Item ref to the file to pick one.`,
      );
    }
    if (resolution.outcome !== 'create') {
      throw new Error(resolution.outcome === 'unmatched' ? resolution.reason : resolution.reason);
    }

    // Re-check at the write point because an asynchronous worker may have been
    // queued before this actor lost permission, including standalone service
    // jobs that carry pricebook rows but no book identity.
    await context.requirePermission(trx, 'service', 'create');
    const serviceTypeId = context.configuration.services?.serviceTypeId;
    const billingMethod = context.configuration.services?.billingMethod;
    if (!serviceTypeId || !billingMethod) {
      throw new Error('Service type and billing method are not configured; preflight must pass before applying.');
    }

    const created = await createServiceCore(trx, context.tenant, {
      service_name: name,
      custom_service_type_id: serviceTypeId,
      billing_method: billingMethod,
      item_kind: 'service',
      sku: normalizeProductSku(record.sku),
      description: record.description ?? null,
      unit_of_measure: record.unit_of_measure?.trim() || undefined,
      is_active: context.configuration.priceBook ? false : record.is_active === 0 ? false : true,
      // The price arrives as a catalog_prices record in the same file.
      default_rate: 0,
    });
    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: created.serviceId,
      warnings: record.category_name ? [`Category "${record.category_name}" was not applied; services keep the configured type.`] : undefined,
    };
  }
}

export interface CatalogPriceOutcomeWarning {
  outcome: 'created' | 'updated' | 'unchanged';
  currency: string | null;
  oldRateMinor: number | null;
  newRateMinor: number | null;
  itemName: string | null;
  itemKind: 'product' | 'service' | null;
  message: string | null;
}

const priceOutcomeWarning = (details: CatalogPriceOutcomeWarning): string =>
  `${CATALOG_PRICE_OUTCOME_PREFIX}${JSON.stringify(details)}`;

function readPriceError(extensionJson: string | null | undefined): { text: string | null; error: string | null } {
  if (!extensionJson) return { text: null, error: null };
  try {
    const parsed = JSON.parse(extensionJson) as Record<string, unknown>;
    const text = parsed?.[AMP_PRICE_TEXT_EXTENSION_KEY];
    const error = parsed?.[AMP_PRICE_ERROR_EXTENSION_KEY];
    return { text: typeof text === 'string' ? text : null, error: typeof error === 'string' ? error : null };
  } catch {
    return { text: null, error: null };
  }
}

/**
 * One price for one (item, currency), written into the job's price book through
 * the single catalog price writer (`appendAt`, insert-only). The item is found
 * with `resolveCatalogItemKey`, the function the planner used, so preview and
 * apply cannot disagree; an ambiguous or conflicting row fails instead of guessing.
 */
export class CatalogPriceMigrationApplier implements EntityApplier {
  readonly entityType = 'catalog_prices' as const;
  readonly targetEntityType = 'service_price';

  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    const record = payload as unknown as AmpCatalogPriceRecord;
    await context.requirePermission(trx, 'service', 'update');

    const config = context.configuration.priceBook;
    if (!config) throw new Error('No price book is configured for this job.');
    const book = await getPriceBook(trx, context.tenant, config.priceBookId);
    if (!book || (book.status !== 'draft' && book.status !== 'scheduled')) {
      throw new Error('The price book for this job is no longer open for changes.');
    }

    const priceError = readPriceError(record.extension_json);
    if (priceError.error === 'price_missing' && record.rate_minor == null) {
      const db = tenantDb(trx, context.tenant);
      const linkedEntityType = record.service_package_record_id
        ? 'services'
        : record.product_package_record_id
          ? 'products'
          : null;
      const linkedPackageRecordId = record.service_package_record_id ?? record.product_package_record_id ?? null;

      let itemId: string | null = null;
      let itemName: string | null = record.name ?? null;
      let itemKind: 'product' | 'service' | null = record.item_kind
        ?? (linkedEntityType === 'services' ? 'service' : linkedEntityType === 'products' ? 'product' : null);
      let createdInThisJob = false;

      if (linkedEntityType && linkedPackageRecordId) {
        itemId = await context.resolveReference(trx, linkedEntityType, linkedPackageRecordId);
        if (itemId) {
          const itemRow = await db.table('service_catalog')
            .where({ service_id: itemId })
            .first('service_name', 'item_kind');
          if (itemRow) {
            itemName = itemRow.service_name ?? itemName;
            itemKind = itemRow.item_kind === 'product' || itemRow.item_kind === 'service'
              ? itemRow.item_kind
              : itemKind;
          }
          const createdOutcome = await db.table('migration_record_outcomes as outcome')
            .join('migration_staged_records as staged', 'staged.migration_staged_record_id', 'outcome.migration_staged_record_id')
            .where({
              'outcome.migration_job_id': context.migrationJobId,
              'outcome.tenant': context.tenant,
              'staged.tenant': context.tenant,
              'staged.entity_type': linkedEntityType,
              'staged.package_record_id': linkedPackageRecordId,
              'outcome.action': 'created',
              'outcome.target_entity_id': itemId,
            })
            .first('outcome.target_entity_id');
          createdInThisJob = Boolean(createdOutcome);
        }
      }

      if (!itemId) {
        const key: CatalogItemKeyRow = {
          itemRef: record.item_ref, itemKind: record.item_kind, sku: record.sku,
          name: record.name, serviceTypeName: record.service_type_name,
        };
        const resolution = resolveCatalogItemKey(key, await loadCatalogIndex(trx, context.tenant, [key]), { allowCreate: true });
        if (resolution.outcome === 'matched') {
          itemId = resolution.item.serviceId;
          itemName = resolution.item.name;
          itemKind = resolution.item.itemKind;
        } else if (resolution.outcome === 'ambiguous') {
          throw new Error(`More than one item matches: ${resolution.candidates.map(describeCatalogCandidate).join('; ')}. Add an Item ref to the file to pick one.`);
        } else if (resolution.outcome === 'conflict' || resolution.outcome === 'unmatched') {
          throw new Error(resolution.reason);
        }
      }

      if (!itemId) throw new Error('The item-only row could not be matched or created.');
      return {
        targetEntityType: this.targetEntityType,
        targetEntityId: itemId,
        matchedExisting: !createdInThisJob,
        warnings: [priceOutcomeWarning({
          outcome: 'unchanged',
          currency: null,
          oldRateMinor: null,
          newRateMinor: null,
          itemName,
          itemKind,
          message: createdInThisJob ? 'Item created; no price written.' : 'Item matched; no price written.',
        })],
      };
    }
    if (priceError.error || record.rate_minor === null || record.rate_minor === undefined) {
      throw new Error(`The price "${priceError.text ?? ''}" could not be read (${priceError.error ?? 'missing'}).`);
    }
    const jobCurrency = config.currency || (await resolveConfiguredTenantCurrency(trx, context.tenant));
    const currency = record.currency || jobCurrency;
    if (!currency || !isSupportedCurrency(currency)) throw new Error('The price has no usable currency.');
    const rate = record.rate_minor;

    const key: CatalogItemKeyRow = {
      itemRef: record.item_ref,
      itemKind: record.item_kind,
      sku: record.sku,
      name: record.name,
      serviceTypeName: record.service_type_name,
    };
    const index = await loadCatalogIndex(trx, context.tenant, [key]);
    const resolution = resolveCatalogItemKey(key, index, { allowCreate: true });

    let serviceId: string;
    let itemName: string | null = record.name ?? null;
    let itemKind: 'product' | 'service' | null = record.item_kind ?? null;
    if (resolution.outcome === 'matched') {
      serviceId = resolution.item.serviceId;
      itemName = resolution.item.name;
      itemKind = resolution.item.itemKind;
    } else if (resolution.outcome === 'create') {
      // The item was created earlier in this run; its identity mapping names it.
      const linked = record.service_package_record_id
        ? await context.resolveReference(trx, 'services', record.service_package_record_id)
        : record.product_package_record_id
          ? await context.resolveReference(trx, 'products', record.product_package_record_id)
          : null;
      if (!linked) throw new Error('The item this price belongs to has not been created.');
      serviceId = linked;
      itemKind = resolution.kind;
    } else if (resolution.outcome === 'ambiguous') {
      throw new Error(
        `More than one item matches: ${resolution.candidates.map(describeCatalogCandidate).join('; ')}. Add an Item ref to the file to pick one.`,
      );
    } else {
      throw new Error(resolution.outcome === 'unmatched' ? resolution.reason : resolution.reason);
    }

    const db = tenantDb(trx, context.tenant);
    const effective = book.effective_date;
    const inEffect = await onlyPublishedPriceBookRows(db.table('service_prices'), 'service_prices')
      .where({ service_id: serviceId, currency_code: currency })
      .where('effective_date', '<=', effective)
      .orderBy('effective_date', 'desc')
      .first();
    const atDate = inEffect && (toCalendarDate(inEffect.effective_date) ?? String(inEffect.effective_date).slice(0, 10)) === effective
      ? inEffect
      : null;
    const oldRate = inEffect && !inEffect.is_retired ? Number(inEffect.rate) : null;
    const today = todayCalendarDate();

    // A different file for the same date may revise a row nobody has been billed at;
    // once the row is in effect it is history and the planner's code is repeated here.
    if (atDate && atDate.price_book_id === book.price_book_id && Number(atDate.rate) !== rate && effective <= today) {
      throw new Error(`${CATALOG_PRICE_ALREADY_EFFECTIVE}: This price book row is already in effect; use a new price book with a later date.`);
    }
    if (atDate && atDate.price_book_id === book.price_book_id && Number(atDate.rate) !== rate) {
      await db.table('catalog_price_book_staged_prices').insert({
        tenant: context.tenant,
        migration_job_id: context.migrationJobId,
        price_book_id: book.price_book_id,
        price_id: atDate.price_id,
        service_id: serviceId,
        currency_code: currency,
        rate,
        effective_date: effective,
        primary_currency_code: jobCurrency,
        created_by: context.actorUserId,
        // Set here and merged from EXCLUDED: Citus refuses a function in DO UPDATE SET.
        created_at: trx.fn.now(),
      }).onConflict(['tenant', 'migration_job_id', 'service_id', 'currency_code']).merge({
        price_id: atDate.price_id, rate, effective_date: effective, primary_currency_code: jobCurrency,
        created_by: context.actorUserId, created_at: trx.raw('excluded.created_at'),
      });
      return {
        targetEntityType: this.targetEntityType,
        targetEntityId: atDate.price_id,
        warnings: [priceOutcomeWarning({ outcome: 'updated', currency, oldRateMinor: Number(atDate.rate), newRateMinor: rate, itemName, itemKind, message: 'Revised before the price book takes effect.' })],
      };
    }
    const already = Boolean(atDate && atDate.price_book_id === book.price_book_id && Number(atDate.rate) === rate);
    const priceId = atDate?.price_id ?? randomUUID();
    if (!already) {
      await db.table('catalog_price_book_staged_prices').insert({
        tenant: context.tenant,
        migration_job_id: context.migrationJobId,
        price_book_id: book.price_book_id,
        price_id: priceId,
        service_id: serviceId,
        currency_code: currency,
        rate,
        effective_date: effective,
        primary_currency_code: jobCurrency,
        created_by: context.actorUserId,
        // Set here and merged from EXCLUDED: Citus refuses a function in DO UPDATE SET.
        created_at: trx.fn.now(),
      }).onConflict(['tenant', 'migration_job_id', 'service_id', 'currency_code']).merge({
        price_id: priceId, rate, effective_date: effective, primary_currency_code: jobCurrency,
        created_by: context.actorUserId, created_at: trx.raw('excluded.created_at'),
      });
    }
    const outcome = already || oldRate === rate ? 'unchanged' : oldRate === null ? 'created' : 'updated';
    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: priceId,
      matchedExisting: already,
      warnings: [priceOutcomeWarning({
        outcome, currency, oldRateMinor: oldRate, newRateMinor: rate, itemName, itemKind,
        message: already ? 'Already applied.' : null,
      })],
    };
  }
}

/**
 * Vendor price-list offers. The vendor is created or matched by trimmed,
 * case-insensitive name here (there is deliberately no vendors AMP table), and
 * the offer upsert is keyed by (vendor, product) in the shared inventory core.
 */
export class VendorProductMigrationApplier implements EntityApplier {
  readonly entityType = 'vendor_products' as const;
  // LEVERAGE: friction vendor-offer-no-surrogate-id — vendor_products is keyed by (vendor, product) with no
  // uuid, but identity mappings and outcomes need a uuid target. The mapping targets the vendor; the
  // product side is recoverable through the products mapping.
  readonly targetEntityType = 'vendor';

  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    const record = payload as unknown as AmpVendorProductRecord;
    // The permissions the inventory actions ask for. Spreadsheet price lists
    // never asked and keep working as they did.
    if (isExternalPsaSource(context.sourceSystem ?? null)) {
      await context.requirePermission(trx, 'vendor', 'update');
      if (!await findVendorByNameCore(trx, context.tenant, record.vendor_name)) {
        await context.requirePermission(trx, 'vendor', 'create');
      }
    }

    let serviceId: string | null = null;
    if (record.product_package_record_id) {
      serviceId = await context.resolveReference(trx, 'products', record.product_package_record_id);
      if (!serviceId) {
        throw new Error(`Product ${record.product_package_record_id} has not been applied; the vendor offer cannot be placed.`);
      }
    } else if (normalizeProductSku(record.product_sku)) {
      const match = await findProductBySkuCore(trx, context.tenant, record.product_sku as string);
      if (!match) throw new Error(`No product with SKU ${normalizeProductSku(record.product_sku)} exists in this tenant.`);
      serviceId = match.service_id;
    } else {
      throw new Error('Vendor offer has neither a product reference nor a product SKU.');
    }

    const assumed = readAssumedCurrency(record.extension_json);
    const hasCost = record.unit_cost_minor !== null && record.unit_cost_minor !== undefined;
    const currency = await resolveMoneyCurrency(trx, context.tenant, record.cost_currency, hasCost ? assumed : null, 'Unit cost');

    const { vendor, created: vendorCreated } = await createOrMatchVendorCore(trx, context.tenant, record.vendor_name);
    const offer = await upsertVendorProductCore(trx, context.tenant, {
      vendor_id: vendor.vendor_id,
      service_id: serviceId,
      vendor_sku: record.vendor_sku ?? null,
      unit_cost: hasCost ? record.unit_cost_minor : null,
      cost_currency: currency,
      lead_time_days: record.lead_time_days ?? null,
      is_preferred: record.is_preferred === 1,
    });

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: offer.vendor_id,
      warnings: vendorCreated ? [`Created vendor "${vendor.vendor_name}".`] : undefined,
    };
  }
}

/**
 * Applies open and closed historical AMP checkouts through the transactional
 * checkout engine (`checkOut` and `recordHistoricalCheckout` in
 * `shared/models/assetCheckoutModel.ts`) with `source: 'import'`, preserving
 * `checked_out_at`, `expected_checkin_at`, `checked_in_at`, `checkout_note`,
 * and `checkin_note`.
 */
export class CheckoutMigrationApplier implements EntityApplier {
  readonly entityType = 'checkouts' as const;
  readonly targetEntityType = 'checkout';

  async apply(
    trx: Knex.Transaction,
    context: ApplierContext,
    payload: Record<string, unknown>,
  ): Promise<AppliedTarget> {
    const record = payload as unknown as AmpCheckoutRecord;

    if (record.item_kind === 'license' || record.item_kind === 'product') {
      return this.applyLicenseOrStockCheckout(trx, context, record);
    }
    if (record.item_kind !== 'asset') {
      throw new Error(
        `Checkout item_kind "${String(record.item_kind)}" is not supported in this release.`,
      );
    }

    const isClosedHistory =
      record.is_open === 0 || asNonEmptyString(record.checked_in_at) !== null;

    const assetId = await context.resolveReference(trx, 'assets', record.item_package_record_id);
    if (!assetId) {
      throw new Error(
        `Checkout item asset "${record.item_package_record_id}" has not been applied.`,
      );
    }

    const holderId = await this.resolveHolderId(trx, context, record, {
      historical: isClosedHistory,
    });
    if (!holderId) {
      throw new Error(
        `Checkout holder (${record.holder_kind}: ${record.holder_name ?? record.holder_user_email ?? record.holder_external_identifier ?? 'unknown'}) could not be resolved in this tenant.`,
      );
    }

    if (isClosedHistory) {
      const checkedInAt = asNonEmptyString(record.checked_in_at);
      if (!checkedInAt) {
        throw new Error(
          `Closed historical checkout "${record.package_record_id ?? record.source_record_id ?? 'unknown'}" is missing checked_in_at.`,
        );
      }

      const result = await recordHistoricalCheckout(
        trx,
        context.tenant,
        { kind: 'asset', id: assetId },
        { kind: record.holder_kind, id: holderId },
        {
          actorUserId: context.actorUserId,
          source: 'import',
          checkedOutAt: record.checked_out_at,
          checkedInAt,
          expectedCheckinAt: record.expected_checkin_at ?? null,
          checkoutNote: record.checkout_note ?? null,
          checkinNote: record.checkin_note ?? null,
        },
      );

      return {
        targetEntityType: this.targetEntityType,
        targetEntityId: result.checkout.checkout_id,
      };
    }

    // If the matched asset already has an open checkout to the exact same holder
    // (for example, an RMM auto-assign created before migration), enrich any
    // missing Snipe-IT metadata (expected_checkin_at, checkout_note) and preserve
    // Snipe-IT's earlier/authoritative checkout date without creating duplicate
    // open rows or churning the ledger.
    const existingOpen = await tenantDb(trx, context.tenant)
      .table('checkouts')
      .where({ item_kind: 'asset', item_id: assetId, state: 'open' })
      .whereNull('checked_in_at')
      .first<{
        checkout_id: string;
        holder_kind: string;
        holder_id: string;
        checked_out_at: Date | string | null;
        expected_checkin_at: Date | string | null;
        checkout_note: string | null;
        source: string | null;
      }>(
        'checkout_id',
        'holder_kind',
        'holder_id',
        'checked_out_at',
        'expected_checkin_at',
        'checkout_note',
        'source',
      );

    if (
      existingOpen &&
      existingOpen.holder_kind === record.holder_kind &&
      existingOpen.holder_id === holderId
    ) {
      const enrichmentPatch: Record<string, unknown> = {};

      const incomingExpected = asNonEmptyString(record.expected_checkin_at);
      if (existingOpen.expected_checkin_at == null && incomingExpected) {
        enrichmentPatch.expected_checkin_at = incomingExpected;
      }

      const incomingNote = asNonEmptyString(record.checkout_note);
      if (!asNonEmptyString(existingOpen.checkout_note) && incomingNote) {
        enrichmentPatch.checkout_note = incomingNote;
      }

      const incomingCheckedOut = asNonEmptyString(record.checked_out_at);
      if (incomingCheckedOut) {
        const incomingMs = Date.parse(incomingCheckedOut);
        const existingMs = existingOpen.checked_out_at
          ? Date.parse(
              existingOpen.checked_out_at instanceof Date
                ? existingOpen.checked_out_at.toISOString()
                : String(existingOpen.checked_out_at),
            )
          : Number.NaN;
        const shouldAdoptDate =
          Number.isFinite(incomingMs) &&
          (existingOpen.source === 'rmm' || !Number.isFinite(existingMs) || incomingMs < existingMs);
        if (shouldAdoptDate && (!Number.isFinite(existingMs) || incomingMs !== existingMs)) {
          enrichmentPatch.checked_out_at = incomingCheckedOut;
        }
      }

      if (Object.keys(enrichmentPatch).length > 0) {
        const db = tenantDb(trx, context.tenant);
        await db
          .table('checkouts')
          .where({ checkout_id: existingOpen.checkout_id })
          .update(enrichmentPatch);

        await db.table('asset_history').insert({
          tenant: context.tenant,
          asset_id: assetId,
          changed_by: context.actorUserId,
          change_type: 'updated',
          changes: {
            source: 'import',
            enrichment: true,
            checkout_id: existingOpen.checkout_id,
            ...enrichmentPatch,
          },
          changed_at: trx.fn.now(),
        });

        return {
          targetEntityType: this.targetEntityType,
          targetEntityId: existingOpen.checkout_id,
        };
      }

      return {
        targetEntityType: this.targetEntityType,
        targetEntityId: existingOpen.checkout_id,
        matchedExisting: true,
      };
    }

    const result = await checkOut(
      trx,
      context.tenant,
      { kind: 'asset', id: assetId },
      { kind: record.holder_kind, id: holderId },
      {
        actorUserId: context.actorUserId,
        source: 'import',
        checkedOutAt: record.checked_out_at,
        expectedCheckinAt: record.expected_checkin_at ?? null,
        note: record.checkout_note ?? null,
        transfer: true,
      },
    );

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: result.checkout.checkout_id,
    };
  }

  /**
   * License seats and stock-backed products (accessories, consumables, components)
   * go through the same transactional `checkOut` engine as hardware, so seat
   * capacity, stock availability (never negative), holder rules and the ledger
   * are enforced exactly as they are for a manual checkout. Holders are resolved
   * through the identity mapping of the staged contacts, locations, assets and
   * organizations (or the operator's MSP user mapping), never from raw ids.
   */
  private async applyLicenseOrStockCheckout(
    trx: Knex.Transaction,
    context: ApplierContext,
    record: AmpCheckoutRecord,
  ): Promise<AppliedTarget> {
    const isLicense = record.item_kind === 'license';
    const itemId = await context.resolveReference(
      trx,
      isLicense ? 'licenses' : 'products',
      record.item_package_record_id,
    );
    if (!itemId) {
      throw new Error(
        `Checkout ${isLicense ? 'license' : 'product'} "${record.item_package_record_id}" has not been applied.`,
      );
    }

    const holderId = await this.resolveHolderId(trx, context, record, { historical: false });
    if (!holderId) {
      throw new Error(
        `Checkout holder (${record.holder_kind}: ${record.holder_name ?? record.holder_user_email ?? record.holder_external_identifier ?? 'unknown'}) could not be resolved in this tenant.`,
      );
    }

    let stockLocationId: string | null = null;
    if (!isLicense) {
      if (!record.stock_location_package_record_id) {
        throw new Error('A product checkout must name the stock location it draws from.');
      }
      stockLocationId = await context.resolveReference(trx, 'stock_locations', record.stock_location_package_record_id);
      if (!stockLocationId) {
        throw new Error(`Checkout stock location "${record.stock_location_package_record_id}" has not been applied.`);
      }
    }

    // A seat the operator (or an earlier manual checkout) already assigned to the same
    // holder is mapped, not duplicated; its dates are kept.
    if (isLicense) {
      const existingSeat = await tenantDb(trx, context.tenant)
        .table('checkouts')
        .where({ item_kind: 'license', item_id: itemId, state: 'open', holder_kind: record.holder_kind, holder_id: holderId })
        .whereNull('checked_in_at')
        .first<{ checkout_id: string }>('checkout_id');
      if (existingSeat) {
        return {
          targetEntityType: this.targetEntityType,
          targetEntityId: existingSeat.checkout_id,
          matchedExisting: true,
        };
      }
    }

    const result = await checkOut(
      trx,
      context.tenant,
      { kind: isLicense ? 'license' : 'product', id: itemId },
      { kind: record.holder_kind, id: holderId },
      {
        actorUserId: context.actorUserId,
        source: 'import',
        checkedOutAt: record.checked_out_at,
        expectedCheckinAt: record.expected_checkin_at ?? null,
        note: record.checkout_note ?? null,
        ...(isLicense
          ? {}
          : { quantity: record.quantity ?? 1, stockLocationId }),
      },
    );

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: result.checkout.checkout_id,
    };
  }

  private async resolveHolderId(
    trx: Knex.Transaction,
    context: ApplierContext,
    record: AmpCheckoutRecord,
    options?: { historical?: boolean },
  ): Promise<string | null> {
    const isHistorical = options?.historical === true;

    switch (record.holder_kind) {
      case 'contact': {
        if (!record.holder_contact_package_record_id) return null;
        return context.resolveReference(trx, 'contacts', record.holder_contact_package_record_id);
      }
      case 'location': {
        if (!record.holder_location_package_record_id) return null;
        return context.resolveReference(trx, 'locations', record.holder_location_package_record_id);
      }
      case 'asset': {
        if (!record.holder_asset_package_record_id) return null;
        return context.resolveReference(trx, 'assets', record.holder_asset_package_record_id);
      }
      case 'client': {
        if (!record.holder_organization_package_record_id) return null;
        return context.resolveReference(trx, 'organizations', record.holder_organization_package_record_id);
      }
      case 'user': {
        const userMapping = context.configuration.checkouts?.userMapping ?? {};
        const payloadRecord = record as unknown as Record<string, unknown>;
        const identity = extractCheckoutUserHolderIdentity(payloadRecord);
        const mappedUserId = lookupMappedCheckoutUserId(userMapping, payloadRecord);

        const db = tenantDb(trx, context.tenant);
        if (mappedUserId) {
          const mapped = await db
            .table<{ user_id: string; user_type: string | null; is_inactive: boolean | null }>('users')
            .where({ user_id: mappedUserId })
            .first('user_id', 'user_type', 'is_inactive');
          if (
            mapped &&
            isLicensedUserType(mapped.user_type) &&
            (isHistorical || mapped.is_inactive === false)
          ) {
            return mapped.user_id;
          }
          return null;
        }

        const pickLicensedUser = (
          rows: Array<{ user_id: string; user_type: string | null; is_inactive: boolean | null }>,
        ): string | null => {
          const licensed = rows.filter((u) => isLicensedUserType(u.user_type));
          const active = licensed.find((u) => u.is_inactive === false);
          if (active) return active.user_id;
          if (isHistorical && licensed.length > 0) return licensed[0].user_id;
          return null;
        };

        if (identity.emailLower) {
          let query = db
            .table<{ user_id: string; user_type: string | null; is_inactive: boolean | null }>('users')
            .whereRaw('lower(email) = ?', [identity.emailLower]);
          if (!isHistorical) {
            query = query.where({ is_inactive: false });
          }
          const byEmail = await query.select('user_id', 'user_type', 'is_inactive');
          const matchId = pickLicensedUser(byEmail);
          if (matchId) return matchId;
        }

        if (identity.extLower) {
          let query = db
            .table<{ user_id: string; user_type: string | null; is_inactive: boolean | null }>('users')
            .whereRaw('lower(username) = ?', [identity.extLower]);
          if (!isHistorical) {
            query = query.where({ is_inactive: false });
          }
          const byUsername = await query.select('user_id', 'user_type', 'is_inactive');
          const matchId = pickLicensedUser(byUsername);
          if (matchId) return matchId;
        }

        return null;
      }
      default:
        return null;
    }
  }
}

/**
 * Imports software licenses through the S14 license service (`createLicenseService`),
 * never by inserting rows. A license with the same name for the same client (or the
 * same name with no client) already in the tenant is matched: empty fields are filled
 * and the seat count is raised to the imported one, nothing else changes. Product keys
 * never travel in a package, so this applier never writes one.
 */
export class LicenseMigrationApplier implements EntityApplier {
  readonly entityType = 'licenses' as const;
  readonly targetEntityType = 'license';

  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    const record = payload as unknown as AmpLicenseRecord;
    const name = record.name?.trim();
    if (!name) throw new Error('License has no name.');

    let clientId: string | null = null;
    if (record.organization_package_record_id) {
      clientId = await context.resolveReference(trx, 'organizations', record.organization_package_record_id);
      if (!clientId) {
        throw new Error(`License client "${record.organization_package_record_id}" has not been applied.`);
      }
    }

    let vendorId: string | null = null;
    const vendorName = record.vendor_name?.trim();
    if (vendorName) {
      vendorId = (await createOrMatchVendorCore(trx, context.tenant, vendorName)).vendor.vendor_id;
    }

    const hasCost = record.purchase_cost_minor !== null && record.purchase_cost_minor !== undefined;
    const costCurrency = hasCost
      ? await resolveMoneyCurrency(
          trx,
          context.tenant,
          record.purchase_cost_currency,
          readAssumedCurrency(record.extension_json),
          'Purchase cost',
        )
      : null;

    const db = tenantDb(trx, context.tenant);
    const sameName = db.table('software_licenses').whereRaw('lower(name) = ?', [name.toLowerCase()]);
    const candidates = await (clientId ? sameName.where({ client_id: clientId }) : sameName.whereNull('client_id'))
      .select<Array<Record<string, unknown>>>('*');
    if (candidates.length > 1) {
      throw new Error(`More than one existing license is named "${name}"; resolve the duplicates or skip this record.`);
    }

    if (candidates.length === 1) {
      const existing = candidates[0];
      const patch: Record<string, unknown> = {};
      const fill = (column: string, incoming: unknown) => {
        if ((existing[column] === null || existing[column] === undefined || existing[column] === '')
          && incoming !== null && incoming !== undefined && incoming !== '') {
          patch[column] = incoming;
        }
      };
      fill('manufacturer', record.manufacturer?.trim() || null);
      fill('vendor_id', vendorId);
      fill('licensed_to_name', record.licensed_to_name?.trim() || null);
      fill('licensed_to_email', record.licensed_to_email?.trim() || null);
      fill('purchase_date', record.purchase_date ?? null);
      fill('purchase_cost', hasCost ? record.purchase_cost_minor : null);
      fill('purchase_cost_currency', hasCost ? costCurrency : null);
      fill('order_number', record.order_number?.trim() || null);
      fill('expiration_date', record.expiration_date ?? null);
      fill('termination_date', record.termination_date ?? null);
      fill('notes', record.notes?.trim() || null);
      if (record.seats && record.seats > Number(existing.seats)) patch.seats = record.seats;
      if (Object.keys(patch).length > 0) {
        await db.table('software_licenses')
          .where({ license_id: existing.license_id as string })
          .update({ ...patch, updated_at: trx.fn.now() });
      }
      return {
        targetEntityType: this.targetEntityType,
        targetEntityId: String(existing.license_id),
        matchedExisting: true,
        warnings: [`Matched existing license "${name}"; ${Object.keys(patch).length > 0 ? `filled ${Object.keys(patch).join(', ')}` : 'it was left unchanged'}.`],
      };
    }

    const created = await createLicenseService(trx, context.tenant, {
      name,
      client_id: clientId,
      manufacturer: record.manufacturer ?? null,
      vendor_id: vendorId,
      seats: record.seats ?? 1,
      licensed_to_name: record.licensed_to_name ?? null,
      licensed_to_email: record.licensed_to_email ?? null,
      purchase_date: record.purchase_date ?? null,
      purchase_cost: hasCost ? record.purchase_cost_minor : null,
      purchase_cost_currency: costCurrency,
      order_number: record.order_number ?? null,
      expiration_date: record.expiration_date ?? null,
      termination_date: record.termination_date ?? null,
      notes: record.notes ?? null,
      reassignable: record.reassignable === 0 ? false : true,
    });
    return { targetEntityType: this.targetEntityType, targetEntityId: created.license_id };
  }
}

/**
 * One stock location per source location. A package location that names an organization becomes
 * a client-site stock location owned by that client; without an organization it is an MSP
 * warehouse. A stock location with the same name and owner already in the tenant is matched.
 * Names are unique per tenant, so a name already taken by a different owner is suffixed
 * rather than failing the record.
 */
export class StockLocationMigrationApplier implements EntityApplier {
  readonly entityType = 'stock_locations' as const;
  readonly targetEntityType = 'stock_location';

  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    const record = payload as unknown as AmpStockLocationRecord;
    const name = record.name?.trim();
    if (!name) throw new Error('Stock location has no name.');

    let clientId: string | null = null;
    if (record.organization_package_record_id) {
      clientId = await context.resolveReference(trx, 'organizations', record.organization_package_record_id);
      if (!clientId) {
        throw new Error(`Stock location client "${record.organization_package_record_id}" has not been applied.`);
      }
    }

    const db = tenantDb(trx, context.tenant);
    const existing = await db.table('stock_locations')
      .where({ name })
      .first<{ location_id: string; client_id: string | null; is_active: boolean }>('location_id', 'client_id', 'is_active');
    if (existing && (existing.client_id ?? null) === clientId) {
      return { targetEntityType: this.targetEntityType, targetEntityId: existing.location_id, matchedExisting: true };
    }

    let finalName = name;
    const warnings: string[] = [];
    if (existing) {
      for (let attempt = 1; ; attempt += 1) {
        const candidate = `${name} (Snipe-IT${attempt > 1 ? ` ${attempt}` : ''})`;
        const taken = await db.table('stock_locations').where({ name: candidate }).first('location_id');
        if (!taken) {
          finalName = candidate;
          break;
        }
      }
      warnings.push(`A stock location named "${name}" already exists for a different owner; created "${finalName}".`);
    }

    const [row] = await db.table('stock_locations')
      .insert({
        tenant: context.tenant,
        name: finalName,
        location_type: clientId ? 'client_site' : 'warehouse',
        client_id: clientId,
        is_default: false,
        is_active: true,
      })
      .returning('location_id');
    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: String(row.location_id),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

/**
 * A stock level is keyed by (product, location), not by one id, but identity mappings need a UUID
 * target: derive a stable one from the pair (name-based, RFC 4122 version 5 layout).
 */
function stockLevelIdentity(serviceId: string, locationId: string): string {
  const hash = createHash('sha1').update(`stock_level:${serviceId}:${locationId}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Opening on-hand stock of one product at one stock location. Marks the product stock-tracked
 * with the source role (accessory, consumable or component) so the checkout engine accepts it,
 * then SETS the level to the package quantity through the inventory adjustment core (a ledgered
 * movement of target - current, none when equal), so the level and the movement history agree and
 * existing stock is never added on top of. A level whose reserved/held stock exceeds the target is
 * refused. A product that already has a different asset role is refused rather than silently
 * re-purposed; an existing product whose settings change is reported as a result warning.
 */
export class ProductStockMigrationApplier implements EntityApplier {
  readonly entityType = 'product_stock' as const;
  readonly targetEntityType = 'product_stock';

  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    const record = payload as unknown as AmpProductStockRecord;
    const serviceId = await context.resolveReference(trx, 'products', record.product_package_record_id);
    if (!serviceId) throw new Error(`Stock product "${record.product_package_record_id}" has not been applied.`);
    const locationId = await context.resolveReference(trx, 'stock_locations', record.stock_location_package_record_id);
    if (!locationId) throw new Error(`Stock location "${record.stock_location_package_record_id}" has not been applied.`);

    const db = tenantDb(trx, context.tenant);
    const warnings: string[] = [];
    // Only a product that already existed (matched, not created by this import) has settings worth reporting.
    const stagedProduct = await db.table('migration_staged_records')
      .where({
        migration_job_id: context.migrationJobId,
        entity_type: 'products',
        package_record_id: record.product_package_record_id,
      })
      .first<{ planned_outcome: string | null }>('planned_outcome');
    const productWasMatched = stagedProduct?.planned_outcome === 'matched';
    const settings = await db.table('product_inventory_settings')
      .where({ service_id: serviceId })
      .first<{ track_stock: boolean; is_serialized: boolean; asset_role: string | null }>('track_stock', 'is_serialized', 'asset_role');
    if (settings) {
      if (settings.is_serialized) {
        throw new Error('The matched product is serialized; accessories, consumables and components are tracked by quantity.');
      }
      const role = settings.asset_role ?? 'none';
      if (role !== 'none' && role !== record.stock_role) {
        throw new Error(`The matched product is already an inventory ${role}; it cannot also be a ${record.stock_role}.`);
      }
      if (productWasMatched && (role === 'none' || !settings.track_stock)) {
        warnings.push(
          `Existing product inventory settings changed: asset role "${role}" and stock tracking ${settings.track_stock ? 'on' : 'off'} became role "${record.stock_role}" with stock tracking on.`,
        );
      }
      await db.table('product_inventory_settings')
        .where({ service_id: serviceId })
        .update({ track_stock: true, asset_role: record.stock_role, updated_at: trx.fn.now() });
    } else {
      if (productWasMatched) {
        warnings.push(
          `Existing product had no inventory settings; it is now stock-tracked as a ${record.stock_role}.`,
        );
      }
      const product = await db.table('service_catalog')
        .where({ service_id: serviceId })
        .first<{ cost_currency: string | null }>('cost_currency');
      await db.table('product_inventory_settings').insert({
        tenant: context.tenant,
        service_id: serviceId,
        track_stock: true,
        is_serialized: false,
        asset_role: record.stock_role,
        cost_currency: product?.cost_currency ?? (await requireTenantCurrency(trx, context.tenant)),
      });
    }

    // The opening balance SETS the level to the package's quantity_on_hand (Snipe-IT's remaining
    // count plus what this import's checkouts, issues and installs will draw back out), so the
    // level ends at Snipe-IT's remaining quantity whether or not the level already held stock.
    const target = Math.max(0, Math.floor(Number(record.quantity_on_hand ?? 0)));
    const level = await lockStockLevel(trx, context.tenant, serviceId, locationId);
    const current = Number(level.quantity_on_hand ?? 0);
    const committed = Number(level.reserved_quantity ?? 0) + Number(level.held_quantity ?? 0);
    const delta = target - current;
    if (delta !== 0) {
      if (target < committed) {
        throw new Error(
          `Existing stock of ${current} at this location has ${committed} reserved or held; it cannot be set to Snipe-IT's ${target} without going negative. Resolve the reservations or the stock level and re-run.`,
        );
      }
      await adjustStockCore(trx, context.tenant, context.actorUserId, {
        service_id: serviceId,
        location_id: locationId,
        delta,
        reason: current === 0
          ? 'Opening stock imported from Snipe-IT'
          : `Opening stock set from Snipe-IT (was ${current})`,
      });
      if (current > 0) {
        warnings.push(`Existing stock of ${current} at this location was set to ${target} (Snipe-IT's quantity before checkouts).`);
      }
    }

    return {
      targetEntityType: this.targetEntityType,
      targetEntityId: stockLevelIdentity(serviceId, locationId),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}

export class ContractMigrationApplier implements EntityApplier {
  readonly entityType = 'contracts';
  readonly targetEntityType = 'contract';

  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    await context.requirePermission(trx, 'billing', 'create');
    const record = payload as unknown as AmpContractRecord;
    const client = await context.resolveReference(trx, 'organizations', record.organization_package_record_id);
    if (!client || !await tenantDb(trx, context.tenant).table('clients').where({ client_id: client }).forShare().first('client_id')) {
      throw new Error('CONTRACT_OWNER_UNAVAILABLE');
    }
    const id = randomUUID();
    const currency = record.currency ?? await resolveClientContractCurrency(trx, context.tenant, client);
    // The wizard resumes drafts through their inactive client assignment. It
    // needs a start date even when the source only supplied an end date.
    const start = record.starts_on ?? await getTenantLocalToday(trx, context.tenant);
    const end = record.ends_on ?? null;
    // Packages from other producers can still carry the source's own wording.
    const frequency = normalizeContractBillingFrequency(record.billing_frequency);
    const sourceFrequency = asNonEmptyString(record.billing_frequency)
      ?? asNonEmptyString(parseJsonObject(record.extension_json)[AMP_BILLING_FREQUENCY_TEXT_EXTENSION_KEY]);
    await tenantDb(trx, context.tenant).table('contracts').insert({
      tenant: context.tenant, contract_id: id, owner_client_id: client,
      contract_name: record.name,
      // License readers use SQL LIKE '%stripe_sub:%' (_ is a wildcard).
      // Separate the colon so imported prose cannot identify a subscription.
      contract_description: record.description?.replace(/(stripe.sub):/gsu, '$1 :') ?? null,
      start_date: record.starts_on ?? null, end_date: end,
      billing_frequency: frequency ?? 'monthly',
      currency_code: currency,
      is_template: false, status: 'draft', is_active: false,
    });
    await createClientContractAssignment(trx, context.tenant, {
      client_id: client, contract_id: id, is_active: false,
      start_date: !record.starts_on && end && end < start ? end : start,
      end_date: end,
    });
    return {
      targetEntityType: this.targetEntityType, targetEntityId: id,
      ...(!frequency && sourceFrequency ? { warnings: [billingFrequencyDefaultedWarning(sourceFrequency)] } : {}),
    };
  }
}

export class TimeEntryMigrationApplier implements EntityApplier {
  readonly entityType = 'time_entries';
  readonly targetEntityType = 'time_entry';

  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    const actor = await context.requirePermission(trx, 'time_entry', 'create');
    const record = payload as unknown as AmpTimeEntryRecord;
    const db = tenantDb(trx, context.tenant);
    const userId = lookupMappedTechnicianUserId(context.configuration.technicians?.userMapping, payload);
    if (!userId || !await activeMspTechnicians(db).where({ user_id: userId }).first('user_id')) {
      throw new UnmappedTechnicianError();
    }
    const ticket = await context.resolveReference(trx, 'tickets', record.ticket_package_record_id);
    // A durable ledger mapping can outlive its ticket. Hold the parent through
    // the insert since the polymorphic work item has no ticket foreign key.
    if (!ticket || !await db.table('tickets').where({ ticket_id: ticket }).forShare().first('ticket_id')) {
      throw new Error('TIME_ENTRY_TICKET_UNAVAILABLE');
    }
    // Historical time stays silent and nonbillable, but the importing actor
    // must be allowed to write for this technician on this exact ticket.
    try {
      await assertCanActOnBehalf(actor, context.tenant, userId, trx);
      await assertHumanWorkAssignee(trx, context.tenant, [userId], { kind: 'ticket', ticketId: ticket });
      await assertTimeEntryCreateInScope(trx, context.tenant, actor, userId, {
        work_item_type: 'ticket', work_item_id: ticket,
      });
      await assertTimeEntryWorkItemAccess(trx, {
        tenant: context.tenant, user: actor, workItemType: 'ticket', workItemId: ticket,
      });
    } catch (error) {
      // The ticket was proven to exist above, so `Ticket not found` here means the importing actor cannot see it.
      if (error instanceof HumanWorkAssigneeInvalidError
        || (error instanceof Error && (error.message.startsWith('Permission denied:') || error.message === 'Ticket not found'))) {
        throw new Error('TIME_ENTRY_SCOPE_DENIED', { cause: error });
      }
      throw error;
    }
    const id = randomUUID();
    const end = record.ends_at ?? new Date(Date.parse(record.starts_at) + (record.duration_minutes ?? 0) * 60000).toISOString();
    // Same zone chain as native entries, so evening work stays on the technician's day.
    const workDate = computeWorkDateFields(record.starts_at, await resolveUserTimeZone(trx, context.tenant, userId));
    await db.table('time_entries').insert({
      tenant: context.tenant, entry_id: id, user_id: userId, work_item_type: 'ticket', work_item_id: ticket,
      start_time: record.starts_at, end_time: end, ...workDate,
      // Operational time is visible to client-side seat technicians. Keep MSP
      // history on the staff side even when the source marked it billable.
      notes: record.notes ?? null, billing_mode: 'commercial', billable_duration: 0, service_id: null,
    });
    return { targetEntityType: this.targetEntityType, targetEntityId: id };
  }
}

export const ENTITY_APPLIERS: Record<AmpEntityType, EntityApplier> = {
  ...WORKSPACE_APPLIERS,
  organizations: new OrganizationMigrationApplier(),
  locations: new LocationMigrationApplier(),
  contacts: new ContactMigrationApplier(),
  tickets: new TicketMigrationApplier(),
  ticket_comments: new TicketCommentMigrationApplier(),
  assets: new AssetMigrationApplier(),
  contracts: new ContractMigrationApplier(),
  time_entries: new TimeEntryMigrationApplier(),
  products: new ProductMigrationApplier(),
  services: new ServiceMigrationApplier(),
  catalog_prices: new CatalogPriceMigrationApplier(),
  vendor_products: new VendorProductMigrationApplier(),
  checkouts: new CheckoutMigrationApplier(),
  licenses: new LicenseMigrationApplier(),
  stock_locations: new StockLocationMigrationApplier(),
  product_stock: new ProductStockMigrationApplier(),
};
