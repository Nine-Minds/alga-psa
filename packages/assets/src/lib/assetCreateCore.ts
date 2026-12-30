import { CreateAssetInput, CreateAssetRequest, Asset, AssetRelationship, AssetAssignmentSource, WorkstationAsset, NetworkDeviceAsset, ServerAsset, MobileDeviceAsset, PrinterAsset } from '@alga-psa/types';
import { validateData } from '@alga-psa/validation';
import { assetSchema, createAssetSchema, assetRelationshipSchema } from './schemas/asset.schema';
import { formatClientLocation, type ClientLocationLike } from './formatClientLocation';
import { tenantDb } from '@alga-psa/db';
import { Knex } from 'knex';
import { EXTENSION_TABLE_BY_ASSET_TYPE, attributeValidationError } from './assetTypeAttributes';
import { resolveWritableAssetType, validateAttributesForWrite, serializeAttributesForInsert } from './assetAttributeWrites';
import { validateAssetStatusSlug } from './assetStatusRegistry';
import { assetColumnsOpenTo, type AssetAuthUser as SharedAssetAuthUser } from './assetReadAuthorization';
import { setAssetAssignee } from './assetAssignment';
import { prepareAssetIdentity } from './assetNumbering';
import { getAuthorizedAssetGroupSummary, getAssetGroupSummary } from './assetGroups';
import { assertBillingProfileForClient } from '@alga-psa/shared/models/assetBillingProfileModel';
import { ASSET_CONTACT_UNAVAILABLE_MESSAGE, ASSET_VENDOR_UNAVAILABLE_MESSAGE } from './assetValidationMessages';
import { getAssetImportSources } from './assetImportSources';
import { hydrateAssetIdentityDetails } from './assetIdentityDerivation';
import { resolveEffectiveAssetClientIdForWrite } from './tenantOwnClient';

export type AssetExtensionType = WorkstationAsset | NetworkDeviceAsset | ServerAsset | MobileDeviceAsset | PrinterAsset;

export function tenantScopedTable(
    conn: Knex | Knex.Transaction,
    table: string,
    tenant: string,
): Knex.QueryBuilder {
    return tenantDb(conn, tenant).table(table);
}

export type AssetLocationRow = ClientLocationLike & { location_id: string };

export async function resolveValidatedAssetLocation(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string,
    locationId: string | null | undefined
): Promise<{ location_id: string | null; location?: string } | undefined> {
    if (locationId === undefined) {
        return undefined;
    }

    if (locationId === null) {
        return { location_id: null };
    }

    const location = await tenantScopedTable(trx, 'client_locations', tenant)
        .where({
            client_id: clientId,
            location_id: locationId,
            is_active: true,
        })
        .first<AssetLocationRow>();

    if (!location) {
        throw new Error('Selected location is not available for this client');
    }

    return {
        location_id: location.location_id,
        location: formatClientLocation(location),
    };
}

/**
 * Validates the contact an asset is assigned to. The contact must exist in the
 * tenant, belong to the asset's (effective) client and be a real person, not a
 * shared mailbox. `undefined` means "not provided" and `null` clears.
 */
export async function resolveValidatedAssetContact(
    trx: Knex.Transaction,
    tenant: string,
    clientId: string,
    contactNameId: string | null | undefined
): Promise<{ contact_name_id: string | null } | undefined> {
    if (contactNameId === undefined) {
        return undefined;
    }

    if (contactNameId === null) {
        return { contact_name_id: null };
    }

    const contact = await tenantScopedTable(trx, 'contacts', tenant)
        .where({
            contact_name_id: contactNameId,
            client_id: clientId,
        })
        .whereNot({ contact_kind: 'shared_mailbox' })
        .first<{ contact_name_id: string }>('contact_name_id');

    if (!contact) {
        throw new Error(ASSET_CONTACT_UNAVAILABLE_MESSAGE);
    }

    return { contact_name_id: contact.contact_name_id };
}

