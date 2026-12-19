import type { AssetTypeField } from '@alga-psa/types';
import { coerceAttributeValue } from '@alga-psa/assets/lib/assetTypeAttributes';
import { normalizeAssetTag } from '@alga-psa/shared/services/assetNumbering';
import type {
  MigrationConflictResolution,
  MigrationFieldOwnership,
  MigrationFieldResolution,
  MigrationPlannedFieldDifference,
} from './types';

export const RMM_OWNED_ASSET_FIELDS = new Set(['name', 'serial_number', 'manufacturer', 'model']);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

/** Expected native target entity type for reconcilable AMP staged entity types. */
export function expectedTargetEntityTypeForStagedEntity(entityType: string): string | null {
  switch (entityType) {
    case 'organizations':
      return 'client';
    case 'locations':
      return 'client_location';
    case 'contacts':
      return 'contact';
    case 'assets':
      return 'asset';
    case 'products':
      return 'product';
    case 'licenses':
      return 'license';
    case 'stock_locations':
      return 'stock_location';
    default:
      return null;
  }
}

export function parseConflictResolution(raw: unknown): MigrationConflictResolution | null {
  if (!raw) return null;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (obj.action === 'skip') {
    return { action: 'skip' };
  }
  if (obj.action === 'create_new') {
    return { action: 'create_new' };
  }
  if (obj.action === 'match') {
    const targetEntityType = asNonEmptyString(obj.targetEntityType);
    const targetEntityId = asNonEmptyString(obj.targetEntityId);
    if (targetEntityType && targetEntityId && isUuidString(targetEntityId)) {
      return {
        action: 'match',
        targetEntityType,
        targetEntityId,
      };
    }
  }
  return null;
}

/**
 * Recompute `resolution` on persisted `planned_field_differences` when
 * `importer_wins_fields` changes, using the exact same rules as
 * `pushTextFieldDiff` in `reconciliationEnrichment.ts`.
 */
export function applyImporterWinsToFieldDifferences(
  differences: readonly MigrationPlannedFieldDifference[],
  importerWinsFields: ReadonlySet<string>
): MigrationPlannedFieldDifference[] {
  return differences.map((diff) => {
    if (diff.existingValue === null || diff.existingValue === undefined || diff.ownership === 'importer_owned') {
      return { ...diff, resolution: 'apply_incoming' };
    }
    return {
      ...diff,
      resolution: importerWinsFields.has(diff.field) ? 'apply_incoming' : 'keep_existing',
    };
  });
}

export interface ExistingAssetEnrichmentRow {
  asset_id: string;
  client_id: string;
  asset_type: string;
  name: string | null;
  asset_tag: string | null;
  asset_tag_normalized: string | null;
  asset_tag_managed: boolean | null;
  serial_number: string | null;
  manufacturer: string | null;
  model: string | null;
  status: string | null;
  location_id: string | null;
  location: string | null;
  contact_name_id: string | null;
  purchase_date: string | Date | null;
  warranty_end_date: string | Date | null;
  purchase_cost: string | number | null;
  purchase_cost_currency: string | null;
  order_number: string | null;
  vendor_id: string | null;
  notes_document_id: string | null;
  attributes: unknown;
  rmm_provider: string | null;
  rmm_device_id: string | null;
}

export interface ExistingClientEnrichmentRow {
  client_id: string;
  client_name: string | null;
  url: string | null;
  client_since: string | Date | null;
  properties: unknown;
}

export interface ExistingLocationEnrichmentRow {
  location_id: string;
  client_id: string;
  location_name: string | null;
  address_line2: string | null;
  state_province: string | null;
  postal_code: string | null;
  phone: string | null;
}

export interface ExistingContactEnrichmentRow {
  contact_name_id: string;
  client_id: string | null;
  role: string | null;
  hasWorkPhone: boolean;
  workPhone: string | null;
  hasMobilePhone: boolean;
  mobilePhone: string | null;
  hasLocation: boolean;
  primaryLocationId: string | null;
}

export interface PurchaseExtensionFields {
  purchase_cost?: number;
  purchase_cost_currency?: string;
  order_number?: string;
  vendor_id?: string;
  vendor_name?: string;
  notes?: string;
  status_kind?: string;
}

