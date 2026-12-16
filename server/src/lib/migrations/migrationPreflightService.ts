import { operatorExclusions } from '@alga-psa/jobs/lib/migrations/pullReview';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { MigrationPlanner } from './MigrationPlanner';
import {
  applyImporterWinsToFieldDifferences,
  asNonEmptyString,
  expectedTargetEntityTypeForStagedEntity,
  extractSuppliedAssetTag,
  isUuidString,
  parseConflictResolution,
  parseImporterWinsFields,
  parseJsonObject,
} from './reconciliationEnrichment';
import {
  MIGRATION_PHASE_ORDER,
  type MigrationConversionNote,
  type MigrationPullProgress,
  type MigrationConflictCandidate,
  type MigrationConflictResolution,
  type MigrationMatchKey,
  type MigrationOutcomeCountTotals,
  type MigrationPlannedFieldDifference,
  type MigrationPlannedOutcome,
  type MigrationPreflightConflictCandidate,
  type MigrationPreflightFieldDifference,
  type MigrationPreflightRecord,
  type MigrationPreflightRecordsResult,
  type PreflightResult,
  type SetMigrationImporterWinsResult,
} from './types';

/** Configure and Preflight show the same source counts as the conversion notes. */
export function selectionPreview(types: readonly string[], progress: MigrationPullProgress | null, notes: MigrationConversionNote[]) {
  const excludedRecordTypes = operatorExclusions(types, progress);
  // A rejected conversion returns only validator findings. Recover missing
  // exclusions from the saved selection, including for older job reports.
  const missing = excludedRecordTypes.filter(({ type }) => !notes.some(note =>
    note.code === 'RECORD_TYPE_EXCLUDED' && note.params?.type === type
  )).map(({ type }) => ({
    code: 'RECORD_TYPE_EXCLUDED', severity: 'info', message: `${type}: Excluded by operator`, params: { type },
  }));
  const conversionNotes = [...missing, ...notes].map(note => {
    if (note.code !== 'RECORD_TYPE_EXCLUDED') return note;
    const count = excludedRecordTypes.find(item => item.type === note.params?.type)?.atSource;
    return count == null ? note : { ...note, params: { ...note.params, atSource: count } };
  });
  return { excludedRecordTypes, conversionNotes };
}

const EDITABLE_PREFLIGHT_STATES = new Set(['needs_configuration', 'ready', 'blocked', 'failed']);
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;

export interface LoadMigrationPreflightRecordsOptions {
  outcome?: MigrationPlannedOutcome;
  entityType?: AmpEntityType;
  limit?: number;
  offset?: number;
}

interface HydratedEntityInfo {
  displayName: string;
  subtitle: string | null;
}

interface StagedPreviewRow {
  migration_staged_record_id: string;
  entity_type: string;
  package_record_id: string;
  source_record_id: string;
  payload: unknown;
  planned_outcome: string | null;
  planned_match_key: string | null;
  planned_target_entity_type: string | null;
  planned_target_entity_id: string | null;
  planned_conflict_candidates: unknown;
  planned_field_differences: unknown;
  importer_wins_fields: unknown;
  conflict_resolution: unknown;
  validation_state: string;
  validation_errors: unknown;
}

function emptyOutcomeTotals(): MigrationOutcomeCountTotals {
  return { matched: 0, new: 0, skipped: 0, conflict: 0 };
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (!raw) return [];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? (raw as T[]) : [];
}

function joinParts(parts: Array<string | null | undefined>, separator = ' · '): string | null {
  const nonEmpty = parts
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part.length > 0 && !isUuidString(part));
  return nonEmpty.length > 0 ? nonEmpty.join(separator) : null;
}

