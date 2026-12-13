import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AMP_ASSUMED_CURRENCY_EXTENSION_KEY,
  AMP_FORMAT_VERSION,
  type AmpAssetRecord,
  type AmpCheckoutHolderKind,
  type AmpCheckoutRecord,
  type AmpContactRecord,
  type AmpCustomFieldValueRecord,
  type AmpExternalIdentifierRecord,
  type AmpLocationRecord,
  type AmpManifest,
  type AmpOrganizationRecord,
  type AmpPackageDiagnosticRecord,
  type AmpPackageRows,
} from '@alga-psa/migration-spec';
import { AmpPackageBuilder, validateAmpPackage } from '@alga-psa/migration-sdk';
import type { AmpConnector, AmpConnectorDescriptor } from '../framework';
import { AmpConnectorValidationError } from '../validationError';
import { toRfc3339Seconds } from '../csv/values';
import { pullSnipeItFeeds } from './pull';
import {
  SNIPEIT_PULL_FEEDS,
  type SnipeItActivityRow,
  type SnipeItCategory,
  type SnipeItCompany,
  type SnipeItFeedDataset,
  type SnipeItFeedName,
  type SnipeItHardware,
  type SnipeItLocation,
  type SnipeItManufacturer,
  type SnipeItModel,
  type SnipeItProduceOptions,
  type SnipeItPullOptions,
  type SnipeItStatusLabel,
  type SnipeItSupplier,
  type SnipeItUser,
} from './types';
import {
  computeWarrantyEndsOn,
  decodeSnipeItText,
  normalizeSnipeItCountryCode,
  normalizeSnipeItDateOnly,
  normalizeSnipeItStatusKind,
  normalizeSnipeItTimestamp,
  parseSnipeItPurchaseCost,
} from './values';

/**
 * `snipeit` AMP connector (part 1: reference data, hardware with custom fields,
 * open checkouts, and checkout activity history).
 *
 * Pure producer: reads Snipe-IT JSON feed exports from `inputDir` (or an
 * in-memory dataset) and writes one validated AMP package with
 * `source_system: 'snipe-it'`. Never touches an Alga database or workspace
 * tables (`people`, `documents`, etc.), so the resulting package targets
 * existing tenants with RMM-synced devices cleanly.
 */

const SOURCE_SYSTEM = 'snipe-it';
const CONNECTOR_NAME = 'snipeit';
const CONNECTOR_VERSION = '1.0.0';

export const snipeItDescriptor: AmpConnectorDescriptor = {
  name: CONNECTOR_NAME,
  version: CONNECTOR_VERSION,
  supportedAmpVersions: '2.1.x',
  sourceSystem: SOURCE_SYSTEM,
  sourceSystemVersions: 'Snipe-IT REST API v1 (/api/v1/*)',
  entityCoverage: {
    organizations: 'Snipe-IT companies (/api/v1/companies)',
    locations: 'Snipe-IT locations (/api/v1/locations) with company and address fields',
    contacts: 'Snipe-IT client users (/api/v1/users) excluding MSP staff',
    assets: 'Snipe-IT hardware (/api/v1/hardware) enriched with categories, manufacturers, models, status labels, suppliers, and custom fields',
    checkouts: 'Open hardware checkouts from /api/v1/hardware and checkout activity history from /api/v1/reports/activity?item_type=asset',
  },
  knownOmissions: [
    'Licenses, license seats, accessories, consumables, and components are deferred to Snipe-IT connector part 2.',
    'File attachments and uploaded asset images are not pulled.',
    'Snipe-IT locations missing address line 1, city, or a 2-letter country code are reported in diagnostics instead of blocking unrelated hardware.',
    'Snipe-IT staff users are resolved against existing active MSP users at apply time rather than creating Alga user accounts.',
  ],
  prerequisites: [
    'A Snipe-IT base URL and an API token with read permissions on companies, locations, users, categories, manufacturers, models, status labels, suppliers, hardware, and activity reports.',
    'Alternatively, the JSON feed files downloaded by "alga-migrate snipeit pull <dir> --base-url <url>".',
  ],
};

export class SnipeItMissingFeedsError extends Error {
  readonly missing: string[];

  constructor(message: string, missing: string[]) {
    super(message);
    this.name = 'SnipeItMissingFeedsError';
    this.missing = missing;
  }
}

interface ProducerDiagnostic {
  severity: 'info' | 'warning';
  code: string;
  message: string;
  entityType?: 'organizations' | 'locations' | 'contacts' | 'assets' | 'checkouts';
  entityPackageRecordId?: string;
}

interface MspStaffRef {
  id: string;
  email: string | null;
  username: string | null;
  name: string | null;
}