export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseJsonObject(raw: unknown): Record<string, unknown> {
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

export function parseImporterWinsFields(raw: unknown): Set<string> {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return new Set();
  const out = new Set<string>();
  for (const item of list) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.add(item.trim());
    }
  }
  return out;
}

export function isRmmManagedAsset(
  existing: Pick<ExistingAssetEnrichmentRow, 'rmm_provider' | 'rmm_device_id'>
): boolean {
  return Boolean(asNonEmptyString(existing.rmm_provider) || asNonEmptyString(existing.rmm_device_id));
}

export function extractSuppliedAssetTag(payload: Record<string, unknown>): string | null {
  return asNonEmptyString(payload.asset_tag) ?? asNonEmptyString(payload.tag);
}

export function extractAssetAssigneeRef(payload: Record<string, unknown>): string | null {
  return (
    asNonEmptyString(payload.assignee_package_record_id) ??
    asNonEmptyString(payload.assignee_external_identifier)
  );
}

export function toDateOnlyString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string') {
    const match = /^\d{4}-\d{2}-\d{2}/.exec(value.trim());
    return match ? match[0] : null;
  }
  return null;
}

export function extractPurchaseExtensionFields(payload: Record<string, unknown>): PurchaseExtensionFields {
  const ext = parseJsonObject(payload.extension_json);
  const read = (key: string): unknown =>
    payload[key] !== undefined && payload[key] !== null ? payload[key] : ext[key];

  const out: PurchaseExtensionFields = {};
  const rawCost = read('purchase_cost');
  if (typeof rawCost === 'number' && Number.isFinite(rawCost)) {
    out.purchase_cost = Math.trunc(rawCost);
  } else if (typeof rawCost === 'string' && /^-?\d+$/.test(rawCost.trim())) {
    out.purchase_cost = Number(rawCost.trim());
  }

  const currency = asNonEmptyString(read('purchase_cost_currency'));
  if (currency && /^[A-Za-z]{3}$/.test(currency)) {
    out.purchase_cost_currency = currency.toUpperCase();
  }

  const orderNumber = asNonEmptyString(read('order_number'));
  if (orderNumber) {
    out.order_number = orderNumber;
  }

  const vendorId = asNonEmptyString(read('vendor_id'));
  if (vendorId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(vendorId)) {
    out.vendor_id = vendorId;
  }

  const vendorName = asNonEmptyString(read('vendor_name'));
  if (vendorName) {
    out.vendor_name = vendorName;
  }

  const notes = asNonEmptyString(read('notes'));
  if (notes) {
    out.notes = notes;
  }

  const statusKind = asNonEmptyString(read('status_kind'))?.toLowerCase();
  if (statusKind && ['deployable', 'pending', 'undeployable', 'archived'].includes(statusKind)) {
    out.status_kind = statusKind;
  }

  return out;
}

