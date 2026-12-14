import type { Knex } from 'knex';
import { getSecretProviderInstance, type ISecretProvider } from '@alga-psa/core/secrets';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  AssetCheckoutError,
  checkIn,
  checkOut,
} from '@alga-psa/shared/models/assetCheckoutModel';
import type {
  AssetHeldLicenseSeat,
  Checkout,
  CheckoutAcceptanceState,
  CheckoutHolderKind,
  CheckoutItemKind,
  CheckoutSource,
  CheckoutState,
  CheckInLicenseSeatInput,
  CheckOutLicenseSeatInput,
  CreateSoftwareLicenseInput,
  LicenseProductKeyRevealResult,
  LicenseSeatStatusFilter,
  ListSoftwareLicensesFilters,
  SoftwareLicenseListResult,
  SoftwareLicenseSeat,
  SoftwareLicenseView,
  UpdateSoftwareLicenseInput,
} from '@alga-psa/types';
import {
  checkInLicenseSeatSchema,
  checkOutLicenseSeatSchema,
  createSoftwareLicenseSchema,
  licenseSeatStatusFilterSchema,
  licenseUuidSchema,
  listSoftwareLicensesFiltersSchema,
  updateSoftwareLicenseSchema,
} from '../schemas/license.schema';
import { LicenseServiceError } from './errors';
import {
  deleteLicenseProductKey,
  readLicenseProductKeyMetadata,
  readLicenseProductKeyPlaintext,
  writeLicenseProductKey,
  type LicenseProductKeyMetadata,
} from './productKey';

export interface SeatEnrichmentAuthorization {
  /**
   * Optional client-scope narrowing applied in place to the `contacts` query during seat holder enrichment.
   * Returns `void` so an `async` callback never returns a Knex thenable and triggers premature execution.
   */
  applyContactsNarrowing?: (query: Knex.QueryBuilder) => Promise<void>;
  /**
   * Optional record-level visibility predicate applied to `assets` rows during seat holder enrichment.
   */
  isAssetReadable?: (asset: { asset_id: string; client_id?: string | null }) => Promise<boolean>;
}

export interface LicenseServiceOptions {
  secretProvider?: ISecretProvider;
  /**
   * Optional record-level client scope predicate checked whenever a license references a `client_id`.
   * Returns false when the caller cannot access that client; fails closed as `invalid_client`.
   */
  assertClientReadable?: (trx: Knex.Transaction, clientId: string) => Promise<boolean>;
}

export interface ListLicenseSeatsServiceOptions {
  status?: LicenseSeatStatusFilter;
  enrichmentAuth?: SeatEnrichmentAuthorization;
}

export interface CheckOutLicenseSeatServiceOptions {
  actorUserId?: string | null;
  defaultSource?: CheckoutSource;
  /**
   * Optional record-level visibility predicate for `holder.kind === 'asset'`.
   * Returns false when the caller cannot read the holder asset; fails closed as `holder_not_found`.
   */
  assertAssetHolderReadable?: (trx: Knex.Transaction, assetId: string) => Promise<boolean>;
  enrichmentAuth?: SeatEnrichmentAuthorization;
}

export interface CheckInLicenseSeatServiceOptions {
  actorUserId?: string | null;
  enrichmentAuth?: SeatEnrichmentAuthorization;
}

async function resolveSecretProvider(options?: LicenseServiceOptions): Promise<ISecretProvider> {
  if (options?.secretProvider) {
    return options.secretProvider;
  }
  return getSecretProviderInstance();
}

function assertValidLicenseId(licenseId: string): string {
  const parsed = licenseUuidSchema.safeParse(typeof licenseId === 'string' ? licenseId.trim() : '');
  if (!parsed.success) {
    throw new LicenseServiceError('invalid_license_id', 'License ID must be a valid UUID');
  }
  return parsed.data;
}

function assertValidCheckoutId(checkoutId: string): string {
  const parsed = licenseUuidSchema.safeParse(typeof checkoutId === 'string' ? checkoutId.trim() : '');
  if (!parsed.success) {
    throw new AssetCheckoutError('checkout_not_found', 'Checkout ID must be a valid UUID');
  }
  return parsed.data;
}

