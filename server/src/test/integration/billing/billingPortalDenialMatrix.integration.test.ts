import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as rbac from '@alga-psa/auth/rbac';
import * as billingDb from '@alga-psa/db';
import * as authorization from '@alga-psa/billing/lib/billing/contractAuthorization';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { listIgnoredBundledServiceRates } from '@alga-psa/shared/billingClients/bundledServiceRateRule';
import { templateAmountSlotKey } from '@alga-psa/shared/billingClients/templateAmounts';
import type { IUserWithRoles } from '@alga-psa/types';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createSeatCatalog, createSeatClient, ensureFixtureTenant } from '../../../../test-utils/perSeatFixtures';
import { createUser } from '../../../../test-utils/testDataFactory';

import * as cycles from '@alga-psa/billing/actions/billingCycleActions';
import * as overlays from '@alga-psa/billing/actions/bucketOverlayActions';
import * as pools from '@alga-psa/billing/actions/bucketPoolActions';
import * as lines from '@alga-psa/billing/actions/contractLineAction';
import * as mappings from '@alga-psa/billing/actions/contractLineMappingActions';
import * as presets from '@alga-psa/billing/actions/contractLinePresetActions';
import * as editor from '@alga-psa/billing/actions/contractLineSaveAction';
import * as semantics from '@alga-psa/billing/actions/contractLineSemanticsActions';
import * as membership from '@alga-psa/billing/actions/contractLineServiceActions';
import * as configs from '@alga-psa/billing/actions/contractLineServiceConfigurationActions';
import * as unitPricing from '@alga-psa/billing/actions/contractLineUnitPricingActions';
import * as schedules from '@alga-psa/billing/actions/contractPricingScheduleActions';
import * as reports from '@alga-psa/billing/actions/contractReportActions';
import * as priceSets from '@alga-psa/billing/actions/contractTemplatePriceSetActions';
import * as wizard from '@alga-psa/billing/actions/contractWizardActions';
import * as costRates from '@alga-psa/billing/actions/costRateActions';
import * as documents from '@alga-psa/billing/actions/documentTemplateActions';
import * as hours from '@alga-psa/billing/actions/hourBlockActions';
import * as prepaid from '@alga-psa/billing/actions/prepaidBlockActions';
import * as rateReview from '@alga-psa/billing/actions/rateReviewActions';
import * as tiers from '@alga-psa/billing/actions/serviceRateTierActions';

let db: Knex;
let tenant: string;
let caller: IUserWithRoles;
let admin: IUserWithRoles;
let finance: IUserWithRoles;
let mspReader: IUserWithRoles;
let mspUpdater: IUserWithRoles;
let mspCreator: IUserWithRoles;
let mspDeleter: IUserWithRoles;

const withAuth = vi.hoisted(() => <Args extends unknown[], Result>(
  action: (user: IUserWithRoles, context: { tenant: string }, ...args: Args) => Promise<Result>,
) => (...args: Args) => runWithTenant(tenant, () => action(caller, { tenant }, ...args)));

vi.mock('@alga-psa/auth/withAuth', () => ({ withAuth }));
vi.mock('@alga-psa/auth', async () => ({
  ...(await import('../../../../test-utils/authModuleMock')).createAuthModuleMock(),
  ...(await import('@alga-psa/auth/rbac')),
  withAuth,
}));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: db, tenant }),
  getConnection: async () => db,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(),
  publishUnregisteredEventType: vi.fn(),
  publishBuiltWorkflowEvent: vi.fn(),
}));

const table = (name: string) => tenantDb(db, tenant).table(name);
const ids = {
  contract: randomUUID(), draft: randomUUID(), template: randomUUID(), templateLine: randomUUID(),
  templateHourly: randomUUID(), fixed: randomUUID(), hourly: randomUUID(), usage: randomUUID(),
  prepaid: randomUUID(), unattached: randomUUID(), fixedConfig: randomUUID(), hourlyConfig: randomUUID(),
  usageConfig: randomUUID(), templateConfig: randomUUID(), invoice: randomUUID(), preset: randomUUID(),
  pool: randomUUID(), businessHours: randomUUID(), schedule: randomUUID(), tier: randomUUID(),
  document: randomUUID(), costRate: randomUUID(), hourBlock: randomUUID(),
};
let clientId: string;
let billingCycleId: string;
let serviceId: string;
let hourlyServiceId: string;
let usageServiceId: string;
let spareServiceId: string;
let editVersion: string;
const templateName = 'Private MSP billing template';
const documentName = 'Private MSP payment instructions';
const alternateDocumentId = randomUUID();
const fixedTemplatePrice = templateAmountSlotKey('line_base_rate', { template_line_id: ids.templateLine });
const storedRate = 12347;
const start = '2026-01-01';
const end = '2026-02-01';

async function actor(
  roleName: string, userType: 'client' | 'internal', grants: string[], contactId?: string,
): Promise<IUserWithRoles> {
  const client = userType === 'client';
  const userId = await createUser(db, tenant, {
    user_type: userType,
    contact_id: contactId,
    email: `${roleName.toLowerCase().replaceAll(' ', '.')}@billing-matrix.test`,
  });
  const roleId = randomUUID();
  await table('roles').insert({ tenant, role_id: roleId, role_name: roleName, client, msp: !client });
  await table('user_roles').insert({ tenant, role_id: roleId, user_id: userId });
  for (const action of grants) {
    let permission = await table('permissions')
      .where({ resource: 'billing', action, client, msp: !client }).first('permission_id');
    if (!permission) {
      [permission] = await table('permissions')
        .insert({ tenant, permission_id: randomUUID(), resource: 'billing', action, client, msp: !client })
        .returning('permission_id');
    }
    await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
  }
  const row = await table('users').where({ user_id: userId }).first();
  expect(row).toBeDefined();
  return { ...row, clientId: client ? clientId : undefined, roles: [] } as IUserWithRoles;
}

async function insert(name: string, values: Record<string, unknown>) {
  await table(name).insert({ tenant, ...values });
}