export function extractContactMobilePhone(customFieldValues: Record<string, unknown>): string | null {
  const mobile = Object.entries(customFieldValues).find(([name]) =>
    ['phonemobile', 'mobilephone', 'mobile'].includes(name.toLowerCase().replace(/[^a-z]/g, ''))
  )?.[1];
  if (typeof mobile === 'string' || typeof mobile === 'number') {
    const trimmed = String(mobile).trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === 'object' || typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

function pushTextFieldDiff(
  diffs: MigrationPlannedFieldDifference[],
  field: string,
  existingValue: string | null,
  incomingValue: string | null,
  ownershipIfPopulated: MigrationFieldOwnership,
  importerWinsFields: ReadonlySet<string>
): MigrationFieldResolution | null {
  if (incomingValue === null) return null;
  if (existingValue === null) {
    diffs.push({
      field,
      existingValue: null,
      incomingValue,
      ownership: 'fill_empty',
      resolution: 'apply_incoming',
    });
    return 'apply_incoming';
  }
  if (existingValue === incomingValue) return null;
  const resolution: MigrationFieldResolution =
    ownershipIfPopulated === 'importer_owned' || importerWinsFields.has(field)
      ? 'apply_incoming'
      : 'keep_existing';
  diffs.push({
    field,
    existingValue,
    incomingValue,
    ownership: ownershipIfPopulated,
    resolution,
  });
  return resolution;
}

export interface AssetEnrichmentPlan {
  differences: MigrationPlannedFieldDifference[];
  applyBaseFields: Record<string, unknown>;
  applyCustomAttributes: Record<string, unknown>;
  applyAssetTag: string | null;
  applyLocationId: string | null;
  applyAssigneeContactId: string | null;
  applyStatus: string | null;
  applyNotesDocumentId: string | null;
  applyPlainTextNotes: string | null;
}

export function computeAssetEnrichment(args: {
  existing: ExistingAssetEnrichmentRow;
  payload: Record<string, unknown>;
  customFieldValues: Record<string, unknown>;
  importerWinsFields: ReadonlySet<string>;
  customFieldMapping?: Record<string, string>;
  targetTypeFields?: readonly AssetTypeField[];
  resolvedLocationId?: string | null;
  resolvedAssigneeContactId?: string | null;
  resolvedStatusSlug?: string | null;
  resolvedNotesDocumentId?: string | null;
  resolvedVendorId?: string | null;
  resolvedPurchaseCostCurrency?: string | null;
  /** Preflight may pass unresolved reference ids for diff visibility when a referenced row is new. */
  fallbackLocationRef?: string | null;
  fallbackAssigneeRef?: string | null;
  fallbackNotesRef?: string | null;
  fallbackVendorName?: string | null;
}): AssetEnrichmentPlan {
  const { existing, payload, customFieldValues, importerWinsFields } = args;
  const diffs: MigrationPlannedFieldDifference[] = [];
  const applyBaseFields: Record<string, unknown> = {};
  const applyCustomAttributes: Record<string, unknown> = {};
  const rmmManaged = isRmmManagedAsset(existing);

  // 1. RMM-owned / base identity text fields: fill when empty; never overwrite populated
  //    RMM-owned fields (or populated base fields) unless explicitly marked importer_wins.
  for (const field of ['name', 'serial_number', 'manufacturer', 'model'] as const) {
    const existingVal = asNonEmptyString(existing[field]);
    const incomingVal = asNonEmptyString(payload[field]);
    const ownershipIfPopulated: MigrationFieldOwnership = rmmManaged ? 'rmm_owned' : 'fill_empty';
    const resolution = pushTextFieldDiff(
      diffs,
      field,
      existingVal,
      incomingVal,
      ownershipIfPopulated,
      importerWinsFields
    );
    if (resolution === 'apply_incoming' && incomingVal !== null) {
      applyBaseFields[field] = incomingVal;
    }
  }

  // 2. Importer-owned: asset_tag
  let applyAssetTag: string | null = null;
  const incomingTag = extractSuppliedAssetTag(payload);
  const existingTag = asNonEmptyString(existing.asset_tag);
  if (incomingTag !== null) {
    const existingNormalized =
      existing.asset_tag_managed === true && existing.asset_tag_normalized
        ? existing.asset_tag_normalized
        : existingTag
          ? normalizeAssetTag(existingTag)
          : null;
    const incomingNormalized = normalizeAssetTag(incomingTag);
    if (existingTag !== incomingTag || existingNormalized !== incomingNormalized) {
      diffs.push({
        field: 'asset_tag',
        existingValue: existingTag,
        incomingValue: incomingTag,
        ownership: 'importer_owned',
        resolution: 'apply_incoming',
      });
      applyAssetTag = incomingTag;
    }
  }

  // 3. Importer-owned: purchase & warranty fields
  const incomingPurchaseDate = toDateOnlyString(payload.purchase_date);
  const existingPurchaseDate = toDateOnlyString(existing.purchase_date);
  if (incomingPurchaseDate !== null && incomingPurchaseDate !== existingPurchaseDate) {
    diffs.push({
      field: 'purchase_date',
      existingValue: existingPurchaseDate,
      incomingValue: incomingPurchaseDate,
      ownership: 'importer_owned',
      resolution: 'apply_incoming',
    });
    applyBaseFields.purchase_date = incomingPurchaseDate;
  }

  const incomingWarrantyDate = toDateOnlyString(payload.warranty_ends_on);
  const existingWarrantyDate = toDateOnlyString(existing.warranty_end_date);
  if (incomingWarrantyDate !== null && incomingWarrantyDate !== existingWarrantyDate) {
    diffs.push({
      field: 'warranty_end_date',
      existingValue: existingWarrantyDate,
      incomingValue: incomingWarrantyDate,
      ownership: 'importer_owned',
      resolution: 'apply_incoming',
    });
    applyBaseFields.warranty_end_date = incomingWarrantyDate;
  }

  const purchaseExt = extractPurchaseExtensionFields(payload);
  if (purchaseExt.purchase_cost !== undefined) {
    const existingCost =
      existing.purchase_cost === null || existing.purchase_cost === undefined
        ? null
        : Number(existing.purchase_cost);
    if (existingCost !== purchaseExt.purchase_cost) {
      diffs.push({
        field: 'purchase_cost',
        existingValue: existingCost,
        incomingValue: purchaseExt.purchase_cost,
        ownership: 'importer_owned',
        resolution: 'apply_incoming',
      });
      applyBaseFields.purchase_cost = purchaseExt.purchase_cost;
    }
  }
  const effectiveCurrency = purchaseExt.purchase_cost_currency ?? args.resolvedPurchaseCostCurrency ?? undefined;
  if (effectiveCurrency !== undefined) {
    const existingCurrency = asNonEmptyString(existing.purchase_cost_currency);
    if (existingCurrency !== effectiveCurrency) {
      diffs.push({
        field: 'purchase_cost_currency',
        existingValue: existingCurrency,
        incomingValue: effectiveCurrency,
        ownership: 'importer_owned',
        resolution: 'apply_incoming',
      });
      applyBaseFields.purchase_cost_currency = effectiveCurrency;
    }
  }
  if (purchaseExt.order_number !== undefined) {
    const existingOrder = asNonEmptyString(existing.order_number);
    if (existingOrder !== purchaseExt.order_number) {
      diffs.push({
        field: 'order_number',
        existingValue: existingOrder,
        incomingValue: purchaseExt.order_number,
        ownership: 'importer_owned',
        resolution: 'apply_incoming',
      });
      applyBaseFields.order_number = purchaseExt.order_number;
    }
  }
  const incomingVendorId = args.resolvedVendorId ?? purchaseExt.vendor_id ?? null;
  const incomingVendorDisplay = incomingVendorId ?? args.fallbackVendorName ?? purchaseExt.vendor_name ?? null;
  if (incomingVendorDisplay !== null) {
    const existingVendor = asNonEmptyString(existing.vendor_id);
    if (existingVendor !== incomingVendorDisplay) {
      diffs.push({
        field: 'vendor_id',
        existingValue: existingVendor,
        incomingValue: incomingVendorDisplay,
        ownership: 'importer_owned',
        resolution: 'apply_incoming',
      });
      if (incomingVendorId !== null) {
        applyBaseFields.vendor_id = incomingVendorId;
      }
    }
  }

  // 4. Importer-owned: mapped custom fields (coerced against existing.asset_type schema, merged into attributes)
  const existingAttributes = parseJsonObject(existing.attributes);
  const sourceMapping = args.customFieldMapping ?? {};
  const fields = args.targetTypeFields ?? [];
  for (const [sourceName, targetKey] of Object.entries(sourceMapping)) {
    const sourceValue = Object.prototype.hasOwnProperty.call(customFieldValues, sourceName)
      ? customFieldValues[sourceName]
      : undefined;
    if (
      sourceValue === undefined ||
      sourceValue === null ||
      (typeof sourceValue === 'string' && sourceValue.trim() === '')
    ) {
      continue;
    }
    const field = fields.find((candidate) => candidate.key === targetKey);
    if (!field) continue;
    const coerced = coerceAttributeValue(field, sourceValue);
    if (coerced.ok === false) continue;

    const existingAttrVal = Object.prototype.hasOwnProperty.call(existingAttributes, targetKey)
      ? existingAttributes[targetKey]
      : null;
    if (!valuesEqual(existingAttrVal, coerced.value)) {
      diffs.push({
        field: `attributes.${targetKey}`,
        existingValue: existingAttrVal,
        incomingValue: coerced.value,
        ownership: 'importer_owned',
        resolution: 'apply_incoming',
      });
      applyCustomAttributes[targetKey] = coerced.value;
    }
  }

  // 5. Importer-owned: notes_document_id (or plain-text notes from Snipe-IT)
  let applyNotesDocumentId: string | null = null;
  let applyPlainTextNotes: string | null = null;
  const incomingNotesId = args.resolvedNotesDocumentId ?? null;
  const notesDisplayIncoming = incomingNotesId ?? args.fallbackNotesRef ?? null;
  const existingNotesId = asNonEmptyString(existing.notes_document_id);
  if (notesDisplayIncoming !== null && existingNotesId !== notesDisplayIncoming) {
    diffs.push({
      field: 'notes_document_id',
      existingValue: existingNotesId,
      incomingValue: notesDisplayIncoming,
      ownership: 'importer_owned',
      resolution: 'apply_incoming',
    });
    if (incomingNotesId !== null) {
      applyNotesDocumentId = incomingNotesId;
    }
  } else if (notesDisplayIncoming === null && purchaseExt.notes) {
    diffs.push({
      field: 'notes',
      existingValue: existingNotesId,
      incomingValue: purchaseExt.notes,
      ownership: 'importer_owned',
      resolution: 'apply_incoming',
    });
    applyPlainTextNotes = purchaseExt.notes;
  }

  // 6. Fill-empty fields: location_id, contact_name_id, status
  let applyLocationId: string | null = null;
  const incomingLocationDisplay = args.resolvedLocationId ?? args.fallbackLocationRef ?? null;
  const existingLocationId = asNonEmptyString(existing.location_id);
  if (incomingLocationDisplay !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'location_id',
      existingLocationId,
      incomingLocationDisplay,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming' && args.resolvedLocationId) {
      applyLocationId = args.resolvedLocationId;
    }
  }

  let applyAssigneeContactId: string | null = null;
  const incomingAssigneeDisplay = args.resolvedAssigneeContactId ?? args.fallbackAssigneeRef ?? null;
  const existingContactId = asNonEmptyString(existing.contact_name_id);
  if (incomingAssigneeDisplay !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'contact_name_id',
      existingContactId,
      incomingAssigneeDisplay,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming' && args.resolvedAssigneeContactId) {
      applyAssigneeContactId = args.resolvedAssigneeContactId;
    }
  }

  let applyStatus: string | null = null;
  const incomingStatus = asNonEmptyString(args.resolvedStatusSlug);
  const existingStatus = asNonEmptyString(existing.status);
  if (incomingStatus !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'status',
      existingStatus,
      incomingStatus,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming') {
      applyStatus = incomingStatus;
    }
  }

  return {
    differences: diffs,
    applyBaseFields,
    applyCustomAttributes,
    applyAssetTag,
    applyLocationId,
    applyAssigneeContactId,
    applyStatus,
    applyNotesDocumentId,
    applyPlainTextNotes,
  };
}