function toIsoRequired(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : value;
  }
  return new Date().toISOString();
}

function toIsoOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : trimmed;
  }
  return null;
}

function formatUserDisplayName(row: {
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
}): string | null {
  const fullName = [row.first_name, row.last_name]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ');
  if (fullName) return fullName;
  const username = typeof row.username === 'string' ? row.username.trim() : '';
  return username || null;
}

function mapCheckoutRow(row: any): Checkout {
  return {
    tenant: row.tenant,
    checkout_id: row.checkout_id,
    item_kind: row.item_kind as CheckoutItemKind,
    item_id: row.item_id,
    quantity: Number(row.quantity ?? 1),
    holder_kind: row.holder_kind as CheckoutHolderKind,
    holder_id: row.holder_id,
    client_id: row.client_id,
    checked_out_at: toIsoRequired(row.checked_out_at),
    checked_out_by: row.checked_out_by ?? null,
    expected_checkin_at: toIsoOrNull(row.expected_checkin_at),
    checked_in_at: toIsoOrNull(row.checked_in_at),
    checked_in_by: row.checked_in_by ?? null,
    checkout_note: row.checkout_note ?? null,
    checkin_note: row.checkin_note ?? null,
    source: row.source as CheckoutSource,
    state: row.state as CheckoutState,
    requested_by: row.requested_by ?? null,
    approved_by: row.approved_by ?? null,
    approved_at: toIsoOrNull(row.approved_at),
    rejection_note: row.rejection_note ?? null,
    acceptance_state: (row.acceptance_state ?? 'not_required') as CheckoutAcceptanceState,
    acceptance_request_id: row.acceptance_request_id ?? null,
    origin_stock_location_id: row.origin_stock_location_id ?? null,
    checkin_requested_by: row.checkin_requested_by ?? null,
    checkin_requested_at: toIsoOrNull(row.checkin_requested_at),
  };
}

function mapLicenseRow(
  row: any,
  seatsUsed: number,
  keyMetadata: LicenseProductKeyMetadata,
): SoftwareLicenseView {
  const seats = Number(row.seats);
  const used = Math.max(0, Number(seatsUsed));
  return {
    tenant: row.tenant,
    license_id: row.license_id,
    name: row.name,
    client_id: row.client_id ?? null,
    software_id: row.software_id ?? null,
    manufacturer: row.manufacturer ?? null,
    vendor_id: row.vendor_id ?? null,
    seats,
    licensed_to_name: row.licensed_to_name ?? null,
    licensed_to_email: row.licensed_to_email ?? null,
    purchase_date: toIsoOrNull(row.purchase_date),
    purchase_cost: row.purchase_cost == null ? null : Number(row.purchase_cost),
    purchase_cost_currency: row.purchase_cost_currency ?? null,
    order_number: row.order_number ?? null,
    expiration_date: toIsoOrNull(row.expiration_date),
    termination_date: toIsoOrNull(row.termination_date),
    notes: row.notes ?? null,
    reassignable: Boolean(row.reassignable),
    requires_acceptance: Boolean(row.requires_acceptance),
    created_at: toIsoRequired(row.created_at),
    updated_at: toIsoRequired(row.updated_at),
    seats_used: used,
    seats_available: Math.max(0, seats - used),
    has_product_key: keyMetadata.has_product_key,
    product_key_masked: keyMetadata.product_key_masked,
    client_name: typeof row.client_name === 'string' && row.client_name.trim() ? row.client_name : null,
    software_name: typeof row.software_name === 'string' && row.software_name.trim() ? row.software_name : null,
    vendor_name: typeof row.vendor_name === 'string' && row.vendor_name.trim() ? row.vendor_name : null,
  };
}

function buildJoinedLicenseQuery(conn: Knex | Knex.Transaction, tenant: string): Knex.QueryBuilder {
  const db = tenantDb(conn, tenant);
  const query = db.table('software_licenses as sl');
  db.tenantJoin(query, 'clients as c', 'c.client_id', 'sl.client_id', {
    type: 'left',
    rootTenantColumn: 'sl.tenant',
  });
  db.tenantJoin(query, 'software_catalog as sc', 'sc.software_id', 'sl.software_id', {
    type: 'left',
    rootTenantColumn: 'sl.tenant',
  });
  db.tenantJoin(query, 'vendors as v', 'v.vendor_id', 'sl.vendor_id', {
    type: 'left',
    rootTenantColumn: 'sl.tenant',
  });
  return query;
}

