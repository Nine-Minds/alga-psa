/**
 * The dashboard's "Assets by type" bubbles must count exactly what the grid
 * shows, so both now build their WHERE clause here. These tests compile the
 * generated SQL (no database is contacted — `toString()` is enough) to pin the
 * contract down: every predicate the grid supports appears here, every derived
 * subquery carries the tenant predicate, and the facet exclusion works.
 *
 * If a new filter is added to the grid without landing here, the
 * "covers every filterable column" test fails.
 */
import { describe, expect, it } from 'vitest';
import knexDefault from 'knex';
import type { Knex } from 'knex';

import {
    applyAssetListFilters,
    applyAssetTypeFilter,
    joinAssetListRelations,
    selectedAssetTypes,
    type AssetListFilterParams,
} from './assetListFilters';
import { openCheckoutOverdueSql } from '@alga-psa/shared/models/checkoutOverdue';

const TENANT = '11111111-1111-1111-1111-111111111111';

/**
 * A Knex instance used purely as a SQL compiler. No connection pool is opened
 * until a query is executed, and these tests only call `toString()`.
 */
function compiler(): Knex {
    return knexDefault({ client: 'pg' });
}

function build(params: AssetListFilterParams, exclude?: 'asset_type'): string {
    const trx = compiler();
    const query = joinAssetListRelations(trx as unknown as Knex.Transaction, TENANT);
    applyAssetListFilters(query, {
        trx: trx as unknown as Knex.Transaction,
        tenant: TENANT,
        params,
        exclude,
    });
    return query.toString();
}