async function seedBillingTargets() {
  const client = await createSeatClient(db, tenant, { name: 'Private MSP billing customer' });
  clientId = client.clientId;
  billingCycleId = await client.addMonthlyCycle(start, end);
  const catalog = await createSeatCatalog(db, tenant, [
    { name: 'Private MSP recurring unit', rateCents: storedRate },
    { name: 'Private MSP labor', rateCents: storedRate },
    { name: 'Private MSP metered unit', rateCents: storedRate },
    { name: 'Private MSP candidate service', rateCents: storedRate },
  ]);
  [serviceId, hourlyServiceId, usageServiceId, spareServiceId] = catalog.map((service) => service.serviceId);
  await table('service_catalog').where({ service_id: hourlyServiceId }).update({ billing_method: 'hourly' });
  await table('service_catalog').where({ service_id: usageServiceId }).update({ billing_method: 'usage' });

  const contactId = randomUUID();
  await insert('contacts', { contact_name_id: contactId, client_id: clientId, full_name: 'Portal billing contact', email: 'contact@billing-matrix.test' });
  admin = await actor('Portal Admin', 'client', ['read', 'create', 'update'], contactId);
  finance = await actor('Portal Finance', 'client', ['read'], contactId);
  mspReader = await actor('MSP Read', 'internal', ['read']);
  mspUpdater = await actor('MSP Update', 'internal', ['update']);
  mspCreator = await actor('MSP Create', 'internal', ['create']);
  mspDeleter = await actor('MSP Delete', 'internal', ['delete']);

  await insert('contracts', {
    contract_id: ids.contract, contract_name: 'Private MSP recurring contract', owner_client_id: clientId,
    billing_frequency: 'monthly', currency_code: 'USD',
  });
  await insert('contracts', {
    contract_id: ids.draft, contract_name: 'Private MSP draft contract', owner_client_id: clientId,
    billing_frequency: 'monthly', currency_code: 'USD', status: 'draft',
  });
  const assignmentId = randomUUID();
  await insert('client_contracts', {
    client_contract_id: assignmentId, contract_id: ids.contract, client_id: clientId, start_date: start, is_active: true,
  });
  for (const [id, type] of [[ids.fixed, 'Fixed'], [ids.hourly, 'Hourly'], [ids.usage, 'Usage'], [ids.prepaid, 'Hourly']]) {
    await insert('contract_lines', {
      contract_line_id: id, contract_line_name: `Private MSP ${type} line`, contract_id: ids.contract,
      contract_line_type: type, billing_frequency: 'monthly', billing_timing: type === 'Fixed' ? 'advance' : 'arrears',
      custom_rate: storedRate, rate_provenance: 'custom',
    });
  }
  await insert('contract_lines', {
    contract_line_id: ids.unattached, contract_line_name: 'Unattached billing line',
    contract_line_type: 'Fixed', billing_frequency: 'monthly',
  });
  await insert('contract_templates', { template_id: ids.template, template_name: templateName, currency_code: 'USD', template_status: 'published' });
  for (const [id, type, index] of [[ids.templateLine, 'Fixed', 0], [ids.templateHourly, 'Hourly', 1]]) {
    await insert('contract_template_lines', {
      template_line_id: id, template_id: ids.template, template_line_name: `Private MSP template ${type}`,
      line_type: type, display_order: index, billing_frequency: 'monthly',
    });
  }

  for (const [line, service, config, type] of [
    [ids.fixed, serviceId, ids.fixedConfig, 'Fixed'],
    [ids.hourly, hourlyServiceId, ids.hourlyConfig, 'Hourly'],
    [ids.usage, usageServiceId, ids.usageConfig, 'Usage'],
  ]) {
    const member = { contract_line_id: line, service_id: service, quantity: 2, custom_rate: storedRate };
    await insert('contract_line_services', member);
    await insert('contract_line_service_configuration', { ...member, config_id: config, configuration_type: type });
  }
  await insert('contract_line_service_fixed_config', {
    config_id: ids.fixedConfig, pricing_basis: 'unit', base_rate: storedRate, base_rate_basis: 'per_unit', rate_provenance: 'custom',
  });
  await insert('contract_line_service_hourly_config', { config_id: ids.hourlyConfig, minimum_billable_time: 30, round_up_to_nearest: 5 });
  await insert('contract_line_service_hourly_configs', { config_id: ids.hourlyConfig, hourly_rate: storedRate, minimum_billable_time: 30, round_up_to_nearest: 5 });
  await insert('user_type_rates', { rate_id: randomUUID(), config_id: ids.hourlyConfig, user_type: 'senior', rate: storedRate });
  await insert('contract_line_service_usage_config', {
    config_id: ids.usageConfig, unit_of_measure: 'unit', unit_code: 'C62', enable_tiered_pricing: true,
    minimum_usage: 1, measurement_mode: 'additive', base_rate: storedRate,
  });
  await insert('contract_line_service_rate_tiers', {
    tier_id: randomUUID(), config_id: ids.usageConfig, min_quantity: 1, max_quantity: null, rate: storedRate,
  });
  await insert('contract_line_service_defaults', { contract_line_id: ids.fixed, service_id: serviceId, line_type: 'Fixed', metadata: { quantity: 2 } });
  const templateMember = { template_line_id: ids.templateLine, service_id: serviceId, quantity: 2 };
  await insert('contract_template_line_services', templateMember);
  await insert('contract_template_line_service_configuration', { ...templateMember, config_id: ids.templateConfig, configuration_type: 'Fixed' });
  await insert('contract_template_line_service_fixed_config', { config_id: ids.templateConfig, base_rate: storedRate });
  await insert('contract_template_line_services', { template_line_id: ids.templateHourly, service_id: hourlyServiceId, quantity: 1 });
  await insert('contract_line_services', { contract_line_id: ids.prepaid, service_id: hourlyServiceId, quantity: 1 });
}

const templateAst: Parameters<typeof documents.saveDocumentTemplate>[1]['templateAst'] = {
  kind: 'invoice-template-ast', version: 1, layout: { id: 'root', type: 'document', children: [] },
};

async function seedRelatedRows() {
  await insert('invoices', {
    invoice_id: ids.invoice, client_id: clientId, billing_cycle_id: billingCycleId,
    invoice_number: 'PRIVATE-MSP-0001', invoice_date: start, due_date: end, total_amount: storedRate, status: 'draft',
    billing_period_start: start, billing_period_end: end,
  });

  const chargeId = randomUUID();
  await insert('invoice_charges', {
    item_id: chargeId, invoice_id: ids.invoice, service_id: serviceId,
    description: 'Private recurring charge', quantity: 1, unit_price: storedRate, total_price: storedRate,
  });
  const detailId = randomUUID();
  await insert('invoice_charge_details', {
    item_detail_id: detailId, item_id: chargeId, service_id: serviceId, config_id: ids.fixedConfig,
    quantity: 1, rate: storedRate, service_period_start: start, service_period_end: end, billing_timing: 'advance',
  });
  await insert('recurring_service_periods', {
    schedule_key: 'private-fixed-schedule', period_key: 'private-fixed-period',
    obligation_id: ids.fixed, charge_family: 'fixed', lifecycle_state: 'billed',
    cadence_owner: 'contract', due_position: 'advance', provenance_kind: 'generated', source_rule_version: 'test',
    service_period_start: start, service_period_end: end, invoice_window_start: start, invoice_window_end: end,
    invoice_id: ids.invoice, invoice_charge_id: chargeId, invoice_charge_detail_id: detailId, invoice_linked_at: db.fn.now(),
  });

  await insert('contract_line_presets', {
    preset_id: ids.preset, preset_name: 'Private MSP preset', contract_line_type: 'Fixed', billing_frequency: 'monthly',
  });
  await insert('contract_line_preset_services', { preset_id: ids.preset, service_id: serviceId, quantity: 2, custom_rate: storedRate });
  await insert('contract_line_preset_fixed_config', { preset_id: ids.preset, base_rate: storedRate });

  await insert('business_hours_schedules', { schedule_id: ids.businessHours, schedule_name: 'Private MSP schedule', is_default: true });
  await insert('contract_line_buckets', {
    bucket_id: ids.pool, contract_line_id: ids.hourly, bucket_name: 'Private MSP allowance',
    total_minutes: 360, overage_rate: storedRate, allow_rollover: true, billing_period: 'monthly', covers_all_services: false,
  });
  await insert('contract_line_bucket_services', {
    bucket_id: ids.pool, contract_line_id: ids.hourly, service_id: hourlyServiceId, burn_multiplier: 1,
  });
  await insert('contract_pricing_schedules', {
    schedule_id: ids.schedule, contract_id: ids.contract, contract_line_id: ids.fixed, effective_date: end, custom_rate: storedRate,
  });
  await insert('contract_line_unit_pricing_revisions', {
    contract_line_id: ids.fixed, service_id: serviceId, config_id: ids.fixedConfig,
    revision_id: randomUUID(), quantity: 2, unit_rate_cents: storedRate, price_policy: 'override', version: 1, effective_period_start: start,
  });
  await insert('service_rate_tiers', { tier_id: ids.tier, service_id: usageServiceId, min_quantity: 1, max_quantity: null, rate: storedRate });
  await insert('contract_template_line_fixed_config', { template_line_id: ids.templateLine, base_rate: storedRate });
  await insert('contract_template_price_sets', { template_id: ids.template, currency_code: 'EUR' });
  await insert('contract_template_prices', {
    template_id: ids.template, currency_code: 'EUR', template_line_id: ids.templateLine,
    slot_kind: 'line_base_rate', slot_key: fixedTemplatePrice, rate: storedRate,
  });

  const block = { block_minutes: 180, block_price: storedRate, sold_as_service_id: hourlyServiceId };
  await insert('contract_line_prepaid_blocks', { contract_line_id: ids.prepaid, ...block });
  await insert('contract_template_line_prepaid_blocks', { template_line_id: ids.templateHourly, ...block });
  await insert('hour_blocks', {
    block_id: ids.hourBlock, client_id: clientId, service_id: hourlyServiceId, total_minutes: 120,
    remaining_minutes: 90, hourly_rate: storedRate, status: 'active',
  });
  await insert('hour_block_service_scopes', { block_id: ids.hourBlock, service_id: hourlyServiceId });
  await insert('user_cost_rates', { rate_id: ids.costRate, user_id: mspUpdater.user_id, effective_from: start, cost_rate: storedRate });

  // The document store predates these tables' registration in tenantDb.
  await db('document_templates').insert({
    tenant, template_id: ids.document, document_type: 'sales-order', name: documentName, templateAst, is_default: true,
  });
  await db('document_template_assignments').insert([
    { tenant, document_type: 'sales-order', scope_type: 'tenant', template_source: 'custom', template_id: ids.document },
    { tenant, document_type: 'sales-order', scope_type: 'client', scope_id: clientId, template_source: 'custom', template_id: ids.document },
  ]);
}

