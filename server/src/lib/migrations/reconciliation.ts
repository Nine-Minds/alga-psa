import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY,
  type AmpEntityType,
} from '@alga-psa/migration-spec';
import {
  loadAssetMatchIndex,
  matchAssetFromIndex,
  type AssetMatchCandidate,
} from '@alga-psa/assets/lib/assetMatchResolver';
import { normalizeProductSku } from '@alga-psa/billing/lib/catalog/productCatalogCore';
import {
  MIGRATION_PHASE_ORDER,
  type MigrationConflictCandidate,
  type MigrationJobConfiguration,
  type MigrationMatchKey,
  type MigrationOutcomeCountTotals,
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
}

export interface ReconciliationPlanResult {
  decisions: StagedReconciliationDecision[];
  decisionsByEntity: Map<string, StagedReconciliationDecision[]>;
  counts: MigrationPlannedOutcomeCounts;
}

interface StagedRecordRow {
  migration_staged_record_id: string;
  entity_type: string;
  package_record_id: string;
  source_record_id: string;
  namespace: string;
  payload: unknown;
  custom_field_values: unknown;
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

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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
  return [...candidates]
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
  const deduped = new Map<string, TargetCandidate>();
  for (const match of matches) {
    if (!deduped.has(match.entityId)) {
      deduped.set(match.entityId, match);
    }
  }
  const sorted = sortCandidates(deduped.values());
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
  const ext = parseJsonRecord(payload.extension_json);
  return asNonEmptyString(ext[AMP_CONTACT_CLIENT_NAME_EXTENSION_KEY]);
}

function extractStagedAssetCandidate(
  payload: Record<string, unknown>,
  customFieldValues: Record<string, unknown>,
  clientId: string | null
): AssetMatchCandidate {
  const ext = parseJsonRecord(payload.extension_json);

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
    assetTag: asNonEmptyString(payload.asset_tag) ?? asNonEmptyString(payload.tag),
    hostname: asNonEmptyString(payload.hostname) ?? asNonEmptyString(ext.hostname) ?? customHostname,
    name: asNonEmptyString(payload.name),
  };
}

async function loadIdentityMappingsForJob(
  knex: Knex,
  tenant: string,
  migrationJobId: string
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
): Promise<Map<string, TargetCandidate[]>> {
  const db = tenantDb(knex, tenant);
  const rows = await db
    .table<{ client_id: string; client_name: string | null }>('clients')
    .whereNull('merged_into_client_id')
    .select('client_id', 'client_name');

  const map = new Map<string, TargetCandidate[]>();
  for (const row of rows) {
    const key = normalizeText(row.client_name);
    if (!key) continue;
    const list = map.get(key) ?? [];
    list.push({
      entityType: 'client',
      entityId: row.client_id,
      ...(row.client_name ? { displayName: row.client_name } : {}),
    });
    map.set(key, list);
  }
  return map;
}

async function loadLocationsByClientId(
  knex: Knex,
  tenant: string
): Promise<Map<string, LocationIndexEntry[]>> {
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

  const map = new Map<string, LocationIndexEntry[]>();
  for (const row of rows) {
    const list = map.get(row.client_id) ?? [];
    list.push({
      locationId: row.location_id,
      ...(row.location_name ? { displayName: row.location_name } : {}),
      normName: normalizeLocationField(row.location_name),
      normAddressLine1: normalizeLocationField(row.address_line1),
      normCity: normalizeLocationField(row.city),
      normCountryCode: normalizeLocationField(row.country_code),
      normPostalCode: normalizeLocationField(row.postal_code),
    });
    map.set(row.client_id, list);
  }
  return map;
}