/**
 * FR-B3: `assets.status` must hold the slug of an active tenant status. An
 * archived status is accepted only when it is the value the asset already
 * carries, so a device left on a retired status stays editable.
 */
export async function assertValidAssetStatus(
    trx: Knex.Transaction,
    tenant: string,
    slug: string,
    storedSlug?: string | null
): Promise<void> {
    const result = await validateAssetStatusSlug(trx, tenant, slug, storedSlug);
    if (!result.ok) {
        const { error } = result as Extract<typeof result, { ok: false }>;
        throw new Error(JSON.stringify({
            kind: 'validation',
            issues: [{ code: error.code, path: ['status'], message: error.message }],
        }));
    }
}

/** Free-text asset field: blank means "cleared", not "empty string". */
export function trimToNull(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
}

/**
 * Validates the supplier an asset was bought from. Suppliers are the inventory
 * `vendors` rows, so the id must exist in the tenant. `undefined` means "not
 * provided" and `null` clears.
 */
export async function resolveValidatedAssetVendor(
    trx: Knex.Transaction,
    tenant: string,
    vendorId: string | null | undefined
): Promise<{ vendor_id: string | null } | undefined> {
    if (vendorId === undefined) {
        return undefined;
    }

    if (vendorId === null) {
        return { vendor_id: null };
    }

    const vendor = await tenantScopedTable(trx, 'vendors', tenant)
        .where({ vendor_id: vendorId })
        .first<{ vendor_id: string }>('vendor_id');

    if (!vendor) {
        throw new Error(ASSET_VENDOR_UNAVAILABLE_MESSAGE);
    }

    return { vendor_id: vendor.vendor_id };
}

/** Tenant default currency for a purchase cost written without one. */
export async function resolveTenantDefaultCurrency(trx: Knex.Transaction, tenant: string): Promise<string> {
    const settings = await tenantScopedTable(trx, 'default_billing_settings', tenant)
        .first<{ default_currency_code?: string | null }>('default_currency_code');
    return settings?.default_currency_code || 'USD';
}

/**
 * Purchase cost and its currency travel together: a cost written without a
 * currency falls back to the tenant default, and clearing the cost clears the
 * currency with it.
 */
export async function applyPurchaseCostCurrency(
    trx: Knex.Transaction,
    tenant: string,
    candidate: Record<string, unknown>,
    storedCurrency?: string | null
): Promise<void> {
    const costProvided = Object.prototype.hasOwnProperty.call(candidate, 'purchase_cost');
    if (!costProvided) return;

    if (candidate.purchase_cost === null) {
        candidate.purchase_cost_currency = null;
        return;
    }

    const currency = candidate.purchase_cost_currency ?? storedCurrency ?? null;
    candidate.purchase_cost_currency = currency || (await resolveTenantDefaultCurrency(trx, tenant));
}

// Subject and record resolution live in ../lib/assetReadAuthorization (shared with the label code
// paths). The thin wrappers and the kernel/decision text below stay here because
// assetAuthorization.contract.test.ts pins them in this file's source.
export type AssetAuthUser = SharedAssetAuthUser;

const computerColumns = [
    'os_type', 'os_version', 'cpu_model', 'ram_gb', 'failed_patches', 'pending_patches',
    'pending_os_patches', 'pending_software_patches', 'last_patch_scan_at',
];
const inventoryColumns = {
    workstation: computerColumns,
    server: computerColumns,
    network_device: ['device_type', 'management_ip'],
    mobile_device: ['os_type', 'os_version', 'model'],
    printer: ['model', 'is_network_printer'],
};

/** One read per represented built-in type, regardless of the number of assets on the page. */
export async function getPageExtensions(
    knex: Knex, tenant: string, assets: readonly Pick<Asset, 'asset_id' | 'asset_type'>[], inventoryOnly = false,
) {
    const result = new Map<string, AssetExtensionType>();
    for (const [type, columns] of Object.entries(inventoryColumns)) {
        const ids = assets.filter(asset => asset.asset_type === type).map(asset => asset.asset_id);
        if (!ids.length) continue;
        // Avoid shipping installed software, storage and other large JSON fields to the inventory.
        const rows = await tenantScopedTable(knex, `${type}_assets`, tenant)
            .whereIn('asset_id', ids).select(inventoryOnly ? ['asset_id', ...columns] : ['*']);
        for (const row of rows) result.set(row.asset_id, row);
    }
    return result;
}