const pricingScope = () => ({ contract_line_id: ids.fixed, service_id: serviceId, config_id: ids.fixedConfig });
const effectivePrice = () => ({ ...pricingScope(), service_period_start: start });
const priceChange = () => ({
  ...pricingScope(), effective_period_start: end, quantity: 3, unit_rate_cents: 25000, price_policy: 'override' as const,
});
const newLine = () => ({ tenant, contract_line_name: 'Changed line', contract_line_type: 'Fixed' as const, billing_frequency: 'monthly' });
const newPreset = () => ({ preset_name: 'Changed preset', contract_line_type: 'Fixed' as const, billing_frequency: 'monthly' });
const usageChange = () => ({
  contractLineId: ids.usage, serviceId: usageServiceId, base_rate: 21000, unit_of_measure: 'unit',
  minimum_usage: 5, enable_tiered_pricing: true, tiers: [{ min_quantity: 1, rate: 22000 }],
});
const bucketChange = { total_minutes: 240, overage_rate: 22000, allow_rollover: false, billing_period: 'monthly' as const };
const poolChange = { ...bucketChange, bucket_name: 'Changed pool', covers_all_services: false };
const blockChange = () => ({ block_minutes: 240, block_price: 24000, sold_as_service_id: hourlyServiceId });
const hourGrant = () => ({ clientId, serviceId: hourlyServiceId, hours: 2, hourlyRate: 24000, reason: 'Adjust allowance' });
const tierChange = () => ({ service_id: usageServiceId, min_quantity: 2, max_quantity: null, rate: 20000 });
const costRateScope = () => ({ user_id: mspUpdater.user_id, effective_from: start });
const invoiceScope = () => ({ invoiceId: ids.invoice, billingCycleId });

const readers = {
  getBillingCycle: () => cycles.getBillingCycle(clientId),
  canCreateNextBillingCycle: () => cycles.canCreateNextBillingCycle(clientId),
  getNextBillingCycleStatusForClients: () => cycles.getNextBillingCycleStatusForClients([clientId]),
  getInvoicedBillingCycles: () => cycles.getInvoicedBillingCycles(),
  getRecurringInvoiceHistoryPaginated: () => cycles.getRecurringInvoiceHistoryPaginated(),
  getInvoicedBillingCyclesPaginated: () => cycles.getInvoicedBillingCyclesPaginated(),
  getAllBillingCycles: () => cycles.getAllBillingCycles(),

  getContractLines: () => lines.getContractLines(),
  getContractLineById: () => lines.getContractLineById(ids.fixed),
  hasContractLineProtectedHistory: () => lines.hasContractLineProtectedHistory(ids.fixed),
  getCombinedFixedPlanConfiguration: () => lines.getCombinedFixedPlanConfiguration(ids.fixed, serviceId),
  getContractLineFixedConfig: () => lines.getContractLineFixedConfig(ids.fixed),

  getContractLinePresets: () => presets.getContractLinePresets(),
  getContractLinePresetById: () => presets.getContractLinePresetById(ids.preset),
  getContractLinePresetServices: () => presets.getContractLinePresetServices(ids.preset),
  getContractLinePresetServiceCounts: () => presets.getContractLinePresetServiceCounts(),
  getContractLinePresetFixedConfig: () => presets.getContractLinePresetFixedConfig(ids.preset),

  getContractLineServices: () => membership.getContractLineServices(ids.fixed),
  getContractLineServicesWithNames: () => membership.getContractLineServicesWithNames(ids.fixed),
  getContractLineService: () => membership.getContractLineService(ids.fixed, serviceId),
  getTemplateServicePriceCurrencies: () => membership.getTemplateServicePriceCurrencies(ids.templateLine, serviceId),
  getContractLineServicesWithConfigurations: () => membership.getContractLineServicesWithConfigurations(ids.fixed, 'live'),
  getTemplateLineServicesWithConfigurations: () => membership.getTemplateLineServicesWithConfigurations(ids.templateLine),
  getConfigurationWithDetails: () => configs.getConfigurationWithDetails(ids.fixedConfig),
  getConfigurationsForPlan: () => configs.getConfigurationsForPlan(ids.fixed),
  getConfigurationsForContractLine: () => configs.getConfigurationsForContractLine(ids.fixed),
  getConfigurationForService: () => configs.getConfigurationForService(ids.fixed, serviceId),
  getContractLineConfigurationForService: () => configs.getContractLineConfigurationForService(ids.fixed, serviceId),

  getContractLineEditVersion: () => editor.getContractLineEditVersion(ids.fixed),
  getNextContractServiceBoundary: () => semantics.getNextContractServiceBoundary(ids.fixed),
  getContractLineMappings: () => mappings.getContractLineMappings(ids.contract),
  getDetailedContractLines: () => mappings.getDetailedContractLines(ids.contract),
  isContractLineAttached: () => mappings.isContractLineAttached(ids.contract, ids.fixed),
  getEffectiveRecurringUnitPricing: () => unitPricing.getEffectiveRecurringUnitPricing(effectivePrice()),
  getEffectiveUnitPricing: () => unitPricing.getEffectiveUnitPricing(effectivePrice()),
  resolveRecurringUnitMidPeriod: () => unitPricing.resolveRecurringUnitMidPeriod({ ...pricingScope(), mid_period_date: '2026-01-15' }),
  listRecurringUnitPricingRevisions: () => unitPricing.listRecurringUnitPricingRevisions(pricingScope()),
  listRecurringUnitPricingRevisionHistory: () => unitPricing.listRecurringUnitPricingRevisionHistory(pricingScope()),
  getPricingScheduleLineScopes: () => schedules.getPricingScheduleLineScopes(ids.contract),
  getPricingSchedulesByContract: () => schedules.getPricingSchedulesByContract(ids.contract),
  getPricingScheduleById: () => schedules.getPricingScheduleById(ids.schedule),
  getContractTemplatePricing: () => priceSets.getContractTemplatePricing(ids.template),
  previewRateReclassification: () => rateReview.previewRateReclassification(),
  previewContractLineRateReset: () => rateReview.previewContractLineRateReset(ids.fixed),
  getServiceRateTiers: () => tiers.getServiceRateTiers(usageServiceId),
  getServiceRateTierById: () => tiers.getServiceRateTierById(ids.tier),
  getBucketOverlay: () => overlays.getBucketOverlay(ids.hourly, hourlyServiceId),
  listBucketPoolsForLine: () => pools.listBucketPoolsForLine(ids.hourly),
  listBucketBusinessHoursSchedules: () => pools.listBucketBusinessHoursSchedules(),
  getHourBlockContractCoverage: () => hours.getHourBlockContractCoverage({ clientId, serviceId: hourlyServiceId, scopeServiceIds: [hourlyServiceId], expirationDate: null }),
  listHourBlocks: () => hours.listHourBlocks(clientId),
  getHourBlockDetail: () => hours.getHourBlockDetail(ids.hourBlock),
  getAvailableHourBlockMinutesForClient: () => hours.getAvailableHourBlockMinutesForClient(clientId, hourlyServiceId),
  getTemplateLinePrepaidBlock: () => prepaid.getTemplateLinePrepaidBlock(ids.templateHourly),
  getContractLinePrepaidBlockSummary: () => prepaid.getContractLinePrepaidBlockSummary(ids.prepaid),
  checkTemplateNameExists: () => wizard.checkTemplateNameExists(templateName),
  listContractTemplatesForWizard: () => wizard.listContractTemplatesForWizard(),
  getContractTemplateLinesForClientWizard: () => wizard.getContractTemplateLinesForClientWizard(ids.template, clientId),
  getDraftContractForResume: () => wizard.getDraftContractForResume(ids.draft),

  listCostRates: () => costRates.listCostRates(),
  checkCostRateWorkedTimeImpact: () => costRates.checkCostRateWorkedTimeImpact(costRateScope()),
  getContractRevenueReport: () => reports.getContractRevenueReport(),
  getContractExpirationReport: () => reports.getContractExpirationReport(),
  getBucketUsageReport: () => reports.getBucketUsageReport(),
  getHourBlockUsageReport: () => reports.getHourBlockUsageReport(),
  getContractReportSummary: () => reports.getContractReportSummary(),
  getDocumentTemplates: () => documents.getDocumentTemplates('sales-order'),
  listExistingDocumentsForPreview: () => documents.listExistingDocumentsForPreview('sales-order'),
  runAuthoritativeTemplatePreview: () => documents.runAuthoritativeTemplatePreview('sales-order', templateAst),
};