const JOINED_LICENSE_SELECT = [
  'sl.tenant',
  'sl.license_id',
  'sl.name',
  'sl.client_id',
  'sl.software_id',
  'sl.manufacturer',
  'sl.vendor_id',
  'sl.seats',
  'sl.licensed_to_name',
  'sl.licensed_to_email',
  'sl.purchase_date',
  'sl.purchase_cost',
  'sl.purchase_cost_currency',
  'sl.order_number',
  'sl.expiration_date',
  'sl.termination_date',
  'sl.notes',
  'sl.reassignable',
  'sl.requires_acceptance',
  'sl.created_at',
  'sl.updated_at',
  'c.client_name as client_name',
  'sc.name as software_name',
  'v.vendor_name as vendor_name',
] as const;

async function countOpenSeatsByLicenseIds(
  conn: Knex | Knex.Transaction,
  tenant: string,
  licenseIds: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (licenseIds.length === 0) {
    return counts;
  }

  const rows = await tenantDb(conn, tenant)
    .table('checkouts')
    .where({ item_kind: 'license', state: 'open' })
    .whereNull('checked_in_at')
    .whereIn('item_id', licenseIds)
    .groupBy('item_id')
    .select('item_id')
    .sum({ used_seats: 'quantity' });

  for (const row of rows) {
    counts.set(row.item_id, Number(row.used_seats ?? 0));
  }
  return counts;
}

async function countOpenSeatsForLicense(
  conn: Knex | Knex.Transaction,
  tenant: string,
  licenseId: string,
): Promise<number> {
  const row = await tenantDb(conn, tenant)
    .table('checkouts')
    .where({ item_kind: 'license', item_id: licenseId, state: 'open' })
    .whereNull('checked_in_at')
    .sum<{ used_seats: string | number | null }>('quantity as used_seats')
    .first();

  return Number(row?.used_seats ?? 0);
}

async function validateForeignReferences(
  trx: Knex.Transaction,
  tenant: string,
  refs: {
    client_id?: string | null;
    software_id?: string | null;
    vendor_id?: string | null;
  },
  assertClientReadable?: (trx: Knex.Transaction, clientId: string) => Promise<boolean>,
): Promise<void> {
  const db = tenantDb(trx, tenant);

  if (refs.client_id) {
    const client = await db
      .table('clients')
      .where({ client_id: refs.client_id })
      .first('client_id');
    if (!client) {
      throw new LicenseServiceError('invalid_client', `Client "${refs.client_id}" not found`);
    }
    if (assertClientReadable && !(await assertClientReadable(trx, refs.client_id))) {
      throw new LicenseServiceError('invalid_client', `Client "${refs.client_id}" not found`);
    }
  }

  if (refs.software_id) {
    const software = await db
      .table('software_catalog')
      .where({ software_id: refs.software_id })
      .first('software_id');
    if (!software) {
      throw new LicenseServiceError('invalid_software', `Software "${refs.software_id}" not found`);
    }
  }

  if (refs.vendor_id) {
    const vendor = await db
      .table('vendors')
      .where({ vendor_id: refs.vendor_id })
      .first('vendor_id');
    if (!vendor) {
      throw new LicenseServiceError('invalid_vendor', `Vendor "${refs.vendor_id}" not found`);
    }
  }
}

