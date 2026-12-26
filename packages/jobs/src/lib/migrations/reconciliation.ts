import type { Knex } from 'knex';
import { stagedRecordBatches } from './apply/stagedRecordBatches';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY,
  type AmpEntityType,
} from '@alga-psa/migration-spec';
import {
  loadAssetMatchIndex,
  matchAssetFromIndex,
  type AssetMatchCandidate,
  type AssetMatchIndex,
} from '@alga-psa/assets/lib/assetMatchResolver';
import type { AssetTypeField } from '@alga-psa/types';
import { normalizeAssetTag } from '@alga-psa/shared/services/assetNumbering';
import { normalizeProductSku } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import { resolveConfiguredTenantCurrency } from '@alga-psa/inventory/lib/tenantCurrency';
import {
  asNonEmptyString,
  computeAssetEnrichment,
  computeContactEnrichment,
  computeLocationEnrichment,
  computeOrganizationEnrichment,
  expectedTargetEntityTypeForStagedEntity,
  extractAssetAssigneeRef,
  extractPurchaseExtensionFields,
  extractSuppliedAssetTag,
  parseConflictResolution,
  parseImporterWinsFields,
  parseJsonObject,
  type ExistingAssetEnrichmentRow,
  type ExistingClientEnrichmentRow,
  type ExistingContactEnrichmentRow,
  type ExistingLocationEnrichmentRow,
} from './reconciliationEnrichment';
import {
  MIGRATION_PHASE_ORDER,
  type MigrationConflictCandidate,
  type MigrationConflictResolution,
  type MigrationJobConfiguration,
  type MigrationMatchKey,
  type MigrationOutcomeCountTotals,
  type MigrationPlannedFieldDifference,
  type MigrationPlannedOutcome,
  type MigrationPlannedOutcomeCounts,
} from './types';

const PERSIST_BATCH_SIZE = 500;
const CUSTOM_MAC_FIELD_NAMES = new Set(['mac', 'mac_address', 'primary_mac', 'mac_addresses']);
const CUSTOM_HOSTNAME_FIELD_NAMES = new Set(['hostname', 'host_name']);

export interface StagedReconciliationDecision {
  migrationStagedRecordId: string;
  entityType: string;
  packageRecordId: string;
  payload: Record<string, unknown>;
  outcome: MigrationPlannedOutcome;
  matchKey: MigrationMatchKey | null;
  targetEntityType: string | null;
  targetEntityId: string | null;
  conflictCandidates: MigrationConflictCandidate[];
  conflictResolution: MigrationConflictResolution | null;
  fieldDifferences: MigrationPlannedFieldDifference[];
}

export interface ReconciliationPlanResult {
  counts: MigrationPlannedOutcomeCounts;
}

interface StagedRecordRow {
  migration_job_id: string;
  migration_staged_record_id: string;
  entity_type: string;
  package_record_id: string;
  source_record_id: string;
  namespace: string;
  payload: unknown;
  custom_field_values: unknown;
  importer_wins_fields?: unknown;
  conflict_resolution?: unknown;
}

interface IdentityMappingHit {
  targetEntityType: string;
  targetEntityId: string;
}

interface TargetCandidate {
  entityType: string;
  entityId: string;
  displayName?: string;
}

interface LocationIndexEntry {
  locationId: string;
  displayName?: string;
  normName: string | null;
  normAddressLine1: string | null;
  normCity: string | null;
  normCountryCode: string | null;
  normPostalCode: string | null;
}

interface AssetTagClaimEntry {
  normalizedTag: string;
  assetTag: string;
  ownerKind: string;
  ownerId: string;
}

function normalizeText(value: unknown): string | null {
  const s = asNonEmptyString(value);
  return s ? s.toLowerCase() : null;
}

function normalizeLocationField(value: unknown): string | null {
  const s = asNonEmptyString(value);
  return s ? s.replace(/\s+/g, ' ').toLowerCase() : null;
}

function normalizeCustomFieldKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function sortCandidates(candidates: Iterable<TargetCandidate>): MigrationConflictCandidate[] {
  const deduped = new Map<string, TargetCandidate>();
  for (const candidate of candidates) {
    const key = `${candidate.entityType}:${candidate.entityId}`;
    if (!deduped.has(key)) {
      deduped.set(key, candidate);
    }
  }
  return [...deduped.values()]
    .map((candidate) => ({
      entityType: candidate.entityType,
      entityId: candidate.entityId,
      ...(candidate.displayName ? { displayName: candidate.displayName } : {}),
    }))
    .sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0));
}

function emptyCounts(): MigrationOutcomeCountTotals {
  return { matched: 0, new: 0, skipped: 0, conflict: 0 };
}

function resolveUniqueOrConflict(
  matchKey: MigrationMatchKey,
  matches: readonly TargetCandidate[]
): Pick<
  StagedReconciliationDecision,
  'outcome' | 'matchKey' | 'targetEntityType' | 'targetEntityId' | 'conflictCandidates'
> | null {
  if (matches.length === 0) return null;
  const sorted = sortCandidates(matches);
  if (sorted.length === 1) {
    return {
      outcome: 'matched',
      matchKey,
      targetEntityType: sorted[0].entityType,
      targetEntityId: sorted[0].entityId,
      conflictCandidates: [],
    };
  }
  return {
    outcome: 'conflict',
    matchKey,
    targetEntityType: null,
    targetEntityId: null,
    conflictCandidates: sorted,
  };
}

function newDecisionBase(): Pick<
  StagedReconciliationDecision,
  'outcome' | 'matchKey' | 'targetEntityType' | 'targetEntityId' | 'conflictCandidates'
> {
  return {
    outcome: 'new',
    matchKey: null,
    targetEntityType: null,
    targetEntityId: null,
    conflictCandidates: [],
  };
}

function readCarriedClientName(payload: Record<string, unknown>): string | null {
  const ext = parseJsonObject(payload.extension_json);
  return asNonEmptyString(ext[AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY]);
}

function extractStagedAssetCandidate(
  payload: Record<string, unknown>,
  customFieldValues: Record<string, unknown>,
  clientId: string | null
): AssetMatchCandidate {
  const ext = parseJsonObject(payload.extension_json);

  const macSources: unknown[] = [];
  if (payload.mac_address !== undefined && payload.mac_address !== null) {
    macSources.push(payload.mac_address);
  }
  if (payload.mac_addresses !== undefined && payload.mac_addresses !== null) {
    macSources.push(payload.mac_addresses);
  }
  for (const extKey of ['mac_address', 'mac_addresses', 'mac', 'primary_mac', 'network_interfaces'] as const) {
    if (ext[extKey] !== undefined && ext[extKey] !== null) {
      macSources.push(ext[extKey]);
    }
  }

  let customHostname: string | null = null;
  for (const [rawKey, rawVal] of Object.entries(customFieldValues)) {
    if (rawVal === undefined || rawVal === null) continue;
    const normalizedKey = normalizeCustomFieldKey(rawKey);
    if (CUSTOM_MAC_FIELD_NAMES.has(normalizedKey)) {
      macSources.push(rawVal);
    }
    if (!customHostname && CUSTOM_HOSTNAME_FIELD_NAMES.has(normalizedKey)) {
      customHostname = asNonEmptyString(rawVal);
    }
  }

  return {
    clientId,
    serialNumber: asNonEmptyString(payload.serial_number),
    macAddresses: macSources,
    assetTag: extractSuppliedAssetTag(payload),
    hostname: asNonEmptyString(payload.hostname) ?? asNonEmptyString(ext.hostname) ?? customHostname,
    name: asNonEmptyString(payload.name),
  };
}

