import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { cloneTemplateDefaultDiscounts } from '@alga-psa/billing/lib/billing/utils/templateClone';
import { cloneTemplateLineToContract } from '@alga-psa/billing/repositories/contractLineRepository';
import { templateAmountSlotKey, writeTemplatePriceSet, type TemplateAmountSlotKind } from '@alga-psa/shared/billingClients/templateAmounts';

/**
 * A template with a line for each way of selling, priced in a second currency, a contract made from
 * it, and two presets. At least one row of every table AMP 2.11 brought.
 */
export interface ContractTemplateOwner { tenant: string; user: string }
export type ContractTemplateIds = Record<string, string>;

/** Every native table the fixture has to fill; the suites compare each of them. */
export const CONTRACT_TEMPLATE_TABLES = ['contract_templates', 'contract_template_lines', 'contract_template_line_terms', 'contract_template_line_services',
  'contract_template_line_service_configuration', 'contract_template_line_service_fixed_config', 'contract_template_line_service_hourly_config', 'contract_template_line_service_usage_config',
  'contract_template_line_service_bucket_config', 'contract_template_line_fixed_config', 'contract_template_line_buckets', 'contract_template_line_bucket_services',
  'contract_template_line_prepaid_blocks', 'contract_template_line_defaults', 'contract_template_services', 'contract_template_pricing_schedules', 'contract_template_price_sets',
  'contract_template_prices', 'contract_template_discount_copies', 'contract_line_presets', 'contract_line_preset_services', 'contract_line_preset_fixed_config',
  'contract_line_preset_prepaid_blocks'] as const;