async function enrichLicenseSeats(
  conn: Knex | Knex.Transaction,
  tenant: string,
  checkouts: Checkout[],
  enrichmentAuth?: SeatEnrichmentAuthorization,
): Promise<SoftwareLicenseSeat[]> {
  if (checkouts.length === 0) {
    return [];
  }

  const db = tenantDb(conn, tenant);
  const contactIds = new Set<string>();
  const userIds = new Set<string>();
  const assetIds = new Set<string>();

  for (const checkout of checkouts) {
    if (checkout.holder_kind === 'contact') contactIds.add(checkout.holder_id);
    else if (checkout.holder_kind === 'user') userIds.add(checkout.holder_id);
    else if (checkout.holder_kind === 'asset') assetIds.add(checkout.holder_id);

    if (checkout.checked_out_by) userIds.add(checkout.checked_out_by);
    if (checkout.checked_in_by) userIds.add(checkout.checked_in_by);
  }

  type ContactSeatRow = { contact_name_id: string; full_name: string | null; email: string | null };
  type UserSeatRow = {
    user_id: string;
    first_name: string | null;
    last_name: string | null;
    username: string | null;
    email: string | null;
  };
  type AssetSeatRow = { asset_id: string; client_id: string | null; name: string | null; asset_tag: string | null };

  const loadContacts = async (): Promise<ContactSeatRow[]> => {
    if (contactIds.size === 0) {
      return [];
    }
    const query = db
      .table('contacts')
      .whereIn('contact_name_id', Array.from(contactIds));
    if (enrichmentAuth?.applyContactsNarrowing) {
      await enrichmentAuth.applyContactsNarrowing(query);
    }
    return query.select<ContactSeatRow[]>('contact_name_id', 'full_name', 'email');
  };

  const loadAssets = async (): Promise<AssetSeatRow[]> => {
    if (assetIds.size === 0) {
      return [];
    }
    const rows = await db
      .table('assets')
      .whereIn('asset_id', Array.from(assetIds))
      .select<AssetSeatRow[]>('asset_id', 'client_id', 'name', 'asset_tag');
    if (!enrichmentAuth?.isAssetReadable) {
      return rows;
    }
    const allowed: AssetSeatRow[] = [];
    for (const row of rows) {
      if (await enrichmentAuth.isAssetReadable(row)) {
        allowed.push(row);
      }
    }
    return allowed;
  };

  const [contacts, users, assets]: [ContactSeatRow[], UserSeatRow[], AssetSeatRow[]] = await Promise.all([
    loadContacts(),
    userIds.size > 0
      ? db
          .table('users')
          .whereIn('user_id', Array.from(userIds))
          .select<UserSeatRow[]>('user_id', 'first_name', 'last_name', 'username', 'email')
      : Promise.resolve<UserSeatRow[]>([]),
    loadAssets(),
  ]);

  const contactById = new Map<string, ContactSeatRow>();
  for (const row of contacts) {
    contactById.set(row.contact_name_id, row);
  }
  const userById = new Map<string, UserSeatRow>();
  for (const row of users) {
    userById.set(row.user_id, row);
  }
  const assetById = new Map<string, AssetSeatRow>();
  for (const row of assets) {
    assetById.set(row.asset_id, row);
  }

  return checkouts.map((checkout) => {
    let holderName: string | null = null;
    let holderEmail: string | null = null;

    if (checkout.holder_kind === 'contact') {
      const contact = contactById.get(checkout.holder_id);
      holderName = contact?.full_name?.trim() || null;
      holderEmail = contact?.email?.trim() || null;
    } else if (checkout.holder_kind === 'user') {
      const user = userById.get(checkout.holder_id);
      holderName = user ? formatUserDisplayName(user) : null;
      holderEmail = user?.email?.trim() || null;
    } else if (checkout.holder_kind === 'asset') {
      const asset = assetById.get(checkout.holder_id);
      holderName = asset?.name?.trim() || asset?.asset_tag?.trim() || null;
    }

    const checkedOutByUser = checkout.checked_out_by ? userById.get(checkout.checked_out_by) : undefined;
    const checkedInByUser = checkout.checked_in_by ? userById.get(checkout.checked_in_by) : undefined;

    return {
      ...checkout,
      holder_name: holderName,
      holder_email: holderEmail,
      checked_out_by_name: checkedOutByUser ? formatUserDisplayName(checkedOutByUser) : null,
      checked_in_by_name: checkedInByUser ? formatUserDisplayName(checkedInByUser) : null,
    };
  });
}