async function loadIdentityMappingsForJob(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  stagedIds: string[],
): Promise<Map<string, IdentityMappingHit>> {
  const db = tenantDb(knex, tenant);
  const query = db.table('migration_staged_records as s');
  db.tenantJoin(query, 'migration_identity_mappings as m', 'm.source_record_id', 's.source_record_id', {
    on: (join) => {
      join.andOn('m.namespace', '=', 's.namespace').andOn('m.entity_type', '=', 's.entity_type');
    },
  });
  const rows = (await query
    .where('s.migration_job_id', migrationJobId)
    .whereIn('s.migration_staged_record_id', stagedIds)
    .select(
      's.migration_staged_record_id',
      'm.target_entity_type',
      'm.target_entity_id'
    )) as Array<{
    migration_staged_record_id: string;
    target_entity_type: string;
    target_entity_id: string;
  }>;

  const map = new Map<string, IdentityMappingHit>();
  for (const row of rows) {
    map.set(row.migration_staged_record_id, {
      targetEntityType: row.target_entity_type,
      targetEntityId: row.target_entity_id,
    });
  }
  return map;
}

async function loadClientsByNormalizedName(
  knex: Knex,
  tenant: string
): Promise<{ byName: Map<string, TargetCandidate[]>; existingIds: Set<string> }> {
  const db = tenantDb(knex, tenant);
  const rows = await db
    .table<{ client_id: string; client_name: string | null }>('clients')
    .whereNull('merged_into_client_id')
    .select('client_id', 'client_name');

  const byName = new Map<string, TargetCandidate[]>();
  const existingIds = new Set<string>();
  for (const row of rows) {
    existingIds.add(row.client_id);
    const key = normalizeText(row.client_name);
    if (!key) continue;
    const list = byName.get(key) ?? [];
    list.push({
      entityType: 'client',
      entityId: row.client_id,
      ...(row.client_name ? { displayName: row.client_name } : {}),
    });
    byName.set(key, list);
  }
  return { byName, existingIds };
}

async function loadLocationsByClientId(
  knex: Knex,
  tenant: string
): Promise<{ byClient: Map<string, LocationIndexEntry[]>; existingIds: Set<string> }> {
  const db = tenantDb(knex, tenant);
  const rows = await db
    .table<{
      location_id: string;
      client_id: string;
      location_name: string | null;
      address_line1: string | null;
      city: string | null;
      country_code: string | null;
      postal_code: string | null;
    }>('client_locations')
    .select(
      'location_id',
      'client_id',
      'location_name',
      'address_line1',
      'city',
      'country_code',
      'postal_code'
    );

  const byClient = new Map<string, LocationIndexEntry[]>();
  const existingIds = new Set<string>();
  for (const row of rows) {
    existingIds.add(row.location_id);
    const list = byClient.get(row.client_id) ?? [];
    list.push({
      locationId: row.location_id,
      ...(row.location_name ? { displayName: row.location_name } : {}),
      normName: normalizeLocationField(row.location_name),
      normAddressLine1: normalizeLocationField(row.address_line1),
      normCity: normalizeLocationField(row.city),
      normCountryCode: normalizeLocationField(row.country_code),
      normPostalCode: normalizeLocationField(row.postal_code),
    });
    byClient.set(row.client_id, list);
  }
  return { byClient, existingIds };
}

async function loadContactsByClientAndEmail(
  knex: Knex,
  tenant: string
): Promise<{ byClientEmail: Map<string, Map<string, TargetCandidate>>; existingIds: Set<string> }> {
  const db = tenantDb(knex, tenant);

  const additionalQuery = db.table('contact_additional_email_addresses as caea');
  db.tenantJoin(additionalQuery, 'contacts as c', 'c.contact_name_id', 'caea.contact_name_id');

  const [primaryRows, additionalRows] = await Promise.all([
    db
      .table<{
        contact_name_id: string;
        client_id: string | null;
        full_name: string | null;
        email: string | null;
      }>('contacts')
      .select('contact_name_id', 'client_id', 'full_name', 'email'),
    additionalQuery
      .whereNotNull('c.client_id')
      .select(
        'c.contact_name_id',
        'c.client_id',
        'c.full_name',
        'caea.normalized_email_address',
        'caea.email_address'
      ) as Promise<
      Array<{
        contact_name_id: string;
        client_id: string | null;
        full_name: string | null;
        normalized_email_address: string | null;
        email_address: string | null;
      }>
    >,
  ]);

  const byClientEmail = new Map<string, Map<string, TargetCandidate>>();
  const existingIds = new Set<string>();
  const add = (
    clientId: string | null,
    rawEmail: string | null,
    contactId: string,
    fullName: string | null
  ) => {
    if (!clientId) return;
    const email = normalizeText(rawEmail);
    if (!email) return;
    const compositeKey = `${clientId}\0${email}`;
    let targets = byClientEmail.get(compositeKey);
    if (!targets) {
      targets = new Map<string, TargetCandidate>();
      byClientEmail.set(compositeKey, targets);
    }
    if (!targets.has(contactId)) {
      targets.set(contactId, {
        entityType: 'contact',
        entityId: contactId,
        ...(fullName ? { displayName: fullName } : {}),
      });
    }
  };

  for (const row of primaryRows) {
    existingIds.add(row.contact_name_id);
    add(row.client_id, row.email, row.contact_name_id, row.full_name);
  }
  for (const row of additionalRows) {
    add(
      row.client_id,
      row.normalized_email_address ?? row.email_address,
      row.contact_name_id,
      row.full_name
    );
  }

  return { byClientEmail, existingIds };
}

/** Existing licenses and stock locations by owner and name, so the planner previews the same matches the appliers make. */
async function loadOwnedNames(
  knex: Knex,
  tenant: string,
  kind: 'license' | 'stock_location',
): Promise<{ byOwnerAndName: Map<string, TargetCandidate[]>; existingIds: Set<string> }> {
  const db = tenantDb(knex, tenant);
  const rows = kind === 'license'
    ? await db.table('software_licenses').select<Array<{ id: string; name: string; client_id: string | null }>>(
        'license_id as id', 'name', 'client_id')
    : await db.table('stock_locations').select<Array<{ id: string; name: string; client_id: string | null }>>(
        'location_id as id', 'name', 'client_id');
  const byOwnerAndName = new Map<string, TargetCandidate[]>();
  const existingIds = new Set<string>();
  for (const row of rows) {
    existingIds.add(row.id);
    const key = ownedNameKey(kind, row.client_id, row.name);
    const list = byOwnerAndName.get(key) ?? [];
    list.push({ entityType: kind, entityId: row.id, displayName: row.name });
    byOwnerAndName.set(key, list);
  }
  return { byOwnerAndName, existingIds };
}