function safeNonUuidLabel(value: string | null | undefined, fallback: string): string {
  const trimmed = asNonEmptyString(value);
  if (!trimmed || isUuidString(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/**
 * Derive a human-readable primary label and concise secondary metadata from a
 * staged AMP payload. Never surfaces raw UUIDs.
 */
function buildStagedRecordSummary(
  entityType: string,
  payload: Record<string, unknown>,
  sourceRecordId: string,
  packageRecordId: string
): { label: string; subtitle: string | null } {
  const fallback = safeNonUuidLabel(sourceRecordId, safeNonUuidLabel(packageRecordId, entityType));

  switch (entityType) {
    case 'organizations': {
      const name = asNonEmptyString(payload.name);
      return {
        label: safeNonUuidLabel(name, fallback),
        subtitle: joinParts([asNonEmptyString(payload.website), asNonEmptyString(payload.phone)]),
      };
    }
    case 'locations': {
      const name = asNonEmptyString(payload.name);
      const addr = joinParts(
        [
          asNonEmptyString(payload.address_line1),
          asNonEmptyString(payload.city),
          asNonEmptyString(payload.country_code),
        ],
        ', '
      );
      return {
        label: safeNonUuidLabel(name, addr ?? fallback),
        subtitle: name ? addr : null,
      };
    }
    case 'contacts': {
      const fullName = [asNonEmptyString(payload.first_name), asNonEmptyString(payload.last_name)]
        .filter(Boolean)
        .join(' ')
        .trim();
      const email = asNonEmptyString(payload.email);
      return {
        label: safeNonUuidLabel(fullName || email, fallback),
        subtitle: joinParts([fullName ? email : null, asNonEmptyString(payload.title)]),
      };
    }
    case 'assets': {
      const name = asNonEmptyString(payload.name);
      const tag = extractSuppliedAssetTag(payload);
      const serial = asNonEmptyString(payload.serial_number);
      const mfgModel = joinParts(
        [asNonEmptyString(payload.manufacturer), asNonEmptyString(payload.model)],
        ' '
      );
      return {
        label: safeNonUuidLabel(name || tag || serial, fallback),
        subtitle: joinParts([tag, serial, mfgModel]),
      };
    }
    case 'products': {
      const name = asNonEmptyString(payload.name);
      const sku = asNonEmptyString(payload.sku);
      return {
        label: safeNonUuidLabel(name || sku, fallback),
        subtitle: joinParts([name ? sku : null, asNonEmptyString(payload.category_name)]),
      };
    }
    case 'vendor_products': {
      const vendor = asNonEmptyString(payload.vendor_name);
      const sku = asNonEmptyString(payload.product_sku) ?? asNonEmptyString(payload.vendor_sku);
      return {
        label: safeNonUuidLabel(joinParts([vendor, sku]), fallback),
        subtitle: asNonEmptyString(payload.vendor_sku),
      };
    }
    case 'contracts':
      return {
        label: safeNonUuidLabel(asNonEmptyString(payload.name), fallback),
        subtitle: joinParts([asNonEmptyString(payload.starts_on), asNonEmptyString(payload.ends_on)]),
      };
    case 'time_entries':
      return {
        // Keep the timestamp separate so both sides can use the viewer's locale.
        label: asNonEmptyString(payload.starts_at) ?? fallback,
        subtitle: joinParts([
          asNonEmptyString(payload.technician_name) ?? asNonEmptyString(payload.technician_email),
          asNonEmptyString(payload.notes),
        ]),
      };
    case 'checkouts': {
      const holderName =
        asNonEmptyString(payload.holder_name) ??
        asNonEmptyString(payload.holder_user_email) ??
        asNonEmptyString(payload.holder_kind);
      const holderKind = asNonEmptyString(payload.holder_kind);
      const isClosed = payload.is_open === 0 || asNonEmptyString(payload.checked_in_at) !== null;
      const stateLabel = isClosed ? 'History (closed)' : 'Open checkout';
      const checkedOutDate = asNonEmptyString(payload.checked_out_at)?.slice(0, 10) ?? null;
      const checkedInDate = asNonEmptyString(payload.checked_in_at)?.slice(0, 10) ?? null;
      const dueDate = asNonEmptyString(payload.expected_checkin_at)?.slice(0, 10) ?? null;
      return {
        label: safeNonUuidLabel(holderName ? `${stateLabel} → ${holderName}` : stateLabel, fallback),
        subtitle: joinParts([
          holderKind,
          checkedOutDate ? `Out ${checkedOutDate}` : null,
          checkedInDate ? `In ${checkedInDate}` : null,
          !isClosed && dueDate ? `Due ${dueDate}` : null,
        ]),
      };
    }
    case 'tickets': {
      const title = asNonEmptyString(payload.title);
      return {
        label: safeNonUuidLabel(title, fallback),
        subtitle: joinParts([
          asNonEmptyString(payload.source_ticket_number),
          asNonEmptyString(payload.status_name),
          asNonEmptyString(payload.priority_name),
        ]),
      };
    }
    case 'ticket_comments': {
      const body = asNonEmptyString(payload.body);
      const snippet = body && body.length > 80 ? `${body.slice(0, 77)}…` : body;
      return {
        label: safeNonUuidLabel(snippet, fallback),
        subtitle: asNonEmptyString(payload.author_name),
      };
    }
    case 'documents': {
      return {
        label: safeNonUuidLabel(asNonEmptyString(payload.name) ?? asNonEmptyString(payload.title), fallback),
        subtitle: null,
      };
    }
    default: {
      const generic =
        asNonEmptyString(payload.name) ??
        asNonEmptyString(payload.title) ??
        asNonEmptyString(payload.full_name) ??
        asNonEmptyString(payload.email) ??
        asNonEmptyString(payload.sku);
      return {
        label: safeNonUuidLabel(generic, fallback),
        subtitle: null,
      };
    }
  }
}

function normalizeLookupEntityType(entityType: string | null | undefined): string | null {
  if (!entityType) return null;
  switch (entityType) {
    case 'client':
    case 'clients':
    case 'organizations':
      return 'client';
    case 'client_location':
    case 'client_locations':
    case 'locations':
      return 'client_location';
    case 'contact':
    case 'contacts':
      return 'contact';
    case 'asset':
    case 'assets':
      return 'asset';
    case 'product':
    case 'products':
    case 'service_catalog':
      return 'product';
    case 'vendor':
    case 'vendors':
      return 'vendor';
    case 'document':
    case 'documents':
      return 'document';
    case 'ticket':
    case 'tickets':
      return 'ticket';
    case 'contracts':
      return 'contract';
    case 'time_entries':
      return 'time_entry';
    case 'checkout':
    case 'checkouts':
      return 'checkout';
    case 'staged_asset':
      return 'staged_asset';
    default:
      return entityType;
  }
}

interface ReferenceHydrationMaps {
  byEntityKey: Map<string, HydratedEntityInfo>;
  stagedById: Map<string, HydratedEntityInfo>;
  stagedByPackageRef: Map<string, string>;
  assetStatusLabels: Map<string, string>;
}

async function hydrateReferences(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  requests: {
    entityIdsByType: Map<string, Set<string>>;
    stagedAssetIds: Set<string>;
    stagedPackageRefsByEntity: Map<string, Set<string>>;
    loadAssetStatuses: boolean;
  }
): Promise<ReferenceHydrationMaps> {
  const db = tenantDb(knex, tenant);
  const byEntityKey = new Map<string, HydratedEntityInfo>();
  const stagedById = new Map<string, HydratedEntityInfo>();
  const stagedByPackageRef = new Map<string, string>();
  const assetStatusLabels = new Map<string, string>();

  const idsFor = (type: string): string[] => [...(requests.entityIdsByType.get(type) ?? [])];
  const assetIds = idsFor('asset');
  const clientIds = idsFor('client');
  const locationIds = idsFor('client_location');
  const contactIds = idsFor('contact');
  const productIds = idsFor('product');
  const vendorIds = idsFor('vendor');
  const documentIds = idsFor('document');
  const ticketIds = idsFor('ticket');
  const checkoutIds = idsFor('checkout');
  const licenseIds = idsFor('license');
  const stockLocationIds = idsFor('stock_location');
  const stagedAssetIds = [...requests.stagedAssetIds];

  const tasks: Array<Promise<void>> = [];

  if (assetIds.length > 0) {
    tasks.push(
      (async () => {
        const query = db.table('assets as a');
        db.tenantJoin(query, 'clients as c', 'c.client_id', 'a.client_id', { type: 'left' });
        const rows = (await query
          .whereIn('a.asset_id', assetIds)
          .select(
            'a.asset_id',
            'a.name',
            'a.asset_tag',
            'a.serial_number',
            'a.rmm_provider',
            'c.client_name'
          )) as Array<{
          asset_id: string;
          name: string | null;
          asset_tag: string | null;
          serial_number: string | null;
          rmm_provider: string | null;
          client_name: string | null;
        }>;
        for (const row of rows) {
          const displayName = safeNonUuidLabel(
            row.name || row.asset_tag || row.serial_number,
            'Unnamed asset'
          );
          const subtitle = joinParts([
            row.asset_tag ? `Tag: ${row.asset_tag}` : null,
            row.serial_number ? `S/N: ${row.serial_number}` : null,
            row.client_name,
            row.rmm_provider ? `RMM: ${row.rmm_provider}` : null,
          ]);
          byEntityKey.set(`asset:${row.asset_id}`, { displayName, subtitle });
        }
      })()
    );
  }

  if (clientIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{ client_id: string; client_name: string | null; url: string | null }>('clients')
          .whereIn('client_id', clientIds)
          .select('client_id', 'client_name', 'url');
        for (const row of rows) {
          byEntityKey.set(`client:${row.client_id}`, {
            displayName: safeNonUuidLabel(row.client_name, 'Unnamed client'),
            subtitle: joinParts([row.url]),
          });
        }
      })()
    );
  }

  if (locationIds.length > 0) {
    tasks.push(
      (async () => {
        const query = db.table('client_locations as l');
        db.tenantJoin(query, 'clients as c', 'c.client_id', 'l.client_id', { type: 'left' });
        const rows = (await query
          .whereIn('l.location_id', locationIds)
          .select('l.location_id', 'l.location_name', 'l.address_line1', 'l.city', 'c.client_name')) as Array<{
          location_id: string;
          location_name: string | null;
          address_line1: string | null;
          city: string | null;
          client_name: string | null;
        }>;
        for (const row of rows) {
          byEntityKey.set(`client_location:${row.location_id}`, {
            displayName: safeNonUuidLabel(row.location_name || row.address_line1, 'Unnamed location'),
            subtitle: joinParts([row.client_name, row.address_line1, row.city]),
          });
        }
      })()
    );
  }

  if (contactIds.length > 0) {
    tasks.push(
      (async () => {
        const query = db.table('contacts as co');
        db.tenantJoin(query, 'clients as c', 'c.client_id', 'co.client_id', { type: 'left' });
        const rows = (await query
          .whereIn('co.contact_name_id', contactIds)
          .select('co.contact_name_id', 'co.full_name', 'co.email', 'co.role', 'c.client_name')) as Array<{
          contact_name_id: string;
          full_name: string | null;
          email: string | null;
          role: string | null;
          client_name: string | null;
        }>;
        for (const row of rows) {
          byEntityKey.set(`contact:${row.contact_name_id}`, {
            displayName: safeNonUuidLabel(row.full_name || row.email, 'Unnamed contact'),
            subtitle: joinParts([row.full_name ? row.email : null, row.client_name, row.role]),
          });
        }
      })()
    );
  }

  if (productIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{
            service_id: string;
            service_name: string | null;
            sku: string | null;
            product_category: string | null;
          }>('service_catalog')
          .whereIn('service_id', productIds)
          .select('service_id', 'service_name', 'sku', 'product_category');
        for (const row of rows) {
          byEntityKey.set(`product:${row.service_id}`, {
            displayName: safeNonUuidLabel(row.service_name || row.sku, 'Unnamed product'),
            subtitle: joinParts([row.sku ? `SKU: ${row.sku}` : null, row.product_category]),
          });
        }
      })()
    );
  }

  if (idsFor('contract').length) {
    const rows = await db.table('contracts').whereIn('contract_id', idsFor('contract'))
      .select('contract_id', 'contract_name', 'contract_description');
    for (const row of rows) byEntityKey.set(`contract:${row.contract_id}`, {
      displayName: row.contract_name, subtitle: row.contract_description,
    });
  }

  if (idsFor('time_entry').length) {
    const rows = await db.table('time_entries').whereIn('entry_id', idsFor('time_entry'))
      .select('entry_id', 'start_time', 'notes');
    for (const row of rows) byEntityKey.set(`time_entry:${row.entry_id}`, {
      displayName: new Date(row.start_time).toISOString(), subtitle: row.notes,
    });
  }

  if (licenseIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{ license_id: string; name: string | null; manufacturer: string | null }>('software_licenses')
          .whereIn('license_id', licenseIds)
          .select('license_id', 'name', 'manufacturer');
        for (const row of rows) {
          byEntityKey.set(`license:${row.license_id}`, {
            displayName: safeNonUuidLabel(row.name, 'Unnamed license'),
            subtitle: row.manufacturer,
          });
        }
      })()
    );
  }

  if (stockLocationIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{ location_id: string; name: string | null; location_type: string | null }>('stock_locations')
          .whereIn('location_id', stockLocationIds)
          .select('location_id', 'name', 'location_type');
        for (const row of rows) {
          byEntityKey.set(`stock_location:${row.location_id}`, {
            displayName: safeNonUuidLabel(row.name, 'Unnamed stock location'),
            subtitle: row.location_type,
          });
        }
      })()
    );
  }

  if (vendorIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{ vendor_id: string; vendor_name: string | null }>('vendors')
          .whereIn('vendor_id', vendorIds)
          .select('vendor_id', 'vendor_name');
        for (const row of rows) {
          byEntityKey.set(`vendor:${row.vendor_id}`, {
            displayName: safeNonUuidLabel(row.vendor_name, 'Unnamed vendor'),
            subtitle: null,
          });
        }
      })()
    );
  }

  if (documentIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{ document_id: string; document_name: string | null }>('documents')
          .whereIn('document_id', documentIds)
          .select('document_id', 'document_name');
        for (const row of rows) {
          byEntityKey.set(`document:${row.document_id}`, {
            displayName: safeNonUuidLabel(row.document_name, 'Unnamed document'),
            subtitle: null,
          });
        }
      })()
    );
  }

  if (ticketIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{ ticket_id: string; title: string | null; ticket_number: string | null }>('tickets')
          .whereIn('ticket_id', ticketIds)
          .select('ticket_id', 'title', 'ticket_number');
        for (const row of rows) {
          byEntityKey.set(`ticket:${row.ticket_id}`, {
            displayName: safeNonUuidLabel(row.title || row.ticket_number, 'Unnamed ticket'),
            subtitle: row.title ? asNonEmptyString(row.ticket_number) : null,
          });
        }
      })()
    );
  }

  if (checkoutIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{
            checkout_id: string;
            item_kind: string;
            item_id: string;
            holder_kind: string;
            holder_id: string;
            checked_out_at: Date | string | null;
            checked_in_at: Date | string | null;
            expected_checkin_at: Date | string | null;
            state: string | null;
          }>('checkouts')
          .whereIn('checkout_id', checkoutIds)
          .select(
            'checkout_id',
            'item_kind',
            'item_id',
            'holder_kind',
            'holder_id',
            'checked_out_at',
            'checked_in_at',
            'expected_checkin_at',
            'state'
          );
        if (rows.length === 0) return;

        const refAssetIds = new Set<string>();
        const refContactIds = new Set<string>();
        const refUserIds = new Set<string>();
        const refLocationIds = new Set<string>();
        const refClientIds = new Set<string>();

        for (const row of rows) {
          if (row.item_kind === 'asset' && row.item_id) refAssetIds.add(row.item_id);
          if (row.holder_id) {
            if (row.holder_kind === 'contact') refContactIds.add(row.holder_id);
            else if (row.holder_kind === 'user') refUserIds.add(row.holder_id);
            else if (row.holder_kind === 'location') refLocationIds.add(row.holder_id);
            else if (row.holder_kind === 'asset') refAssetIds.add(row.holder_id);
            else if (row.holder_kind === 'client') refClientIds.add(row.holder_id);
          }
        }

        const [refAssets, refContacts, refUsers, refLocations, refClients] = await Promise.all([
          refAssetIds.size > 0
            ? db
                .table<{ asset_id: string; name: string | null; asset_tag: string | null }>('assets')
                .whereIn('asset_id', [...refAssetIds])
                .select('asset_id', 'name', 'asset_tag')
            : Promise.resolve([]),
          refContactIds.size > 0
            ? db
                .table<{ contact_name_id: string; full_name: string | null; email: string | null }>('contacts')
                .whereIn('contact_name_id', [...refContactIds])
                .select('contact_name_id', 'full_name', 'email')
            : Promise.resolve([]),
          refUserIds.size > 0
            ? db
                .table<{
                  user_id: string;
                  first_name: string | null;
                  last_name: string | null;
                  username: string | null;
                  email: string | null;
                }>('users')
                .whereIn('user_id', [...refUserIds])
                .select('user_id', 'first_name', 'last_name', 'username', 'email')
            : Promise.resolve([]),
          refLocationIds.size > 0
            ? db
                .table<{ location_id: string; location_name: string | null; address_line1: string | null }>(
                  'client_locations'
                )
                .whereIn('location_id', [...refLocationIds])
                .select('location_id', 'location_name', 'address_line1')
            : Promise.resolve([]),
          refClientIds.size > 0
            ? db
                .table<{ client_id: string; client_name: string | null }>('clients')
                .whereIn('client_id', [...refClientIds])
                .select('client_id', 'client_name')
            : Promise.resolve([]),
        ]);

        const assetLabels = new Map<string, string>(
          refAssets.map((a): [string, string] => [a.asset_id, safeNonUuidLabel(a.name || a.asset_tag, 'Asset')])
        );
        const contactLabels = new Map<string, string>(
          refContacts.map((c): [string, string] => [c.contact_name_id, safeNonUuidLabel(c.full_name || c.email, 'Contact')])
        );
        const userLabels = new Map<string, string>(
          refUsers.map((u): [string, string] => {
            const fullName = [asNonEmptyString(u.first_name), asNonEmptyString(u.last_name)]
              .filter(Boolean)
              .join(' ');
            return [u.user_id, safeNonUuidLabel(fullName || u.username || u.email, 'MSP User')];
          })
        );
        const locationLabels = new Map<string, string>(
          refLocations.map((l): [string, string] => [l.location_id, safeNonUuidLabel(l.location_name || l.address_line1, 'Location')])
        );
        const clientLabels = new Map<string, string>(
          refClients.map((c): [string, string] => [c.client_id, safeNonUuidLabel(c.client_name, 'Client')])
        );

        const formatDateOnly = (value: Date | string | null | undefined): string | null => {
          if (!value) return null;
          if (value instanceof Date) {
            return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : null;
          }
          const trimmed = asNonEmptyString(value);
          return trimmed ? trimmed.slice(0, 10) : null;
        };

        for (const row of rows) {
          const isClosed = row.state === 'closed' || row.checked_in_at != null;
          const stateLabel = isClosed ? 'History (closed)' : 'Open checkout';
          const holderName =
            row.holder_kind === 'contact'
              ? contactLabels.get(row.holder_id) ?? null
              : row.holder_kind === 'user'
                ? userLabels.get(row.holder_id) ?? null
                : row.holder_kind === 'location'
                  ? locationLabels.get(row.holder_id) ?? null
                  : row.holder_kind === 'asset'
                    ? assetLabels.get(row.holder_id) ?? null
                    : row.holder_kind === 'client'
                      ? clientLabels.get(row.holder_id) ?? null
                      : null;
          const itemLabel = row.item_kind === 'asset' ? assetLabels.get(row.item_id) ?? null : null;
          const outDate = formatDateOnly(row.checked_out_at);
          const inDate = formatDateOnly(row.checked_in_at);
          const dueDate = formatDateOnly(row.expected_checkin_at);

          byEntityKey.set(`checkout:${row.checkout_id}`, {
            displayName: safeNonUuidLabel(holderName ? `${stateLabel} → ${holderName}` : stateLabel, stateLabel),
            subtitle: joinParts([
              itemLabel,
              row.holder_kind,
              outDate ? `Out ${outDate}` : null,
              inDate ? `In ${inDate}` : null,
              !isClosed && dueDate ? `Due ${dueDate}` : null,
            ]),
          });
        }
      })()
    );
  }

  if (stagedAssetIds.length > 0) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{
            migration_job_id: string;
            migration_staged_record_id: string;
            entity_type: string;
            package_record_id: string;
            source_record_id: string;
            payload: unknown;
          }>('migration_staged_records')
          .where({ migration_job_id: migrationJobId })
          .whereIn('migration_staged_record_id', stagedAssetIds)
          .select(
            'migration_staged_record_id',
            'entity_type',
            'package_record_id',
            'source_record_id',
            'payload'
          );
        for (const row of rows) {
          const summary = buildStagedRecordSummary(
            row.entity_type,
            parseJsonObject(row.payload),
            row.source_record_id,
            row.package_record_id
          );
          stagedById.set(row.migration_staged_record_id, {
            displayName: summary.label,
            subtitle: summary.subtitle,
          });
        }
      })()
    );
  }

  for (const [refEntityType, pkgIds] of requests.stagedPackageRefsByEntity.entries()) {
    const idList = [...pkgIds];
    if (idList.length === 0) continue;
    tasks.push(
      (async () => {
        const rows = await db
          .table<{
            migration_job_id: string;
            entity_type: string;
            package_record_id: string;
            source_record_id: string;
            payload: unknown;
          }>('migration_staged_records')
          .where({ migration_job_id: migrationJobId, entity_type: refEntityType })
          .whereIn('package_record_id', idList)
          .select('entity_type', 'package_record_id', 'source_record_id', 'payload');
        for (const row of rows) {
          const summary = buildStagedRecordSummary(
            row.entity_type,
            parseJsonObject(row.payload),
            row.source_record_id,
            row.package_record_id
          );
          stagedByPackageRef.set(`${refEntityType}:${row.package_record_id}`, summary.label);
        }
      })()
    );
  }

  if (requests.loadAssetStatuses) {
    tasks.push(
      (async () => {
        const rows = await db
          .table<{ slug: string; label: string }>('asset_statuses')
          .select('slug', 'label');
        for (const row of rows) {
          if (row.slug && row.label) {
            assetStatusLabels.set(row.slug, row.label);
          }
        }
      })()
    );
  }

  await Promise.all(tasks);
  return { byEntityKey, stagedById, stagedByPackageRef, assetStatusLabels };
}