function idKey(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

function isTruthyPermission(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function isMspStaffUser(
  user: SnipeItUser,
  mspCompanyIds: ReadonlySet<string>,
  mspUserEmails: ReadonlySet<string>,
): boolean {
  if (user.is_msp_staff === true) return true;
  const perms = user.permissions;
  if (perms && (isTruthyPermission(perms.superuser) || isTruthyPermission(perms.admin))) {
    return true;
  }
  const companyId = idKey(user.company?.id);
  if (companyId && mspCompanyIds.has(companyId)) return true;
  const email = decodeSnipeItText(user.email)?.toLowerCase();
  if (email && mspUserEmails.has(email)) return true;
  return false;
}

function splitName(user: SnipeItUser): { firstName: string | null; lastName: string | null; fullName: string | null } {
  let firstName = decodeSnipeItText(user.first_name);
  let lastName = decodeSnipeItText(user.last_name);
  const combined = decodeSnipeItText(user.name);
  if (!firstName && !lastName && combined) {
    const parts = combined.split(/\s+/);
    firstName = parts[0] ?? null;
    lastName = parts.length > 1 ? parts.slice(1).join(' ') : null;
  }
  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim() || combined || decodeSnipeItText(user.username);
  return { firstName, lastName, fullName: fullName || null };
}

function normalizeActionType(actionType: string | null | undefined): 'checkout' | 'checkin' | 'other' {
  const normalized = (actionType ?? '').trim().toLowerCase();
  if (normalized === 'checkout' || normalized === 'checked out') return 'checkout';
  if (normalized === 'checkin from' || normalized === 'checkin' || normalized === 'checked in') return 'checkin';
  return 'other';
}

function normalizeHolderKind(rawType: string | null | undefined): 'user' | 'location' | 'asset' | 'client' | null {
  const normalized = (rawType ?? '').trim().toLowerCase();
  if (normalized === 'user' || normalized === 'users') return 'user';
  if (normalized === 'location' || normalized === 'locations') return 'location';
  if (normalized === 'asset' || normalized === 'assets' || normalized === 'hardware') return 'asset';
  if (normalized === 'company' || normalized === 'companies' || normalized === 'client') return 'client';
  return null;
}

function readJsonFeedRows<T>(raw: unknown, fileLabel: string): T[] {
  if (Array.isArray(raw)) {
    return raw as T[];
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown }).rows)) {
    return (raw as { rows: T[] }).rows;
  }
  throw new Error(`Snipe-IT feed "${fileLabel}" must contain a JSON array or a { rows: [...] } envelope.`);
}