/** Licenses compare names case-insensitively (as the applier does); stock location names are exact. */
function ownedNameKey(kind: 'license' | 'stock_location', clientId: string | null, name: string): string {
  const trimmed = name.trim();
  return `${clientId ?? ''}\0${kind === 'license' ? trimmed.toLowerCase() : trimmed}`;
}

async function loadProductsBySku(
  knex: Knex,
  tenant: string
): Promise<{ bySku: Map<string, TargetCandidate[]>; existingIds: Set<string> }> {
  const db = tenantDb(knex, tenant);
  const rows = await db
    .table<{ service_id: string; service_name: string | null; sku: string | null; item_kind: string }>('service_catalog')
    .where('item_kind', 'product')
    .select('service_id', 'service_name', 'sku');

  const bySku = new Map<string, TargetCandidate[]>();
  const existingIds = new Set<string>();
  for (const row of rows) {
    existingIds.add(row.service_id);
    if (typeof row.sku !== 'string') continue;
    // Matches Postgres btrim(sku) exactly as findProductBySkuCore does.
    const trimmed = row.sku.replace(/^ +| +$/g, '');
    if (!trimmed) continue;
    const list = bySku.get(trimmed) ?? [];
    list.push({
      entityType: 'product',
      entityId: row.service_id,
      ...(row.service_name ? { displayName: row.service_name } : {}),
    });
    bySku.set(trimmed, list);
  }
  return { bySku, existingIds };
}

async function loadAssetTagClaims(
  knex: Knex,
  tenant: string
): Promise<Map<string, AssetTagClaimEntry>> {
  const db = tenantDb(knex, tenant);
  const rows = await db
    .table<{
      normalized_tag: string;
      asset_tag: string;
      owner_kind: string;
      owner_id: string;
    }>('asset_tag_claims')
    .select('normalized_tag', 'asset_tag', 'owner_kind', 'owner_id');

  const map = new Map<string, AssetTagClaimEntry>();
  for (const row of rows) {
    if (!row.normalized_tag) continue;
    map.set(row.normalized_tag, {
      normalizedTag: row.normalized_tag,
      assetTag: row.asset_tag,
      ownerKind: row.owner_kind,
      ownerId: row.owner_id,
    });
  }
  return map;
}

function detectExternalAssetTagCollision(
  suppliedTag: string | null,
  plannedOutcome: MigrationPlannedOutcome,
  plannedTargetId: string | null,
  assetIndex: AssetMatchIndex | null,
  tagClaims: ReadonlyMap<string, AssetTagClaimEntry>
): MigrationConflictCandidate[] | null {
  if (!suppliedTag) return null;
  if (plannedOutcome !== 'matched' && plannedOutcome !== 'new') return null;

  const normalizedTag = normalizeAssetTag(suppliedTag);
  if (!normalizedTag) return null;

  const collidingCandidates: TargetCandidate[] = [];
  const owningAssetIds = assetIndex?.byAssetTag.get(normalizedTag);
  if (owningAssetIds) {
    for (const otherId of owningAssetIds) {
      if (otherId !== plannedTargetId) {
        const info = assetIndex?.assetsById.get(otherId);
        collidingCandidates.push({
          entityType: 'asset',
          entityId: otherId,
          ...(info?.displayName ? { displayName: info.displayName } : {}),
        });
      }
    }
  }

  const claim = tagClaims.get(normalizedTag);
  if (claim && !(claim.ownerKind === 'asset' && claim.ownerId === plannedTargetId)) {
    if (claim.ownerKind === 'asset') {
      const info = assetIndex?.assetsById.get(claim.ownerId);
      collidingCandidates.push({
        entityType: 'asset',
        entityId: claim.ownerId,
        ...(info?.displayName ? { displayName: info.displayName } : {}),
      });
    } else {
      collidingCandidates.push({
        entityType: claim.ownerKind,
        entityId: claim.ownerId,
        displayName: claim.assetTag,
      });
    }
  }

  if (collidingCandidates.length === 0) return null;

  if (plannedOutcome === 'matched' && plannedTargetId) {
    const matchedInfo = assetIndex?.assetsById.get(plannedTargetId);
    collidingCandidates.push({
      entityType: 'asset',
      entityId: plannedTargetId,
      ...(matchedInfo?.displayName ? { displayName: matchedInfo.displayName } : {}),
    });
  }

  return sortCandidates(collidingCandidates);
}

function applyIntraBatchAssetTagCollisions(
  assetDecisions: StagedReconciliationDecision[],
  assetIndex: AssetMatchIndex | null
): void {
  const byTag = new Map<string, StagedReconciliationDecision[]>();
  for (const decision of assetDecisions) {
    if (decision.outcome === 'skipped') continue;
    // An operator who chose `create_new` on a colliding asset tag opts into
    // allocating a fresh tenant sequence tag at apply time, so this record
    // does not compete for the supplied tag.
    if (decision.conflictResolution?.action === 'create_new') continue;
    const rawTag = extractSuppliedAssetTag(decision.payload);
    if (!rawTag) continue;
    const normalized = normalizeAssetTag(rawTag);
    if (!normalized) continue;
    const list = byTag.get(normalized) ?? [];
    list.push(decision);
    byTag.set(normalized, list);
  }

  for (const group of byTag.values()) {
    if (group.length < 2) continue;

    // If every staged row in the group resolved to the exact same existing asset,
    // there is no cross-target tag collision.
    const uniqueMatchedTargets = new Set(
      group.map((item) => (item.outcome === 'matched' && item.targetEntityId ? item.targetEntityId : null))
    );
    const allSameMatchedTarget =
      uniqueMatchedTargets.size === 1 && !uniqueMatchedTargets.has(null);
    if (allSameMatchedTarget) continue;

    for (const decision of group) {
      const candidates: TargetCandidate[] = [...decision.conflictCandidates];
      if (decision.outcome === 'matched' && decision.targetEntityId) {
        const info = assetIndex?.assetsById.get(decision.targetEntityId);
        candidates.push({
          entityType: 'asset',
          entityId: decision.targetEntityId,
          ...(info?.displayName ? { displayName: info.displayName } : {}),
        });
      }
      for (const peer of group) {
        if (peer.migrationStagedRecordId === decision.migrationStagedRecordId) continue;
        if (peer.outcome === 'matched' && peer.targetEntityId) {
          const peerInfo = assetIndex?.assetsById.get(peer.targetEntityId);
          candidates.push({
            entityType: 'asset',
            entityId: peer.targetEntityId,
            ...(peerInfo?.displayName ? { displayName: peerInfo.displayName } : {}),
          });
        } else {
          candidates.push({
            entityType: 'staged_asset',
            entityId: peer.migrationStagedRecordId,
            displayName: asNonEmptyString(peer.payload.name) ?? peer.packageRecordId,
          });
        }
      }

      decision.outcome = 'conflict';
      decision.matchKey = 'asset_tag';
      decision.targetEntityType = null;
      decision.targetEntityId = null;
      decision.conflictCandidates = sortCandidates(candidates);
      decision.fieldDifferences = [];
    }
  }
}