function fieldDiffReferenceEntityType(
  field: string
): { targetType: string; stagedEntityType: string | null } | null {
  switch (field) {
    case 'location_id':
      return { targetType: 'client_location', stagedEntityType: 'locations' };
    case 'contact_name_id':
      return { targetType: 'contact', stagedEntityType: 'contacts' };
    case 'vendor_id':
      return { targetType: 'vendor', stagedEntityType: null };
    case 'notes_document_id':
      return { targetType: 'document', stagedEntityType: 'documents' };
    default:
      return null;
  }
}

function formatDiffDisplayValue(
  field: string,
  value: unknown,
  maps: ReferenceHydrationMaps
): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const refMeta = fieldDiffReferenceEntityType(field);
  if (refMeta && typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (isUuidString(trimmed)) {
      const hydrated = maps.byEntityKey.get(`${refMeta.targetType}:${trimmed}`);
      return hydrated?.displayName ?? null;
    }
    if (refMeta.stagedEntityType) {
      const stagedLabel = maps.stagedByPackageRef.get(`${refMeta.stagedEntityType}:${trimmed}`);
      if (stagedLabel) return stagedLabel;
    }
    return safeNonUuidLabel(trimmed, '');
  }

  if (field === 'status' && typeof value === 'string') {
    return maps.assetStatusLabels.get(value) ?? value;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || isUuidString(trimmed)) return null;
    return trimmed;
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    return String(value);
  }
  return JSON.stringify(value);
}