// Helper function to get extension table data
export async function getExtensionData(knex: Knex, tenant: string, asset_id: string, asset_type: string | undefined): Promise<AssetExtensionType | null> {
    if (!asset_type) return null;

    switch (asset_type.toLowerCase()) {
        case 'workstation':
            return tenantScopedTable(knex, 'workstation_assets', tenant)
                .where({ asset_id })
                .first() as Promise<WorkstationAsset>;
        case 'network_device':
            return tenantScopedTable(knex, 'network_device_assets', tenant)
                .where({ asset_id })
                .first() as Promise<NetworkDeviceAsset>;
        case 'server':
            return tenantScopedTable(knex, 'server_assets', tenant)
                .where({ asset_id })
                .first() as Promise<ServerAsset>;
        case 'mobile_device':
            return tenantScopedTable(knex, 'mobile_device_assets', tenant)
                .where({ asset_id })
                .first() as Promise<MobileDeviceAsset>;
        case 'printer':
            return tenantScopedTable(knex, 'printer_assets', tenant)
                .where({ asset_id })
                .first() as Promise<PrinterAsset>;
        default:
            return null;
    }
}

/**
 * Every array-shaped column on the extension tables is `jsonb` (there are no
 * native Postgres array columns), but node-pg renders a bare JS array as an
 * array literal — `{"{\"name\":...}"}` — which Postgres then rejects for a json
 * column with 22P02 "invalid input syntax for type json". Stringifying here is
 * what makes a non-empty `installed_software` / `disk_usage` saveable; an empty
 * array slipped through before only because `{}` happens to parse as JSON.
 */
export function encodeExtensionJsonArrays(fields: Record<string, unknown>): Record<string, unknown> {
    const encoded: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
        encoded[key] = Array.isArray(value) ? JSON.stringify(value) : value;
    }
    return encoded;
}

// Helper function to insert/update extension table data.
// Trusts upstream Zod validation (createAssetSchema / updateAssetSchema in the action layer).
export async function upsertExtensionData(
    knex: Knex,
    tenant: string,
    asset_id: string,
    asset_type: string | undefined,
    data: unknown
): Promise<void> {
    if (!asset_type || !data || typeof data !== 'object') return;

    const table = EXTENSION_TABLE_BY_ASSET_TYPE[asset_type.toLowerCase()];
    if (!table) return;
    // Strip tenant/asset_id — they're the Citus partition key + PK and cannot appear in an UPDATE SET clause.
    const { tenant: _t, asset_id: _a, ...rest } = data as Record<string, unknown>;
    const extensionFields = encodeExtensionJsonArrays(rest);

    // Check if record exists
    const exists = await tenantScopedTable(knex, table, tenant)
        .where({ asset_id })
        .first();

    if (exists) {
        if (Object.keys(extensionFields).length === 0) return;
        await tenantScopedTable(knex, table, tenant)
            .where({ asset_id })
            .update(extensionFields);
    } else {
        await tenantScopedTable(knex, table, tenant).insert({ tenant, asset_id, ...extensionFields });
    }
}

// pg returns NUMERIC as a string and integers as numbers; NULL stays null
// ("unknown") instead of being coerced to 0.
export function nullableNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

