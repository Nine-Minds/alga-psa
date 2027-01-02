import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

describe('low-risk billing tenant-scoped query contract', () => {
  it('registers low-risk billing tenant tables migrated in this swath', () => {
    const metadata = readSource('packages/db/src/lib/tenantTableMetadata.ts');

    for (const table of [
      'client_billing_settings',
      'clients',
      'contract_line_service_configuration',
      'contract_line_presets',
      'contract_lines',
      'contract_pricing_schedules',
      'contracts',
      'invoices',
      'quote_document_templates',
      'service_rate_tiers',
      'user_type_rates',
    ]) {
      expect(metadata).toContain(`${table}: { scope: 'tenant' }`);
    }
  });

  it('uses tenantDb for migrated action roots and joins', () => {
    const billingCurrency = readSource('packages/billing/src/actions/billingCurrencyActions.ts');
    const externalTaxImport = readSource('packages/billing/src/actions/externalTaxImportActions.ts');
    const material = readSource('packages/billing/src/actions/materialActions.ts');
    const usage = readSource('packages/billing/src/actions/usageActions.ts');
    const taxSource = readSource('packages/billing/src/actions/taxSourceActions.ts');
    const invoiceJob = readSource('packages/billing/src/actions/invoiceJobActions.ts');
    const contractPricingSchedules = readSource('packages/billing/src/actions/contractPricingScheduleActions.ts');
    const contractLineServiceConfiguration = readSource('packages/billing/src/actions/contractLineServiceConfigurationActions.ts');
    const inbound = readSource('packages/billing/src/actions/inboundActions.ts');
    const billingSchedule = readSource('packages/billing/src/actions/billingScheduleActions.ts');

    expect(billingCurrency).toContain('const db = tenantDb(knex, tenant);');
    expect(billingCurrency).toContain("db.tenantJoin(currenciesQuery, 'contracts as c'");

    expect(externalTaxImport).toContain("const query = facade.table('invoices as i')");
    expect(externalTaxImport).toContain("facade.tenantJoin(query, 'clients as c'");

    // Material queries moved into @alga-psa/inventory/lib: the billing action
    // delegates, and the lib scopes its list root and joins through the facade.
    expect(material).toContain("from '@alga-psa/inventory/lib';");
    expect(material).toContain('authorizeMaterialParent(trx, tenant');
    const inventoryMaterials = readSource('packages/inventory/src/lib/materials.ts');
    expect(inventoryMaterials).toContain('const scoped = tenantDb(trx, tenant);');
    expect(inventoryMaterials).toContain('scoped.table(`${cfg.table} as m`)');
    expect(inventoryMaterials).toContain("scoped.tenantJoin(query, 'service_catalog as sc', 'm.service_id', 'sc.service_id', { type: 'left' })");
    expect(inventoryMaterials).toContain("scoped.tenantJoin(query, 'product_inventory_settings as pis', 'm.service_id', 'pis.service_id', { type: 'left' })");
    expect(inventoryMaterials).toContain('WHERE sm.tenant = ? AND sm.tenant = m.tenant AND sm.source_doc_type = ?');

    expect(usage).toContain("facade.table('usage_tracking')");
    expect(usage).toContain("facade.tenantJoin(query, 'clients'");
    expect(usage).toContain("facade.tenantJoin(query, 'service_catalog'");

    expect(taxSource).toContain("db.table('invoices')");
    expect(taxSource).toContain("db.table('invoice_charges')");

    // Sender-name lookup moved to the tenant_companies party adapter
    // (179f5e1da0); the adapter carries the facade scoping.
    expect(invoiceJob).toContain('const tenantParty = await fetchTenantParty(knex, tenant);');
    expect(invoiceJob).toContain("actionError(INVOICE_ZIP_SCHEDULE_FAILURE, 'msp/invoicing:errors.jobs.schedulePdfFailed')");
    expect(invoiceJob).toContain("actionError(INVOICE_EMAIL_SCHEDULE_FAILURE, 'msp/invoicing:errors.jobs.scheduleEmailFailed')");
    expect(invoiceJob).toContain("messageKey: 'msp/invoicing:errors.jobs.recipientFailed'");
    expect(invoiceJob).toContain("messageKey: 'msp/invoicing:errors.jobs.sendFailed'");
    // Billing-recipient resolution (billing contact + billing/default location
    // reads) moved to the shared tenant-scoped resolver; every read there is
    // scoped through a single tenantDb handle.
    const billingRecipientService = readSource('packages/billing/src/services/invoiceBillingRecipientService.ts');
    expect(billingRecipientService).toContain('const db = tenantDb(knexOrTrx, tenantId);');
    expect(billingRecipientService).toContain(".table('contacts')");
    expect(billingRecipientService).toContain(".table('client_locations')");
    // Tenant-company + location lookup moved to the shared tenancy resolver so
    // the client portal's support-contact fallback can reuse it; the adapter
    // now delegates instead of querying tenant_companies directly.
    const tenantPartyAdapter = readSource('packages/billing/src/lib/adapters/tenantPartyAdapter.ts');
    expect(tenantPartyAdapter).toContain('const db = tenantDb(knexOrTrx, tenant);');
    expect(tenantPartyAdapter).toContain('fetchTenantDefaultCompanyLocationRow(knexOrTrx, tenant,');
    const tenantSupportContact = readSource('packages/tenancy/src/lib/tenantSupportContact.ts');
    expect(tenantSupportContact).toContain("db.table('tenant_companies as tc')");

    const quoteDocumentTemplates = readSource('packages/billing/src/actions/quoteDocumentTemplates.ts');
    expect(quoteDocumentTemplates).toContain("tenantScopedTable(trx, tenant, 'quote_document_templates')");

    const catalogDelete = readSource('shared/billingClients/services.ts');
    expect(catalogDelete).toContain('const db = tenantDb(trx, tenant);');
    expect(catalogDelete).toContain("db.table('service_catalog').where({ service_id: canonicalId }).del()");

    expect(contractPricingSchedules).toContain("tenantDb(knex, tenant).table('contracts')");
    expect(contractPricingSchedules).toContain("db.table<IContractPricingSchedule>('contract_pricing_schedules')");

    expect(contractLineServiceConfiguration).toContain("db.table('contract_lines as cl')");
    expect(contractLineServiceConfiguration).toContain("db.table('contract_line_service_configuration as cfg')");
    expect(contractLineServiceConfiguration).toContain("db.tenantJoin(query, 'contracts as c'");

    expect(inbound).toContain('const db = tenantDb(trx, tenant);');
    expect(inbound).toContain("db.table('invoices')");

    expect(billingSchedule).toContain("db.table('clients as c')");
    expect(billingSchedule).toContain("db.tenantJoin(query, 'client_billing_settings as s'");
    expect(billingSchedule).toContain("tenantDb(trx, tenant).table('client_billing_settings')");
  });

  it('uses tenantDb for small billing model roots', () => {
    const fixedConfig = readSource('packages/billing/src/models/contractLineServiceFixedConfig.ts');
    const bucketConfig = readSource('packages/billing/src/models/contractLineServiceBucketConfig.ts');
    const serviceConfiguration = readSource('packages/billing/src/models/contractLineServiceConfiguration.ts');
    const usageConfig = readSource('packages/billing/src/models/contractLineServiceUsageConfig.ts');
    const contractLine = readSource('packages/billing/src/models/contractLine.ts');
    const serviceType = readSource('packages/billing/src/models/serviceType.ts');
    const serviceRateTier = readSource('packages/billing/src/models/serviceRateTier.ts');
    const contractLinePreset = readSource('packages/billing/src/models/contractLinePreset.ts');
    const quoteDocumentTemplate = readSource('packages/billing/src/models/quoteDocumentTemplate.ts');
    const hourlyConfig = readSource('packages/billing/src/models/contractLineServiceHourlyConfig.ts');
    const templateSelection = readSource('packages/billing/src/lib/quote-template-ast/templateSelection.ts');

    expect(fixedConfig).toContain('tenantDb(this.knex, this.tenant).table(table)');
    expect(bucketConfig).toContain('tenantDb(this.knex, this.tenant).table(table)');
    expect(serviceConfiguration).toContain('tenantDb(this.knex, this.tenant).table(table)');
    expect(serviceConfiguration).toContain("tenantDb(trx, this.tenant).table('invoice_charge_details')");

    expect(usageConfig).toContain('tenantDb(this.knex, tenant).table(table)');
    expect(contractLine).toContain('tenantDb(conn, tenant).table<Row>(table)');
    expect(serviceType).toContain('tenantDb(conn, tenant).table<Row>(TABLE_NAME)');

    expect(serviceRateTier).toContain("tenantDb(conn, tenant).table<Row>('service_rate_tiers')");
    expect(contractLinePreset).toContain("tenantDb(conn, tenant).table<IContractLinePreset>('contract_line_presets')");
    expect(quoteDocumentTemplate).toContain("tenantDb(conn, tenant).table<IQuoteDocumentTemplate>('quote_document_templates')");
    expect(hourlyConfig).toContain("this.table('user_type_rates', tenant)");
    expect(templateSelection).toContain("tenantDb(knexOrTrx, tenant).table('quote_document_templates')");
    expect(templateSelection).toContain("tenantDb(knexOrTrx, tenant).table('quote_document_template_assignments')");
  });
});