function collectDiffLookupRequests(
  differences: readonly MigrationPlannedFieldDifference[],
  entityIdsByType: Map<string, Set<string>>,
  stagedPackageRefsByEntity: Map<string, Set<string>>
): boolean {
  let needsAssetStatuses = false;
  const addId = (type: string, id: string) => {
    let set = entityIdsByType.get(type);
    if (!set) {
      set = new Set<string>();
      entityIdsByType.set(type, set);
    }
    set.add(id);
  };
  const addStagedRef = (entityType: string, ref: string) => {
    let set = stagedPackageRefsByEntity.get(entityType);
    if (!set) {
      set = new Set<string>();
      stagedPackageRefsByEntity.set(entityType, set);
    }
    set.add(ref);
  };

  for (const diff of differences) {
    if (diff.field === 'status') {
      needsAssetStatuses = true;
    }
    const refMeta = fieldDiffReferenceEntityType(diff.field);
    if (!refMeta) continue;
    for (const raw of [diff.existingValue, diff.incomingValue]) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (isUuidString(trimmed)) {
        addId(refMeta.targetType, trimmed);
      } else if (refMeta.stagedEntityType) {
        addStagedRef(refMeta.stagedEntityType, trimmed);
      }
    }
  }
  return needsAssetStatuses;
}