export function formatAssetForOutput(asset: any): Asset {
    // Format base asset data
    const formattedAsset = {
        ...asset,
        // Format dates
        created_at: typeof asset.created_at === 'string'
            ? asset.created_at
            : new Date(asset.created_at).toISOString(),
        updated_at: typeof asset.updated_at === 'string'
            ? asset.updated_at
            : new Date(asset.updated_at).toISOString(),
        purchase_date: asset.purchase_date
            ? new Date(asset.purchase_date).toISOString()
            : undefined,
        warranty_end_date: asset.warranty_end_date
            ? new Date(asset.warranty_end_date).toISOString()
            : undefined,
        // Handle optional fields
        serial_number: asset.serial_number || undefined,
        location: asset.location || undefined,
        location_id: asset.location_id ?? null,
        contact_name_id: asset.contact_name_id ?? null,
        contact_name: asset.contact_name ?? null,
        manufacturer: asset.manufacturer ?? null,
        model: asset.model ?? null,
        vendor_id: asset.vendor_id ?? null,
        vendor_name: asset.vendor_name ?? null,
        // pg returns bigint as a string; the UI formats a number.
        purchase_cost: nullableNumber(asset.purchase_cost),
        purchase_cost_currency: asset.purchase_cost_currency ?? null,
        order_number: asset.order_number ?? null,
        billing_profile_id: asset.billing_profile_id ?? null,
        billing_profile_name: asset.billing_profile_name ?? null,
        // Ensure client data is properly structured
        // The SQL JOIN returns client_name as a flat field; build the nested object from it
        client: asset.client_id ? {
            client_id: asset.client_id,
            client_name: asset.client_name || ''
        } : undefined,
        // Ensure relationships is always an array
        relationships: Array.isArray(asset.relationships) ? asset.relationships : [],
        // Preserve derived identity fields when loaded (FR-M M3)
        ...(asset.ownership !== undefined ? { ownership: asset.ownership } : {}),
        ...(asset.owner !== undefined ? { owner: asset.owner } : {}),
        ...(asset.holder_kind !== undefined ? { holder_kind: asset.holder_kind ?? null } : {}),
        ...(asset.holder_id !== undefined ? { holder_id: asset.holder_id ?? null } : {}),
        ...(asset.holder !== undefined ? { holder: asset.holder } : {}),
        ...(asset.physical_location !== undefined ? { physical_location: asset.physical_location } : {}),
        // Preserve import provenance when loaded
        ...(Array.isArray(asset.import_sources) ? { import_sources: asset.import_sources } : {}),

        // Format extension data based on asset type
        ...(asset.workstation && {
            workstation: {
                ...asset.workstation,
                // Non-null string columns are `z.string()` in the output schema;
                // legacy and RMM-created rows can hold NULL.
                os_type: asset.workstation.os_type ?? '',
                os_version: asset.workstation.os_version ?? '',
                cpu_model: asset.workstation.cpu_model ?? '',
                storage_type: asset.workstation.storage_type ?? '',
                cpu_cores: nullableNumber(asset.workstation.cpu_cores),
                ram_gb: nullableNumber(asset.workstation.ram_gb),
                storage_capacity_gb: nullableNumber(asset.workstation.storage_capacity_gb),
                gpu_model: asset.workstation.gpu_model || undefined,
                last_login: asset.workstation.last_login
                    ? new Date(asset.workstation.last_login).toISOString()
                    : undefined,
                installed_software: Array.isArray(asset.workstation.installed_software)
                    ? asset.workstation.installed_software
                    : []
            }
        }),

        ...(asset.network_device && {
            network_device: {
                ...asset.network_device,
                management_ip: asset.network_device.management_ip ?? '',
                firmware_version: asset.network_device.firmware_version ?? '',
                port_count: nullableNumber(asset.network_device.port_count),
                power_draw_watts: nullableNumber(asset.network_device.power_draw_watts),
                vlan_config: asset.network_device.vlan_config || {},
                port_config: asset.network_device.port_config || {}
            }
        }),

        ...(asset.server && {
            server: {
                ...asset.server,
                os_type: asset.server.os_type ?? '',
                os_version: asset.server.os_version ?? '',
                cpu_model: asset.server.cpu_model ?? '',
                cpu_cores: nullableNumber(asset.server.cpu_cores),
                ram_gb: nullableNumber(asset.server.ram_gb),
                storage_config: Array.isArray(asset.server.storage_config)
                    ? asset.server.storage_config
                    : [],
                network_interfaces: Array.isArray(asset.server.network_interfaces)
                    ? asset.server.network_interfaces
                    : [],
                installed_services: Array.isArray(asset.server.installed_services)
                    ? asset.server.installed_services
                    : [],
                raid_config: asset.server.raid_config || undefined,
                hypervisor: asset.server.hypervisor || undefined,
                primary_ip: asset.server.primary_ip || undefined
            }
        }),

        ...(asset.mobile_device && {
            mobile_device: {
                ...asset.mobile_device,
                os_type: asset.mobile_device.os_type ?? '',
                os_version: asset.mobile_device.os_version ?? '',
                model: asset.mobile_device.model ?? '',
                imei: asset.mobile_device.imei || undefined,
                phone_number: asset.mobile_device.phone_number || undefined,
                carrier: asset.mobile_device.carrier || undefined,
                last_check_in: asset.mobile_device.last_check_in
                    ? new Date(asset.mobile_device.last_check_in).toISOString()
                    : undefined,
                installed_apps: Array.isArray(asset.mobile_device.installed_apps)
                    ? asset.mobile_device.installed_apps
                    : []
            }
        }),

        ...(asset.printer && {
            printer: {
                ...asset.printer,
                model: asset.printer.model ?? '',
                ip_address: asset.printer.ip_address || undefined,
                max_paper_size: nullableNumber(asset.printer.max_paper_size),
                monthly_duty_cycle: nullableNumber(asset.printer.monthly_duty_cycle),
                supported_paper_types: Array.isArray(asset.printer.supported_paper_types)
                    ? asset.printer.supported_paper_types
                    : [],
                supply_levels: asset.printer.supply_levels || {}
            }
        })
    };

    return formattedAsset;
}

