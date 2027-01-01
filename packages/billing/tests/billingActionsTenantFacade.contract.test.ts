import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import knex from 'knex';
import { tenantDb } from '@alga-psa/db';
import { buildPriceBookCreatedCatalogItemQuery, publishedServicePriceRows } from '../src/lib/catalog/publishedPriceBookRows';
import { buildCanonicalTemplateLineQuery } from '../src/repositories/contractTemplateLineRepository';

const repoRoot = path.resolve(import.meta.dirname, '../../..');

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function expectNoDirectRoots(source: string, tables: string[]): void {
  const tablePattern = tables.join('|');
  expect(source).not.toMatch(new RegExp(`\\b(?:db|knex|trx)\\('(?:${tablePattern})(?:\\s+as\\s+[^']+)?'\\)`));
}

describe('billing action tenant facade migration contract', () => {
  it('registers tenant-owned tables migrated in this action swath', () => {
    const metadata = readSource('packages/db/src/lib/tenantTableMetadata.ts');

    for (const table of [
      'client_billing_settings',
      'clients',
      'contract_line_service_configuration',
      'contract_line_service_bucket_config',
      'contract_line_service_defaults',
      'contract_line_service_hourly_config',
      'contract_line_service_usage_config',
      'contract_line_services',
      'contract_lines',
      'contract_pricing_schedules',
      'contract_template_line_defaults',
      'contract_template_line_fixed_config',
      'contract_template_line_service_bucket_config',
      'contract_template_line_service_configuration',
      'contract_template_line_service_hourly_config',
      'contract_template_line_service_usage_config',
      'contract_template_line_services',
      'contract_template_lines',
      'contract_templates',
      'contracts',
      'default_billing_settings',
      'invoices',
      'service_catalog',
      'service_prices',
      'service_types',
    ]) {
      expect(metadata).toContain(`${table}: { scope: 'tenant' }`);
    }
  });

  it('uses tenantDb for migrated billing action roots and joins', () => {
    const pricingSchedules = readSource('packages/billing/src/actions/contractPricingScheduleActions.ts');
    expect(pricingSchedules).toContain("tenantDb(knex, tenant).table('contracts')");
    expect(pricingSchedules).toContain("db.table<IContractPricingSchedule>('contract_pricing_schedules')");
    expectNoDirectRoots(pricingSchedules, ['contracts', 'contract_pricing_schedules']);

    const serviceConfiguration = readSource('packages/billing/src/actions/contractLineServiceConfigurationActions.ts');
    expect(serviceConfiguration).toContain("db.table('contract_lines as cl')");
    expect(serviceConfiguration).toContain("db.table('contract_line_service_configuration as cfg')");
    expect(serviceConfiguration).toContain("db.tenantJoin(query, 'contract_lines as cl'");
    expect(serviceConfiguration).toContain("db.tenantJoin(query, 'contracts as c'");
    expectNoDirectRoots(serviceConfiguration, [
      'contract_line_service_configuration',
      'contract_lines',
      'contracts',
    ]);

    const inbound = readSource('packages/billing/src/actions/inboundActions.ts');
    expect(inbound).toContain('const db = tenantDb(trx, tenant);');
    expect(inbound).toContain("db.table('invoices')");
    expectNoDirectRoots(inbound, ['invoices']);

    const billingSchedule = readSource('packages/billing/src/actions/billingScheduleActions.ts');
    expect(billingSchedule).toContain("db.table('clients as c')");
    expect(billingSchedule).toContain("db.tenantJoin(query, 'client_billing_settings as s'");
    expect(billingSchedule).toContain("tenantDb(trx, tenant).table('client_billing_settings')");
    expectNoDirectRoots(billingSchedule, ['client_billing_settings', 'clients']);
  });

  it('keeps billing action joins tenant-scoped through observable facade queries', async () => {
    const serviceActions = readSource('packages/billing/src/actions/serviceActions.ts');
    const currentCatalogRates = readSource('packages/billing/src/lib/catalog/currentCatalogRates.ts');
    const invoiceQueries = readSource('packages/billing/src/actions/invoiceQueries.ts');
    const billingCycleActions = readSource('packages/billing/src/actions/billingCycleActions.ts');

    const connection = knex({ client: 'pg' });
    try {
      const query = buildPriceBookCreatedCatalogItemQuery(tenantDb(connection, 'tenant-a'), ['service-a']);
      const compiled = query.toSQL();
      expect(compiled.sql).toContain('"outcome"."tenant" = ?');
      expect(compiled.sql).toContain('"job"."tenant" = "outcome"."tenant"');
      expect(compiled.bindings).toContain('tenant-a');
      expect(compiled.sql).toContain('"outcome"."target_entity_id" in (?)');

      const prices = publishedServicePriceRows(connection, 'tenant-a').whereIn('service_id', ['service-a']).toSQL();
      expect(prices.sql).toContain('"service_prices"."tenant" = ?');
      expect(prices.sql).toContain('published_book.tenant = service_prices.tenant');
      expect(prices.bindings).toContain('tenant-a');
    } finally {
      await connection.destroy();
    }

    // The picker forwards its pricing context to the tenant-scoped resolver,
    // which uses the price and import-provenance queries compiled above.
    expect(serviceActions).toContain(
      'resolveCurrentCatalogRates(trx, tenant, rows, currencyCode, options.pricing_context)',
    );
    expect(currentCatalogRates).toContain('publishedServicePriceRows(trx, tenant)');
    expect(currentCatalogRates).toContain('priceBookCreatedCatalogItemIds(trx, tenant, serviceIds)');
    for (const source of [serviceActions, currentCatalogRates]) {
      expectNoDirectRoots(source, ['service_prices']);
      expect(source).not.toContain("trx.table('service_prices')");
      expect(source).not.toMatch(/\b(FROM|JOIN)\s+service_prices\s+(sp\w*|AS\b|WHERE\b|ON\b)/i);
    }

    expect(invoiceQueries).toContain("db.subquery('invoice_charges as ic')");
    expect(invoiceQueries).toContain("db.tenantJoin(subquery, 'invoice_charge_details as iid'");
    expect(invoiceQueries).toContain("db.tenantWhereColumn(subquery, 'ic.tenant', `${outerInvoiceAlias}.tenant`)");
    expect(invoiceQueries).not.toContain('FROM invoice_charges ic');
    expect(invoiceQueries).not.toContain('AND ic.tenant = invoices.tenant');

    expect(billingCycleActions).toContain("db.tenantJoinSubquery(query, recurringSummaryQuery");
    expect(billingCycleActions).toContain('buildAssignmentContractIdsSubquery(db, trx,');
    expect(billingCycleActions).toContain("db.tenantJoin(subquery, 'client_contracts as cc'");
    expect(billingCycleActions).toContain("db.tenantJoin(subquery, 'contracts as ct'");
    expect(billingCycleActions).not.toContain('detailServicePeriodStartSql');
    expect(billingCycleActions).not.toContain('and ic.tenant = i.tenant');
    expect(billingCycleActions).not.toContain('and cc.tenant = ic.tenant');
    expect(billingCycleActions).not.toContain('and ct.tenant = cc.tenant');
  });

  it('uses tenantDb for contract line service action roots and joins', () => {
    const source = readSource('packages/billing/src/actions/contractLineServiceActions.ts');

    expect(source).toContain("import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';");
    const membership = readSource('packages/billing/src/lib/billing/contractLineMembership.ts');
    expect(membership).toContain('function tenantScopedTable(');
    expect(membership).toContain("tenantScopedTable(trx, tenant, 'contract_template_lines')");
    expect(source).toContain("tenantScopedTable(trx, tenant, 'contract_line_services')");
    expect(source).toContain("tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration')");
    expect(source).toContain("facade.tenantJoin(query, 'service_catalog as sc'");
    expect(source).toContain("facade.tenantJoin(query, 'service_types as st'");

    expectNoDirectRoots(source, [
      'contract_line_services',
      'contract_lines',
      'contract_template_line_service_bucket_config',
      'contract_template_line_service_configuration',
      'contract_template_line_service_hourly_config',
      'contract_template_line_service_usage_config',
      'contract_template_line_services',
      'contract_template_lines',
      'contracts',
      'service_catalog',
      'service_prices',
      'service_types',
    ]);
  });

  it('uses tenantDb for contract line mapping action/model roots', async () => {
    const actions = readSource('packages/billing/src/actions/contractLineMappingActions.ts');
    const templateLineRepo = readSource('packages/billing/src/repositories/contractTemplateLineRepository.ts');
    const model = readSource('packages/billing/src/models/contractLineMapping.ts');

    expect(actions).toContain("import { createTenantKnex, tenantDb } from '@alga-psa/db';");
    expect(actions).toContain("tenantScopedTable(trx, tenant, 'contracts')");
    expect(actions).toContain("tenantScopedTable(knex, tenant, 'contract_template_lines')");
    expect(actions).toContain("tenantScopedTable(knex, tenant, 'contract_template_line_service_configuration')");
    expect(actions).toContain('fetchContractTemplateLines(trx, tenant, contractId)');

    expect(templateLineRepo).toContain("import { tenantDb } from '@alga-psa/db';");
    expect(templateLineRepo).toContain("db.table('contract_template_lines as lines')");
    expect(templateLineRepo).toContain("'contract_template_line_fixed_config as fixed'");
    expect(templateLineRepo).toContain('db.tenantJoin(');

    const connection = knex({ client: 'pg' });
    try {
      const compiled = buildCanonicalTemplateLineQuery(connection, 'tenant-a')
        .where('lines.template_id', 'tpl-1')
        .toSQL();
      expect(compiled.sql).toContain('"lines"."tenant" = ?');
      expect(compiled.sql).toContain('"fixed"."tenant" = "lines"."tenant"');
      expect(compiled.bindings).toContain('tenant-a');
    } finally {
      await connection.destroy();
    }

    expectNoDirectRoots(templateLineRepo, [
      'contract_template_line_fixed_config',
      'contract_template_lines',
      'contract_templates',
    ]);

    expect(model).toContain("import { createTenantKnex, tenantDb } from '@alga-psa/db';");
    expect(model).toContain("tenantScopedTable(db, tenant, 'contract_templates')");
    expect(model).toContain("tenantScopedTable(db, tenant, 'contract_lines')");
    expect(model).toContain("facade.tenantJoin(query, 'contract_template_line_fixed_config as tfc'");

    expectNoDirectRoots(actions, [
      'contract_line_service_bucket_config',
      'contract_line_service_configuration',
      'contract_line_service_defaults',
      'contract_line_service_hourly_config',
      'contract_line_service_usage_config',
      'contract_line_services',
      'contract_lines',
      'contract_template_line_defaults',
      'contract_template_line_fixed_config',
      'contract_template_line_service_bucket_config',
      'contract_template_line_service_configuration',
      'contract_template_line_service_hourly_config',
      'contract_template_line_service_usage_config',
      'contract_template_line_services',
      'contract_template_lines',
      'contract_templates',
      'contracts',
    ]);

    expectNoDirectRoots(model, [
      'contract_lines',
      'contract_template_line_fixed_config',
      'contract_template_lines',
      'contract_templates',
      'contracts',
    ]);
  });

  it('uses tenantDb for contract action summary/assignment/overview roots', () => {
    const source = readSource('packages/billing/src/actions/contractActions.ts');

    expect(source).toContain("import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';");
    expect(source).toContain("facade.tenantJoin(query, 'client_contracts as cc'");
    expect(source).toContain("facade.tenantJoin(query, 'default_billing_settings as dbs'");
    expect(source).toContain("facade.tenantJoin(lineQuery, 'contract_template_line_fixed_config as tfc'");
    expect(source).toContain("facade.tenantJoin(serviceQuery, 'service_catalog as s'");
    expect(source).toContain("tenantScopedTable(knex, tenant, 'contract_line_service_configuration as config')");

    expectNoDirectRoots(source, [
      'client_contracts',
      'clients',
      'contract_line_service_configuration',
      'contract_line_services',
      'contract_lines',
      'contract_template_line_fixed_config',
      'contract_template_line_service_configuration',
      'contract_template_line_services',
      'contract_template_lines',
      'contract_templates',
      'contracts',
      'default_billing_settings',
      'service_catalog',
    ]);
  });

  it('uses tenantDb for contract line repository clone inserts', () => {
    const source = readSource('packages/billing/src/repositories/contractLineRepository.ts');
    const cloneSection = source.slice(
      source.indexOf('export async function ensureTemplateLineSnapshot'),
      source.indexOf('export async function addContractLine'),
    );

    expect(cloneSection).toContain("tenantScopedTable(knex, tenant, 'contract_template_lines').insert");
    expect(cloneSection).toContain("tenantScopedTable(trx, tenant, 'contract_lines').insert");
    expect(cloneSection).toContain("tenantScopedTable(trx, tenant, 'contract_line_service_configuration').insert");
    expect(cloneSection).toContain("tenantScopedTable(trx, tenant, 'contract_line_service_defaults').insert");

    expectNoDirectRoots(cloneSection, [
      'contract_line_service_bucket_config',
      'contract_line_service_configuration',
      'contract_line_service_defaults',
      'contract_line_service_hourly_config',
      'contract_line_service_usage_config',
      'contract_line_services',
      'contract_lines',
      'contract_template_lines',
    ]);
  });
});