function hydrateFieldDifferences(
  differences: readonly MigrationPlannedFieldDifference[],
  maps: ReferenceHydrationMaps
): MigrationPreflightFieldDifference[] {
  return differences.map((diff) => ({
    ...diff,
    existingDisplayValue: formatDiffDisplayValue(diff.field, diff.existingValue, maps),
    incomingDisplayValue: formatDiffDisplayValue(diff.field, diff.incomingValue, maps),
  }));
}

/**
 * Load paginated, display-name-hydrated staged records for the dry-run
 * preflight preview UI. Never exposes raw UUIDs as display text.
 */
export async function loadMigrationPreflightRecords(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  options: LoadMigrationPreflightRecordsOptions = {}
): Promise<MigrationPreflightRecordsResult> {
  const db = tenantDb(knex, tenant);
  const job = await db
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .first('migration_job_id');
  if (!job) {
    throw new Error('Migration job not found');
  }

  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? DEFAULT_PAGE_LIMIT)), MAX_PAGE_LIMIT);
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));

  const [countByEntityOutcomeRows, distinctEntityRows] = await Promise.all([
    db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId })
      .whereNotNull('planned_outcome')
      .groupBy('entity_type', 'planned_outcome')
      .select('entity_type', 'planned_outcome')
      .count({ count: '*' }),
    db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId })
      .distinct('entity_type'),
  ]);

  const jobOutcomeCounts = emptyOutcomeTotals();
  const outcomeCounts = emptyOutcomeTotals();
  for (const row of countByEntityOutcomeRows as Array<{
    entity_type: string;
    planned_outcome: MigrationPlannedOutcome;
    count: string | number;
  }>) {
    const n = Number(row.count ?? 0);
    if (row.planned_outcome in jobOutcomeCounts) {
      jobOutcomeCounts[row.planned_outcome] += n;
      if (!options.entityType || row.entity_type === options.entityType) {
        outcomeCounts[row.planned_outcome] += n;
      }
    }
  }

  const presentEntitySet = new Set(
    (distinctEntityRows as Array<{ entity_type: string }>).map((row) => row.entity_type)
  );
  const entityTypes = MIGRATION_PHASE_ORDER.filter((et) => presentEntitySet.has(et));

  const baseFilteredQuery = () => {
    let q = db
      .table('migration_staged_records')
      .where({ migration_job_id: migrationJobId })
      .whereNotNull('planned_outcome');
    if (options.outcome) {
      q = q.where('planned_outcome', options.outcome);
    }
    if (options.entityType) {
      q = q.where('entity_type', options.entityType);
    }
    return q;
  };

  const [totalRow, rows] = await Promise.all([
    baseFilteredQuery().count({ count: '*' }).first(),
    baseFilteredQuery()
      .orderBy('entity_type', 'asc')
      .orderBy('package_record_id', 'asc')
      .limit(limit)
      .offset(offset)
      .select(
        'migration_staged_record_id',
        'entity_type',
        'package_record_id',
        'source_record_id',
        'payload',
        'planned_outcome',
        'planned_match_key',
        'planned_target_entity_type',
        'planned_target_entity_id',
        'planned_conflict_candidates',
        'planned_field_differences',
        'importer_wins_fields',
        'conflict_resolution',
        'validation_state',
        'validation_errors'
      ) as Promise<StagedPreviewRow[]>,
  ]);

  const totalCount = Number(totalRow?.count ?? 0);

  // Gather all referenced entity IDs for batch display-name hydration.
  const entityIdsByType = new Map<string, Set<string>>();
  const stagedAssetIds = new Set<string>();
  const stagedPackageRefsByEntity = new Map<string, Set<string>>();
  let loadAssetStatuses = false;

  const addLookupId = (rawType: string | null | undefined, rawId: string | null | undefined) => {
    const type = normalizeLookupEntityType(rawType);
    if (!type || !rawId || !isUuidString(rawId)) return;
    if (type === 'staged_asset') {
      stagedAssetIds.add(rawId);
      return;
    }
    let set = entityIdsByType.get(type);
    if (!set) {
      set = new Set<string>();
      entityIdsByType.set(type, set);
    }
    set.add(rawId);
  };

  const parsedRows = rows.map((row) => {
    const payload = parseJsonObject(row.payload);
    const conflictCandidates = parseJsonArray<MigrationConflictCandidate>(row.planned_conflict_candidates);
    const fieldDifferences = parseJsonArray<MigrationPlannedFieldDifference>(row.planned_field_differences);
    const conflictResolution = parseConflictResolution(row.conflict_resolution);
    const importerWinsFields = [...parseImporterWinsFields(row.importer_wins_fields)];
    const validationErrors = parseJsonArray<{ code: string; message: string }>(row.validation_errors);

    addLookupId(row.planned_target_entity_type, row.planned_target_entity_id);
    if (conflictResolution?.action === 'match') {
      addLookupId(conflictResolution.targetEntityType, conflictResolution.targetEntityId);
    }
    for (const candidate of conflictCandidates) {
      addLookupId(candidate.entityType, candidate.entityId);
    }
    if (collectDiffLookupRequests(fieldDifferences, entityIdsByType, stagedPackageRefsByEntity)) {
      loadAssetStatuses = true;
    }

    return {
      row,
      payload,
      conflictCandidates,
      fieldDifferences,
      conflictResolution,
      importerWinsFields,
      validationErrors,
    };
  });

  const maps = await hydrateReferences(knex, tenant, migrationJobId, {
    entityIdsByType,
    stagedAssetIds,
    stagedPackageRefsByEntity,
    loadAssetStatuses,
  });

  const records: MigrationPreflightRecord[] = parsedRows.map(
    ({
      row,
      payload,
      conflictCandidates,
      fieldDifferences,
      conflictResolution,
      importerWinsFields,
      validationErrors,
    }) => {
      const summary = buildStagedRecordSummary(
        row.entity_type,
        payload,
        row.source_record_id,
        row.package_record_id
      );

      const targetLookupType = normalizeLookupEntityType(row.planned_target_entity_type);
      const targetInfo =
        targetLookupType && row.planned_target_entity_id
          ? maps.byEntityKey.get(`${targetLookupType}:${row.planned_target_entity_id}`) ?? null
          : null;

      const expectedTargetType = expectedTargetEntityTypeForStagedEntity(row.entity_type);
      const hydratedCandidates: MigrationPreflightConflictCandidate[] = conflictCandidates.map(
        (candidate) => {
          const normalizedType = normalizeLookupEntityType(candidate.entityType);
          if (normalizedType === 'staged_asset') {
            const stagedInfo = maps.stagedById.get(candidate.entityId);
            return {
              entityType: candidate.entityType,
              entityId: candidate.entityId,
              displayName: safeNonUuidLabel(
                stagedInfo?.displayName ?? candidate.displayName,
                'Staged asset'
              ),
              subtitle: stagedInfo?.subtitle ?? null,
              selectable: false,
            };
          }

          const info =
            normalizedType && isUuidString(candidate.entityId)
              ? maps.byEntityKey.get(`${normalizedType}:${candidate.entityId}`) ?? null
              : null;
          const isCompatibleExisting =
            Boolean(expectedTargetType) &&
            normalizedType === expectedTargetType &&
            isUuidString(candidate.entityId) &&
            Boolean(info);

          return {
            entityType: candidate.entityType,
            entityId: candidate.entityId,
            displayName: safeNonUuidLabel(
              info?.displayName ?? candidate.displayName,
              candidate.entityType
            ),
            subtitle: info?.subtitle ?? null,
            selectable: isCompatibleExisting,
          };
        }
      );

      return {
        migrationStagedRecordId: row.migration_staged_record_id,
        entityType: row.entity_type as AmpEntityType,
        packageRecordId: row.package_record_id,
        sourceRecordId: row.source_record_id,
        recordLabel: summary.label,
        recordSubtitle: summary.subtitle,
        plannedOutcome: row.planned_outcome as MigrationPlannedOutcome,
        plannedMatchKey: (row.planned_match_key as MigrationMatchKey | null) ?? null,
        plannedTargetEntityType: row.planned_target_entity_type ?? null,
        plannedTargetEntityId: row.planned_target_entity_id ?? null,
        targetDisplayName: targetInfo?.displayName ?? null,
        targetSubtitle: targetInfo?.subtitle ?? null,
        conflictCandidates: hydratedCandidates,
        conflictResolution,
        fieldDifferences: hydrateFieldDifferences(fieldDifferences, maps),
        importerWinsFields,
        validationState: row.validation_state,
        validationErrors,
      };
    }
  );

  return {
    records,
    totalCount,
    outcomeCounts,
    jobOutcomeCounts,
    entityTypes,
    hasMore: offset + records.length < totalCount,
  };
}