async function loadDatasetFromDir(
  inputDir: string,
  diagnostics: ProducerDiagnostic[],
): Promise<SnipeItFeedDataset> {
  const hardwarePath = join(inputDir, 'hardware.json');
  if (!existsSync(hardwarePath)) {
    throw new SnipeItMissingFeedsError(
      `Snipe-IT dump directory "${inputDir}" is missing required feed "hardware.json". `
        + `Run "alga-migrate snipeit pull <dir> --base-url <url>" or export Snipe-IT JSON feeds first.`,
      ['hardware.json'],
    );
  }

  const dataset: SnipeItFeedDataset = {
    companies: [],
    locations: [],
    users: [],
    categories: [],
    manufacturers: [],
    models: [],
    statuslabels: [],
    suppliers: [],
    hardware: [],
    activity: [],
  };

  for (const feed of SNIPEIT_PULL_FEEDS) {
    const file = `${feed}.json`;
    const filePath = join(inputDir, file);
    if (!existsSync(filePath)) {
      diagnostics.push({
        severity: 'info',
        code: 'SNIPEIT_OPTIONAL_FEED_ABSENT',
        message: `Optional Snipe-IT feed "${file}" was not present; continuing with empty ${feed} data.`,
      });
      continue;
    }
    const text = await readFile(filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Snipe-IT feed "${file}" is not valid JSON.`);
    }
    (dataset[feed] as unknown[]) = readJsonFeedRows(parsed, file);
  }

  return dataset;
}

/**
 * Convert an in-memory Snipe-IT dataset into one validated AMP package file.
 */
export async function produceSnipeItAmpFromDataset(
  dataset: SnipeItFeedDataset,
  options: Omit<SnipeItProduceOptions, 'inputDir'>,
): Promise<{
  manifest: AmpManifest;
  rowCounts: Record<string, number>;
  diagnostics: Array<{ code: string; message: string; severity?: string }>;
}> {
  if (!options.outputPath?.trim()) throw new Error('snipeit connector requires a non-empty "outputPath".');
  if (!options.namespace?.trim()) throw new Error('snipeit connector requires a non-empty "namespace".');

  const namespace = options.namespace.startsWith('snipeit:')
    ? options.namespace
    : `snipeit:${options.namespace}`;
  const mspCompanyIds = new Set((options.mspCompanyIds ?? []).map((id) => String(id).trim()).filter(Boolean));
  const mspUserEmails = new Set((options.mspUserEmails ?? []).map((email) => email.trim().toLowerCase()).filter(Boolean));

  const diagnostics: ProducerDiagnostic[] = [];
  const externalIdentifiers: AmpExternalIdentifierRecord[] = [];
  const customFieldValues: AmpCustomFieldValueRecord[] = [];

  let extSeq = 0;
  let cfvSeq = 0;
  let diagSeq = 0;
  const pushExtId = (
    entityType: 'organizations' | 'locations' | 'contacts' | 'assets' | 'checkouts',
    entityPackageRecordId: string,
    value: string,
  ) => {
    externalIdentifiers.push({
      package_record_id: `snipeit-ext-${++extSeq}`,
      entity_type: entityType,
      entity_package_record_id: entityPackageRecordId,
      namespace,
      value,
    });
  };

  // Lookup maps from reference feeds.
  const categoriesById = new Map<string, SnipeItCategory>();
  for (const row of dataset.categories) {
    const key = idKey(row.id);
    if (key) categoriesById.set(key, row);
  }

  const manufacturersById = new Map<string, SnipeItManufacturer>();
  for (const row of dataset.manufacturers) {
    const key = idKey(row.id);
    if (key) manufacturersById.set(key, row);
  }

  const modelsById = new Map<string, SnipeItModel>();
  for (const row of dataset.models) {
    const key = idKey(row.id);
    if (key) modelsById.set(key, row);
  }

  const statusLabelsById = new Map<string, SnipeItStatusLabel>();
  const statusLabelsByName = new Map<string, SnipeItStatusLabel>();
  for (const row of dataset.statuslabels) {
    const key = idKey(row.id);
    if (key) statusLabelsById.set(key, row);
    const name = decodeSnipeItText(row.name);
    if (name) statusLabelsByName.set(name.toLowerCase(), row);
  }

  const suppliersById = new Map<string, SnipeItSupplier>();
  for (const row of dataset.suppliers) {
    const key = idKey(row.id);
    if (key) suppliersById.set(key, row);
  }

  // 1. Companies -> organizations
  const organizations: AmpOrganizationRecord[] = [];
  const orgPkgIdByCompanyId = new Map<string, string>();
  const companyCurrencyById = new Map<string, string>();

  for (const company of dataset.companies) {
    const companyId = idKey(company.id);
    const name = decodeSnipeItText(company.name);
    if (!companyId || !name) {
      diagnostics.push({
        severity: 'warning',
        code: 'SNIPEIT_COMPANY_SKIPPED',
        message: `Skipped Snipe-IT company with missing id or name (${String(company.id ?? 'unknown')}).`,
      });
      continue;
    }
    if (orgPkgIdByCompanyId.has(companyId)) continue;
    const pkgId = `snipeit-org-${companyId}`;
    orgPkgIdByCompanyId.set(companyId, pkgId);
    const companyCurrency = decodeSnipeItText(company.currency)?.toUpperCase();
    if (companyCurrency && /^[A-Z]{3}$/.test(companyCurrency)) {
      companyCurrencyById.set(companyId, companyCurrency);
    }
    organizations.push({
      package_record_id: pkgId,
      source_record_id: companyId,
      external_identifier_namespace: namespace,
      name,
      website: decodeSnipeItText(company.website),
      phone: decodeSnipeItText(company.phone),
      created_at: normalizeSnipeItTimestamp(company.created_at),
      updated_at: normalizeSnipeItTimestamp(company.updated_at),
    });
    pushExtId('organizations', pkgId, companyId);
  }

  // Synthesize organizations referenced inline on hardware/users/locations if absent from companies.json
  const ensureInlineCompany = (ref: { id?: string | number | null; name?: string | null } | null | undefined): string | null => {
    const companyId = idKey(ref?.id);
    if (!companyId) return null;
    const existing = orgPkgIdByCompanyId.get(companyId);
    if (existing) return existing;
    const name = decodeSnipeItText(ref?.name);
    if (!name) return null;
    const pkgId = `snipeit-org-${companyId}`;
    orgPkgIdByCompanyId.set(companyId, pkgId);
    organizations.push({
      package_record_id: pkgId,
      source_record_id: companyId,
      external_identifier_namespace: namespace,
      name,
    });
    pushExtId('organizations', pkgId, companyId);
    return pkgId;
  };

  for (const loc of dataset.locations) ensureInlineCompany(loc.company);
  for (const user of dataset.users) {
    if (!isMspStaffUser(user, mspCompanyIds, mspUserEmails)) {
      ensureInlineCompany(user.company);
    }
  }
  for (const hw of dataset.hardware) {
    ensureInlineCompany(hw.company);
    if (normalizeHolderKind(hw.assigned_to?.type) === 'client') {
      ensureInlineCompany(hw.assigned_to);
    }
  }
  for (const row of dataset.activity) {
    if (normalizeHolderKind(row.target?.type) === 'client') {
      ensureInlineCompany(row.target);
    }
  }

  // Infer single owning company for company-less locations when referenced exclusively by one company.
  const inferredLocationCompanies = new Map<string, Set<string>>();
  const recordLocationCompany = (locId: string | null, companyId: string | null) => {
    if (!locId || !companyId || !orgPkgIdByCompanyId.has(companyId)) return;
    let set = inferredLocationCompanies.get(locId);
    if (!set) {
      set = new Set<string>();
      inferredLocationCompanies.set(locId, set);
    }
    set.add(companyId);
  };
  for (const hw of dataset.hardware) {
    const cid = idKey(hw.company?.id);
    recordLocationCompany(idKey(hw.location?.id), cid);
    recordLocationCompany(idKey(hw.rtd_location?.id), cid);
    if (normalizeHolderKind(hw.assigned_to?.type) === 'location') {
      recordLocationCompany(idKey(hw.assigned_to?.id), cid);
    }
  }
  for (const user of dataset.users) {
    recordLocationCompany(idKey(user.location?.id), idKey(user.company?.id));
  }

  // 2. Locations -> locations
  const locations: AmpLocationRecord[] = [];
  const locationPkgIdById = new Map<string, string>();
  const locationNameById = new Map<string, string>();

  for (const loc of dataset.locations) {
    const locId = idKey(loc.id);
    const name = decodeSnipeItText(loc.name);
    if (!locId || !name) continue;
    locationNameById.set(locId, name);
    if (locationPkgIdById.has(locId)) continue;

    let companyId = idKey(loc.company?.id ?? loc.company_id);
    if (!companyId) {
      const inferred = inferredLocationCompanies.get(locId);
      if (inferred && inferred.size === 1) {
        companyId = [...inferred][0];
      } else if (orgPkgIdByCompanyId.size === 1) {
        companyId = [...orgPkgIdByCompanyId.keys()][0];
      }
    }

    const orgPkgId = companyId ? orgPkgIdByCompanyId.get(companyId) ?? null : null;
    if (!orgPkgId) {
      diagnostics.push({
        severity: 'warning',
        code: 'SNIPEIT_LOCATION_NO_COMPANY',
        message: `Skipped Snipe-IT location "${name}" (#${locId}) because it has no owning company.`,
      });
      continue;
    }

    const addressLine1 = decodeSnipeItText(loc.address);
    const city = decodeSnipeItText(loc.city);
    const countryCode = normalizeSnipeItCountryCode(loc.country);
    if (!addressLine1 || !city || !countryCode) {
      diagnostics.push({
        severity: 'warning',
        code: 'SNIPEIT_LOCATION_INCOMPLETE_ADDRESS',
        message: `Skipped Snipe-IT location "${name}" (#${locId}) because Alga locations require address line 1, city, and a 2-letter country code.`,
      });
      continue;
    }

    const pkgId = `snipeit-loc-${locId}`;
    locationPkgIdById.set(locId, pkgId);
    locations.push({
      package_record_id: pkgId,
      source_record_id: locId,
      external_identifier_namespace: namespace,
      organization_package_record_id: orgPkgId,
      name,
      address_line1: addressLine1,
      address_line2: decodeSnipeItText(loc.address2),
      city,
      region: decodeSnipeItText(loc.state),
      postal_code: decodeSnipeItText(loc.zip),
      country_code: countryCode,
      phone: decodeSnipeItText(loc.phone),
      created_at: normalizeSnipeItTimestamp(loc.created_at),
      updated_at: normalizeSnipeItTimestamp(loc.updated_at),
    });
    pushExtId('locations', pkgId, locId);
  }

  // 3. Users -> contacts (client users) OR MSP staff registry (never workspace `people`)
  const contacts: AmpContactRecord[] = [];
  const contactPkgIdByUserId = new Map<string, string>();
  const mspStaffByUserId = new Map<string, MspStaffRef>();
  const userSummaryById = new Map<string, { name: string | null; email: string | null; username: string | null }>();

  for (const user of dataset.users) {
    const userId = idKey(user.id);
    if (!userId) continue;
    const { firstName, lastName, fullName } = splitName(user);
    const email = decodeSnipeItText(user.email);
    const username = decodeSnipeItText(user.username);
    userSummaryById.set(userId, { name: fullName, email, username });

    if (isMspStaffUser(user, mspCompanyIds, mspUserEmails)) {
      mspStaffByUserId.set(userId, { id: userId, email, username, name: fullName });
      continue;
    }

    if (contactPkgIdByUserId.has(userId)) continue;
    if (!email) {
      diagnostics.push({
        severity: 'warning',
        code: 'SNIPEIT_USER_NO_EMAIL',
        message: `Skipped Snipe-IT user "${fullName ?? userId}" (#${userId}) from contacts because email is blank.`,
      });
      continue;
    }
    if (!firstName && !lastName) {
      diagnostics.push({
        severity: 'warning',
        code: 'SNIPEIT_USER_NO_NAME',
        message: `Skipped Snipe-IT user #${userId} (${email}) from contacts because name is blank.`,
      });
      continue;
    }

    const companyId = idKey(user.company?.id);
    const orgPkgId = companyId ? orgPkgIdByCompanyId.get(companyId) ?? null : null;
    const locId = idKey(user.location?.id);
    const locPkgId = locId ? locationPkgIdById.get(locId) ?? null : null;

    const pkgId = `snipeit-contact-${userId}`;
    contactPkgIdByUserId.set(userId, pkgId);
    contacts.push({
      package_record_id: pkgId,
      source_record_id: userId,
      external_identifier_namespace: namespace,
      organization_package_record_id: orgPkgId,
      location_package_record_id: locPkgId,
      first_name: firstName,
      last_name: lastName,
      email,
      phone: decodeSnipeItText(user.phone),
      title: decodeSnipeItText(user.jobtitle),
      created_at: normalizeSnipeItTimestamp(user.created_at),
      updated_at: normalizeSnipeItTimestamp(user.updated_at),
    });
    pushExtId('contacts', pkgId, userId);
  }

  // 4. Hardware -> assets + custom_field_values
  const assets: AmpAssetRecord[] = [];
  const assetPkgIdByHardwareId = new Map<string, string>();
  const hardwareById = new Map<string, SnipeItHardware>();

  for (const hw of dataset.hardware) {
    const hwId = idKey(hw.id);
    if (!hwId || assetPkgIdByHardwareId.has(hwId)) continue;
    hardwareById.set(hwId, hw);

    const modelId = idKey(hw.model?.id);
    const modelObj = modelId ? modelsById.get(modelId) : undefined;
    const categoryId = idKey(hw.category?.id ?? modelObj?.category?.id);
    const categoryObj = categoryId ? categoriesById.get(categoryId) : undefined;
    const manufacturerId = idKey(hw.manufacturer?.id ?? modelObj?.manufacturer?.id);
    const manufacturerObj = manufacturerId ? manufacturersById.get(manufacturerId) : undefined;
    const supplierId = idKey(hw.supplier?.id);
    const supplierObj = supplierId ? suppliersById.get(supplierId) : undefined;

    const assetTag = decodeSnipeItText(hw.asset_tag);
    const serialNumber = decodeSnipeItText(hw.serial);
    const modelName = decodeSnipeItText(hw.model?.name ?? modelObj?.name);
    const manufacturerName = decodeSnipeItText(hw.manufacturer?.name ?? manufacturerObj?.name ?? modelObj?.manufacturer?.name);
    const categoryName = decodeSnipeItText(hw.category?.name ?? categoryObj?.name ?? modelObj?.category?.name) ?? 'Hardware';
    const name = decodeSnipeItText(hw.name) ?? assetTag ?? modelName ?? `Snipe-IT Asset ${hwId}`;

    const statusLabelId = idKey(hw.status_label?.id);
    const statusLabelName = decodeSnipeItText(hw.status_label?.name)
      ?? (statusLabelId ? decodeSnipeItText(statusLabelsById.get(statusLabelId)?.name) : null);
    const statusLabelRef = (statusLabelId ? statusLabelsById.get(statusLabelId) : undefined)
      ?? (statusLabelName ? statusLabelsByName.get(statusLabelName.toLowerCase()) : undefined);
    const statusKind = normalizeSnipeItStatusKind(
      hw.status_label?.status_type ?? statusLabelRef?.type,
      hw.status_label?.status_meta ?? statusLabelRef?.status_meta,
    );

    const companyId = idKey(hw.company?.id);
    const orgPkgId = companyId ? orgPkgIdByCompanyId.get(companyId) ?? null : null;
    const locId = idKey(hw.location?.id ?? hw.rtd_location?.id);
    const locPkgId = locId ? locationPkgIdById.get(locId) ?? null : null;

    const purchaseDate = normalizeSnipeItDateOnly(hw.purchase_date);
    const warrantyEndsOn = computeWarrantyEndsOn(hw.warranty_expires, purchaseDate, hw.warranty_months);

    const explicitCurrency = decodeSnipeItText(hw.purchase_cost_currency)
      ?? decodeSnipeItText(hw.currency)
      ?? (companyId ? companyCurrencyById.get(companyId) ?? null : null);
    const parsedCost = parseSnipeItPurchaseCost(hw.purchase_cost, explicitCurrency, options.defaultCurrency);
    if ('reason' in parsedCost) {
      diagnostics.push({
        severity: 'warning',
        code: 'SNIPEIT_PURCHASE_COST_DROPPED',
        message: `Asset "${name}" (#${hwId}): dropped purchase_cost "${String(hw.purchase_cost)}" (${parsedCost.reason}).`,
        entityType: 'assets',
        entityPackageRecordId: `snipeit-asset-${hwId}`,
      });
    }

    const supplierName = decodeSnipeItText(hw.supplier?.name ?? supplierObj?.name);
    const orderNumber = decodeSnipeItText(hw.order_number);
    const notes = decodeSnipeItText(hw.notes);

    const extension: Record<string, unknown> = {};
    if (statusKind) extension.status_kind = statusKind;
    if (supplierName) extension.vendor_name = supplierName;
    if (orderNumber) extension.order_number = orderNumber;
    if (notes) extension.notes = notes;
    if ('value' in parsedCost && parsedCost.value) {
      extension.purchase_cost = parsedCost.value.minor;
      if (parsedCost.value.currency) {
        extension.purchase_cost_currency = parsedCost.value.currency;
      }
      if (parsedCost.value.assumedCurrency) {
        extension[AMP_ASSUMED_CURRENCY_EXTENSION_KEY] = parsedCost.value.assumedCurrency;
      }
    }

    const pkgId = `snipeit-asset-${hwId}`;
    assetPkgIdByHardwareId.set(hwId, pkgId);

    assets.push({
      package_record_id: pkgId,
      source_record_id: hwId,
      external_identifier_namespace: namespace,
      organization_package_record_id: orgPkgId,
      location_package_record_id: locPkgId,
      name,
      asset_type_name: categoryName,
      tag: assetTag,
      asset_tag: assetTag,
      serial_number: serialNumber,
      manufacturer: manufacturerName,
      model: modelName,
      status: statusLabelName,
      purchase_date: purchaseDate,
      warranty_ends_on: warrantyEndsOn,
      // Keep assignee null here so open checkouts flow solely through `checkouts`
      // with preserved dates, notes, and full holder-kind support.
      assignee_package_record_id: null,
      notes_document_package_record_id: null,
      assignee_external_identifier: null,
      created_at: normalizeSnipeItTimestamp(hw.created_at),
      updated_at: normalizeSnipeItTimestamp(hw.updated_at),
      extension_json: Object.keys(extension).length > 0 ? JSON.stringify(extension) : null,
    });
    pushExtId('assets', pkgId, hwId);

    // Emit Snipe-IT custom fields into AMP custom_field_values
    if (hw.custom_fields && typeof hw.custom_fields === 'object') {
      const seenFieldNames = new Set<string>();
      for (const [rawFieldLabel, entry] of Object.entries(hw.custom_fields)) {
        const fieldName = decodeSnipeItText(rawFieldLabel);
        if (!fieldName || seenFieldNames.has(fieldName)) continue;
        const rawVal = entry && typeof entry === 'object' && 'value' in entry
          ? (entry as { value?: unknown }).value
          : entry;
        if (rawVal === null || rawVal === undefined) continue;
        const normalizedVal = typeof rawVal === 'string' ? decodeSnipeItText(rawVal) : rawVal;
        if (normalizedVal === null || normalizedVal === '') continue;
        seenFieldNames.add(fieldName);
        customFieldValues.push({
          package_record_id: `snipeit-cfv-${++cfvSeq}`,
          entity_type: 'assets',
          entity_package_record_id: pkgId,
          field_name: fieldName,
          value_json: JSON.stringify(normalizedVal),
        });
      }
    }
  }

  // 5. Open checkouts & checkout activity history -> checkouts
  const checkouts: AmpCheckoutRecord[] = [];

  // Group and chronologically order asset checkout/checkin activity rows by hardware id.
  // Deduplicate identical activity IDs (e.g. from paginated pull overlap) so closed
  // stays always carry unique, deterministic `source_record_id` / `package_record_id` values.
  const activityByHardwareId = new Map<string, Array<{ row: SnipeItActivityRow; kind: 'checkout' | 'checkin'; at: string }>>();
  const seenActivityIds = new Set<string>();
  for (const row of dataset.activity) {
    const itemType = (row.item?.type ?? '').trim().toLowerCase();
    if (itemType && itemType !== 'asset' && itemType !== 'hardware') continue;
    const hwId = idKey(row.item?.id);
    if (!hwId || !assetPkgIdByHardwareId.has(hwId)) continue;
    const actionKind = normalizeActionType(row.action_type);
    if (actionKind === 'other') continue;
    const actId = idKey(row.id);
    if (actId) {
      if (seenActivityIds.has(actId)) continue;
      seenActivityIds.add(actId);
    }
    const at = normalizeSnipeItTimestamp(row.action_date) ?? normalizeSnipeItTimestamp(row.created_at);
    if (!at) continue;
    const list = activityByHardwareId.get(hwId) ?? [];
    list.push({ row, kind: actionKind, at });
    activityByHardwareId.set(hwId, list);
  }
  const compareActivityId = (aRaw: string | number | null | undefined, bRaw: string | number | null | undefined): number => {
    const aId = idKey(aRaw) ?? '';
    const bId = idKey(bRaw) ?? '';
    if (aId === bId) return 0;
    if (/^\d+$/.test(aId) && /^\d+$/.test(bId)) {
      return Number(aId) - Number(bId);
    }
    return aId.localeCompare(bId);
  };
  for (const list of activityByHardwareId.values()) {
    list.sort((a, b) => {
      const aMs = Date.parse(a.at);
      const bMs = Date.parse(b.at);
      if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
        return aMs - bMs;
      }
      if (a.at !== b.at) {
        return a.at < b.at ? -1 : 1;
      }
      const idCmp = compareActivityId(a.row.id, b.row.id);
      if (idCmp !== 0) return idCmp;
      if (a.kind !== b.kind) return a.kind === 'checkout' ? -1 : 1;
      return 0;
    });
  }

  const resolveHolderFields = (
    rawType: string | null | undefined,
    rawTargetId: string | number | null | undefined,
    inlineTarget?: { name?: string | null; email?: string | null; username?: string | null; first_name?: string | null; last_name?: string | null } | null,
  ): {
    holderKind: AmpCheckoutHolderKind;
    contactPkgId?: string | null;
    locationPkgId?: string | null;
    assetPkgId?: string | null;
    orgPkgId?: string | null;
    userEmail?: string | null;
    externalIdentifier?: string | null;
    holderName?: string | null;
    resolvableForOpen: boolean;
  } | null => {
    const kind = normalizeHolderKind(rawType);
    const targetId = idKey(rawTargetId);
    if (!kind) return null;

    if (kind === 'user') {
      const contactPkgId = targetId ? contactPkgIdByUserId.get(targetId) ?? null : null;
      const summary = targetId ? userSummaryById.get(targetId) : undefined;
      const inlineName = decodeSnipeItText(inlineTarget?.name)
        ?? ([decodeSnipeItText(inlineTarget?.first_name), decodeSnipeItText(inlineTarget?.last_name)].filter(Boolean).join(' ') || null);
      const holderName = summary?.name ?? inlineName;
      const email = summary?.email ?? decodeSnipeItText(inlineTarget?.email);
      const username = summary?.username ?? decodeSnipeItText(inlineTarget?.username);

      if (contactPkgId) {
        return {
          holderKind: 'contact',
          contactPkgId,
          externalIdentifier: targetId,
          holderName,
          resolvableForOpen: true,
        };
      }
      const mspStaff = targetId ? mspStaffByUserId.get(targetId) : undefined;
      const inlineMatchesMsp = !mspStaff && Boolean(
        (email && mspUserEmails.has(email.toLowerCase())) ||
        (inlineTarget && isMspStaffUser(inlineTarget as SnipeItUser, mspCompanyIds, mspUserEmails))
      );
      if (mspStaff || inlineMatchesMsp) {
        return {
          holderKind: 'user',
          userEmail: mspStaff?.email ?? email ?? null,
          externalIdentifier: mspStaff?.username ?? username ?? targetId,
          holderName: mspStaff?.name ?? holderName,
          resolvableForOpen: Boolean(mspStaff?.email || mspStaff?.username || email || username || targetId),
        };
      }
      return {
        holderKind: 'contact',
        externalIdentifier: targetId,
        holderName: holderName ?? (targetId ? `Snipe-IT User #${targetId}` : null),
        resolvableForOpen: false,
      };
    }

    if (kind === 'location') {
      const locPkgId = targetId ? locationPkgIdById.get(targetId) ?? null : null;
      const holderName = (targetId ? locationNameById.get(targetId) : null) ?? decodeSnipeItText(inlineTarget?.name);
      return {
        holderKind: 'location',
        locationPkgId: locPkgId,
        externalIdentifier: targetId,
        holderName: holderName ?? (targetId ? `Snipe-IT Location #${targetId}` : null),
        resolvableForOpen: Boolean(locPkgId),
      };
    }

    if (kind === 'asset') {
      const holderAssetPkgId = targetId ? assetPkgIdByHardwareId.get(targetId) ?? null : null;
      const holderName = decodeSnipeItText(inlineTarget?.name)
        ?? (targetId ? decodeSnipeItText(hardwareById.get(targetId)?.name ?? hardwareById.get(targetId)?.asset_tag) : null);
      return {
        holderKind: 'asset',
        assetPkgId: holderAssetPkgId,
        externalIdentifier: targetId,
        holderName: holderName ?? (targetId ? `Snipe-IT Asset #${targetId}` : null),
        resolvableForOpen: Boolean(holderAssetPkgId),
      };
    }

    // kind === 'client'
    const orgPkgId = targetId ? orgPkgIdByCompanyId.get(targetId) ?? null : null;
    const holderName = decodeSnipeItText(inlineTarget?.name);
    return {
      holderKind: 'client',
      orgPkgId,
      externalIdentifier: targetId,
      holderName: holderName ?? (targetId ? `Snipe-IT Company #${targetId}` : null),
      resolvableForOpen: Boolean(orgPkgId),
    };
  };

  // Track which checkout activity rows correspond to currently open checkouts so
  // we never duplicate them as closed history rows.
  const openCheckoutActivityIds = new Set<string>();
  const openCheckoutActivityRows = new Set<SnipeItActivityRow>();
  const nowFallbackIso = toRfc3339Seconds(new Date());

  // 5a. Open checkouts from hardware.assigned_to
  for (const hw of dataset.hardware) {
    const hwId = idKey(hw.id);
    if (!hwId || !hw.assigned_to) continue;
    const assetPkgId = assetPkgIdByHardwareId.get(hwId);
    if (!assetPkgId) continue;

    const assignedType = hw.assigned_to.type ?? 'user';
    const assignedId = idKey(hw.assigned_to.id);
    const holder = resolveHolderFields(assignedType, assignedId, hw.assigned_to);
    if (!holder || !holder.resolvableForOpen) {
      diagnostics.push({
        severity: 'warning',
        code: 'SNIPEIT_OPEN_CHECKOUT_HOLDER_UNRESOLVED',
        message: `Skipped open checkout for asset #${hwId}: holder (${assignedType} #${assignedId ?? 'unknown'}) could not be resolved into an in-package holder or MSP user.`,
        entityType: 'assets',
        entityPackageRecordId: assetPkgId,
      });
      continue;
    }

    // Find latest unmatched checkout activity row for this asset (to carry note and fallback date).
    const events = activityByHardwareId.get(hwId) ?? [];
    let latestOpenEvent: { row: SnipeItActivityRow; at: string } | null = null;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].kind === 'checkin') break;
      if (events[i].kind === 'checkout') {
        latestOpenEvent = { row: events[i].row, at: events[i].at };
        openCheckoutActivityRows.add(events[i].row);
        const actId = idKey(events[i].row.id);
        if (actId) openCheckoutActivityIds.add(actId);
        break;
      }
    }

    const checkedOutAt = normalizeSnipeItTimestamp(hw.last_checkout)
      ?? latestOpenEvent?.at
      ?? normalizeSnipeItTimestamp(hw.updated_at)
      ?? normalizeSnipeItTimestamp(hw.created_at)
      ?? nowFallbackIso;
    const expectedCheckinAt = normalizeSnipeItTimestamp(hw.expected_checkin);
    const checkoutNote = decodeSnipeItText(latestOpenEvent?.row.note);

    const checkoutPkgId = `snipeit-checkout-open-${hwId}`;
    const sourceRecordId = `open:asset:${hwId}`;

    checkouts.push({
      package_record_id: checkoutPkgId,
      source_record_id: sourceRecordId,
      external_identifier_namespace: namespace,
      item_kind: 'asset',
      item_package_record_id: assetPkgId,
      holder_kind: holder.holderKind,
      holder_contact_package_record_id: holder.contactPkgId ?? null,
      holder_location_package_record_id: holder.locationPkgId ?? null,
      holder_asset_package_record_id: holder.assetPkgId ?? null,
      holder_organization_package_record_id: holder.orgPkgId ?? null,
      holder_user_email: holder.userEmail ?? null,
      holder_external_identifier: holder.externalIdentifier ?? null,
      holder_name: holder.holderName ?? null,
      quantity: 1,
      checked_out_at: checkedOutAt,
      expected_checkin_at: expectedCheckinAt,
      checked_in_at: null,
      checkout_note: checkoutNote,
      checkin_note: null,
      is_open: 1,
    });
    pushExtId('checkouts', checkoutPkgId, sourceRecordId);
  }

  // 5b. Closed checkout history stays paired from /api/v1/reports/activity (F083 / F099).
  // Consecutive `checkout` rows without an intervening `checkin` (direct transfers or
  // missing check-in logs) close the earlier stay at the next checkout's timestamp so
  // no historical stay is silently dropped, while never duplicating an open checkout.
  const emittedHistorySourceIds = new Set<string>();
  const emitClosedHistoryStay = (
    hwId: string,
    assetPkgId: string,
    pending: { row: SnipeItActivityRow; at: string },
    rawCheckedInAt: string,
    checkinNote: string | null,
  ) => {
    const checkoutActId = idKey(pending.row.id) ?? `${hwId}-${pending.at}`;
    const sourceRecordId = `history:${checkoutActId}`;
    if (emittedHistorySourceIds.has(sourceRecordId)) return;
    emittedHistorySourceIds.add(sourceRecordId);

    const outMs = Date.parse(pending.at);
    const inMs = Date.parse(rawCheckedInAt);
    const checkedInAt =
      Number.isFinite(outMs) && Number.isFinite(inMs) && inMs < outMs
        ? pending.at
        : rawCheckedInAt;

    const target = pending.row.target;
    const holder = resolveHolderFields(target?.type ?? 'user', target?.id, target) ?? {
      holderKind: 'contact' as const,
      externalIdentifier: idKey(target?.id),
      holderName: decodeSnipeItText(target?.name) ?? 'Historical holder',
      resolvableForOpen: false,
    };
    const checkoutPkgId = `snipeit-checkout-history-${checkoutActId}`;
    checkouts.push({
      package_record_id: checkoutPkgId,
      source_record_id: sourceRecordId,
      external_identifier_namespace: namespace,
      item_kind: 'asset',
      item_package_record_id: assetPkgId,
      holder_kind: holder.holderKind,
      holder_contact_package_record_id: holder.contactPkgId ?? null,
      holder_location_package_record_id: holder.locationPkgId ?? null,
      holder_asset_package_record_id: holder.assetPkgId ?? null,
      holder_organization_package_record_id: holder.orgPkgId ?? null,
      holder_user_email: holder.userEmail ?? null,
      holder_external_identifier: holder.externalIdentifier ?? null,
      holder_name: holder.holderName ?? null,
      quantity: 1,
      checked_out_at: pending.at,
      expected_checkin_at: null,
      checked_in_at: checkedInAt,
      checkout_note: decodeSnipeItText(pending.row.note),
      checkin_note: checkinNote,
      is_open: 0,
    });
    pushExtId('checkouts', checkoutPkgId, sourceRecordId);
  };

  for (const [hwId, events] of activityByHardwareId.entries()) {
    const assetPkgId = assetPkgIdByHardwareId.get(hwId);
    if (!assetPkgId) continue;

    let pendingCheckout: { row: SnipeItActivityRow; at: string } | null = null;
    for (const event of events) {
      if (event.kind === 'checkout') {
        if (pendingCheckout) {
          emitClosedHistoryStay(hwId, assetPkgId, pendingCheckout, event.at, null);
          pendingCheckout = null;
        }
        const actId = idKey(event.row.id);
        if ((actId && openCheckoutActivityIds.has(actId)) || openCheckoutActivityRows.has(event.row)) {
          pendingCheckout = null;
          continue;
        }
        pendingCheckout = { row: event.row, at: event.at };
      } else if (event.kind === 'checkin' && pendingCheckout) {
        emitClosedHistoryStay(
          hwId,
          assetPkgId,
          pendingCheckout,
          event.at,
          decodeSnipeItText(event.row.note),
        );
        pendingCheckout = null;
      }
    }
  }

  const packageDiagnostics: AmpPackageDiagnosticRecord[] = diagnostics.map((diag) => ({
    package_record_id: `snipeit-diag-${++diagSeq}`,
    severity: diag.severity,
    code: diag.code,
    message: diag.message,
    entity_type: diag.entityType ?? null,
    entity_package_record_id: diag.entityPackageRecordId ?? null,
  }));

  const rows: AmpPackageRows = {
    ...(organizations.length > 0 ? { organizations } : {}),
    ...(locations.length > 0 ? { locations } : {}),
    ...(contacts.length > 0 ? { contacts } : {}),
    ...(assets.length > 0 ? { assets } : {}),
    ...(checkouts.length > 0 ? { checkouts } : {}),
    ...(externalIdentifiers.length > 0 ? { external_identifiers: externalIdentifiers } : {}),
    ...(customFieldValues.length > 0 ? { custom_field_values: customFieldValues } : {}),
    ...(packageDiagnostics.length > 0 ? { package_diagnostics: packageDiagnostics } : {}),
  };

  const createdAt = toRfc3339Seconds(new Date());
  const manifest = new AmpPackageBuilder(options.outputPath).write(
    {
      format_version: AMP_FORMAT_VERSION,
      package_id: `snipeit-${randomUUID()}`,
      created_at: createdAt,
      producer_name: CONNECTOR_NAME,
      producer_version: CONNECTOR_VERSION,
      source_system: SOURCE_SYSTEM,
      source_instance_id: namespace,
      export_started_at: createdAt,
      export_completed_at: createdAt,
    },
    rows,
  );

  const validation = validateAmpPackage(options.outputPath);
  if (!validation.valid) {
    throw new AmpConnectorValidationError(
      `snipeit produced a package that fails AMP validation (${validation.diagnostics.length} diagnostic(s)). `
        + `Inspect ${options.outputPath} with "alga-migrate validate".`,
      validation.diagnostics,
    );
  }

  const rowCounts: Record<string, number> = {};
  for (const [table, count] of Object.entries(validation.rowCounts)) {
    if (typeof count === 'number' && count > 0) {
      rowCounts[table] = count;
    }
  }

  return {
    manifest,
    rowCounts,
    diagnostics: diagnostics.map((diag) => ({
      code: diag.code,
      message: diag.message,
      severity: diag.severity,
    })),
  };
}