async function populateMatchedFieldDifferences(
  knex: Knex,
  tenant: string,
  decisionsByEntity: ReadonlyMap<string, StagedReconciliationDecision[]>,
  stagedMetaById: ReadonlyMap<
    string,
    { customFieldValues: Record<string, unknown>; importerWinsFields: ReadonlySet<string> }
  >,
  configuration: MigrationJobConfiguration,
  plannedIds: {
    locations: ReadonlyMap<string, string>;
    contacts: ReadonlyMap<string, string>;
    documents: ReadonlyMap<string, string>;
  }
): Promise<void> {
  const db = tenantDb(knex, tenant);

  // 1. Matched assets
  const matchedAssets = (decisionsByEntity.get('assets') ?? []).filter(
    (d) => d.outcome === 'matched' && d.targetEntityId
  );
  if (matchedAssets.length > 0) {
    const assetIds = [...new Set(matchedAssets.map((d) => d.targetEntityId!))];
    const [assetRows, typeRows, statusRows, vendorRows, tenantCurrency] = await Promise.all([
      db
        .table<ExistingAssetEnrichmentRow>('assets')
        .whereIn('asset_id', assetIds)
        .select(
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
        ),
      db
        .table<{ slug: string; fields_schema: unknown }>('asset_type_registry')
        .select('slug', 'fields_schema'),
      db
        .table<{ slug: string; label: string; kind: string | null; display_order: number | null; is_active: boolean }>('asset_statuses')
        .where({ is_active: true })
        .orderBy('display_order', 'asc')
        .select('slug', 'label', 'kind', 'display_order'),
      db
        .table<{ vendor_id: string; vendor_name: string | null }>('vendors')
        .select('vendor_id', 'vendor_name'),
      resolveConfiguredTenantCurrency(knex, tenant).catch(() => null),
    ]);

    const assetsById = new Map(assetRows.map((row) => [row.asset_id, row]));
    const typeFieldsBySlug = new Map<string, AssetTypeField[]>();
    for (const row of typeRows) {
      const parsed =
        typeof row.fields_schema === 'string'
          ? (JSON.parse(row.fields_schema) as AssetTypeField[])
          : ((row.fields_schema ?? []) as AssetTypeField[]);
      typeFieldsBySlug.set(row.slug, Array.isArray(parsed) ? parsed : []);
    }

    const vendorsByLowerName = new Map<string, string>();
    const vendorIdSet = new Set<string>();
    for (const vendor of vendorRows) {
      vendorIdSet.add(vendor.vendor_id);
      const nameKey = normalizeText(vendor.vendor_name);
      if (nameKey && !vendorsByLowerName.has(nameKey)) {
        vendorsByLowerName.set(nameKey, vendor.vendor_id);
      }
    }

    const assetConfig = configuration.assets;
    const statusMapping = assetConfig?.statusMapping ?? {};
    const vendorMapping = assetConfig?.vendorMapping ?? {};

    const resolveStatus = (rawStatus: unknown, rawStatusKind: string | undefined): string | null => {
      const raw = asNonEmptyString(rawStatus);
      if (!raw) return null;
      if (Object.prototype.hasOwnProperty.call(statusMapping, raw) && statusMapping[raw]) {
        return statusMapping[raw];
      }
      const slugCandidate = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      const rawLower = raw.toLowerCase();
      const match = statusRows.find(
        (s) => s.slug.toLowerCase() === slugCandidate || s.label.toLowerCase() === rawLower
      );
      if (match) return match.slug;
      if (rawStatusKind) {
        const kindMatch = statusRows.find((s) => (s.kind ?? '').toLowerCase() === rawStatusKind.toLowerCase());
        if (kindMatch) return kindMatch.slug;
      }
      return 'active';
    };

    for (const decision of matchedAssets) {
      const existing = assetsById.get(decision.targetEntityId!);
      if (!existing) continue;
      const meta = stagedMetaById.get(decision.migrationStagedRecordId);
      const customFieldValues = meta?.customFieldValues ?? {};
      const importerWinsFields = meta?.importerWinsFields ?? new Set<string>();

      const sourceTypeName = asNonEmptyString(decision.payload.asset_type_name);
      const mappedSlug =
        sourceTypeName &&
        assetConfig?.assetTypeMapping &&
        Object.prototype.hasOwnProperty.call(assetConfig.assetTypeMapping, sourceTypeName)
          ? assetConfig.assetTypeMapping[sourceTypeName]
          : undefined;
      const customMapping = assetConfig?.customFieldMapping ?? {};
      const sourceMapping =
        (Object.prototype.hasOwnProperty.call(customMapping, existing.asset_type)
          ? customMapping[existing.asset_type]
          : undefined) ??
        (mappedSlug && Object.prototype.hasOwnProperty.call(customMapping, mappedSlug)
          ? customMapping[mappedSlug]
          : undefined) ??
        {};

      const locRef = asNonEmptyString(decision.payload.location_package_record_id);
      const assigneeRef = extractAssetAssigneeRef(decision.payload);
      const notesRef = asNonEmptyString(decision.payload.notes_document_package_record_id);
      const purchaseExt = extractPurchaseExtensionFields(decision.payload);
      const mappedVendorId =
        purchaseExt.vendor_name &&
        Object.prototype.hasOwnProperty.call(vendorMapping, purchaseExt.vendor_name) &&
        vendorIdSet.has(vendorMapping[purchaseExt.vendor_name])
          ? vendorMapping[purchaseExt.vendor_name]
          : null;
      const resolvedVendorId =
        mappedVendorId ??
        (purchaseExt.vendor_id && vendorIdSet.has(purchaseExt.vendor_id) ? purchaseExt.vendor_id : null) ??
        (purchaseExt.vendor_name ? vendorsByLowerName.get(purchaseExt.vendor_name.toLowerCase()) ?? null : null);

      const plan = computeAssetEnrichment({
        existing,
        payload: decision.payload,
        customFieldValues,
        importerWinsFields,
        customFieldMapping: sourceMapping,
        targetTypeFields: typeFieldsBySlug.get(existing.asset_type) ?? [],
        resolvedLocationId: locRef ? plannedIds.locations.get(locRef) ?? null : null,
        fallbackLocationRef: locRef,
        resolvedAssigneeContactId: assigneeRef ? plannedIds.contacts.get(assigneeRef) ?? null : null,
        fallbackAssigneeRef: assigneeRef,
        resolvedStatusSlug: resolveStatus(decision.payload.status, purchaseExt.status_kind),
        resolvedNotesDocumentId: notesRef ? plannedIds.documents.get(notesRef) ?? null : null,
        fallbackNotesRef: notesRef,
        resolvedVendorId,
        resolvedPurchaseCostCurrency:
          purchaseExt.purchase_cost !== undefined
            ? purchaseExt.purchase_cost_currency ?? tenantCurrency
            : purchaseExt.purchase_cost_currency ?? null,
        fallbackVendorName: purchaseExt.vendor_name ?? null,
      });
      decision.fieldDifferences = plan.differences;
    }
  }

  // 2. Matched organizations
  const matchedOrgs = (decisionsByEntity.get('organizations') ?? []).filter(
    (d) => d.outcome === 'matched' && d.targetEntityId
  );
  if (matchedOrgs.length > 0) {
    const clientIds = [...new Set(matchedOrgs.map((d) => d.targetEntityId!))];
    const clientRows = await db
      .table<ExistingClientEnrichmentRow>('clients')
      .whereIn('client_id', clientIds)
      .select('client_id', 'client_name', 'url', 'client_since', 'properties');
    const clientsById = new Map(clientRows.map((row) => [row.client_id, row]));

    for (const decision of matchedOrgs) {
      const existing = clientsById.get(decision.targetEntityId!);
      if (!existing) continue;
      const meta = stagedMetaById.get(decision.migrationStagedRecordId);
      const plan = computeOrganizationEnrichment(
        existing,
        decision.payload,
        meta?.importerWinsFields ?? new Set<string>()
      );
      decision.fieldDifferences = plan.differences;
    }
  }

  // 3. Matched locations
  const matchedLocations = (decisionsByEntity.get('locations') ?? []).filter(
    (d) => d.outcome === 'matched' && d.targetEntityId
  );
  if (matchedLocations.length > 0) {
    const locationIds = [...new Set(matchedLocations.map((d) => d.targetEntityId!))];
    const locationRows = await db
      .table<ExistingLocationEnrichmentRow>('client_locations')
      .whereIn('location_id', locationIds)
      .select(
        'location_id',
        'client_id',
        'location_name',
        'address_line2',
        'state_province',
        'postal_code',
        'phone'
      );
    const locationsById = new Map(locationRows.map((row) => [row.location_id, row]));

    for (const decision of matchedLocations) {
      const existing = locationsById.get(decision.targetEntityId!);
      if (!existing) continue;
      const meta = stagedMetaById.get(decision.migrationStagedRecordId);
      const plan = computeLocationEnrichment(
        existing,
        decision.payload,
        meta?.importerWinsFields ?? new Set<string>()
      );
      decision.fieldDifferences = plan.differences;
    }
  }

  // 4. Matched contacts
  const matchedContacts = (decisionsByEntity.get('contacts') ?? []).filter(
    (d) => d.outcome === 'matched' && d.targetEntityId
  );
  if (matchedContacts.length > 0) {
    const contactIds = [...new Set(matchedContacts.map((d) => d.targetEntityId!))];
    const [contactRows, phoneRows, contactLocRows] = await Promise.all([
      db
        .table<{ contact_name_id: string; client_id: string | null; role: string | null }>('contacts')
        .whereIn('contact_name_id', contactIds)
        .select('contact_name_id', 'client_id', 'role'),
      db
        .table<{ contact_name_id: string; canonical_type: string | null; phone_number: string }>(
          'contact_phone_numbers'
        )
        .whereIn('contact_name_id', contactIds)
        .select('contact_name_id', 'canonical_type', 'phone_number'),
      db
        .table<{ contact_name_id: string; location_id: string; is_primary: boolean }>(
          'contact_locations'
        )
        .whereIn('contact_name_id', contactIds)
        .select('contact_name_id', 'location_id', 'is_primary'),
    ]);

    const existingByContactId = new Map<string, ExistingContactEnrichmentRow>();
    for (const row of contactRows) {
      existingByContactId.set(row.contact_name_id, {
        contact_name_id: row.contact_name_id,
        client_id: row.client_id,
        role: row.role,
        hasWorkPhone: false,
        workPhone: null,
        hasMobilePhone: false,
        mobilePhone: null,
        hasLocation: false,
        primaryLocationId: null,
      });
    }
    for (const phone of phoneRows) {
      const entry = existingByContactId.get(phone.contact_name_id);
      if (!entry) continue;
      if (phone.canonical_type === 'work' && !entry.hasWorkPhone) {
        entry.hasWorkPhone = true;
        entry.workPhone = phone.phone_number;
      } else if (phone.canonical_type === 'mobile' && !entry.hasMobilePhone) {
        entry.hasMobilePhone = true;
        entry.mobilePhone = phone.phone_number;
      }
    }
    for (const loc of contactLocRows) {
      const entry = existingByContactId.get(loc.contact_name_id);
      if (!entry) continue;
      entry.hasLocation = true;
      if (loc.is_primary || !entry.primaryLocationId) {
        entry.primaryLocationId = loc.location_id;
      }
    }

    for (const decision of matchedContacts) {
      const existing = existingByContactId.get(decision.targetEntityId!);
      if (!existing) continue;
      const meta = stagedMetaById.get(decision.migrationStagedRecordId);
      const locRef = asNonEmptyString(decision.payload.location_package_record_id);
      const plan = computeContactEnrichment({
        existing,
        payload: decision.payload,
        customFieldValues: meta?.customFieldValues ?? {},
        importerWinsFields: meta?.importerWinsFields ?? new Set<string>(),
        resolvedLocationId: locRef ? plannedIds.locations.get(locRef) ?? null : null,
        fallbackLocationRef: locRef,
      });
      decision.fieldDifferences = plan.differences;
    }
  }
}