async function loadContactsByClientAndEmail(
  knex: Knex,
  tenant: string
): Promise<Map<string, Map<string, TargetCandidate>>> {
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
      .whereNotNull('client_id')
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

  const map = new Map<string, Map<string, TargetCandidate>>();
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
    let targets = map.get(compositeKey);
    if (!targets) {
      targets = new Map<string, TargetCandidate>();
      map.set(compositeKey, targets);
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

  return map;
}

async function loadProductsBySku(
  knex: Knex,
  tenant: string
): Promise<Map<string, TargetCandidate[]>> {
  const db = tenantDb(knex, tenant);
  const rows = await db
    .table<{ service_id: string; service_name: string | null; sku: string | null; item_kind: string }>('service_catalog')
    .where('item_kind', 'product')
    .whereNotNull('sku')
    .select('service_id', 'service_name', 'sku');

  const map = new Map<string, TargetCandidate[]>();
  for (const row of rows) {
    if (typeof row.sku !== 'string') continue;
    // Matches Postgres btrim(sku) exactly as findProductBySkuCore does.
    const trimmed = row.sku.replace(/^ +| +$/g, '');
    if (!trimmed) continue;
    const list = map.get(trimmed) ?? [];
    list.push({
      entityType: 'product',
      entityId: row.service_id,
      ...(row.service_name ? { displayName: row.service_name } : {}),
    });
    map.set(trimmed, list);
  }
  return map;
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
  configuration: MigrationJobConfiguration
): Promise<ReconciliationPlanResult> {
  const db = tenantDb(knex, tenant);

  const [stagedRows, identityMappings] = await Promise.all([
    db
      .table<StagedRecordRow>('migration_staged_records')
      .where('migration_job_id', migrationJobId)
      .orderBy('entity_type', 'asc')
      .orderBy('package_record_id', 'asc')
      .select(
        'migration_staged_record_id',
        'entity_type',
        'package_record_id',
        'source_record_id',
        'namespace',
        'payload',
        'custom_field_values'
      ),
    loadIdentityMappingsForJob(knex, tenant, migrationJobId),
  ]);

  const stagedByEntity = new Map<string, StagedRecordRow[]>();
  for (const row of stagedRows) {
    const list = stagedByEntity.get(row.entity_type) ?? [];
    list.push(row);
    stagedByEntity.set(row.entity_type, list);
  }

  const hasOrganizations = (stagedByEntity.get('organizations')?.length ?? 0) > 0;
  const hasLocations = (stagedByEntity.get('locations')?.length ?? 0) > 0;
  const hasContacts = (stagedByEntity.get('contacts')?.length ?? 0) > 0;
  const hasAssets = (stagedByEntity.get('assets')?.length ?? 0) > 0;
  const hasProducts = (stagedByEntity.get('products')?.length ?? 0) > 0;

  const [clientsByName, locationsByClient, contactsByClientEmail, assetIndex, productsBySku] =
    await Promise.all([
      hasOrganizations || hasContacts
        ? loadClientsByNormalizedName(knex, tenant)
        : Promise.resolve(new Map<string, TargetCandidate[]>()),
      hasLocations
        ? loadLocationsByClientId(knex, tenant)
        : Promise.resolve(new Map<string, LocationIndexEntry[]>()),
      hasContacts
        ? loadContactsByClientAndEmail(knex, tenant)
        : Promise.resolve(new Map<string, Map<string, TargetCandidate>>()),
      hasAssets ? loadAssetMatchIndex(knex, tenant) : Promise.resolve(null),
      hasProducts
        ? loadProductsBySku(knex, tenant)
        : Promise.resolve(new Map<string, TargetCandidate[]>()),
    ]);

  // Propagates resolved org package_record_id -> existing client_id to downstream entities.
  const plannedOrgClientIdByPackageRecordId = new Map<string, string>();
  const decisions: StagedReconciliationDecision[] = [];
  const decisionsByEntity = new Map<string, StagedReconciliationDecision[]>();
  const counts: MigrationPlannedOutcomeCounts = {
    matched: 0,
    new: 0,
    skipped: 0,
    conflict: 0,
    byEntity: {},
  };

  const phaseOrderedTypes: string[] = [
    ...MIGRATION_PHASE_ORDER.filter((entityType) => stagedByEntity.has(entityType)),
    ...[...stagedByEntity.keys()].filter(
      (entityType) => !(MIGRATION_PHASE_ORDER as readonly string[]).includes(entityType)
    ),
  ];

  const defaultClientId = asNonEmptyString(configuration.defaultClientId);

  for (const entityType of phaseOrderedTypes) {
    const rows = stagedByEntity.get(entityType) ?? [];
    const entityDecisions: StagedReconciliationDecision[] = [];
    const entityTotals = emptyCounts();

    for (const row of rows) {
      const payload = parseJsonRecord(row.payload);
      const customFieldValues = parseJsonRecord(row.custom_field_values);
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
        if (entityType === 'organizations' && identityHit.targetEntityId) {
          plannedOrgClientIdByPackageRecordId.set(row.package_record_id, identityHit.targetEntityId);
        }
      } else if (entityType === 'organizations') {
        const normName = normalizeText(payload.name);
        const matched = normName ? clientsByName.get(normName) ?? [] : [];
        result = resolveUniqueOrConflict('name', matched) ?? newDecisionBase();
        if (result.outcome === 'matched' && result.targetEntityId) {
          plannedOrgClientIdByPackageRecordId.set(row.package_record_id, result.targetEntityId);
        }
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
        const candidate = extractStagedAssetCandidate(payload, customFieldValues, clientId);
        const match = assetIndex ? matchAssetFromIndex(assetIndex, candidate) : null;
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
      } else if (entityType === 'products') {
        const normalizedSku = normalizeProductSku(
          typeof payload.sku === 'string' ? payload.sku : null
        );
        const matched = normalizedSku ? productsBySku.get(normalizedSku) ?? [] : [];
        result = resolveUniqueOrConflict('sku', matched) ?? newDecisionBase();
      } else {
        result = newDecisionBase();
      }

      const decision: StagedReconciliationDecision = {
        migrationStagedRecordId: row.migration_staged_record_id,
        entityType,
        packageRecordId: row.package_record_id,
        payload,
        ...result,
      };
      decisions.push(decision);
      entityDecisions.push(decision);
      entityTotals[decision.outcome] += 1;
      counts[decision.outcome] += 1;
    }

    decisionsByEntity.set(entityType, entityDecisions);
    counts.byEntity[entityType as AmpEntityType] = entityTotals;
  }

  return { decisions, decisionsByEntity, counts };
}