export function computeOrganizationEnrichment(
  existing: ExistingClientEnrichmentRow,
  payload: Record<string, unknown>,
  importerWinsFields: ReadonlySet<string>
): {
  differences: MigrationPlannedFieldDifference[];
  columnUpdates: Record<string, unknown>;
  mergedProperties: Record<string, unknown> | null;
} {
  const diffs: MigrationPlannedFieldDifference[] = [];
  const columnUpdates: Record<string, unknown> = {};
  const existingProps = parseJsonObject(existing.properties);
  let propsChanged = false;
  const nextProps: Record<string, unknown> = { ...existingProps };

  const incomingWebsite = asNonEmptyString(payload.website);
  const existingUrl = asNonEmptyString(existing.url) ?? asNonEmptyString(existingProps.website);
  if (incomingWebsite !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'url',
      existingUrl,
      incomingWebsite,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming') {
      if (!asNonEmptyString(existing.url) || importerWinsFields.has('url')) {
        columnUpdates.url = incomingWebsite;
      }
      if (!asNonEmptyString(existingProps.website) || importerWinsFields.has('url')) {
        nextProps.website = incomingWebsite;
        propsChanged = true;
      }
    }
  }

  const incomingPhone = asNonEmptyString(payload.phone);
  const existingPhone = asNonEmptyString(existingProps.phone);
  if (incomingPhone !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'phone',
      existingPhone,
      incomingPhone,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming') {
      nextProps.phone = incomingPhone;
      propsChanged = true;
    }
  }

  const incomingClientSince = toDateOnlyString(payload.created_at);
  const existingClientSince = toDateOnlyString(existing.client_since);
  if (incomingClientSince !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'client_since',
      existingClientSince,
      incomingClientSince,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming') {
      columnUpdates.client_since = incomingClientSince;
    }
  }

  return {
    differences: diffs,
    columnUpdates,
    mergedProperties: propsChanged ? nextProps : null,
  };
}