/**
 * Evaluate ordered reconciliation match keys for every staged record in a
 * migration job, planning in `MIGRATION_PHASE_ORDER` so resolved organizations
 * propagate their target `clientId` to downstream locations, contacts, and assets.
 */
export async function computeReconciliationPlan(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  configuration: MigrationJobConfiguration,
  options: {
    /** A tenant admin's whole-tenant import: records are created or matched by its own rules, never by name. */
    createAll?: boolean;
  } = {}
): Promise<ReconciliationPlanResult> {
  const db = tenantDb(knex, tenant);

  const stagedTypes = new Set<string>((await db.table('migration_staged_records')
    .where('migration_job_id', migrationJobId).distinct('entity_type'))
    .map(row => row.entity_type));
  const hasOrganizations = stagedTypes.has('organizations');
  const hasLocations = stagedTypes.has('locations');
  const hasContacts = stagedTypes.has('contacts');
  const hasAssets = stagedTypes.has('assets');
  const hasProducts = stagedTypes.has('products');
  const hasLicenses = stagedTypes.has('licenses');
  const hasStockLocations = stagedTypes.has('stock_locations');

  const [
    clientsIndex,
    locationsIndex,
    contactsIndex,
    assetIndex,
    assetTagClaims,
    productsIndex,
    licensesIndex,
    stockLocationsIndex,
  ] = await Promise.all([
    hasOrganizations || hasContacts
      ? loadClientsByNormalizedName(knex, tenant)
      : Promise.resolve({ byName: new Map<string, TargetCandidate[]>(), existingIds: new Set<string>() }),
    hasLocations
      ? loadLocationsByClientId(knex, tenant)
      : Promise.resolve({ byClient: new Map<string, LocationIndexEntry[]>(), existingIds: new Set<string>() }),
    hasContacts
      ? loadContactsByClientAndEmail(knex, tenant)
      : Promise.resolve({ byClientEmail: new Map<string, Map<string, TargetCandidate>>(), existingIds: new Set<string>() }),
    hasAssets ? loadAssetMatchIndex(knex, tenant) : Promise.resolve(null),
    hasAssets
      ? loadAssetTagClaims(knex, tenant)
      : Promise.resolve(new Map<string, AssetTagClaimEntry>()),
    hasProducts
      ? loadProductsBySku(knex, tenant)
      : Promise.resolve({ bySku: new Map<string, TargetCandidate[]>(), existingIds: new Set<string>() }),
    hasLicenses
      ? loadOwnedNames(knex, tenant, 'license')
      : Promise.resolve({ byOwnerAndName: new Map<string, TargetCandidate[]>(), existingIds: new Set<string>() }),
    hasStockLocations
      ? loadOwnedNames(knex, tenant, 'stock_location')
      : Promise.resolve({ byOwnerAndName: new Map<string, TargetCandidate[]>(), existingIds: new Set<string>() }),
  ]);

  const clientsByName = clientsIndex.byName;
  const locationsByClient = locationsIndex.byClient;
  const contactsByClientEmail = contactsIndex.byClientEmail;
  const productsBySku = productsIndex.bySku;

  const targetRowExists = (entityType: string, targetEntityType: string, targetEntityId: string): boolean => {
    const expected = expectedTargetEntityTypeForStagedEntity(entityType);
    if (!expected || targetEntityType !== expected) return false;
    switch (entityType) {
      case 'organizations':
        return clientsIndex.existingIds.has(targetEntityId);
      case 'locations':
        return locationsIndex.existingIds.has(targetEntityId);
      case 'contacts':
        return contactsIndex.existingIds.has(targetEntityId);
      case 'assets':
        return Boolean(assetIndex?.assetsById.has(targetEntityId));
      case 'products':
        return productsIndex.existingIds.has(targetEntityId);
      case 'licenses':
        return licensesIndex.existingIds.has(targetEntityId);
      case 'stock_locations':
        return stockLocationsIndex.existingIds.has(targetEntityId);
      default:
        return false;
    }
  };

  // Propagates resolved package_record_id -> existing target id to downstream entities.
  const plannedOrgClientIdByPackageRecordId = new Map<string, string>();
  const plannedLocationIdByPackageRecordId = new Map<string, string>();
  const plannedContactIdByPackageRecordId = new Map<string, string>();
  const plannedDocumentIdByPackageRecordId = new Map<string, string>();

  const propagatePlannedTarget = (entityType: string, packageRecordId: string, targetEntityId: string | null) => {
    if (!targetEntityId) return;
    if (entityType === 'organizations') {
      plannedOrgClientIdByPackageRecordId.set(packageRecordId, targetEntityId);
    } else if (entityType === 'locations') {
      plannedLocationIdByPackageRecordId.set(packageRecordId, targetEntityId);
    } else if (entityType === 'contacts') {
      plannedContactIdByPackageRecordId.set(packageRecordId, targetEntityId);
    } else if (entityType === 'documents') {
      plannedDocumentIdByPackageRecordId.set(packageRecordId, targetEntityId);
    }
  };

  // Only compact tag/identity metadata survives a page. Payloads, field diffs
  // and ledger hits are released after each bounded persistence batch.
  const assetTagDecisions: StagedReconciliationDecision[] = [];

  const phaseOrderedTypes: string[] = [
    ...MIGRATION_PHASE_ORDER.filter((entityType) => stagedTypes.has(entityType)),
    ...[...stagedTypes].filter(
      (entityType) => !(MIGRATION_PHASE_ORDER as readonly string[]).includes(entityType)
    ),
  ];

  const defaultClientId = asNonEmptyString(configuration.defaultClientId);

  for (const entityType of phaseOrderedTypes) {
    const query = db.table<StagedRecordRow>('migration_staged_records')
      .where({ migration_job_id: migrationJobId, entity_type: entityType });
    for await (const rows of stagedRecordBatches(query, PERSIST_BATCH_SIZE)) {
      const entityDecisions: StagedReconciliationDecision[] = [];
      const identityMappings = await loadIdentityMappingsForJob(
        knex, tenant, migrationJobId, rows.map(row => row.migration_staged_record_id)
      );
      for (const row of rows) {
        const payload = parseJsonObject(row.payload);
        const customFieldValues = parseJsonObject(row.custom_field_values);
        const conflictResolution = parseConflictResolution(row.conflict_resolution);
        const identityHit = identityMappings.get(row.migration_staged_record_id);

        let result: Pick<
          StagedReconciliationDecision,
          'outcome' | 'matchKey' | 'targetEntityType' | 'targetEntityId' | 'conflictCandidates'
        >;

        if (identityHit) {
          result = {
            outcome: 'skipped',
            matchKey: 'identity_mapping',
            targetEntityType: identityHit.targetEntityType,
            targetEntityId: identityHit.targetEntityId,
            conflictCandidates: [],
          };
          propagatePlannedTarget(entityType, row.package_record_id, identityHit.targetEntityId);
        } else if (options.createAll) {
          result = newDecisionBase();
        } else {
          // Evaluate automatic reconciliation first so we retain the match key
          // and fallback candidates even when an operator resolution is applied.
          let assetCandidate: AssetMatchCandidate | null = null;
          if (entityType === 'organizations') {
            const normName = normalizeText(payload.name);
            const matched = normName ? clientsByName.get(normName) ?? [] : [];
            result = resolveUniqueOrConflict('name', matched) ?? newDecisionBase();
          } else if (entityType === 'locations') {
            const orgPkgId = asNonEmptyString(payload.organization_package_record_id);
            const clientId = orgPkgId ? plannedOrgClientIdByPackageRecordId.get(orgPkgId) ?? null : null;
            const normName = normalizeLocationField(payload.name);
            const normAddr1 = normalizeLocationField(payload.address_line1);

            if (clientId && normName && normAddr1) {
              const normCity = normalizeLocationField(payload.city);
              const normCountry = normalizeLocationField(payload.country_code);
              const normPostal = normalizeLocationField(payload.postal_code);
              const candidates = (locationsByClient.get(clientId) ?? [])
                .filter((loc) => {
                  if (loc.normName !== normName) return false;
                  if (loc.normAddressLine1 !== normAddr1) return false;
                  if (normCity && loc.normCity !== normCity) return false;
                  if (normCountry && loc.normCountryCode !== normCountry) return false;
                  if (normPostal && loc.normPostalCode && loc.normPostalCode !== normPostal) return false;
                  return true;
                })
                .map<TargetCandidate>((loc) => ({
                  entityType: 'client_location',
                  entityId: loc.locationId,
                  ...(loc.displayName ? { displayName: loc.displayName } : {}),
                }));
              result = resolveUniqueOrConflict('name_and_address', candidates) ?? newDecisionBase();
            } else {
              result = newDecisionBase();
            }
          } else if (entityType === 'contacts') {
            const orgPkgId = asNonEmptyString(payload.organization_package_record_id);
            let clientId: string | null = null;
            if (orgPkgId) {
              clientId = plannedOrgClientIdByPackageRecordId.get(orgPkgId) ?? null;
            } else {
              const carriedClientName = readCarriedClientName(payload);
              if (carriedClientName) {
                const nameKey = normalizeText(carriedClientName);
                const matches = nameKey ? clientsByName.get(nameKey) ?? [] : [];
                clientId = matches.length === 1 ? matches[0].entityId : defaultClientId;
              } else {
                clientId = defaultClientId;
              }
            }

            const normEmail = normalizeText(payload.email);
            if (clientId && normEmail) {
              const matchedMap = contactsByClientEmail.get(`${clientId}\0${normEmail}`);
              const candidates = matchedMap ? [...matchedMap.values()] : [];
              result = resolveUniqueOrConflict('email', candidates) ?? newDecisionBase();
            } else {
              result = newDecisionBase();
            }
          } else if (entityType === 'assets') {
            const orgPkgId = asNonEmptyString(payload.organization_package_record_id);
            const clientId = orgPkgId
              ? plannedOrgClientIdByPackageRecordId.get(orgPkgId) ?? null
              : defaultClientId;
            assetCandidate = extractStagedAssetCandidate(payload, customFieldValues, clientId);
            const match = assetIndex ? matchAssetFromIndex(assetIndex, assetCandidate) : null;
            if (match?.outcome === 'matched') {
              result = {
                outcome: 'matched',
                matchKey: match.matchKey,
                targetEntityType: 'asset',
                targetEntityId: match.assetId,
                conflictCandidates: [],
              };
            } else if (match?.outcome === 'conflict') {
              result = {
                outcome: 'conflict',
                matchKey: match.matchKey,
                targetEntityType: null,
                targetEntityId: null,
                conflictCandidates: match.candidates,
              };
            } else {
              result = newDecisionBase();
            }

            // Check supplied asset_tag against existing assets and durable tag claims
            // unless the operator explicitly resolved as create_new (fresh tag) or skip.
            if (conflictResolution?.action !== 'create_new' && conflictResolution?.action !== 'skip') {
              const tagConflictCandidates = detectExternalAssetTagCollision(
                assetCandidate.assetTag ?? null,
                result.outcome,
                result.targetEntityId,
                assetIndex,
                assetTagClaims
              );
              if (tagConflictCandidates) {
                result = {
                  outcome: 'conflict',
                  matchKey: 'asset_tag',
                  targetEntityType: null,
                  targetEntityId: null,
                  conflictCandidates: tagConflictCandidates,
                };
              }
            }
          } else if (entityType === 'products') {
            const normalizedSku = normalizeProductSku(
              typeof payload.sku === 'string' ? payload.sku : null
            );
            const matched = normalizedSku ? productsBySku.get(normalizedSku) ?? [] : [];
            result = resolveUniqueOrConflict('sku', matched) ?? newDecisionBase();
          } else if (entityType === 'licenses' || entityType === 'stock_locations') {
            // Same name under the same owner (or both ownerless) is the same row; a new owner has no rows yet.
            const orgPkgId = asNonEmptyString(payload.organization_package_record_id);
            const ownerId = orgPkgId ? plannedOrgClientIdByPackageRecordId.get(orgPkgId) ?? null : null;
            const name = asNonEmptyString(payload.name);
            if (name && (ownerId || !orgPkgId)) {
              const index = entityType === 'licenses' ? licensesIndex : stockLocationsIndex;
              const matched = index.byOwnerAndName.get(
                ownedNameKey(entityType === 'licenses' ? 'license' : 'stock_location', ownerId, name)
              ) ?? [];
              result = resolveUniqueOrConflict('name', matched) ?? newDecisionBase();
            } else {
              result = newDecisionBase();
            }
          } else if (entityType === 'checkouts') {
            // Closed checkout history rows import as closed ledger rows (F083 / FR-J J5),
            // except when their holder could not be packaged (e.g., deleted Snipe-IT user
            // or skipped location with incomplete address -> null package ref): those
            // cannot satisfy `checkouts.holder_id NOT NULL` and are skipped cleanly with
            // a preflight warning (`CHECKOUT_HISTORY_HOLDER_UNRESOLVED`).
            const isClosedHistory =
              payload.is_open === 0 || asNonEmptyString(payload.checked_in_at) !== null;
            const holderKind = asNonEmptyString(payload.holder_kind);
            const hasPackagedHolderRef =
              holderKind === 'user'
                ? true
                : holderKind === 'contact'
                  ? asNonEmptyString(payload.holder_contact_package_record_id) !== null
                  : holderKind === 'location'
                    ? asNonEmptyString(payload.holder_location_package_record_id) !== null
                    : holderKind === 'asset'
                      ? asNonEmptyString(payload.holder_asset_package_record_id) !== null
                      : holderKind === 'client'
                        ? asNonEmptyString(payload.holder_organization_package_record_id) !== null
                        : false;
            result =
              isClosedHistory && !hasPackagedHolderRef
                ? {
                    outcome: 'skipped',
                    matchKey: null,
                    targetEntityType: null,
                    targetEntityId: null,
                    conflictCandidates: [],
                  }
                : newDecisionBase();
          } else {
            result = newDecisionBase();
          }

          // Honour persisted operator conflict resolution after identity mapping check.
          if (conflictResolution) {
            if (conflictResolution.action === 'skip') {
              result = {
                outcome: 'skipped',
                matchKey: null,
                targetEntityType: null,
                targetEntityId: null,
                conflictCandidates: [],
              };
            } else if (conflictResolution.action === 'create_new') {
              result = {
                outcome: 'new',
                matchKey: null,
                targetEntityType: null,
                targetEntityId: null,
                conflictCandidates: [],
              };
            } else if (conflictResolution.action === 'match') {
              const exists = targetRowExists(
                entityType,
                conflictResolution.targetEntityType,
                conflictResolution.targetEntityId
              );
              if (!exists) {
                // Fail fast: target row was deleted or is incompatible — fall back to conflict
                // so apply never runs against a missing row.
                const fallbackCandidates: MigrationConflictCandidate[] =
                  result.outcome === 'conflict'
                    ? result.conflictCandidates
                    : result.outcome === 'matched' && result.targetEntityType && result.targetEntityId
                      ? [{ entityType: result.targetEntityType, entityId: result.targetEntityId }]
                      : [];
                result = {
                  outcome: 'conflict',
                  matchKey: result.matchKey,
                  targetEntityType: null,
                  targetEntityId: null,
                  conflictCandidates: fallbackCandidates,
                };
              } else {
                result = {
                  outcome: 'matched',
                  matchKey: result.matchKey,
                  targetEntityType: conflictResolution.targetEntityType,
                  targetEntityId: conflictResolution.targetEntityId,
                  conflictCandidates: [],
                };
                // If the operator matched an asset OTHER than the owner of the supplied
                // colliding asset_tag, surface the tag collision cleanly so apply cannot fail.
                if (entityType === 'assets' && assetCandidate) {
                  const tagConflictCandidates = detectExternalAssetTagCollision(
                    assetCandidate.assetTag ?? null,
                    'matched',
                    result.targetEntityId,
                    assetIndex,
                    assetTagClaims
                  );
                  if (tagConflictCandidates) {
                    result = {
                      outcome: 'conflict',
                      matchKey: 'asset_tag',
                      targetEntityType: null,
                      targetEntityId: null,
                      conflictCandidates: tagConflictCandidates,
                    };
                  }
                }
              }
            }
          }

          if (result.outcome === 'matched' && result.targetEntityId) {
            propagatePlannedTarget(entityType, row.package_record_id, result.targetEntityId);
          }
        }

        const decision: StagedReconciliationDecision = {
          migrationStagedRecordId: row.migration_staged_record_id,
          entityType,
          packageRecordId: row.package_record_id,
          payload,
          ...result,
          conflictResolution,
          fieldDifferences: [],
        };
        entityDecisions.push(decision);
      }

      if (entityType === 'assets') {
        for (const decision of entityDecisions) {
          const tag = extractSuppliedAssetTag(decision.payload);
          if (tag && decision.outcome !== 'skipped' && decision.conflictResolution?.action !== 'create_new') {
            assetTagDecisions.push({ ...decision, payload: { asset_tag: tag, name: decision.payload.name } });
          }
        }
      }
      await withTransaction(knex, trx => persistReconciliationDecisions(trx, tenant, migrationJobId, entityDecisions));
    }
  }

  // Tag collisions must span pages, with the same ordering as the legacy plan.
  if (!options.createAll) applyIntraBatchAssetTagCollisions(assetTagDecisions, assetIndex);
  await withTransaction(knex, trx => persistReconciliationDecisions(
    trx, tenant, migrationJobId, assetTagDecisions.filter(decision => decision.outcome === 'conflict')
  ));

  // Resolve enrichment after all phases so later document identities are known.
  for (const entityType of phaseOrderedTypes) {
    const query = db.table('migration_staged_records').where({
      migration_job_id: migrationJobId, entity_type: entityType, planned_outcome: 'matched',
    });
    for await (const rows of stagedRecordBatches(query, PERSIST_BATCH_SIZE)) {
      const decisions: StagedReconciliationDecision[] = rows.map(row => ({
        migrationStagedRecordId: row.migration_staged_record_id,
        entityType, packageRecordId: row.package_record_id, payload: parseJsonObject(row.payload),
        outcome: row.planned_outcome, matchKey: row.planned_match_key,
        targetEntityType: row.planned_target_entity_type, targetEntityId: row.planned_target_entity_id,
        conflictCandidates: [], conflictResolution: parseConflictResolution(row.conflict_resolution),
        fieldDifferences: [],
      }));
      const metadata = new Map(rows.map(row => [row.migration_staged_record_id, {
        customFieldValues: parseJsonObject(row.custom_field_values),
        importerWinsFields: parseImporterWinsFields(row.importer_wins_fields),
      }]));
      await populateMatchedFieldDifferences(knex, tenant, new Map([[entityType, decisions]]), metadata,
        configuration, { locations: plannedLocationIdByPackageRecordId,
          contacts: plannedContactIdByPackageRecordId, documents: plannedDocumentIdByPackageRecordId });
      await withTransaction(knex, trx => persistReconciliationDecisions(trx, tenant, migrationJobId, decisions));
    }
  }

  const counts: MigrationPlannedOutcomeCounts = { ...emptyCounts(), byEntity: {} };
  const totals = await db.table('migration_staged_records').where('migration_job_id', migrationJobId)
    .groupBy('entity_type', 'planned_outcome').select('entity_type', 'planned_outcome').count({ count: '*' });
  for (const row of totals) {
    const entity = row.entity_type as AmpEntityType;
    const outcome = row.planned_outcome as MigrationPlannedOutcome;
    const entityTotals = counts.byEntity[entity] ??= emptyCounts();
    entityTotals[outcome] = Number(row.count);
    counts[outcome] += Number(row.count);
  }
  return { counts };
}