export async function listLicensesService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  filters: ListSoftwareLicensesFilters = {},
  options?: LicenseServiceOptions,
): Promise<SoftwareLicenseListResult> {
  const parsed = listSoftwareLicensesFiltersSchema.parse(filters);
  const secretProvider = await resolveSecretProvider(options);

  const applyFilters = (query: Knex.QueryBuilder) => {
    if (parsed.client_id) {
      query.where('sl.client_id', parsed.client_id);
    }
    if (parsed.software_id) {
      query.where('sl.software_id', parsed.software_id);
    }
    if (parsed.vendor_id) {
      query.where('sl.vendor_id', parsed.vendor_id);
    }
    if (parsed.reassignable !== undefined) {
      query.where('sl.reassignable', parsed.reassignable);
    }
    if (parsed.search) {
      const escaped = parsed.search.replace(/[%_\\]/g, (match) => `\\${match}`);
      const pattern = `%${escaped}%`;
      query.where((qb) => {
        qb.whereILike('sl.name', pattern)
          .orWhereILike('sl.manufacturer', pattern)
          .orWhereILike('sl.order_number', pattern)
          .orWhereILike('sl.licensed_to_name', pattern)
          .orWhereILike('sl.licensed_to_email', pattern)
          .orWhereILike('c.client_name', pattern)
          .orWhereILike('sc.name', pattern)
          .orWhereILike('v.vendor_name', pattern);
      });
    }
    return query;
  };

  const countQuery = applyFilters(buildJoinedLicenseQuery(knex, tenant));
  const countRow = await countQuery.count<{ total: string | number }>('sl.license_id as total').first();
  const total = Number(countRow?.total ?? 0);

  const offset = (parsed.page - 1) * parsed.limit;
  const rows = total > 0
    ? await applyFilters(buildJoinedLicenseQuery(knex, tenant))
        .select(...JOINED_LICENSE_SELECT)
        .orderBy('sl.created_at', 'desc')
        .orderBy('sl.license_id', 'desc')
        .limit(parsed.limit)
        .offset(offset)
    : [];

  const licenseIds: string[] = rows.map((row: any) => String(row.license_id));
  const [seatsUsedMap, keyMetadataList] = await Promise.all([
    countOpenSeatsByLicenseIds(knex, tenant, licenseIds),
    Promise.all(
      licenseIds.map((licenseId: string) => readLicenseProductKeyMetadata(secretProvider, tenant, licenseId)),
    ),
  ]);

  const licenses = rows.map((row: any, index: number) =>
    mapLicenseRow(row, seatsUsedMap.get(row.license_id) ?? 0, keyMetadataList[index]),
  );

  return {
    licenses,
    total,
    page: parsed.page,
    limit: parsed.limit,
  };
}

export async function getLicenseService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  licenseId: string,
  options?: LicenseServiceOptions,
): Promise<SoftwareLicenseView> {
  const validId = assertValidLicenseId(licenseId);
  const secretProvider = await resolveSecretProvider(options);

  const row = await buildJoinedLicenseQuery(knex, tenant)
    .where('sl.license_id', validId)
    .select(...JOINED_LICENSE_SELECT)
    .first();

  if (!row) {
    throw new LicenseServiceError('license_not_found', `License "${validId}" not found`);
  }

  const [seatsUsed, keyMetadata] = await Promise.all([
    countOpenSeatsForLicense(knex, tenant, validId),
    readLicenseProductKeyMetadata(secretProvider, tenant, validId),
  ]);

  return mapLicenseRow(row, seatsUsed, keyMetadata);
}