export async function seedContractTemplates(db: Knex, { tenant, user }: ContractTemplateOwner): Promise<ContractTemplateIds> {
  const id = new Proxy({} as ContractTemplateIds, { get: (known, key: string) => known[key] ??= randomUUID() });
  const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });

  await put('clients', { client_id: id.client, client_name: 'Orchard Clinic', default_currency_code: 'USD' });
  await db('service_types').insert({ tenant, id: id.type, name: `Templates ${id.type.slice(0, 8)}`, is_active: true });
  const service = (service_id: string, service_name: string, billing_method: string) => put('service_catalog', { service_id, service_name, custom_service_type_id: id.type, billing_method });
  await service(id.monitoring, 'Monitoring', 'fixed');
  await service(id.seat, 'Protected seat', 'fixed');
  await service(id.support, 'Remote support', 'hourly');
  await service(id.onsite, 'On-site support', 'hourly');
  await service(id.storage, 'Cloud storage', 'usage');
  await put('service_categories', { category_id: id.category, category_name: `Care ${id.category.slice(0, 8)}` });
  await put('business_hours_schedules', { schedule_id: id.calendar, schedule_name: 'Clinic hours', timezone: 'UTC' });
  await put('business_hours_entries', { schedule_id: id.calendar, day_of_week: 1, start_time: '08:00', end_time: '18:00' });

  const template = (template_id: string, template_name: string, row: Record<string, unknown> = {}) => put('contract_templates', { template_id, template_name, currency_code: 'USD', template_status: 'published', ...row });
  const discount = (template_discount_key: string, discount_name: string, row: Record<string, unknown>) => ({ template_discount_key, discount_name, discount_type: 'percentage', value: 10,
    scope: 'contract', start_date: '2026-01-01', end_date: null, is_active: true, scope_service_id: null, contract_line_id: null, priority: null, ...row });
  await template(id.template, 'Complete care', { template_description: 'Everything a clinic needs', default_billing_frequency: 'monthly', template_metadata: {
    usage_notes: 'Ask for the number of chairs', recommended_services: [{ service_id: id.seat, service_name: 'Protected seat', quantity: 10 }], tags: ['clinic'],
    default_discounts: [discount(id.welcomeKey, 'Welcome', { value: 12.5, end_date: '2026-06-30', priority: 1 }),
      discount(id.seatKey, 'Seat promotion', { scope: 'service', scope_service_id: id.seat }),
      discount(id.lineKey, 'Launch', { discount_type: 'fixed', value: 2500, scope: 'line', contract_line_id: id.bundle, is_active: false })] } });
  await template(id.draft, 'Work in progress', { template_status: 'draft', currency_code: 'EUR' });
  await template(id.archived, 'Care 2024', { template_status: 'archived' });

  const line = async (template_line_id: string, template_line_name: string, line_type: string, services: Record<string, Record<string, unknown>>, row: Record<string, unknown> = {}) => {
    await put('contract_template_lines', { template_line_id, template_id: id.template, template_line_name, line_type, ...row });
    let display_order = 0;
    for (const [service_id, { config = {}, ...member }] of Object.entries(services)) {
      const config_id = id[`${template_line_name} ${service_id}`];
      await put('contract_template_line_services', { template_line_id, service_id, quantity: 1, display_order: display_order++, ...member });
      await put('contract_template_line_service_configuration', { config_id, template_line_id, service_id, configuration_type: line_type, quantity: (member.quantity as number) ?? 1 });
      await put(`contract_template_line_service_${line_type.toLowerCase()}_config`, { config_id, ...config as object });
    }
  };
  // A bundle with one price, and a seat with a price of its own. Made in the wizard, so a contract line has the same id.
  await put('contract_lines', { contract_line_id: id.bundle, contract_line_name: 'Managed care', contract_line_type: 'Fixed', is_template: true });
  await line(id.bundle, 'Managed care', 'Fixed', {
    [id.monitoring]: { quantity: 2, notes: 'One for each site', config: { base_rate: 30000, pricing_basis: 'bundle' } },
    [id.seat]: { quantity: 10, config: { base_rate: 1525.5, pricing_basis: 'unit' } },
  }, { description: 'Care of the whole clinic', billing_timing: 'advance', cadence_owner: 'contract', custom_rate: 45000, service_category: id.category, invoice_line_description: 'Managed care of your clinic', invoice_line_subtitle: 'Monitoring and seats' });
  await put('contract_template_line_fixed_config', { template_line_id: id.bundle, base_rate: 45000, enable_proration: true, billing_cycle_alignment: 'prorated' });
  await put('contract_template_line_terms', { template_line_id: id.bundle, billing_frequency: 'monthly', billing_timing: 'advance' });
  await put('contract_template_line_defaults', { default_id: id.seatDefault, template_line_id: id.bundle, service_id: id.seat, line_type: 'recurring', default_tax_behavior: 'exclusive', metadata: { source: 'wizard', service_id: id.seat } });
  await put('contract_template_services', { contract_line_id: id.bundle, service_id: id.seat, default_quantity: 5, notes: 'Before template lines', display_order: 1 });

  // Included hours of two kinds, on-site work counting double, with overtime of the line and of one service.
  const hourly = { minimum_billable_time: 15, round_up_to_nearest: 30 };
  await line(id.hours, 'Included hours', 'Hourly', {
    [id.support]: { config: { ...hourly, hourly_rate: 9000 } },
    [id.onsite]: { config: { ...hourly, hourly_rate: 12500.25, enable_overtime: true, overtime_rate: 19000, overtime_threshold: 8, enable_after_hours_rate: true, after_hours_multiplier: 1.75 } },
  }, { display_order: 1, enable_overtime: true, overtime_rate: 15000, overtime_threshold: 40, enable_after_hours_rate: true, after_hours_multiplier: 1.5, ...hourly });
  await put('contract_template_line_terms', { template_line_id: id.hours, billing_frequency: 'monthly', enable_overtime: true, overtime_rate: 15000, overtime_threshold: 40, enable_after_hours_rate: true, after_hours_multiplier: 1.5, ...hourly });
  await put('contract_template_line_buckets', { bucket_id: id.bucket, template_line_id: id.hours, bucket_name: 'Care hours', total_minutes: 600, overage_rate: 11000, allow_rollover: true, after_hours_multiplier: 1.5, business_hours_schedule_id: id.calendar });
  await put('contract_template_line_buckets', { bucket_id: id.catchAll, template_line_id: id.hours, total_minutes: 60, billing_period: 'monthly', covers_all_services: true });
  await put('contract_template_line_bucket_services', { bucket_id: id.bucket, service_id: id.support, template_line_id: id.hours, burn_multiplier: 1 });
  await put('contract_template_line_bucket_services', { bucket_id: id.bucket, service_id: id.onsite, template_line_id: id.hours, burn_multiplier: 2.125 });

  await line(id.prepaid, 'Prepaid hours', 'Hourly', {}, { display_order: 2 });
  await put('contract_template_line_prepaid_blocks', { template_line_id: id.prepaid, sold_as_service_id: id.support, block_minutes: 600, block_price: 90000, expiry_months: 12, trigger_threshold_percent: 20, trigger_on_expiry: true, replenishment_tier: 'auto_issue' });

  // Hours included in one service, as they were kept before a line had buckets.
  await line(id.legacy, 'Included support', 'Hourly', { [id.support]: { config: { ...hourly, hourly_rate: 8500 } } }, { display_order: 3 });
  await put('contract_template_line_service_bucket_config', { config_id: id[`Included support ${id.support}`], total_minutes: 240, overage_rate: 10000, allow_rollover: true });
  await line(id.usage, 'Storage', 'Usage', { [id.storage]: { config: { unit_of_measure: 'GB', base_rate: 12.5, minimum_usage: 50 } } }, { display_order: 4 });

  // The same amounts in euros: one of every kind.
  const slot = (kind: TemplateAmountSlotKind, template_line_id: string, ids: { service_id?: string; bucket_id?: string } = {}) => templateAmountSlotKey(kind, { template_line_id, ...ids });
  await db.transaction(trx => writeTemplatePriceSet(trx, tenant, id.template, 'EUR', {
    [slot('line_base_rate', id.bundle)]: 41000,
    [slot('member_rate', id.bundle, { service_id: id.seat })]: 1400,
    [slot('line_overtime_rate', id.hours)]: 13800,
    [slot('member_rate', id.hours, { service_id: id.support })]: 8300,
    [slot('member_rate', id.hours, { service_id: id.onsite })]: 11500,
    [slot('member_overtime_rate', id.hours, { service_id: id.onsite })]: 17500,
    [slot('bucket_overage_rate', id.hours, { bucket_id: id.bucket })]: 10100,
    [slot('member_rate', id.legacy, { service_id: id.support })]: 7800,
    [slot('legacy_bucket_overage_rate', id.legacy, { service_id: id.support })]: 9200,
    [slot('member_rate', id.usage, { service_id: id.storage })]: 11,
  }, user));
  await put('contract_template_pricing_schedules', { schedule_id: id.firstPrice, template_id: id.template, effective_date: '2026-01-01', end_date: '2026-06-30', duration_value: 6, duration_unit: 'months', custom_rate: 40000, notes: 'Opening price', created_by: user, updated_by: user });
  await put('contract_template_pricing_schedules', { schedule_id: id.nextPrice, template_id: id.template, effective_date: '2026-07-01' });

  await put('contract_line_presets', { preset_id: id.fixedPreset, preset_name: 'Seat bundle', contract_line_type: 'Fixed', service_category: 'Care', billing_timing: 'advance', cadence_owner: 'contract' });
  await put('contract_line_preset_fixed_config', { preset_id: id.fixedPreset, base_rate: 30000, enable_proration: true });
  await put('contract_line_preset_services', { preset_id: id.fixedPreset, service_id: id.seat, quantity: 5, custom_rate: 1500, unit_of_measure: 'seat', pricing_basis: 'unit' });
  await put('contract_line_presets', { preset_id: id.hourlyPreset, preset_name: 'Support hours', contract_line_type: 'Hourly', hourly_rate: 9000, minimum_billable_time: 15, round_up_to_nearest: 15, enable_overtime: true, overtime_rate: 14000, overtime_threshold: 40, enable_after_hours_rate: true, after_hours_multiplier: 1.5 });
  await put('contract_line_preset_services', { preset_id: id.hourlyPreset, service_id: id.support, quantity: 1, custom_rate: 9000, bucket_total_minutes: 120, bucket_overage_rate: 11000, bucket_allow_rollover: true });
  await put('contract_line_preset_prepaid_blocks', { preset_id: id.hourlyPreset, sold_as_service_id: id.support, block_minutes: 300, block_price: 45000, expiry_months: 6, trigger_threshold_percent: 10 });

  Object.assign(id, await contractFromTemplate(db, { tenant, template: id.template, client: id.client, currency: 'USD' }));
  return id;
}