async function verifyTargetExistsForMatch(
  knex: Knex,
  tenant: string,
  stagedEntityType: string,
  targetEntityType: string,
  targetEntityId: string
): Promise<boolean> {
  const expected = expectedTargetEntityTypeForStagedEntity(stagedEntityType);
  if (!expected || targetEntityType !== expected || !isUuidString(targetEntityId)) {
    return false;
  }
  const db = tenantDb(knex, tenant);
  switch (stagedEntityType) {
    case 'organizations': {
      const row = await db
        .table('clients')
        .where({ client_id: targetEntityId })
        .whereNull('merged_into_client_id')
        .first('client_id');
      return Boolean(row);
    }
    case 'locations': {
      const row = await db
        .table('client_locations')
        .where({ location_id: targetEntityId })
        .first('location_id');
      return Boolean(row);
    }
    case 'contacts': {
      const row = await db
        .table('contacts')
        .where({ contact_name_id: targetEntityId })
        .first('contact_name_id');
      return Boolean(row);
    }
    case 'assets': {
      const row = await db
        .table('assets')
        .where({ asset_id: targetEntityId })
        .first('asset_id');
      return Boolean(row);
    }
    case 'products': {
      const row = await db
        .table('service_catalog')
        .where({ service_id: targetEntityId, item_kind: 'product' })
        .first('service_id');
      return Boolean(row);
    }
    default:
      return false;
  }
}