export async function createLicenseService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  input: CreateSoftwareLicenseInput,
  options?: LicenseServiceOptions,
): Promise<SoftwareLicenseView> {
  const parsed = createSoftwareLicenseSchema.parse(input);
  const secretProvider = await resolveSecretProvider(options);

  let createdLicenseId: string | null = null;
  let wroteSecret = false;

  try {
    createdLicenseId = await withTransaction(knex, async (trx) => {
      await validateForeignReferences(
        trx,
        tenant,
        {
          client_id: parsed.client_id ?? null,
          software_id: parsed.software_id ?? null,
          vendor_id: parsed.vendor_id ?? null,
        },
        options?.assertClientReadable,
      );

      const [inserted] = await tenantDb(trx, tenant)
        .table('software_licenses')
        .insert({
          tenant,
          name: parsed.name,
          client_id: parsed.client_id ?? null,
          software_id: parsed.software_id ?? null,
          manufacturer: parsed.manufacturer ?? null,
          vendor_id: parsed.vendor_id ?? null,
          seats: parsed.seats,
          licensed_to_name: parsed.licensed_to_name ?? null,
          licensed_to_email: parsed.licensed_to_email ?? null,
          purchase_date: parsed.purchase_date ?? null,
          purchase_cost: parsed.purchase_cost ?? null,
          purchase_cost_currency: parsed.purchase_cost_currency ?? null,
          order_number: parsed.order_number ?? null,
          expiration_date: parsed.expiration_date ?? null,
          termination_date: parsed.termination_date ?? null,
          notes: parsed.notes ?? null,
          reassignable: parsed.reassignable,
          requires_acceptance: parsed.requires_acceptance,
        })
        .returning('license_id');

      const licenseId = String(inserted.license_id);
      createdLicenseId = licenseId;
      if (parsed.product_key) {
        await writeLicenseProductKey(secretProvider, tenant, licenseId, parsed.product_key);
        wroteSecret = true;
      }

      return licenseId;
    });
  } catch (error) {
    if (wroteSecret && createdLicenseId) {
      await deleteLicenseProductKey(secretProvider, tenant, createdLicenseId).catch(() => undefined);
    }
    throw error;
  }

  return getLicenseService(knex, tenant, createdLicenseId, { secretProvider });
}

export async function updateLicenseService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  licenseId: string,
  input: UpdateSoftwareLicenseInput,
  options?: LicenseServiceOptions,
): Promise<SoftwareLicenseView> {
  const validId = assertValidLicenseId(licenseId);
  const parsed = updateSoftwareLicenseSchema.parse(input);
  const secretProvider = await resolveSecretProvider(options);

  await withTransaction(knex, async (trx) => {
    const existing = await tenantDb(trx, tenant)
      .table('software_licenses')
      .where({ license_id: validId })
      .forUpdate()
      .first<{
        license_id: string;
        client_id: string | null;
        seats: number;
      }>('license_id', 'client_id', 'seats');

    if (!existing) {
      throw new LicenseServiceError('license_not_found', `License "${validId}" not found`);
    }

    const seatsUsed = await countOpenSeatsForLicense(trx, tenant, validId);

    if (parsed.seats !== undefined && parsed.seats < seatsUsed) {
      throw new LicenseServiceError(
        'seats_below_used',
        `Cannot reduce seat count to ${parsed.seats} while ${seatsUsed} seat(s) are currently checked out`,
      );
    }

    if (
      parsed.client_id !== undefined
      && parsed.client_id !== existing.client_id
      && seatsUsed > 0
    ) {
      throw new LicenseServiceError(
        'client_change_with_open_seats',
        'Cannot change the owning client of a license while seats are currently checked out',
      );
    }

    await validateForeignReferences(
      trx,
      tenant,
      {
        client_id: parsed.client_id ?? null,
        software_id: parsed.software_id ?? null,
        vendor_id: parsed.vendor_id ?? null,
      },
      options?.assertClientReadable,
    );

    const patch: Record<string, unknown> = {};
    if (parsed.name !== undefined) patch.name = parsed.name;
    if (parsed.client_id !== undefined) patch.client_id = parsed.client_id;
    if (parsed.software_id !== undefined) patch.software_id = parsed.software_id;
    if (parsed.manufacturer !== undefined) patch.manufacturer = parsed.manufacturer;
    if (parsed.vendor_id !== undefined) patch.vendor_id = parsed.vendor_id;
    if (parsed.seats !== undefined) patch.seats = parsed.seats;
    if (parsed.licensed_to_name !== undefined) patch.licensed_to_name = parsed.licensed_to_name;
    if (parsed.licensed_to_email !== undefined) patch.licensed_to_email = parsed.licensed_to_email;
    if (parsed.purchase_date !== undefined) patch.purchase_date = parsed.purchase_date;
    if (parsed.purchase_cost !== undefined) patch.purchase_cost = parsed.purchase_cost;
    if (parsed.purchase_cost_currency !== undefined) patch.purchase_cost_currency = parsed.purchase_cost_currency;
    if (parsed.order_number !== undefined) patch.order_number = parsed.order_number;
    if (parsed.expiration_date !== undefined) patch.expiration_date = parsed.expiration_date;
    if (parsed.termination_date !== undefined) patch.termination_date = parsed.termination_date;
    if (parsed.notes !== undefined) patch.notes = parsed.notes;
    if (parsed.reassignable !== undefined) patch.reassignable = parsed.reassignable;
    if (parsed.requires_acceptance !== undefined) patch.requires_acceptance = parsed.requires_acceptance;

    patch.updated_at = trx.fn.now();

    await tenantDb(trx, tenant)
      .table('software_licenses')
      .where({ license_id: validId })
      .update(patch);

    if (parsed.product_key !== undefined) {
      if (parsed.product_key === null) {
        await deleteLicenseProductKey(secretProvider, tenant, validId);
      } else {
        await writeLicenseProductKey(secretProvider, tenant, validId, parsed.product_key);
      }
    }
  });

  return getLicenseService(knex, tenant, validId, { secretProvider });
}

