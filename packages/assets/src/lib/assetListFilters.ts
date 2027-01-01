import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { AssetQueryParams } from '@alga-psa/types';
import { openCheckoutOverdueSql } from '@alga-psa/shared/models/checkoutOverdue';

/**
 * The filterable subset of {@link AssetQueryParams}.
 *
 * Pagination, sort and extension-data flags are deliberately absent: they shape
 * the *page*, not the result set used by the dashboard's by-type breakdown.
 *
 * `agent_status` widens to `string` because the query schema validates it as a
 * free string (the slug set is tenant-owned).
 */
export type AssetListFilterParams =
  Pick<
    AssetQueryParams,
    | 'client_id'
    | 'location_id'
    | 'contact_name_id'
    | 'asset_type'
    | 'asset_types'
    | 'status'
    | 'statuses'
    | 'ownership'
    | 'in_custody'
    | 'holder_kind'
    | 'checkout_overdue'
    | 'checkout_acceptance_state'
    | 'vendor_id'
    | 'group_id'
    | 'ungrouped_only'
    | 'search'
    | 'source_id'
    | 'agent_statuses'
    | 'rmm_managed'
    | 'last_audit_result'
    | 'not_audited_days'
  > & { agent_status?: string };

function tenantScopedTable(
    conn: Knex | Knex.Transaction,
    table: string,
    tenant: string,
): Knex.QueryBuilder {
    return tenantDb(conn, tenant).table(table);
}

/**
 * Joins the relations the asset list reads and filters on.
 *
 * `clients` is required by the search predicate (`clients.client_name`);
 * `contacts`/`vendors` feed the list columns and stay joined so the same built
 * query serves both the count and the row fetch. Every join carries the tenant
 * predicate through `tenantDb.tenantJoin` — required under Citus, where a join
 * without the shard key fans out to every shard.
 */
export function joinAssetListRelations(
    trx: Knex.Transaction,
    tenant: string,
): Knex.QueryBuilder {
    const db = tenantDb(trx, tenant);
    const query = tenantScopedTable(trx, 'assets', tenant);
    db.tenantJoin(query, 'clients', 'clients.client_id', 'assets.client_id', { type: 'left' });
    db.tenantJoin(query, 'contacts', 'contacts.contact_name_id', 'assets.contact_name_id', { type: 'left' });
    db.tenantJoin(query, 'vendors', 'vendors.vendor_id', 'assets.vendor_id', { type: 'left' });
    return query;
}

export interface ApplyAssetListFiltersOptions {
    trx: Knex.Transaction;
    tenant: string;
    params: AssetListFilterParams;
    /**
     * Skip a predicate the caller filters elsewhere. The by-type breakdown sets
     * this to `'asset_type'` so each bubble reports how many assets of *that*
     * type match the other filters — facet semantics, where selecting a type
     * never zeroes out the remaining bubbles.
     */
    exclude?: 'asset_type';
    /** Tenant timezone for `checkout_overdue` (see `resolveCheckoutTimezone`); UTC when omitted. */
    checkoutTimezone?: string;
}

/**
 * Asset-list predicates, applied to the common query used by both the page
 * and its type facet.
 */