const writers = {
  updateBillingCycle: () => cycles.updateBillingCycle(clientId, 'quarterly'),
  createNextBillingCycle: () => cycles.createNextBillingCycle(clientId, end),
  removeBillingCycle: () => cycles.removeBillingCycle(billingCycleId),
  hardDeleteBillingCycle: () => cycles.hardDeleteBillingCycle(billingCycleId),
  reverseRecurringInvoice: () => cycles.reverseRecurringInvoice(invoiceScope()),
  hardDeleteRecurringInvoice: () => cycles.hardDeleteRecurringInvoice(invoiceScope()),

  createContractLine: () => lines.createContractLine(newLine()),
  updateContractLine: () => lines.updateContractLine(ids.fixed, { custom_rate: 19000 }),
  upsertContractLineTerms: () => lines.upsertContractLineTerms(ids.fixed, 'arrears'),
  deleteContractLine: () => lines.deleteContractLine(ids.unattached),
  updateContractLineFixedConfig: () => lines.updateContractLineFixedConfig(ids.fixed, { base_rate: 22000, enable_proration: true, billing_cycle_alignment: 'prorated' }),

  createContractLinePreset: () => presets.createContractLinePreset(newPreset()),
  updateContractLinePreset: () => presets.updateContractLinePreset(ids.preset, newPreset()),
  deleteContractLinePreset: () => presets.deleteContractLinePreset(ids.preset),
  updateContractLinePresetServices: () => presets.updateContractLinePresetServices(ids.preset, [{ preset_id: ids.preset, service_id: spareServiceId, quantity: 3 }]),
  updateContractLinePresetFixedConfig: () => presets.updateContractLinePresetFixedConfig(ids.preset, { base_rate: 22000, enable_proration: true, billing_cycle_alignment: 'prorated' }),
  copyPresetToContractLine: () => presets.copyPresetToContractLine(ids.contract, ids.preset),
  createCustomContractLine: () => presets.createCustomContractLine(ids.contract, { ...newLine(), services: [{ service_id: serviceId, quantity: 2 }] }),

  addServiceToContractLine: () => membership.addServiceToContractLine(ids.fixed, spareServiceId, 2, 22000, 'Fixed'),
  updateContractLineService: () => membership.updateContractLineService(ids.fixed, serviceId, { quantity: 3, customRate: 22000 }),
  removeServiceFromContractLine: () => membership.removeServiceFromContractLine(ids.fixed, serviceId),
  applyContractLineServiceMembershipChanges: () => membership.applyContractLineServiceMembershipChanges(ids.fixed, {
    additions: [{ serviceId: spareServiceId, quantity: 3, customRate: 22000, configurationType: 'Fixed' }], removals: [serviceId],
  }),
  repairContractLineServiceConfiguration: () => membership.repairContractLineServiceConfiguration(ids.fixed, ids.fixedConfig),
  createConfiguration: () => configs.createConfiguration({
    tenant, contract_line_id: ids.fixed, service_id: spareServiceId, configuration_type: 'Fixed', quantity: 2, custom_rate: 22000,
  }, { base_rate: 22000 }),
  updateConfiguration: () => configs.updateConfiguration(ids.fixedConfig, { quantity: 4 }, { base_rate: 22000 }),
  rebindConfiguration: () => configs.rebindConfiguration(ids.fixedConfig, { targetContractLineId: ids.fixed, targetServiceId: spareServiceId }),
  deleteConfiguration: () => configs.deleteConfiguration(ids.fixedConfig),
  upsertPlanServiceConfiguration: () => configs.upsertPlanServiceConfiguration(usageChange()),
  upsertContractLineServiceConfiguration: () => configs.upsertContractLineServiceConfiguration(usageChange()),
  upsertPlanServiceHourlyConfiguration: () => configs.upsertPlanServiceHourlyConfiguration(ids.hourly, hourlyServiceId, { hourly_rate: 22000 }),
  upsertContractLineServiceHourlyConfiguration: () => configs.upsertContractLineServiceHourlyConfiguration(ids.hourly, hourlyServiceId, { hourly_rate: 22000 }),
  upsertPlanServiceBucketConfigurationAction: () => configs.upsertPlanServiceBucketConfigurationAction(ids.hourly, hourlyServiceId, bucketChange),
  upsertContractLineServiceBucketConfigurationAction: () => configs.upsertContractLineServiceBucketConfigurationAction(ids.hourly, hourlyServiceId, bucketChange),
  upsertUserTypeRatesForConfig: () => configs.upsertUserTypeRatesForConfig(ids.hourlyConfig, [{ user_type: 'senior', rate: 22000 }]),
  upsertUserTypeRates: () => configs.upsertUserTypeRates(ids.hourlyConfig, [{ user_type: 'senior', rate: 22000 }]),

  saveContractLineEdit: () => editor.saveContractLineEdit(ids.fixed, {
    expected_version: editVersion, line: { invoice_line_description: 'Changed invoice title' }, members: [],
    removed_config_ids: [], added_service_ids: [], removed_service_ids: [], bucket_overlays: [],
  }),
  setUsageMeasurementMode: () => semantics.setUsageMeasurementMode({
    contract_line_id: ids.usage, service_id: usageServiceId, config_id: ids.usageConfig, measurement_mode: 'period_total',
  }),
  addContractLine: () => mappings.addContractLine(ids.contract, ids.unattached, 22000),
  removeContractLine: () => mappings.removeContractLine(ids.contract, ids.fixed),
  updateContractLineAssociation: () => mappings.updateContractLineAssociation(ids.contract, ids.fixed, { custom_rate: 22000 }),
  scheduleRecurringUnitPricingRevision: () => unitPricing.scheduleRecurringUnitPricingRevision(priceChange()),
  scheduleUnitPricingRevision: () => unitPricing.scheduleUnitPricingRevision(priceChange()),
  createPricingSchedule: () => schedules.createPricingSchedule({ contract_id: ids.contract, contract_line_id: ids.fixed, effective_date: '2026-03-01', custom_rate: 22000 }),
  updatePricingSchedule: () => schedules.updatePricingSchedule(ids.schedule, { custom_rate: 22000 }),
  deletePricingSchedule: () => schedules.deletePricingSchedule(ids.schedule),
  saveContractTemplatePriceSet: () => priceSets.saveContractTemplatePriceSet(ids.template, 'EUR', { [fixedTemplatePrice]: 24000 }),
  deleteContractTemplatePriceSet: () => priceSets.deleteContractTemplatePriceSet(ids.template, 'EUR'),
  updateContractTemplateCurrency: () => priceSets.updateContractTemplateCurrency(ids.template, 'CAD'),
  applyRateReclassification: () => rateReview.applyRateReclassification([{ contractLineId: ids.fixed, target: 'inherited' }]),
  resetContractLineRateToStandard: () => rateReview.resetContractLineRateToStandard(ids.fixed),
  clearContractLineIgnoredRates: () => rateReview.clearContractLineIgnoredRates(ids.fixed, []),
  createServiceRateTier: () => tiers.createServiceRateTier({ ...tierChange(), service_id: spareServiceId }),
  updateServiceRateTier: () => tiers.updateServiceRateTier(ids.tier, { rate: 23000 }),
  deleteServiceRateTier: () => tiers.deleteServiceRateTier(ids.tier),
  deleteServiceRateTiersByServiceId: () => tiers.deleteServiceRateTiersByServiceId(usageServiceId),
  updateServiceRateTiers: () => tiers.updateServiceRateTiers(usageServiceId, [{ min_quantity: 1, max_quantity: null, rate: 23000 }]),
  upsertBucketOverlay: () => overlays.upsertBucketOverlay(ids.hourly, hourlyServiceId, bucketChange, 3, 22000),
  deleteBucketOverlay: () => overlays.deleteBucketOverlay(ids.hourly, hourlyServiceId),
  createBucketPool: () => pools.createBucketPool(ids.usage, poolChange, [{ service_id: usageServiceId, burn_multiplier: 1 }]),
  updateBucketPool: () => pools.updateBucketPool(ids.pool, poolChange),
  addBucketPoolMember: () => pools.addBucketPoolMember(ids.pool, { service_id: spareServiceId, burn_multiplier: 2 }),
  removeBucketPoolMember: () => pools.removeBucketPoolMember(ids.pool, hourlyServiceId),
  deleteBucketPool: () => pools.deleteBucketPool(ids.pool),
  setBucketPoolAfterHoursRule: () => pools.setBucketPoolAfterHoursRule(ids.pool, 1.5, ids.businessHours),
  createHourBlockPurchaseInvoice: () => hours.createHourBlockPurchaseInvoice(hourGrant()),
  grantHourBlock: () => hours.grantHourBlock(hourGrant()),
  adjustHourBlockRemaining: () => hours.adjustHourBlockRemaining(ids.hourBlock, -15, 'Adjust allowance'),
  updateHourBlockExpiration: () => hours.updateHourBlockExpiration(ids.hourBlock, end),
  manuallyExpireHourBlock: () => hours.manuallyExpireHourBlock(ids.hourBlock, 'Expire allowance'),
  voidHourBlock: () => hours.voidHourBlock(ids.hourBlock, 'Void allowance'),
  upsertContractLinePrepaidBlock: () => prepaid.upsertContractLinePrepaidBlock(ids.prepaid, blockChange()),
  removeContractLinePrepaidBlock: () => prepaid.removeContractLinePrepaidBlock(ids.prepaid),
  upsertTemplateLinePrepaidBlock: () => prepaid.upsertTemplateLinePrepaidBlock(ids.templateHourly, blockChange()),
  removeTemplateLinePrepaidBlock: () => prepaid.removeTemplateLinePrepaidBlock(ids.templateHourly),
  issueNextPrepaidBlock: () => prepaid.issueNextPrepaidBlock(ids.prepaid),
  createContractTemplateFromWizard: () => wizard.createContractTemplateFromWizard({
    contract_name: 'Changed template', currency_code: 'USD', billing_frequency: 'monthly', fixed_services: [{ service_id: serviceId, quantity: 1 }],
  }),
  createClientContractFromWizard: () => wizard.createClientContractFromWizard({
    contract_name: 'Changed contract', client_id: clientId, start_date: start,
    billing_frequency: 'monthly', currency_code: 'USD', enable_proration: false,
    fixed_services: [{ service_id: serviceId, quantity: 1, unit_rate: 22000, pricing_basis: 'unit' }],
  }),
  saveQuickAddContract: () => wizard.saveQuickAddContract({
    contract_name: 'Changed quick-add contract', client_id: clientId, start_date: start, billing_frequency: 'monthly',
    use_tenant_renewal_defaults: true, save_as_active: false, preset_lines: [{ preset_id: ids.preset }],
  }),

  upsertCostRate: () => costRates.upsertCostRate({ ...costRateScope(), rate_id: ids.costRate, cost_rate: 25000 }),
  deleteCostRate: () => costRates.deleteCostRate(ids.costRate),
  saveDocumentTemplate: () => documents.saveDocumentTemplate('sales-order', { template_id: ids.document, name: 'Changed payment instructions', templateAst }),
  setDefaultDocumentTemplate: () => documents.setDefaultDocumentTemplate('sales-order', { templateSource: 'custom', templateId: alternateDocumentId }),
  clearClientDocumentTemplate: () => documents.clearClientDocumentTemplate('sales-order', clientId),
  deleteDocumentTemplate: () => documents.deleteDocumentTemplate('sales-order', ids.document),
};