/** What only a deletion leaves behind: nothing removes these, and the product never shows them. */
export async function leaveDeletedRecords(db: Knex, tenant: string, id: ContractTemplateIds): Promise<void> {
  const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant }), gone = randomUUID();
  const price = { template_id: id.template, currency_code: 'EUR', template_line_id: id.usage, service_id: gone, slot_kind: 'member_rate' as const };
  await put('contract_template_prices', { ...price, slot_key: templateAmountSlotKey(price.slot_kind, price), rate: 900 });
  await put('contract_line_preset_services', { preset_id: id.fixedPreset, service_id: gone, quantity: 1 });
  await put('contracts', { contract_id: id.orphaned, contract_name: 'From a deleted template', currency_code: 'USD', owner_client_id: id.client });
  await put('client_contracts', { client_contract_id: id.orphanedAssignment, contract_id: id.orphaned, client_id: id.client, start_date: '2026-02-01', is_active: true, template_contract_id: gone });
}

/** A contract as the wizard makes it from a template: its lines in order, then the discounts it comes with. */
export async function contractFromTemplate(db: Knex, { tenant, template, client, currency }: { tenant: string; template: string; client: string; currency: string }) {
  const contract = randomUUID(), assignment = randomUUID(), lineIdMap: Record<string, string> = {};
  await db.transaction(async trx => {
    const own = tenantDb(trx, tenant);
    await own.table('contracts').insert({ tenant, contract_id: contract, contract_name: `Orchard ${currency}`, currency_code: currency, owner_client_id: client });
    await own.table('client_contracts').insert({ tenant, client_contract_id: assignment, contract_id: contract, client_id: client, start_date: '2026-01-01', is_active: true, template_contract_id: template });
    for (const { template_line_id } of await own.table('contract_template_lines').where({ template_id: template }).orderBy('display_order').select('template_line_id')) {
      lineIdMap[template_line_id] = (await cloneTemplateLineToContract(trx, tenant, contract, template_line_id, { currencyCode: currency })).contract_line_id;
    }
    await cloneTemplateDefaultDiscounts(trx, { tenant, templateId: template, clientContractId: assignment, clientId: client, lineIdMap });
  });
  return { contract, assignment };
}