export function applyAssetListFilters(
    query: Knex.QueryBuilder,
    { trx, tenant, params, exclude, checkoutTimezone }: ApplyAssetListFiltersOptions,
): Knex.QueryBuilder {
    if (params.client_id) {
        query.where('assets.client_id', params.client_id);
    }
    if (params.location_id) {
        query.where('assets.location_id', params.location_id);
    }
    if (params.contact_name_id) {
        query.where('assets.contact_name_id', params.contact_name_id);
    }
    if (exclude !== 'asset_type') {
        applyAssetTypeFilter(query, selectedAssetTypes(params));
    }
    whereAnyOf(query, 'assets.status', selectedValues(params.statuses, params.status));
    if (params.ownership) {
        query.where('assets.ownership', params.ownership);
    }
    if (params.in_custody !== undefined) {
        // Keyed off the open custody episode, never off assets.status.
        const openCustody = tenantScopedTable(trx, 'asset_custody', tenant)
            .whereNull('closed_at')
            .select('asset_id');
        if (params.in_custody) {
            query.whereIn('assets.asset_id', openCustody);
        } else {
            query.whereNotIn('assets.asset_id', openCustody);
        }
    }
    if (params.holder_kind || params.checkout_overdue || params.checkout_acceptance_state) {
        // S36: every checkout filter reads the asset's one open checkout (state 'open'), so the predicates
        // combine on the same row. Overdue uses the shared SQL twin of isCheckoutOverdue.
        const openCheckouts = tenantScopedTable(trx, 'checkouts as co', tenant)
            .where('co.item_kind', 'asset')
            .where('co.state', 'open')
            .whereNull('co.checked_in_at')
            .select('co.item_id');
        if (params.holder_kind) {
            openCheckouts.where('co.holder_kind', params.holder_kind);
        }
        if (params.checkout_acceptance_state) {
            openCheckouts.where('co.acceptance_state', params.checkout_acceptance_state);
        }
        if (params.checkout_overdue) {
            openCheckouts.whereRaw(openCheckoutOverdueSql('co', checkoutTimezone ?? 'UTC'));
        }
        query.whereIn('assets.asset_id', openCheckouts);
    }
    if (params.vendor_id) {
        query.where('assets.vendor_id', params.vendor_id);
    }
    if (params.group_id) {
        query.whereIn(
            'assets.asset_id',
            tenantScopedTable(trx, 'asset_group_members', tenant)
                .where({ group_id: params.group_id })
                .select('asset_id')
        );
    }
    if (params.ungrouped_only) {
        query.whereNotIn(
            'assets.asset_id',
            tenantScopedTable(trx, 'asset_group_members', tenant).select('asset_id')
        );
    }
    if (params.search) {
        const searchTerm = `%${params.search}%`;
        const matchingSourceAssets = tenantScopedTable(trx, 'migration_identity_mappings', tenant)
            .where('target_entity_type', 'asset')
            .whereILike('source_record_id', searchTerm)
            .select('target_entity_id');
        query.where(function () {
            this.whereILike('assets.name', searchTerm)
                .orWhereILike('assets.asset_tag', searchTerm)
                .orWhereILike('assets.serial_number', searchTerm)
                .orWhereILike('assets.location', searchTerm)
                .orWhereILike('assets.manufacturer', searchTerm)
                .orWhereILike('assets.model', searchTerm)
                .orWhereILike('clients.client_name', searchTerm)
                .orWhereIn('assets.asset_id', matchingSourceAssets);
        });
    }
    const trimmedSourceId = params.source_id?.trim();
    if (trimmedSourceId) {
        const sourceTerm = `%${trimmedSourceId}%`;
        query.whereIn(
            'assets.asset_id',
            tenantScopedTable(trx, 'migration_identity_mappings', tenant)
                .where('target_entity_type', 'asset')
                .whereILike('source_record_id', sourceTerm)
                .select('target_entity_id')
        );
    }
    whereAnyOf(query, 'assets.agent_status', selectedValues(params.agent_statuses, params.agent_status));
    // Site audits: the verdict of the last completed run. 'never' is its own
    // answer — a device no audit has ever looked for is not "present".
    if (params.last_audit_result) {
        if (params.last_audit_result === 'never') {
            query.whereNull('assets.last_audited_at');
        } else {
            query.where('assets.last_audit_result', params.last_audit_result);
        }
    }
    if (params.not_audited_days) {
        const cutoff = new Date(Date.now() - params.not_audited_days * 86_400_000).toISOString();
        query.where(function () {
            this.whereNull('assets.last_audited_at').orWhere('assets.last_audited_at', '<', cutoff);
        });
    }
    if (params.rmm_managed !== undefined) {
        if (params.rmm_managed) {
            query.whereNotNull('assets.rmm_provider').whereNotNull('assets.rmm_device_id');
        } else {
            query.where(function () {
                this.whereNull('assets.rmm_provider').orWhereNull('assets.rmm_device_id');
            });
        }
    }

    return query;
}

/** The multi-select values when there are any, otherwise the single one, without duplicates. */
function selectedValues(many: readonly string[] | undefined, single: string | undefined): string[] {
    return Array.from(new Set(many?.length ? many : single ? [single] : []));
}

/** Narrows a column to any of the values with a single predicate. No values: no predicate. */
function whereAnyOf(query: Knex.QueryBuilder, column: string, values: readonly string[]): Knex.QueryBuilder {
    if (values.length === 1) {
        query.where(column, values[0]);
    } else if (values.length > 1) {
        query.whereIn(column, [...values]);
    }
    return query;
}

/**
 * The type slugs the list is narrowed to, merging the single `asset_type`
 * param with the multi-select `asset_types`. Empty means "every type".
 */
export function selectedAssetTypes(
    params: Pick<AssetListFilterParams, 'asset_type' | 'asset_types'>,
): string[] {
    return selectedValues(params.asset_types, params.asset_type);
}

/** Narrows to any of the selected types with a single predicate. */
export function applyAssetTypeFilter(
    query: Knex.QueryBuilder,
    assetTypes: readonly string[],
): Knex.QueryBuilder {
    return whereAnyOf(query, 'assets.asset_type', assetTypes);
}