export const snipeItConnector: AmpConnector = {
  descriptor: snipeItDescriptor,

  async produce(input) {
    if (!input.inputDir?.trim()) throw new Error('snipeit connector requires a non-empty "inputDir".');
    const preDiagnostics: ProducerDiagnostic[] = [];
    const dataset = await loadDatasetFromDir(input.inputDir, preDiagnostics);
    const produced = await produceSnipeItAmpFromDataset(dataset, {
      outputPath: input.outputPath,
      namespace: input.namespace,
      defaultCurrency: input.defaultCurrency,
    });
    return {
      manifest: produced.manifest,
      rowCounts: produced.rowCounts,
      diagnostics: [
        ...preDiagnostics.map((d) => ({ code: d.code, message: d.message, severity: d.severity })),
        ...produced.diagnostics,
      ],
    };
  },
};

/**
 * Convenience helper for direct API pull -> AMP package conversion (ideal for
 * CLI and recorded-fixture / emulator integration tests).
 */
export async function pullAndProduceSnipeItAmp(
  pullOptions: SnipeItPullOptions,
  produceOptions: Omit<SnipeItProduceOptions, 'inputDir'>,
): Promise<{
  pull: Awaited<ReturnType<typeof pullSnipeItFeeds>>;
  produced: Awaited<ReturnType<typeof produceSnipeItAmpFromDataset>>;
}> {
  const pull = await pullSnipeItFeeds(pullOptions);
  const produced = await produceSnipeItAmpFromDataset(pull.data, produceOptions);
  return { pull, produced };
}

export { pullSnipeItFeeds, normalizeSnipeItApiBaseUrl, SnipeItPullError, SNIPEIT_DEFAULT_PAGE_SIZE } from './pull';
export { SNIPEIT_PULL_FEEDS } from './types';
export type {
  SnipeItActivityRow,
  SnipeItCategory,
  SnipeItCompany,
  SnipeItFeedDataset,
  SnipeItFeedName,
  SnipeItHardware,
  SnipeItLocation,
  SnipeItManufacturer,
  SnipeItModel,
  SnipeItProduceOptions,
  SnipeItPullFeedSummary,
  SnipeItPullOptions,
  SnipeItPullResult,
  SnipeItStatusLabel,
  SnipeItSupplier,
  SnipeItUser,
} from './types';