// Snapshot rows, including untouched siblings and existing defaults, so a denial
// that follows a partial write or that accidentally deletes related rows fails.
const protectedTables = [
  'clients', 'client_billing_profiles', 'default_billing_settings', 'client_billing_settings',
  'client_billing_cycles', 'recurring_service_periods',
  'invoices', 'invoice_charges', 'invoice_charge_details',
  'contracts', 'client_contracts', 'contract_lines', 'contract_line_services', 'contract_line_service_defaults',
  'contract_line_presets', 'contract_line_preset_services', 'contract_line_preset_fixed_config', 'contract_line_preset_prepaid_blocks',
  'contract_line_service_configuration', 'contract_line_service_fixed_config',
  'contract_line_service_hourly_config', 'contract_line_service_hourly_configs',
  'contract_line_service_usage_config', 'contract_line_service_bucket_config', 'contract_line_service_rate_tiers',
  'user_type_rates', 'usage_measurement_revisions', 'service_catalog', 'service_catalog_mode_defaults',
  'service_prices', 'service_rate_tiers',
  'contract_line_buckets', 'contract_line_bucket_services', 'bucket_usage', 'business_hours_schedules',
  'contract_line_unit_pricing_revisions', 'contract_line_unit_pricing_revision_history', 'contract_pricing_schedules',
  'contract_templates', 'contract_template_lines', 'contract_template_line_services',
  'contract_template_line_defaults', 'contract_template_line_terms', 'contract_template_line_fixed_config',
  'contract_template_line_service_configuration', 'contract_template_line_service_fixed_config',
  'contract_template_line_service_hourly_config', 'contract_template_line_service_usage_config',
  'contract_template_line_service_bucket_config', 'contract_template_line_buckets', 'contract_template_line_bucket_services',
  'contract_template_price_sets', 'contract_template_prices', 'contract_line_prepaid_blocks',
  'contract_template_line_prepaid_blocks', 'contract_line_block_issuances',
  'hour_blocks', 'hour_block_service_scopes', 'hour_block_time_allocations', 'hour_block_audit',
  'user_cost_rates', 'document_templates', 'document_template_assignments',
];