/**
 * Persist an operator conflict resolution (or clear it with `null`) and re-run
 * preflight so planned outcomes, field differences, job counts, reports, and
 * job state (`blocked` <-> `ready`) update atomically.
 */
export async function saveMigrationConflictResolution(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  migrationStagedRecordId: string,
  resolution: MigrationConflictResolution | null
): Promise<PreflightResult> {
  const db = tenantDb(knex, tenant);
  const job = await db
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .first('migration_job_id', 'state');
  if (!job) {
    throw new Error('Migration job not found');
  }
  if (!EDITABLE_PREFLIGHT_STATES.has(job.state)) {
    throw new Error(`Conflict resolutions cannot change while the job is ${job.state}.`);
  }

  const staged = await db
    .table('migration_staged_records')
    .where({
      migration_job_id: migrationJobId,
      migration_staged_record_id: migrationStagedRecordId,
    })
    .first('migration_staged_record_id', 'entity_type');
  if (!staged) {
    throw new Error('Staged migration record not found');
  }

  let normalizedResolution: MigrationConflictResolution | null = null;
  if (resolution !== null) {
    normalizedResolution = parseConflictResolution(resolution);
    if (!normalizedResolution) {
      throw new Error('Invalid conflict resolution.');
    }
    if (normalizedResolution.action === 'match') {
      const exists = await verifyTargetExistsForMatch(
        knex,
        tenant,
        staged.entity_type,
        normalizedResolution.targetEntityType,
        normalizedResolution.targetEntityId
      );
      if (!exists) {
        throw new Error(
          `Selected target ${normalizedResolution.targetEntityType} does not exist in this tenant.`
        );
      }
    }
  }

  await db
    .table('migration_staged_records')
    .where({
      migration_job_id: migrationJobId,
      migration_staged_record_id: migrationStagedRecordId,
    })
    .update({
      conflict_resolution: normalizedResolution ? JSON.stringify(normalizedResolution) : null,
    });

  return new MigrationPlanner(knex, tenant).preflight(migrationJobId);
}