export async function deleteLicenseService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  licenseId: string,
  options?: LicenseServiceOptions,
): Promise<{ deleted: true; license_id: string }> {
  const validId = assertValidLicenseId(licenseId);
  const secretProvider = await resolveSecretProvider(options);

  await withTransaction(knex, async (trx) => {
    const existing = await tenantDb(trx, tenant)
      .table('software_licenses')
      .where({ license_id: validId })
      .forUpdate()
      .first('license_id');

    if (!existing) {
      throw new LicenseServiceError('license_not_found', `License "${validId}" not found`);
    }

    const seatsUsed = await countOpenSeatsForLicense(trx, tenant, validId);
    if (seatsUsed > 0) {
      throw new LicenseServiceError(
        'license_has_open_seats',
        `Cannot delete license "${validId}" while ${seatsUsed} seat(s) are currently checked out`,
      );
    }

    await tenantDb(trx, tenant)
      .table('software_licenses')
      .where({ license_id: validId })
      .del();
  });

  await deleteLicenseProductKey(secretProvider, tenant, validId);

  return {
    deleted: true,
    license_id: validId,
  };
}

export async function revealLicenseProductKeyService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  licenseId: string,
  options?: LicenseServiceOptions,
): Promise<LicenseProductKeyRevealResult> {
  const validId = assertValidLicenseId(licenseId);
  const secretProvider = await resolveSecretProvider(options);

  const existing = await tenantDb(knex, tenant)
    .table('software_licenses')
    .where({ license_id: validId })
    .first('license_id');

  if (!existing) {
    throw new LicenseServiceError('license_not_found', `License "${validId}" not found`);
  }

  const productKey = await readLicenseProductKeyPlaintext(secretProvider, tenant, validId);
  return {
    license_id: validId,
    product_key: productKey,
  };
}

export async function listLicenseSeatsService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  licenseId: string,
  options?: ListLicenseSeatsServiceOptions,
): Promise<SoftwareLicenseSeat[]> {
  const validId = assertValidLicenseId(licenseId);
  const status = licenseSeatStatusFilterSchema.parse(options?.status);

  const existing = await tenantDb(knex, tenant)
    .table('software_licenses')
    .where({ license_id: validId })
    .first('license_id');

  if (!existing) {
    throw new LicenseServiceError('license_not_found', `License "${validId}" not found`);
  }

  const query = tenantDb(knex, tenant)
    .table('checkouts')
    .where({ item_kind: 'license', item_id: validId });

  if (status === 'open') {
    query.where({ state: 'open' }).whereNull('checked_in_at');
  } else if (status === 'closed') {
    query.where((qb) => {
      qb.where({ state: 'closed' }).orWhereNotNull('checked_in_at');
    });
  }

  const rows = await query
    .orderBy('checked_out_at', 'desc')
    .orderBy('checkout_id', 'desc')
    .select('*');

  const checkouts = rows.map(mapCheckoutRow);
  return enrichLicenseSeats(knex, tenant, checkouts, options?.enrichmentAuth);
}