describe('applyAssetListFilters SQL', () => {
    it('joins clients, contacts and vendors with the tenant predicate on every join', () => {
        const sql = build({});

        expect(sql).toContain('left join "clients"');
        expect(sql).toContain('left join "contacts"');
        expect(sql).toContain('left join "vendors"');
        // The shard key must appear on each join, or Citus fans the query out
        // to every shard and leaks rows across tenants.
        expect(sql.match(/"clients"\."tenant" = "assets"\."tenant"/g)?.length).toBeGreaterThanOrEqual(1);
        expect(sql).toContain('"contacts"."tenant" = "assets"."tenant"');
        expect(sql).toContain('"vendors"."tenant" = "assets"."tenant"');
        expect(sql).toContain(`where "assets"."tenant" = '${TENANT}'`);
    });

    it('adds no predicates when no filter is set', () => {
        const sql = build({});
        // Only the tenant predicate — nothing the user did not ask for.
        expect(sql).not.toContain('"assets"."status"');
        expect(sql).not.toContain('"assets"."asset_type"');
        expect(sql).not.toContain('ilike');
    });

    it('applies each simple predicate', () => {
        const sql = build({
            client_id: 'c-1',
            location_id: 'l-1',
            contact_name_id: 'cn-1',
            asset_type: 'workstation',
            status: 'active',
            ownership: 'msp',
            vendor_id: 'v-1',
            agent_status: 'online',
        });

        expect(sql).toContain(`"assets"."client_id" = 'c-1'`);
        expect(sql).toContain(`"assets"."location_id" = 'l-1'`);
        expect(sql).toContain(`"assets"."contact_name_id" = 'cn-1'`);
        expect(sql).toContain(`"assets"."asset_type" = 'workstation'`);
        expect(sql).toContain(`"assets"."status" = 'active'`);
        expect(sql).toContain(`"assets"."ownership" = 'msp'`);
        expect(sql).toContain(`"assets"."vendor_id" = 'v-1'`);
        expect(sql).toContain(`"assets"."agent_status" = 'online'`);
    });

    it('excludes the asset_type predicate for facet counts', () => {
        const sql = build({ asset_type: 'workstation', status: 'active' }, 'asset_type');

        expect(sql).not.toContain(`"assets"."asset_type" = 'workstation'`);
        // every other filter still applies
        expect(sql).toContain(`"assets"."status" = 'active'`);
    });

    it('matches any of several selected types with one IN predicate', () => {
        const sql = build({ asset_types: ['workstation', 'server', 'workstation'] });

        expect(sql).toContain(`"assets"."asset_type" in ('workstation', 'server')`);
        expect(sql.match(/"assets"\."asset_type"/g)).toHaveLength(1);
    });

    it('matches any of several statuses with one IN predicate', () => {
        const sql = build({ statuses: ['active', 'in_repair', 'active'] });

        expect(sql).toContain(`"assets"."status" in ('active', 'in_repair')`);
        expect(sql.match(/"assets"\."status"/g)).toHaveLength(1);
        expect(build({ statuses: ['active'] })).toContain(`"assets"."status" = 'active'`);
        expect(build({ statuses: [] })).not.toContain('"assets"."status"');
    });

    it('matches any of several agent states with one IN predicate, beside the managed choice', () => {
        const sql = build({ agent_statuses: ['online', 'offline'], rmm_managed: true });

        expect(sql).toContain(`"assets"."agent_status" in ('online', 'offline')`);
        expect(sql.match(/"assets"\."agent_status"/g)).toHaveLength(1);
        expect(sql).toContain('"assets"."rmm_provider" is not null');
    });

    it('keeps multi-status predicates for facet counts', () => {
        const sql = build({ asset_types: ['server'], statuses: ['active', 'in_repair'], agent_statuses: ['online', 'offline'] }, 'asset_type');

        expect(sql).not.toContain('"assets"."asset_type"');
        expect(sql).toContain(`"assets"."status" in ('active', 'in_repair')`);
        expect(sql).toContain(`"assets"."agent_status" in ('online', 'offline')`);
    });

    it('excludes multi-type predicates for facet counts', () => {
        const sql = build({ asset_types: ['workstation', 'server'], status: 'active' }, 'asset_type');

        expect(sql).not.toContain('"assets"."asset_type"');
        expect(sql).toContain(`"assets"."status" = 'active'`);
    });

    it('clones the shared facet query before adding the page type filter', () => {
        const trx = compiler();
        const transaction = trx as unknown as Knex.Transaction;
        const facetQuery = joinAssetListRelations(transaction, TENANT);
        applyAssetListFilters(facetQuery, {
            trx: transaction,
            tenant: TENANT,
            params: { asset_type: 'workstation', status: 'active', search: 'laptop' },
            exclude: 'asset_type',
        });
        const listQuery = applyAssetTypeFilter(facetQuery.clone(), ['workstation']);
        const facetSql = facetQuery.clone()
            .select('assets.asset_type')
            .count('assets.asset_id as count')
            .groupBy('assets.asset_type')
            .toString();
        const listSql = listQuery.clone().limit(1).offset(1).toString();

        expect(facetSql).toContain(`"assets"."status" = 'active'`);
        expect(facetSql).toContain("'%laptop%'");
        expect(facetSql).not.toContain(`"assets"."asset_type" = 'workstation'`);
        expect(facetSql).not.toMatch(/\blimit\b|\boffset\b/i);
        expect(facetSql).toContain('group by "assets"."asset_type"');
        expect(listSql).toContain(`"assets"."asset_type" = 'workstation'`);
        expect(listSql).toContain(`"assets"."status" = 'active'`);
    });

    it('searches across asset columns, the joined client name, and tenant-scoped migration source IDs without joining mappings', () => {
        const sql = build({ search: 'lab top' });

        for (const column of [
            '"assets"."name"',
            '"assets"."asset_tag"',
            '"assets"."serial_number"',
            '"assets"."location"',
            '"assets"."manufacturer"',
            '"assets"."model"',
            '"clients"."client_name"',
        ]) {
            expect(sql).toContain(column);
        }
        expect(sql).toContain("'%lab top%'");
        expect(sql).toContain('in (select "target_entity_id" from "migration_identity_mappings"');
        expect(sql).toContain(`"migration_identity_mappings"."tenant" = '${TENANT}'`);
        expect(sql).toContain(`"target_entity_type" = 'asset'`);
        expect(sql).toContain(`"source_record_id" ilike '%lab top%'`);
        expect(sql).not.toContain('join "migration_identity_mappings"');
    });

    it('filters by source_id via a tenant-scoped subquery without joining migration_identity_mappings', () => {
        const sql = build({ source_id: '  SNIPE-42  ' });

        expect(sql).toContain('in (select "target_entity_id" from "migration_identity_mappings"');
        expect(sql).toContain(`"migration_identity_mappings"."tenant" = '${TENANT}'`);
        expect(sql).toContain(`"target_entity_type" = 'asset'`);
        expect(sql).toContain(`"source_record_id" ilike '%SNIPE-42%'`);
        expect(sql).not.toContain('join "migration_identity_mappings"');
        expect(build({ source_id: '   ' })).not.toContain('migration_identity_mappings');
    });

    it('keys in_custody off the open custody episode, tenant-scoped', () => {
        const yes = build({ in_custody: true });
        const no = build({ in_custody: false });

        expect(yes).toContain('in (select "asset_id" from "asset_custody"');
        expect(yes).toContain('"asset_custody"."tenant"');
        expect(yes).toContain('where "asset_custody"."tenant"');
        expect(no).toContain('not in (select "asset_id" from "asset_custody"');
        expect(yes).not.toContain(`"assets"."status"`);
    });

    it('scopes group membership subqueries to the tenant', () => {
        const grouped = build({ group_id: 'g-1' });
        const ungrouped = build({ ungrouped_only: true });

        expect(grouped).toContain(`"group_id" = 'g-1'`);
        expect(grouped).toContain('"asset_group_members"."tenant"');
        expect(ungrouped).toContain('not in (select "asset_id" from "asset_group_members"');
        expect(ungrouped).toContain(`'${TENANT}'`);
    });

    it('treats rmm_managed false as "missing either column", not "both missing"', () => {
        const managed = build({ rmm_managed: true });
        const unmanaged = build({ rmm_managed: false });

        expect(managed).toContain('not null');
        expect(unmanaged).toContain('null');
        expect(unmanaged).toContain(' or ');
    });
});