async function snapshot() {
  return Object.fromEntries(await Promise.all(protectedTables.map(async (name) => {
    const rows = await db(name).where({ tenant }).select();
    return [name, rows.map((row) => JSON.stringify(row)).sort()];
  })));
}

const thrownRefusals = new Set([
  'hasContractLineProtectedHistory', 'listBucketBusinessHoursSchedules', 'checkTemplateNameExists',
]);
const costRateRefusals = new Set(['listCostRates', 'checkCostRateWorkedTimeImpact', 'upsertCostRate', 'deleteCostRate']);

async function expectPortalRefusal(name: string, invoke: () => Promise<unknown>) {
  if (thrownRefusals.has(name)) {
    await expect(invoke()).rejects.toThrow(/^Permission denied:/);
    return;
  }
  const result = await invoke();
  const serialized = JSON.stringify(result) ?? '';
  for (const protectedValue of [
    ...Object.values(ids), clientId, billingCycleId, serviceId, hourlyServiceId, usageServiceId,
    String(storedRate), 'Private MSP', mspUpdater.email,
  ]) {
    expect(serialized).not.toContain(protectedValue);
  }
  if (costRateRefusals.has(name)) {
    expect(result).toEqual({ code: 'permission_denied', message: expect.stringMatching(/^Permission denied:/) });
    return;
  }
  if (name === 'deleteContractLine') {
    expect(result).toEqual({
      success: false, canDelete: false, code: 'PERMISSION_DENIED', message: expect.stringMatching(/^Permission denied:/),
      dependencies: [], alternatives: [],
    });
    return;
  }
  expect(result).toHaveProperty('permissionError', expect.stringMatching(/^Permission denied:/));
  // An error response carrying an additional payload would still disclose data.
  expect(Object.keys(result as object).every((key) => ['permissionError', 'messageKey', 'messageParams'].includes(key))).toBe(true);
}