/**
 * Batch-persist planned reconciliation outcomes onto `migration_staged_records`
 * inside the caller's preflight transaction using Citus-compatible tenant-pinned
 * VALUES updates.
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
      .map(() => '(?::uuid, ?::text, ?::text, ?::text, ?::uuid, ?::jsonb)')
      .join(', ');
    const bindings = batch.flatMap((item) => [
      item.migrationStagedRecordId,
      item.outcome,
      item.matchKey,
      item.targetEntityType,
      item.targetEntityId,
      JSON.stringify(item.outcome === 'conflict' ? item.conflictCandidates : []),
    ]);

    await trx.raw(
      `UPDATE migration_staged_records AS s
       SET planned_outcome = v.planned_outcome,
           planned_match_key = v.planned_match_key,
           planned_target_entity_type = v.planned_target_entity_type,
           planned_target_entity_id = v.planned_target_entity_id,
           planned_conflict_candidates = v.planned_conflict_candidates
       FROM (VALUES ${tuples}) AS v(
         migration_staged_record_id,
         planned_outcome,
         planned_match_key,
         planned_target_entity_type,
         planned_target_entity_id,
         planned_conflict_candidates
       )
       WHERE s.tenant = ?
         AND s.migration_job_id = ?
         AND s.migration_staged_record_id = v.migration_staged_record_id`,
      [...bindings, tenant, migrationJobId]
    );
  }
}