/**
 * Persist per-field importer-wins overrides on a staged record and update its
 * persisted `planned_field_differences` consistently with `reconciliation.ts`.
 */
export async function saveMigrationRecordImporterWinsFields(
  knex: Knex,
  tenant: string,
  migrationJobId: string,
  migrationStagedRecordId: string,
  importerWinsFields: string[]
): Promise<SetMigrationImporterWinsResult> {
  const db = tenantDb(knex, tenant);
  const job = await db
    .table('migration_jobs')
    .where({ migration_job_id: migrationJobId })
    .first('migration_job_id', 'state');
  if (!job) {
    throw new Error('Migration job not found');
  }
  if (!EDITABLE_PREFLIGHT_STATES.has(job.state)) {
    throw new Error(`Field overrides cannot change while the job is ${job.state}.`);
  }

  const staged = await db
    .table('migration_staged_records')
    .where({
      migration_job_id: migrationJobId,
      migration_staged_record_id: migrationStagedRecordId,
    })
    .first('migration_staged_record_id', 'planned_field_differences');
  if (!staged) {
    throw new Error('Staged migration record not found');
  }

  const sanitizedSet = parseImporterWinsFields(importerWinsFields);
  const sanitizedList = [...sanitizedSet];
  const existingDiffs = parseJsonArray<MigrationPlannedFieldDifference>(
    staged.planned_field_differences
  );
  const updatedDiffs = applyImporterWinsToFieldDifferences(existingDiffs, sanitizedSet);

  await db
    .table('migration_staged_records')
    .where({
      migration_job_id: migrationJobId,
      migration_staged_record_id: migrationStagedRecordId,
    })
    .update({
      importer_wins_fields: JSON.stringify(sanitizedList),
      planned_field_differences: JSON.stringify(updatedDiffs),
    });

  const entityIdsByType = new Map<string, Set<string>>();
  const stagedPackageRefsByEntity = new Map<string, Set<string>>();
  const loadAssetStatuses = collectDiffLookupRequests(
    updatedDiffs,
    entityIdsByType,
    stagedPackageRefsByEntity
  );
  const maps = await hydrateReferences(knex, tenant, migrationJobId, {
    entityIdsByType,
    stagedAssetIds: new Set<string>(),
    stagedPackageRefsByEntity,
    loadAssetStatuses,
  });

  return {
    migrationStagedRecordId,
    importerWinsFields: sanitizedList,
    fieldDifferences: hydrateFieldDifferences(updatedDiffs, maps),
  };
}