describe('billing portal denial matrix', () => {
  beforeAll(async () => {
    vi.stubEnv('E2E_AUTH_BYPASS', 'false');
    db = await createTestDbConnection();
    tenant = await ensureFixtureTenant(db);
    await seedBillingTargets();
    await seedRelatedRows();
    await db('document_templates').insert({
      tenant, template_id: alternateDocumentId, document_type: 'sales-order', name: 'Replacement template', templateAst,
    });
    caller = mspReader;
    const version = await editor.getContractLineEditVersion(ids.fixed);
    expect(version).toEqual(expect.any(String));
    editVersion = version as string;
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.destroy();
  });

  it('covers every exported action in the guarded families', () => {
    const families = [
      cycles, overlays, pools, lines, mappings, presets, editor, semantics, membership, configs,
      unitPricing, schedules, reports, priceSets, wizard, costRates, documents, hours, prepaid, rateReview, tiers,
    ];
    const exports = families.flatMap((family) => Object.entries(family)
      .filter(([, action]) => typeof action === 'function').map(([name]) => name));
    expect([...Object.keys(readers), ...Object.keys(writers)].sort()).toEqual(exports.sort());
  });

  it('gives both portal identities real client-scoped billing roles and an owning client', async () => {
    expect(admin.clientId).toBe(clientId);
    expect(finance.clientId).toBe(clientId);
    for (const operation of ['read', 'create', 'update']) {
      expect(await rbac.hasPermission(admin, 'billing', operation)).toBe(true);
      expect(await rbac.hasPermission(finance, 'billing', operation)).toBe(operation === 'read');
    }
    expect(await rbac.hasPermission(admin, 'billing', 'delete')).toBe(false);
  });

  describe.each(['Admin', 'Finance'] as const)('client %s', (role) => {
    it.each(Object.entries(readers))('%s returns only a permission refusal', async (name, invoke) => {
      caller = role === 'Admin' ? admin : finance;
      await expectPortalRefusal(name, invoke);
    });

    it.each(Object.entries(writers))('%s refuses the write and preserves stored rows', async (name, invoke) => {
      caller = role === 'Admin' ? admin : finance;
      const before = await snapshot();
      await expectPortalRefusal(name, invoke);
      expect(await snapshot()).toEqual(before);
    });
  });

  it('lets a read-only MSP see stored billing records and internal labor rates', async () => {
    caller = mspReader;
    expect(await rbac.hasPermission(caller, 'billing', 'update')).toBe(false);
    expect(await readers.getBillingCycle()).toBe('monthly');
    expect(await readers.getContractLineById()).toMatchObject({ contract_line_id: ids.fixed });
    expect(await readers.getContractLinePresetById()).toMatchObject({ preset_id: ids.preset });
    expect(await readers.getContractLineService()).toMatchObject({ service_id: serviceId, quantity: 2 });
    expect(await readers.getConfigurationForService()).toMatchObject({ config_id: ids.fixedConfig });
    expect(await readers.getPricingScheduleById()).toMatchObject({ schedule_id: ids.schedule });
    expect(await readers.listBucketPoolsForLine()).toEqual(expect.arrayContaining([expect.objectContaining({ bucket_id: ids.pool })]));
    expect(await readers.getHourBlockDetail()).toMatchObject({ block: { block_id: ids.hourBlock, remaining_minutes: 90 } });
    expect(await readers.checkTemplateNameExists()).toBe(true);
    expect(await readers.listCostRates()).toMatchObject({ users: expect.arrayContaining([
      expect.objectContaining({ email: mspUpdater.email, rate_history: expect.arrayContaining([expect.objectContaining({ rate_id: ids.costRate })]) }),
    ]) });
  });

  it('returns seeded service rate tiers to a read-only MSP', async () => {
    caller = mspReader;
    const stored = await table('service_rate_tiers').where({ tier_id: ids.tier }).first();
    const expected = {
      tenant, tier_id: ids.tier, service_id: usageServiceId,
      min_quantity: 1, max_quantity: null, rate: storedRate,
      created_at: stored.created_at.toISOString(), updated_at: stored.updated_at.toISOString(),
    };
    expect(await tiers.getServiceRateTierById(ids.tier)).toEqual(expected);
    expect(await tiers.getServiceRateTiers(usageServiceId)).toEqual([expected]);
  });

  it('creates, updates, replaces and deletes service rate tiers with the matching MSP grants', async () => {
    const rows = () => table('service_rate_tiers').where({ service_id: spareServiceId }).orderBy('min_quantity');
    const publicTier = (row: Record<string, any>) => ({
      ...row, rate: Number(row.rate), created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(),
    });

    caller = mspCreator;
    expect(await rbac.hasPermission(caller, 'billing', 'update')).toBe(false);
    const initial = { min_quantity: 1, max_quantity: 9, rate: 123.45 };
    const created = await tiers.createServiceRateTier({ ...initial, service_id: spareServiceId });
    const [storedCreated] = await rows();
    expect(created).toEqual(publicTier(storedCreated));
    expect(created).toMatchObject({ ...initial, tier_id: expect.any(String), service_id: spareServiceId, tenant });

    caller = mspUpdater;
    expect(await rbac.hasPermission(caller, 'billing', 'create')).toBe(false);
    const changes = { min_quantity: 2, max_quantity: 10, rate: 234.56 };
    const updated = await tiers.updateServiceRateTier(storedCreated.tier_id, changes);
    const [storedUpdated] = await rows();
    expect(updated).toEqual(publicTier(storedUpdated));
    expect(updated).toMatchObject({
      ...changes, tier_id: storedCreated.tier_id, created_at: storedCreated.created_at.toISOString(),
    });
    expect(storedUpdated.updated_at.getTime()).toBeGreaterThanOrEqual(storedCreated.updated_at.getTime());

    const replacement = [
      { min_quantity: 1, max_quantity: 10, rate: 110.25 },
      { min_quantity: 11, max_quantity: null, rate: 99.5 },
    ];
    const replaced = await tiers.updateServiceRateTiers(spareServiceId, replacement);
    const storedReplacement = await rows();
    expect(replaced).toEqual(storedReplacement.map(publicTier));
    expect(replaced).toMatchObject(replacement);
    const replacementIds = storedReplacement.map(({ tier_id }) => tier_id);
    expect(new Set(replacementIds).size).toBe(2);
    expect(replacementIds).not.toContain(storedCreated.tier_id);

    caller = mspReader;
    expect(await tiers.getServiceRateTierById(storedCreated.tier_id)).toBeNull();
    expect(await tiers.getServiceRateTiers(spareServiceId)).toEqual(replaced);

    caller = mspDeleter;
    expect(await rbac.hasPermission(caller, 'billing', 'update')).toBe(false);
    expect(await tiers.deleteServiceRateTier(replacementIds[0])).toBeUndefined();
    expect((await rows()).map(publicTier)).toEqual([storedReplacement.map(publicTier)[1]]);
    expect(await tiers.deleteServiceRateTiersByServiceId(spareServiceId)).toBeUndefined();
    expect(await rows()).toEqual([]);
    expect(await table('service_rate_tiers').where({ tier_id: ids.tier }).first()).toBeDefined();
  });

  it('finding 4: persists the update-only MSP rate and refuses the owning client Admin', async () => {
    const lineId = randomUUID();
    await insert('contract_lines', {
      contract_line_id: lineId, contract_id: ids.contract, contract_line_name: 'Editable rate control',
      contract_line_type: 'Fixed', billing_frequency: 'monthly', custom_rate: storedRate, rate_provenance: 'custom',
    });
    const readRate = async () => Number((await table('contract_lines')
      .where({ contract_line_id: lineId }).first('custom_rate')).custom_rate);

    expect(await readRate()).toBe(12347);
    caller = mspUpdater;
    expect(await rbac.hasPermission(caller, 'billing', 'update')).toBe(true);
    expect(await rbac.hasPermission(caller, 'billing', 'create')).toBe(false);
    expect(await lines.updateContractLine(lineId, { custom_rate: 18765 })).toMatchObject({ contract_line_id: lineId });
    expect(await readRate()).toBe(18765);

    caller = admin;
    const owner = await table('contracts').where({ contract_id: ids.contract }).first('owner_client_id');
    expect(caller.clientId).toBe(owner.owner_client_id);
    expect(await rbac.hasPermission(caller, 'billing', 'update')).toBe(true);
    await expectPortalRefusal('updateContractLine', () => lines.updateContractLine(lineId, { custom_rate: 23456 }));
    expect(await readRate()).toBe(18765);
  });

  // Remove the test actor's role inside the action transaction. Real RBAC
  // should see the grant during the early check and its absence before writing.
  async function expectWriteTransactionRefusal({
    name, action, lineIds, invoke, firstWrittenLine,
  }: {
    name: string;
    action: 'update' | 'delete';
    lineIds: string[];
    invoke: () => Promise<unknown>;
    firstWrittenLine?: string;
  }) {
    caller = action === 'update' ? mspUpdater : mspDeleter;
    const before = await snapshot();
    const authorizationSpy = vi.spyOn(authorization, 'assertContractLineMutationById');
    const realTransaction = billingDb.withTransaction;
    let writeTrx: Knex.Transaction | undefined;
    const transactionSpy = vi.spyOn(billingDb, 'withTransaction').mockImplementation(
      (connection, callback) => realTransaction(connection, (trx) => {
        writeTrx = trx;
        return callback(trx);
      }),
    );
    const realPermission = rbac.hasPermission;
    const grants: boolean[] = [];
    let transactionalChecks = 0;
    let earlierWrite: unknown;
    const permissionSpy = vi.spyOn(rbac, 'hasPermission').mockImplementation(async (user, resource, verb, trx) => {
      if (user.user_id !== caller.user_id || resource !== 'billing' || verb !== action) {
        return realPermission(user, resource, verb, trx);
      }
      if (trx && ++transactionalChecks === lineIds.length) {
        if (firstWrittenLine) {
          earlierWrite = await tenantDb(trx, tenant).table('contract_lines')
            .where({ contract_line_id: firstWrittenLine }).first('custom_rate', 'rate_provenance');
        }
        await tenantDb(trx, tenant).table('user_roles').where({ user_id: caller.user_id }).delete();
      }
      const allowed = await realPermission(user, resource, verb, trx);
      grants.push(allowed);
      return allowed;
    });

    try {
      await expectPortalRefusal(name, invoke);
      expect(writeTrx?.isTransaction).toBe(true);
      expect(grants).toEqual([...lineIds.map(() => true), false]);
      expect(authorizationSpy.mock.calls).toEqual(
        lineIds.map((lineId) => [writeTrx, caller, tenant, lineId, action, 'live']),
      );
      expect(permissionSpy.mock.calls.filter(([, resource, verb]) => resource === 'billing' && verb === action)).toEqual([
        [caller, 'billing', action, undefined],
        ...lineIds.map(() => [caller, 'billing', action, writeTrx]),
      ]);
      if (firstWrittenLine) expect(earlierWrite).toEqual({ custom_rate: null, rate_provenance: 'inherited' });
    } finally {
      permissionSpy.mockRestore();
      transactionSpy.mockRestore();
      authorizationSpy.mockRestore();
    }
    expect(await snapshot()).toEqual(before);
    expect(await rbac.hasPermission(caller, 'billing', action)).toBe(true);
  }

  it('checks billing:update on the configuration owner in the write transaction', async () => {
    const update = () => configs.updateConfiguration(
      ids.usageConfig, { custom_rate: 22000 }, { base_rate: 22500 },
      [{ min_quantity: 1, max_quantity: null, rate: 22750 }],
    );
    await expectWriteTransactionRefusal({ name: 'updateConfiguration', action: 'update', lineIds: [ids.usage], invoke: update });

    expect(await update()).toBe(true);
    const configuration = await table('contract_line_service_configuration').where({ config_id: ids.usageConfig }).first();
    expect(configuration.contract_line_id).toBe(ids.usage);
    expect(Number(configuration.custom_rate)).toBe(storedRate);
    const usage = await table('contract_line_service_usage_config').where({ config_id: ids.usageConfig }).first();
    expect(Number(usage.base_rate)).toBe(storedRate);
    const usageTiers = await table('contract_line_service_rate_tiers').where({ config_id: ids.usageConfig });
    expect(usageTiers.map(({ rate, min_quantity, max_quantity }) => [Number(rate), min_quantity, max_quantity]))
      .toEqual([[storedRate, 1, null]]);
    const revisions = await table('usage_measurement_revisions').where({ config_id: ids.usageConfig });
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({
      effective_period_start: expect.anything(),
      measurement_mode: 'additive',
      pricing: {
        baseConfig: { custom_rate: 22000 },
        typeConfig: { base_rate: 22500 },
        rateTiers: [{ min_quantity: 1, max_quantity: null, rate: 22750 }],
      },
    });
  });

  it('checks billing:delete on the configuration owner in the write transaction', async () => {
    const configId = randomUUID();
    await insert('contract_line_service_configuration', {
      config_id: configId, contract_line_id: ids.usage, service_id: spareServiceId, configuration_type: 'Usage',
    });
    await insert('contract_line_service_usage_config', {
      config_id: configId, unit_of_measure: 'unit', unit_code: 'C62', measurement_mode: 'additive',
      enable_tiered_pricing: true, minimum_usage: 1, base_rate: storedRate,
    });
    await insert('contract_line_service_rate_tiers', {
      config_id: configId, tier_id: randomUUID(), min_quantity: 1, max_quantity: null, rate: storedRate,
    });
    const remove = () => configs.deleteConfiguration(configId);
    await expectWriteTransactionRefusal({ name: 'deleteConfiguration', action: 'delete', lineIds: [ids.usage], invoke: remove });

    expect(await remove()).toBe(true);
    for (const name of ['contract_line_service_configuration', 'contract_line_service_usage_config', 'contract_line_service_rate_tiers']) {
      expect(await table(name).where({ config_id: configId })).toEqual([]);
    }
    expect(await table('contract_line_service_configuration').where({ config_id: ids.usageConfig }).first())
      .toMatchObject({ contract_line_id: ids.usage });
  });

  async function seedReviewLine(provenance: 'custom' | 'unreviewed') {
    const lineId = randomUUID();
    const configId = randomUUID();
    await insert('contract_lines', {
      contract_line_id: lineId, contract_id: ids.contract, contract_line_name: 'Rate review control',
      contract_line_type: 'Fixed', billing_frequency: 'monthly', billing_timing: 'advance',
      custom_rate: storedRate, rate_provenance: provenance,
    });
    const member = { contract_line_id: lineId, service_id: serviceId, quantity: 1 };
    await insert('contract_line_services', member);
    await insert('contract_line_service_configuration', { ...member, config_id: configId, configuration_type: 'Fixed' });
    await insert('contract_line_service_fixed_config', {
      config_id: configId, pricing_basis: 'bundle', base_rate: storedRate, base_rate_basis: 'share', rate_provenance: 'custom',
    });
    return { lineId, configId };
  }

  const reviewPeriod = { period: { start, end } };
  const savedRate = (lineId: string) => table('contract_lines')
    .where({ contract_line_id: lineId }).first('custom_rate', 'rate_provenance');
  const fixedMember = (configId: string) => table('contract_line_service_fixed_config').where({ config_id: configId }).first();

  it('checks billing:update for each reclassification and rolls back an earlier line on refusal', async () => {
    const first = await seedReviewLine('unreviewed');
    const second = await seedReviewLine('unreviewed');
    const lineIds = [first.lineId, second.lineId];
    const decisions = lineIds.map((contractLineId) => ({ contractLineId, target: 'inherited' as const }));
    const apply = () => rateReview.applyRateReclassification(decisions, reviewPeriod);
    const membersBefore = await Promise.all([fixedMember(first.configId), fixedMember(second.configId)]);
    await expectWriteTransactionRefusal({
      name: 'applyRateReclassification', action: 'update', lineIds, invoke: apply, firstWrittenLine: first.lineId,
    });

    expect(await apply()).toEqual({ applied: decisions, refused: [] });
    for (const lineId of lineIds) {
      expect(await savedRate(lineId)).toEqual({ custom_rate: null, rate_provenance: 'inherited' });
    }
    expect(await Promise.all([fixedMember(first.configId), fixedMember(second.configId)])).toEqual(membersBefore);
  });

  it('checks billing:update on the reset line and preserves per-unit member rates', async () => {
    const { lineId, configId } = await seedReviewLine('custom');
    const unitConfigId = randomUUID();
    const unitMember = { contract_line_id: lineId, service_id: spareServiceId, quantity: 2 };
    await insert('contract_line_services', unitMember);
    await insert('contract_line_service_configuration', {
      ...unitMember, config_id: unitConfigId, configuration_type: 'Fixed',
    });
    await insert('contract_line_service_fixed_config', {
      config_id: unitConfigId, pricing_basis: 'unit', base_rate: 8200, base_rate_basis: 'per_unit', rate_provenance: 'custom',
    });
    const unitBefore = await fixedMember(unitConfigId);
    const reset = () => rateReview.resetContractLineRateToStandard(lineId, reviewPeriod);
    await expectWriteTransactionRefusal({
      name: 'resetContractLineRateToStandard', action: 'update', lineIds: [lineId], invoke: reset,
    });

    expect(await reset()).toEqual({ applied: [{ contractLineId: lineId, target: 'inherited' }], refused: [] });
    expect(await savedRate(lineId)).toEqual({ custom_rate: null, rate_provenance: 'inherited' });
    expect(await fixedMember(configId)).toMatchObject({ base_rate: null, base_rate_basis: null, rate_provenance: 'inherited' });
    expect(await fixedMember(unitConfigId)).toEqual(unitBefore);
  });

  it('refuses to clear ignored service prices for portal users and checks billing:update in the write transaction', async () => {
    const lineId = randomUUID();
    const configId = randomUUID();
    await insert('contract_lines', {
      contract_line_id: lineId, contract_id: ids.contract, contract_line_name: 'Ignored price control',
      contract_line_type: 'Fixed', billing_frequency: 'monthly', billing_timing: 'advance',
    });
    const member = { contract_line_id: lineId, service_id: serviceId, quantity: 1, custom_rate: storedRate };
    await insert('contract_line_services', member);
    await insert('contract_line_service_configuration', { ...member, config_id: configId, configuration_type: 'Fixed' });
    await insert('contract_line_service_fixed_config', { config_id: configId, pricing_basis: 'bundle' });
    const shown = (await listIgnoredBundledServiceRates(db, tenant, [lineId])).get(lineId) ?? [];
    expect(shown).toHaveLength(1);
    const clear = () => rateReview.clearContractLineIgnoredRates(lineId, shown);

    const before = await snapshot();
    for (const portalUser of [admin, finance]) {
      caller = portalUser;
      await expectPortalRefusal('clearContractLineIgnoredRates', clear);
    }
    expect(await snapshot()).toEqual(before);
    await expectWriteTransactionRefusal({
      name: 'clearContractLineIgnoredRates', action: 'update', lineIds: [lineId], invoke: clear,
    });

    expect(await clear()).toEqual({ cleared: 1 });
    expect((await table('contract_line_services').where({ contract_line_id: lineId }).first()).custom_rate).toBeNull();
  });

  it('lets an update-only MSP save fixed configuration and a labor cost rate', async () => {
    caller = mspUpdater;
    for (const action of ['read', 'create', 'delete']) {
      expect(await rbac.hasPermission(caller, 'billing', action)).toBe(false);
    }
    const connection = db;
    const transaction = await db.transaction();
    db = transaction;
    try {
      expect(await writers.updateContractLineFixedConfig()).toBe(true);
      expect(await table('contract_lines').where({ contract_line_id: ids.fixed }).first()).toMatchObject({
        custom_rate: expect.anything(), enable_proration: true, billing_cycle_alignment: 'prorated',
      });
      const savedLine = await table('contract_lines').where({ contract_line_id: ids.fixed }).first('custom_rate');
      expect(Number(savedLine.custom_rate)).toBe(22000);
      expect(await writers.upsertCostRate()).toMatchObject({ rate: { rate_id: ids.costRate } });
      const savedRate = await table('user_cost_rates').where({ rate_id: ids.costRate }).first('cost_rate');
      expect(Number(savedRate.cost_rate)).toBe(25000);
    } finally {
      db = connection;
      await transaction.rollback();
    }
  });
});