/**
 * Transaction-scoped asset creation core: validates, resolves the asset
 * type and location, and writes the asset, its extension row, and its
 * history record inside the caller's transaction. Callers own the commit,
 * so a migration applier can bind this write atomically with its own
 * ledger rows. Post-commit workflow events are the caller's concern
 * (createAssetRecord publishes them after its own commit).
 */
export async function createAssetInTransaction(
    trx: Knex.Transaction,
    tenant: string,
    actorUserId: string,
    data: CreateAssetInput,
    options?: { requireCustomAttributes?: boolean; assignmentSource?: AssetAssignmentSource }
): Promise<Asset> {
            // Validate the input data
            const validatedData = validateData(createAssetSchema, data);
            const ownership = validatedData.ownership ?? 'client';
            const effectiveClientId = await resolveEffectiveAssetClientIdForWrite(
                trx,
                tenant,
                ownership,
                validatedData.client_id
            );

            // F310: built-in slug or registered custom slug only; custom types
            // get their attributes payload validated against fields_schema.
            const customTypeEntry = await resolveWritableAssetType(trx, tenant, validatedData.asset_type);
            const issues = validateAttributesForWrite(customTypeEntry, validatedData.attributes, 'create', options);
            if (issues.length > 0) {
                throw attributeValidationError(issues);
            }

            const now = new Date().toISOString();
            const selectedLocation = await resolveValidatedAssetLocation(
                trx,
                tenant,
                effectiveClientId,
                validatedData.location_id
            );

            const selectedContact = await resolveValidatedAssetContact(
                trx,
                tenant,
                effectiveClientId,
                validatedData.contact_name_id
            );

            await assertValidAssetStatus(trx, tenant, validatedData.status);

            const selectedVendor = await resolveValidatedAssetVendor(trx, tenant, validatedData.vendor_id);
            // FR-F1: the profile must belong to this client and be active.
            const billingProfileId = await assertBillingProfileForClient(
                trx,
                tenant,
                effectiveClientId,
                validatedData.billing_profile_id ?? null
            );

            const procurement: Record<string, unknown> = {
                manufacturer: trimToNull(validatedData.manufacturer),
                model: trimToNull(validatedData.model),
                vendor_id: selectedVendor?.vendor_id ?? null,
                order_number: trimToNull(validatedData.order_number),
                billing_profile_id: billingProfileId,
            };
            if (validatedData.purchase_cost !== undefined) {
                procurement.purchase_cost = validatedData.purchase_cost;
                procurement.purchase_cost_currency = validatedData.purchase_cost_currency ?? null;
                await applyPurchaseCostCurrency(trx, tenant, procurement);
            }

            const identity = await prepareAssetIdentity(trx, {
                tenant, clientId: effectiveClientId,
                assetTag: validatedData.asset_tag,
                reservationId: validatedData.asset_number_reservation_id,
            });

            // Extract only the base asset fields and ensure dates are only included if they exist
            const baseAssetData = {
                tenant,
                asset_type: validatedData.asset_type,
                client_id: effectiveClientId,
                ...identity,
                name: validatedData.name,
                status: validatedData.status,
                ownership,
                // S41 / F064: never requestable unless the caller says so.
                requestable: validatedData.requestable === true,
                location_id: selectedLocation?.location_id ?? null,
                location: validatedData.location !== undefined && validatedData.location !== ''
                    ? validatedData.location
                    : (selectedLocation?.location ?? ''),
                // FR-C3: the assignee is written by setAssetAssignee below so
                // the open asset_assignments row is created with it.
                contact_name_id: null,
                serial_number: validatedData.serial_number || '',
                ...procurement,
                created_at: now,
                updated_at: now,
                // Only include dates if they exist
                ...(validatedData.purchase_date && {
                    purchase_date: validatedData.purchase_date
                }),
                ...(validatedData.warranty_end_date && {
                    warranty_end_date: validatedData.warranty_end_date
                }),
                ...(validatedData.attributes && {
                    attributes: serializeAttributesForInsert(validatedData.attributes)
                })
            };

            // Create base asset
            const [asset] = await tenantScopedTable(trx, 'assets', tenant)
                .insert(baseAssetData)
                .returning('*');

            if (selectedContact?.contact_name_id) {
                await setAssetAssignee(trx, tenant, asset.asset_id, selectedContact.contact_name_id, {
                    actorUserId,
                    source: options?.assignmentSource ?? 'manual',
                });
            }

            // Handle extension table data based on asset type
            const extensionData = data[data.asset_type as keyof CreateAssetRequest];
            if (extensionData) {
                await upsertExtensionData(trx, tenant, asset.asset_id, data.asset_type, extensionData);
            }

            // Create history record
            await tenantScopedTable(trx, 'asset_history', tenant).insert({
                tenant,
                asset_id: asset.asset_id,
                changed_by: actorUserId,
                change_type: 'created',
                changes: { ...validatedData, client_id: effectiveClientId, ownership },
                changed_at: now
            });

            // Get complete asset data including extension table data
            const completeAsset = await getAssetWithExtensions(trx, tenant, asset.asset_id);

            // Format the asset data properly before returning. The output-schema
            // check runs here, inside the transaction: a failure rolls the insert
            // back and is reported honestly instead of failing a committed create
            // (alga0002283).
            return validateData(assetSchema, formatAssetForOutput(completeAsset)) as Asset;
}