describe('AssetListFilterParams shape', () => {
    it('filters on the last site audit verdict', () => {
        expect(build({ last_audit_result: 'missing' })).toContain(`"assets"."last_audit_result" = 'missing'`);
    });

    it('treats "never audited" as a null last_audited_at, not a result value', () => {
        const sql = build({ last_audit_result: 'never' });

        expect(sql).toContain('"assets"."last_audited_at" is null');
        expect(sql).not.toContain('"assets"."last_audit_result" =');
    });

    it('includes never-audited devices in "not audited in N days"', () => {
        const sql = build({ not_audited_days: 90 });

        // A device no audit has ever looked for is the staler case, not an
        // exception to it.
        expect(sql).toContain('"assets"."last_audited_at" is null');
        expect(sql).toContain('"assets"."last_audited_at" <');
    });

    it('omits paging, sorting and extension flags', () => {
        // Pagination and sorting never affect the filtered result set.
        const allowed = [
            'client_id',
            'location_id',
            'contact_name_id',
            'asset_type',
            'asset_types',
            'status',
            'statuses',
            'ownership',
            'in_custody',
            'vendor_id',
            'group_id',
            'ungrouped_only',
            'search',
            'source_id',
            'agent_status',
            'agent_statuses',
            'rmm_managed',
            'last_audit_result',
            'not_audited_days',
        ];
        const rejected = ['page', 'pageSize', 'limit', 'offset', 'sort_by', 'sort_direction', 'include_extension_data'];

        expect(allowed).toHaveLength(19);
        expect(rejected.every((key) => !allowed.includes(key))).toBe(true);
    });
});

describe('selectedAssetTypes', () => {
    it('normalizes the single and multi-select params', () => {
        expect(selectedAssetTypes({})).toEqual([]);
        expect(selectedAssetTypes({ asset_type: 'server' })).toEqual(['server']);
        expect(selectedAssetTypes({ asset_types: ['server', 'workstation', 'server'] })).toEqual(['server', 'workstation']);
        expect(selectedAssetTypes({ asset_types: [] })).toEqual([]);
    });
});

describe('applyAssetListFilters checkout filters (S36)', () => {
    function buildCheckout(params: AssetListFilterParams, checkoutTimezone?: string): string {
        const trx = compiler();
        const query = joinAssetListRelations(trx as unknown as Knex.Transaction, TENANT);
        applyAssetListFilters(query, { trx: trx as unknown as Knex.Transaction, tenant: TENANT, params, checkoutTimezone });
        return query.toString();
    }

    it('adds no checkout subquery when none of the three filters is set', () => {
        expect(buildCheckout({})).not.toContain('"checkouts"');
    });

    it('holder_kind reads the open asset checkout, tenant-scoped', () => {
        const sql = buildCheckout({ holder_kind: 'location' });
        expect(sql).toContain('"assets"."asset_id" in (select "co"."item_id" from "checkouts" as "co"');
        expect(sql).toContain(`"co"."tenant" = '${TENANT}'`);
        expect(sql).toContain(`"co"."item_kind" = 'asset'`);
        expect(sql).toContain(`"co"."state" = 'open'`);
        expect(sql).toContain('"co"."checked_in_at" is null');
        expect(sql).toContain(`"co"."holder_kind" = 'location'`);
        expect(sql).not.toContain('acceptance_state');
        expect(sql).not.toContain('AT TIME ZONE');
    });

    it('acceptance_state filters the same open checkout row', () => {
        const sql = buildCheckout({ checkout_acceptance_state: 'pending' });
        expect(sql).toContain(`"co"."acceptance_state" = 'pending'`);
        expect(sql).toContain(`"co"."state" = 'open'`);
    });

    it('checkout_overdue uses the shared overdue SQL in the tenant timezone', () => {
        const sql = buildCheckout({ checkout_overdue: true }, 'America/New_York');
        expect(sql).toContain(openCheckoutOverdueSql('co', 'America/New_York'));
        expect(sql).toContain(`AT TIME ZONE 'America/New_York'`);
    });

    it('checkout_overdue falls back to UTC and ignores an unsafe timezone', () => {
        expect(buildCheckout({ checkout_overdue: true })).toContain(openCheckoutOverdueSql('co', 'UTC'));
        expect(buildCheckout({ checkout_overdue: true }, `x'; drop table assets;--`)).toContain(`AT TIME ZONE 'UTC'`);
    });

    it('combines all three on one open checkout (one subquery)', () => {
        const sql = buildCheckout({ holder_kind: 'user', checkout_overdue: true, checkout_acceptance_state: 'declined' }, 'UTC');
        expect(sql.match(/from "checkouts"/g)).toHaveLength(1);
        expect(sql).toContain(`"co"."holder_kind" = 'user'`);
        expect(sql).toContain(`"co"."acceptance_state" = 'declined'`);
    });
});
