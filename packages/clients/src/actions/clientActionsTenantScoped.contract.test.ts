import { describe, expect, it } from 'vitest';
import path from 'path';
import { readFileSync } from 'node:fs';

const source = readFileSync(path.resolve(__dirname, 'clientActions.ts'), 'utf8');
const listReadSource = readFileSync(path.resolve(__dirname, '../lib/clientListRead.ts'), 'utf8');
const searchSqlSource = readFileSync(path.resolve(__dirname, '../../../../shared/ticketClients/listSearchSql.ts'), 'utf8');

function sectionOf(content: string, startMarker: string, endMarker: string): string {
  const start = content.indexOf(startMarker);
  const end = content.indexOf(endMarker, start);

  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);

  return content.slice(start, end);
}

function sectionBetween(startMarker: string, endMarker: string): string {
  return sectionOf(source, startMarker, endMarker);
}

describe('clientActions tenant-scoped query contract', () => {
  it('uses structural tenant scoping for top-level cleanup, update, and create roots', () => {
    const entraCleanupSection = sectionBetween('async function cleanupEntraReferencesBeforeClientDelete', 'export const updateClient');
    const updateSection = sectionBetween('export const updateClient', 'export const createClient');
    const createSection = sectionBetween('export const createClient', '// Pagination interface');

    expect(source).toContain("import { createTenantKnex, registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';");
    expect(source).toContain('function tenantScopedTable(');
    expect(source).not.toContain('createTenantScopedQuery');

    expect(entraCleanupSection).toContain("tenantScopedTable(trx, 'entra_sync_run_tenants', tenantId)");
    expect(entraCleanupSection).toContain("tenantScopedTable(trx, 'entra_contact_links', tenantId)");
    expect(entraCleanupSection).toContain("tenantScopedTable(trx, 'entra_contact_reconciliation_queue', tenantId)");
    expect(entraCleanupSection).toContain("tenantScopedTable(trx, 'entra_client_tenant_mappings', tenantId)");
    expect(entraCleanupSection).not.toContain(".where({ tenant: tenantId, client_id: clientId })");
    expect(entraCleanupSection).not.toContain('tenant: tenantId,\n        client_id: clientId');

    expect(updateSection).toContain("tenantScopedTable(trx, 'clients', tenant)");
    expect(updateSection).not.toContain(".where({ client_id: clientId, tenant })");
    expect(updateSection).not.toContain("trx<IClient>('clients')");

    // Creation is delegated to the shared seam, which owns the tenant scoping
    // for the clients insert and the default_billing_settings lookup.
    expect(createSection).toContain('createClientWithDefaults(trx, tenant, clientData as CreateClientWithDefaultsData)');
    expect(createSection).not.toContain("tenantScopedTable(trx, 'clients', tenant)");
    expect(createSection).not.toContain("knex('default_billing_settings')");
    expect(createSection).not.toContain("trx<IClient>('clients')");
    expect(createSection).not.toContain(".where({ tenant })");
  });

  it('uses structural tenant scoping for paginated client list roots', () => {
    const defaultLocationSection = sectionOf(listReadSource, 'export function buildDefaultClientLocationSubquery', 'export async function clientListQuery');
    const paginatedSection = sectionOf(listReadSource, 'export async function clientListQuery', 'export const ACCOUNT_MANAGER_NAME_SQL')
      + sectionBetween('export const getAllClientsPaginated', 'export const getClientsWithBillingCycleRangePaginated');
    const billingRangeSection = sectionBetween('export const getClientsWithBillingCycleRangePaginated', 'export const validateClientDeletion');

    expect(defaultLocationSection).toContain("tenantDb(trx, tenant).table('client_locations')");
    expect(defaultLocationSection).not.toContain('.where({ tenant, is_default: true })');

    expect(paginatedSection).toContain('const scopedDb = tenantDb(trx, tenant);');
    expect(paginatedSection).toContain("let baseQuery = scopedDb.table('clients as c')");
    expect(paginatedSection).toContain("scopedDb.tenantJoin(baseQuery, 'users as u'");
    expect(paginatedSection).toContain("scopedDb.tenantJoinSubquery(baseQuery, buildDefaultClientLocationSubquery(trx, tenant)");
    expect(paginatedSection).toContain("scopedDb.table('tag_mappings as tm')");
    expect(paginatedSection).toContain("baseQuery = baseQuery.where('c.lifecycle_status', lifecycleFilter)");
    expect(paginatedSection).toContain("scopedDb.tenantJoin(tagSubquery, 'tag_definitions as td'");
    expect(paginatedSection).toContain("tenantJoin(baseQuery, 'tenant_companies as tc'");
    expect(paginatedSection).not.toContain(".leftJoin(buildDefaultClientLocationSubquery");
    expect(paginatedSection).not.toContain("trx('clients as c')");
    expect(paginatedSection).not.toContain(".where({ 'c.tenant': tenant })");
    expect(paginatedSection).not.toContain(".where('tm.tenant', tenant)");

    expect(billingRangeSection).toContain('const scopedDb = tenantDb(trx, tenant);');
    expect(billingRangeSection).toContain("let baseQuery = scopedDb.table('clients as c')");
    expect(billingRangeSection).toContain("scopedDb.tenantJoin(baseQuery, 'users as u'");
    expect(billingRangeSection).toContain("scopedDb.tenantJoinSubquery(baseQuery, buildDefaultClientLocationSubquery(trx, tenant)");
    expect(billingRangeSection).toContain("scopedDb.table('tag_mappings as tm')");
    expect(billingRangeSection).toContain("scopedDb.tenantJoin(tagSubquery, 'tag_definitions as td'");
    expect(billingRangeSection).toContain("tenantJoin(baseQuery, 'tenant_companies as tc'");
    expect(billingRangeSection).toContain("tenantScopedTable(trx, 'client_billing_cycles as cbc', tenant)");
    expect(billingRangeSection).not.toContain(".leftJoin(buildDefaultClientLocationSubquery");
    expect(billingRangeSection).not.toContain("trx('clients as c')");
    expect(billingRangeSection).not.toContain(".where({ 'c.tenant': tenant })");
    expect(billingRangeSection).not.toContain(".where('tm.tenant', tenant)");
    expect(billingRangeSection).not.toContain(".where('cbc.tenant', tenant)");
  });

  it('selects every default-location column referenced by paginated client queries', () => {
    const defaultLocationSection = sectionOf(listReadSource, 'export function buildDefaultClientLocationSubquery', 'export async function clientListQuery');
    const paginatedSection = sectionOf(listReadSource, 'export async function clientListQuery', 'export const ACCOUNT_MANAGER_NAME_SQL')
      + sectionBetween('export const getAllClientsPaginated', 'export const getClientsWithBillingCycleRangePaginated');
    const billingRangeSection = sectionBetween('export const getClientsWithBillingCycleRangePaginated', 'export const validateClientDeletion');
    const outerLocationColumns = new Set(
      [...`${paginatedSection}\n${billingRangeSection}`.matchAll(/\bcl\.([a-z_0-9]+)/g)].map((match) => match[1])
    );
    const subqueryColumns = new Set([
      ...[...defaultLocationSection.matchAll(/'([a-z_0-9]+)'/g)].map((match) => match[1]),
      'rn',
    ]);

    for (const column of outerLocationColumns) {
      expect(subqueryColumns, `default-location subquery must expose cl.${column}`).toContain(column);
    }
  });

  it('uses structural tenant scoping for client deletion roots', () => {
    const validateDeleteSection = sectionBetween('export const validateClientDeletion', 'function tailorClientDeleteAlternatives');
    const deleteSection = sectionBetween('export const deleteClient', 'export async function generateClientCSVTemplate');

    expect(validateDeleteSection).toContain("tenantScopedTable(trx, 'clients', tenant)");
    expect(validateDeleteSection).toContain("tenantScopedTable(trx, 'tenant_companies', tenant)");
    expect(validateDeleteSection).not.toContain("trx('clients')");
    expect(validateDeleteSection).not.toContain("trx('tenant_companies')");
    expect(validateDeleteSection).not.toContain('.where({ client_id: clientId, tenant })');
    expect(validateDeleteSection).not.toContain('tenant,\n        is_default: true');

    expect(deleteSection).toContain("tenantScopedTable(trx, 'clients', tenant)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'tenant_companies', tenant)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'client_tax_settings', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'client_tax_rates', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'client_contracts', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'client_billing_cycles', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'client_billing_settings', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'client_payment_customers', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'client_locations', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'document_block_content', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'document_associations', tenantId)");
    expect(deleteSection).toContain("tenantScopedTable(trx, 'documents', tenantId)");
    expect(deleteSection).not.toContain(".where({ client_id: clientId, tenant })");
    expect(deleteSection).not.toContain('tenant,\n          is_default: true');
    expect(deleteSection).not.toContain('tenant: tenantId');
    expect(deleteSection).not.toContain("trx('client_tax_settings')");
    expect(deleteSection).not.toContain("trx('document_block_content')");
  });

  it('uses facade-derived tables for paginated client indexed search joins', () => {
    expect(source).toContain("import { applyClientListIndexedSearchFilter } from '../lib/listSearchSql';");

    const searchSection = sectionOf(searchSqlSource, 'export function applyClientListIndexedSearchFilter', 'export function buildContactListSearchQuery');

    expect(searchSection).toContain('const scopedDb = tenantDb(trx, tenant);');
    expect(searchSection).toContain("const searchIndex = tenantScopedDerivedTableSql(scopedDb, 'app_search_index', 'si');");
    expect(searchSection).toContain("const interactions = tenantScopedDerivedTableSql(scopedDb, 'interactions', 'im');");
    expect(searchSection).toContain("const documentAssociations = tenantScopedDerivedTableSql(scopedDb, 'document_associations', 'da');");
    expect(searchSection).toContain("const titleSearchClients = tenantScopedDerivedTableSql(scopedDb, 'clients', 'c2');");
    expect(searchSection).toContain("const locationSearchClients = tenantScopedDerivedTableSql(scopedDb, 'client_locations', 'cl_search');");
    expect(searchSection).toContain('const interactionJoin = tenantJoinSubquerySql(');
    expect(searchSection).toContain('const documentAssociationJoin = tenantJoinSubquerySql(');
    expect(searchSection).toContain('const searchMatchesJoin = tenantJoinSubquerySql(');
    expect(searchSection).toContain("joinedTenantColumn: 'im.tenant'");
    expect(searchSection).toContain("joinedTenantColumn: 'da.tenant'");
    expect(searchSection).toContain("joinedTenantColumn: 'sm.tenant'");
    expect(searchSection).not.toMatch(/im\.tenant\s*=\s*si\.tenant/);
    expect(searchSection).not.toMatch(/da\.tenant\s*=\s*si\.tenant/);
    expect(searchSection).not.toMatch(/sm\.client_id\s*=\s*c\.client_id\s+AND\s+sm\.tenant\s*=\s*c\.tenant/);
    expect(searchSection).not.toContain('FROM app_search_index si');
    expect(searchSection).not.toContain('WHERE si.tenant = ?');
  });
});