export async function getAssetWithExtensions(
    knex: Knex,
    tenant: string,
    asset_id: string,
    groupSummaryUser?: AssetAuthUser,
    trustedGroupSummaryRead = false,
    /** Fields a built-in resolver closes to the reader (`assetClosedFields`); left out of the query, not stripped after it. */
    closedFields: readonly string[] = []
): Promise<Asset> {
    // Get base asset data with client info
    const db = tenantDb(knex, tenant);
    const withBillingProfile = !closedFields.includes('billing_profile_name');
    const assetQuery = tenantScopedTable(knex, 'assets', tenant)
        .select(
            ...(await assetColumnsOpenTo(knex, closedFields) ?? ['assets.*']),
            'clients.client_name',
            'contacts.full_name as contact_name',
            'vendors.vendor_name',
            ...(withBillingProfile ? ['client_billing_profiles.name as billing_profile_name'] : [])
        );
    db.tenantJoin(assetQuery, 'clients', 'clients.client_id', 'assets.client_id', { type: 'left' });
    db.tenantJoin(assetQuery, 'contacts', 'contacts.contact_name_id', 'assets.contact_name_id', { type: 'left' });
    db.tenantJoin(assetQuery, 'vendors', 'vendors.vendor_id', 'assets.vendor_id', { type: 'left' });
    if (withBillingProfile) {
        db.tenantJoin(assetQuery, 'client_billing_profiles', 'client_billing_profiles.billing_profile_id', 'assets.billing_profile_id', { type: 'left' });
    }
    const asset = await assetQuery
        .where({ 'assets.asset_id': asset_id })
        .first();

    if (!asset) {
        throw new Error('Asset not found');
    }

    // FR-E12: the group summary travels with the asset so the details page,
    // the drawer and mobile all render it without a second round trip.
    const group = groupSummaryUser
        ? await getAuthorizedAssetGroupSummary(knex, tenant, groupSummaryUser, asset_id)
        : trustedGroupSummaryRead
            ? await getAssetGroupSummary(knex, tenant, asset_id)
            : null;

    // FR-K K7 / FR-J J8: import provenance from migration_identity_mappings.
    const importSources = await getAssetImportSources(knex, tenant, asset_id);

    // FR-M M3: derive owner, accountable holder, and physical location separately.
    const identityByAsset = await hydrateAssetIdentityDetails(knex, tenant, [asset], {
        authUser: groupSummaryUser ?? null,
        trustedAssetHolderRead: trustedGroupSummaryRead,
        closedFields,
    });
    const derivedIdentity = identityByAsset.get(asset.asset_id) ?? {};

    // Get extension table data if applicable
    const extensionData = await getExtensionData(knex, tenant, asset_id, asset.asset_type);

    // Get relationships (include related asset name)
    const relationshipsQuery = tenantScopedTable(knex, 'asset_relationships as ar', tenant)
        .select(
            'ar.*',
            'parent.name as parent_name',
            'child.name as child_name'
        );
    db.tenantJoin(relationshipsQuery, 'assets as parent', 'ar.parent_asset_id', 'parent.asset_id', { type: 'left' });
    db.tenantJoin(relationshipsQuery, 'assets as child', 'ar.child_asset_id', 'child.asset_id', { type: 'left' });
    const rawRelationships = await relationshipsQuery
        .andWhere(function(this: Knex.QueryBuilder) {
            this.where('ar.parent_asset_id', asset_id)
                .orWhere('ar.child_asset_id', asset_id);
        });

    const relationships = rawRelationships.map((rel: any): AssetRelationship => {
        const created_at = rel.created_at instanceof Date ? rel.created_at.toISOString() : rel.created_at;
        const updated_at = rel.updated_at instanceof Date ? rel.updated_at.toISOString() : rel.updated_at;
        const name = asset_id === rel.parent_asset_id ? (rel.child_name ?? '') : (rel.parent_name ?? '');

        return validateData(assetRelationshipSchema, {
            tenant: rel.tenant,
            parent_asset_id: rel.parent_asset_id,
            child_asset_id: rel.child_asset_id,
            relationship_type: rel.relationship_type,
            created_at,
            updated_at,
            name
        }) as AssetRelationship;
    });

    // Transform the data
    const transformedAsset: Asset = {
        ...asset,
        ...derivedIdentity,
        client: {
            client_id: asset.client_id,
            client_name: asset.client_name || ''
        },
        relationships: relationships || [],  // Ensure relationships is always an array
        group,
        import_sources: importSources,
        // Add extension data under the appropriate key
        ...(extensionData ? {
            [asset.asset_type]: extensionData
        } : {})
    };

    return transformedAsset;
}