export async function checkOutLicenseSeatService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  licenseId: string,
  input: CheckOutLicenseSeatInput,
  options?: CheckOutLicenseSeatServiceOptions,
): Promise<SoftwareLicenseSeat> {
  const validLicenseId = assertValidLicenseId(licenseId);
  const parsed = checkOutLicenseSeatSchema.parse(input);

  const checkout = await withTransaction(knex, async (trx) => {
    if (parsed.holder.kind === 'asset' && options?.assertAssetHolderReadable) {
      const readable = await options.assertAssetHolderReadable(trx, parsed.holder.id);
      if (!readable) {
        throw new AssetCheckoutError('holder_not_found', `Asset holder "${parsed.holder.id}" not found`);
      }
    }

    const result = await checkOut(
      trx,
      tenant,
      { kind: 'license', id: validLicenseId },
      parsed.holder,
      {
        actorUserId: options?.actorUserId ?? null,
        source: (parsed.source ?? options?.defaultSource ?? 'manual') as CheckoutSource,
        note: parsed.checkout_note ?? null,
        expectedCheckinAt: parsed.expected_checkin_at ?? null,
      },
    );

    return result.checkout;
  });

  const [enriched] = await enrichLicenseSeats(knex, tenant, [checkout], options?.enrichmentAuth);
  return enriched;
}

export async function checkInLicenseSeatService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  licenseId: string,
  checkoutId: string,
  input?: CheckInLicenseSeatInput,
  options?: CheckInLicenseSeatServiceOptions,
): Promise<SoftwareLicenseSeat> {
  const validLicenseId = assertValidLicenseId(licenseId);
  const validCheckoutId = assertValidCheckoutId(checkoutId);
  const parsed = checkInLicenseSeatSchema.parse(input ?? {});

  const checkout = await withTransaction(knex, async (trx) => {
    const existingLicense = await tenantDb(trx, tenant)
      .table('software_licenses')
      .where({ license_id: validLicenseId })
      .first('license_id');

    if (!existingLicense) {
      throw new LicenseServiceError('license_not_found', `License "${validLicenseId}" not found`);
    }

    const matchingCheckout = await tenantDb(trx, tenant)
      .table('checkouts')
      .where({
        checkout_id: validCheckoutId,
        item_kind: 'license',
        item_id: validLicenseId,
      })
      .first('checkout_id');

    if (!matchingCheckout) {
      throw new AssetCheckoutError(
        'checkout_not_found',
        `Checkout "${validCheckoutId}" not found for license "${validLicenseId}"`,
      );
    }

    const result = await checkIn(trx, tenant, validCheckoutId, {
      actorUserId: options?.actorUserId ?? null,
      note: parsed.checkin_note ?? null,
    });

    return result.checkout;
  });

  const [enriched] = await enrichLicenseSeats(knex, tenant, [checkout], options?.enrichmentAuth);
  return enriched;
}

/**
 * Open license seats held by one asset (holder_kind='asset'), newest first.
 * Callers must have already authorized read access to the asset itself.
 */
export async function listOpenLicenseSeatsForAssetService(
  knex: Knex | Knex.Transaction,
  tenant: string,
  assetId: string,
): Promise<AssetHeldLicenseSeat[]> {
  const validAssetId = licenseUuidSchema.parse(assetId);
  const db = tenantDb(knex, tenant);
  const query = db.table('checkouts as co');
  db.tenantJoin(query, 'software_licenses as sl', 'sl.license_id', 'co.item_id', {
    type: 'inner',
    rootTenantColumn: 'co.tenant',
  });
  const rows = await query
    .where({
      'co.item_kind': 'license',
      'co.holder_kind': 'asset',
      'co.holder_id': validAssetId,
      'co.state': 'open',
    })
    .whereNull('co.checked_in_at')
    .orderBy('co.checked_out_at', 'desc')
    .orderBy('co.checkout_id', 'desc')
    .select(
      'co.checkout_id',
      'co.item_id as license_id',
      'co.checked_out_at',
      'co.expected_checkin_at',
      'sl.name as license_name',
      'sl.reassignable',
    );

  return rows.map((row: any) => ({
    checkout_id: row.checkout_id,
    license_id: row.license_id,
    license_name: row.license_name,
    reassignable: Boolean(row.reassignable),
    checked_out_at: toIsoRequired(row.checked_out_at),
    expected_checkin_at: toIsoOrNull(row.expected_checkin_at),
  }));
}