/**
 * Batch-persist planned reconciliation outcomes and structured field
 * differences onto `migration_staged_records` inside the caller's preflight
 * transaction using Citus-compatible tenant-pinned VALUES updates.
 */
export async function persistReconciliationDecisions(
  trx: Knex.Transaction,
  tenant: string,
  migrationJobId: string,
  decisions: readonly StagedReconciliationDecision[]
): Promise<void> {
  for (let offset = 0; offset < decisions.length; offset += PERSIST_BATCH_SIZE) {
    const batch = decisions.slice(offset, offset + PERSIST_BATCH_SIZE);
    const tuples = batch
      .map(() => '(?::uuid, ?::text, ?::text, ?::text, ?::uuid, ?::jsonb, ?::jsonb)')
      .join(', ');
    const bindings = batch.flatMap((item) => [
      item.migrationStagedRecordId,
      item.outcome,
      item.matchKey,
      item.targetEntityType,
      item.targetEntityId,
      JSON.stringify(item.outcome === 'conflict' ? item.conflictCandidates : []),
      JSON.stringify(item.outcome === 'matched' ? item.fieldDifferences : []),
    ]);

    await trx.raw(
      `UPDATE migration_staged_records AS s
       SET planned_outcome = v.planned_outcome,
           planned_match_key = v.planned_match_key,
           planned_target_entity_type = v.planned_target_entity_type,
           planned_target_entity_id = v.planned_target_entity_id,
           planned_conflict_candidates = v.planned_conflict_candidates,
           planned_field_differences = v.planned_field_differences
       FROM (VALUES ${tuples}) AS v(
         migration_staged_record_id,
         planned_outcome,
         planned_match_key,
         planned_target_entity_type,
         planned_target_entity_id,
         planned_conflict_candidates,
         planned_field_differences
       )
       WHERE s.tenant = ?
         AND s.migration_job_id = ?
         AND s.migration_staged_record_id = v.migration_staged_record_id`,
      [...bindings, tenant, migrationJobId]
    );
  }
}