export function computeLocationEnrichment(
  existing: ExistingLocationEnrichmentRow,
  payload: Record<string, unknown>,
  importerWinsFields: ReadonlySet<string>
): {
  differences: MigrationPlannedFieldDifference[];
  columnUpdates: Record<string, unknown>;
} {
  const diffs: MigrationPlannedFieldDifference[] = [];
  const columnUpdates: Record<string, unknown> = {};

  const mappings: Array<{ payloadKey: string; dbKey: keyof ExistingLocationEnrichmentRow }> = [
    { payloadKey: 'address_line2', dbKey: 'address_line2' },
    { payloadKey: 'region', dbKey: 'state_province' },
    { payloadKey: 'postal_code', dbKey: 'postal_code' },
    { payloadKey: 'phone', dbKey: 'phone' },
  ];

  for (const { payloadKey, dbKey } of mappings) {
    const incomingVal = asNonEmptyString(payload[payloadKey]);
    const existingVal = asNonEmptyString(existing[dbKey]);
    const res = pushTextFieldDiff(
      diffs,
      String(dbKey),
      existingVal,
      incomingVal,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming' && incomingVal !== null) {
      columnUpdates[dbKey] = incomingVal;
    }
  }

  return { differences: diffs, columnUpdates };
}

export function computeContactEnrichment(args: {
  existing: ExistingContactEnrichmentRow;
  payload: Record<string, unknown>;
  customFieldValues: Record<string, unknown>;
  importerWinsFields: ReadonlySet<string>;
  resolvedLocationId?: string | null;
  fallbackLocationRef?: string | null;
}): {
  differences: MigrationPlannedFieldDifference[];
  applyRole: string | null;
  addWorkPhone: string | null;
  addMobilePhone: string | null;
  addPrimaryLocationId: string | null;
} {
  const { existing, payload, customFieldValues, importerWinsFields } = args;
  const diffs: MigrationPlannedFieldDifference[] = [];
  let applyRole: string | null = null;
  let addWorkPhone: string | null = null;
  let addMobilePhone: string | null = null;
  let addPrimaryLocationId: string | null = null;

  const incomingRole = asNonEmptyString(payload.title);
  const existingRole = asNonEmptyString(existing.role);
  if (incomingRole !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'role',
      existingRole,
      incomingRole,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming') {
      applyRole = incomingRole;
    }
  }

  const incomingWorkPhone = asNonEmptyString(payload.phone);
  if (incomingWorkPhone !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'work_phone',
      existing.hasWorkPhone ? existing.workPhone : null,
      incomingWorkPhone,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming' && !existing.hasWorkPhone) {
      addWorkPhone = incomingWorkPhone;
    }
  }

  const incomingMobilePhone = extractContactMobilePhone(customFieldValues);
  if (incomingMobilePhone !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'mobile_phone',
      existing.hasMobilePhone ? existing.mobilePhone : null,
      incomingMobilePhone,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming' && !existing.hasMobilePhone) {
      addMobilePhone = incomingMobilePhone;
    }
  }

  const incomingLocDisplay = args.resolvedLocationId ?? args.fallbackLocationRef ?? null;
  if (incomingLocDisplay !== null) {
    const res = pushTextFieldDiff(
      diffs,
      'location_id',
      existing.hasLocation ? existing.primaryLocationId : null,
      incomingLocDisplay,
      'fill_empty',
      importerWinsFields
    );
    if (res === 'apply_incoming' && !existing.hasLocation && args.resolvedLocationId) {
      addPrimaryLocationId = args.resolvedLocationId;
    }
  }

  return {
    differences: diffs,
    applyRole,
    addWorkPhone,
    addMobilePhone,
    addPrimaryLocationId,
  };
}
