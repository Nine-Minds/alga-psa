import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { reconcileBucketUsageRecord } from '@alga-psa/shared/billingClients/bucketUsageService';

/**
 * One client's contract with everything AMP 2.9 brought: buckets and what was used of them, prepaid
 * blocks and their purchases, dated quantities and prices, usage totals, discounts, special tax
 * rules, imported tax and portal access. At least one row of every such table.
 */
export interface ContractPricingOwner { tenant: string; user: string }
export type ContractPricingIds = Record<string, string>;

/** Every native table the fixture has to fill; the suites compare each of them. */
export const CONTRACT_PRICING_TABLES = ['contract_line_buckets', 'contract_line_bucket_services', 'contract_line_prepaid_blocks', 'contract_line_block_issuances',
  'contract_line_service_defaults', 'contract_line_unit_pricing_revisions', 'contract_assignment_unit_pricing_revisions', 'contract_line_unit_pricing_revision_history',
  'contract_recurring_unit_adjustments', 'contract_recurring_unit_adjustment_segments', 'service_rate_tiers', 'usage_period_totals', 'usage_measurement_revisions',
  'bucket_usage', 'discounts', 'contract_line_discounts', 'contract_discount_assignments', 'tax_holidays', 'tax_rate_thresholds', 'composite_tax_mappings',
  'external_tax_imports', 'billing_profile_contacts', 'client_portal_user_billing_profiles'] as const;

export async function seedContractPricing(db: Knex, { tenant, user }: ContractPricingOwner): Promise<ContractPricingIds> {
  const id = new Proxy({} as ContractPricingIds, { get: (known, key: string) => known[key] ??= randomUUID() });
  const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });

  await put('clients', { client_id: id.client, client_name: 'Harbor Dental', default_currency_code: 'USD' });
  await put('client_billing_profiles', { billing_profile_id: id.profile, client_id: id.client, name: 'Main', is_default: true });
  await put('client_billing_profiles', { billing_profile_id: id.branch, client_id: id.client, name: 'Branch' });
  await put('contacts', { contact_name_id: id.manager, client_id: id.client, full_name: 'Casey Buyer', email: `${id.manager}@example.invalid` });
  await put('contacts', { contact_name_id: id.viewer, client_id: id.client, full_name: 'Drew Reader', email: `${id.viewer}@example.invalid` });
  await put('users', { user_id: id.portalUser, username: id.portalUser, email: `${id.manager}@example.invalid`, hashed_password: 'not-a-login', user_type: 'client', is_inactive: false,
    first_name: 'Casey', last_name: 'Buyer', contact_id: id.manager });
  await put('billing_profile_contacts', { billing_profile_id: id.profile, contact_name_id: id.manager, is_manager: true, can_view_profile_tickets: true, created_by: user });
  await put('billing_profile_contacts', { billing_profile_id: id.profile, contact_name_id: id.viewer });
  await put('billing_profile_contacts', { billing_profile_id: id.branch, contact_name_id: id.viewer, is_manager: true });
  await put('client_portal_user_billing_profiles', { user_id: id.portalUser, billing_profile_id: id.branch, created_by: user });

  // Services, a rate that depends on the quantity, and a combined tax with a holiday and thresholds.
  await db('service_types').insert({ tenant, id: id.type, name: `Contracts ${id.type.slice(0, 8)}`, is_active: true });
  const service = (service_id: string, service_name: string, billing_method: string) => put('service_catalog', { service_id, service_name, custom_service_type_id: id.type, billing_method });
  await service(id.support, 'Support hour', 'hourly');
  await service(id.onsite, 'On-site hour', 'hourly');
  await service(id.seat, 'Managed seat', 'fixed');
  await service(id.storage, 'Backup storage', 'usage');
  await put('service_prices', { price_id: id.seatPrice, service_id: id.seat, currency_code: 'USD', rate: 1500, effective_date: '2026-01-01' });
  await put('service_rate_tiers', { tier_id: id.firstTier, service_id: id.storage, min_quantity: 1, max_quantity: 100, rate: 12.5 });
  await put('service_rate_tiers', { tier_id: id.lastTier, service_id: id.storage, min_quantity: 101, rate: 9.99 });
  const region = `C${id.rate.slice(0, 6)}`;
  await put('tax_regions', { region_code: region, region_name: 'Harbor' });
  await put('tax_rates', { tax_rate_id: id.rate, region_code: region, tax_percentage: 8, start_date: '2026-01-01', is_composite: true });
  await put('tax_rates', { tax_rate_id: id.stateRate, region_code: region, tax_percentage: 6, start_date: '2020-01-01', end_date: '2025-12-31' });
  await put('tax_components', { tax_component_id: id.stateTax, tax_rate_id: id.stateRate, name: 'State', rate: 6, sequence: 1 });
  await put('tax_components', { tax_component_id: id.cityTax, tax_rate_id: id.rate, name: 'City', rate: 2, sequence: 1 });
  await db('tax_holidays').insert({ tax_holiday_id: id.holiday, tax_rate_id: id.rate, start_date: '2026-08-01', end_date: '2026-08-07', description: 'Back to school' });
  await db('tax_rate_thresholds').insert({ tax_rate_threshold_id: id.lowThreshold, tax_rate_id: id.rate, min_amount: 0, max_amount: 100000, rate: 6 });
  await db('tax_rate_thresholds').insert({ tax_rate_threshold_id: id.highThreshold, tax_rate_id: id.rate, min_amount: 100001, max_amount: null, rate: 8 });
  await db('composite_tax_mappings').insert([{ composite_tax_id: id.rate, tax_component_id: id.stateTax, sequence: 1 }, { composite_tax_id: id.rate, tax_component_id: id.cityTax, sequence: 2 }]);

  // One contract, a line for each way of selling.
  await put('contracts', { contract_id: id.contract, contract_name: 'Harbor care', currency_code: 'USD', owner_client_id: id.client });
  await put('client_contracts', { client_contract_id: id.assignment, contract_id: id.contract, client_id: id.client, start_date: '2026-01-01', is_active: true });
  const line = async (contract_line_id: string, contract_line_name: string, contract_line_type: string, services: string[]) => {
    await put('contract_lines', { contract_line_id, contract_id: id.contract, contract_line_name, contract_line_type, is_template: false });
    for (const service_id of services) {
      await put('contract_line_services', { contract_line_id, service_id, quantity: 1 });
      await put('contract_line_service_configuration', { config_id: id[`config ${service_id}`], contract_line_id, service_id, configuration_type: contract_line_type, quantity: 1 });
    }
  };
  await line(id.hours, 'Included hours', 'Hourly', [id.support, id.onsite]);
  await line(id.prepaid, 'Prepaid hours', 'Hourly', []);
  await line(id.cadence, 'Monthly block', 'Hourly', []);
  await line(id.seats, 'Seats', 'Fixed', [id.seat]);
  await line(id.usage, 'Backups', 'Usage', [id.storage]);
  const seatConfig = id[`config ${id.seat}`], storageConfig = id[`config ${id.storage}`];
  await put('contract_line_service_defaults', { default_id: id.seatDefault, contract_line_id: id.seats, service_id: id.seat, line_type: 'recurring', default_tax_behavior: 'exclusive', metadata: { source: 'wizard', service_id: id.seat } });

  // Included hours: on-site work counts double, work after hours one and a half times.
  await put('business_hours_schedules', { schedule_id: id.calendar, schedule_name: 'Office hours', timezone: 'UTC' });
  for (const day_of_week of [1, 2, 3, 4, 5]) await put('business_hours_entries', { schedule_id: id.calendar, day_of_week, start_time: '09:00', end_time: '17:00' });
  await put('contract_line_buckets', { bucket_id: id.bucket, contract_line_id: id.hours, bucket_name: 'On-site', total_minutes: 120, overage_rate: 175.25, allow_rollover: true, after_hours_multiplier: 1.5, business_hours_schedule_id: id.calendar });
  await put('contract_line_buckets', { bucket_id: id.catchAll, contract_line_id: id.hours, total_minutes: 600, overage_rate: 90, billing_period: 'monthly', covers_all_services: true });
  await put('contract_line_bucket_services', { bucket_id: id.bucket, service_id: id.onsite, contract_line_id: id.hours, burn_multiplier: 2.125 });

  await put('boards', { board_id: id.board, board_name: `Care ${id.board.slice(0, 8)}` });
  await put('statuses', { status_id: id.status, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, board_id: id.board });
  await put('tickets', { ticket_id: id.ticket, ticket_number: `CP-${id.ticket.slice(0, 8)}`, title: 'Printer', client_id: id.client, board_id: id.board, status_id: id.status, entered_by: user, entered_at: '2026-10-01T00:00:00Z' });
  const work = (entry_id: string, service_id: string, start: string, end: string, minutes: number) => put('time_entries', { entry_id, user_id: user, start_time: start, end_time: end, work_date: start.slice(0, 10), work_timezone: 'UTC',
    work_item_id: id.ticket, work_item_type: 'ticket', billing_mode: 'commercial', billable_duration: minutes, service_id, contract_line_id: id.hours, contract_line_source: 'explicit', invoiced: false });
  await work(id.dayWork, id.onsite, '2026-10-06T10:00:00Z', '2026-10-06T11:00:00Z', 60);
  await work(id.lateWork, id.onsite, '2026-10-07T18:00:00Z', '2026-10-07T18:30:00Z', 30);
  await work(id.remoteWork, id.support, '2026-10-08T10:00:00Z', '2026-10-08T10:45:00Z', 45);
  const period = (usage_id: string, bucket_id: string, month: string, end: string, row: Record<string, unknown>) =>
    put('bucket_usage', { usage_id, bucket_id, contract_line_id: id.hours, client_id: id.client, period_start: `${month}-01T00:00:00Z`, period_end: `${month}-${end}T00:00:00Z`, minutes_used: 0, overage_minutes: 0, ...row });
  await period(id.october, id.bucket, '2026-10', '31', { service_catalog_id: id.onsite, rolled_over_minutes: 30.5 });
  await period(id.octoberAll, id.catchAll, '2026-10', '31', {});
  await period(id.november, id.bucket, '2026-11', '30', { rolled_over_minutes: 0 });
  for (const usage_id of [id.october, id.octoberAll, id.november]) await db.transaction(trx => reconcileBucketUsageRecord(trx, usage_id, tenant));

  // The invoice the rest points at, with one charge of each origin.
  await put('invoices', { invoice_id: id.invoice, invoice_number: `CP-${id.invoice.slice(0, 8)}`, client_id: id.client, client_contract_id: id.assignment, billing_profile_id: id.profile, invoice_date: '2026-10-20', due_date: '2026-11-20', subtotal: 100000, tax: 8000,
    total_amount: 108000, status: 'sent', currency_code: 'USD', custom_fields: { inbound_webhook_payment_reference: id.paymentReference, inbound_webhook_delivery_id: id.webhookDelivery, inbound_webhook_payment_status: 'paid' } });
  const charge = (item_id: string, description: string, amount: number, row: Record<string, unknown> = {}) => put('invoice_charges', { item_id, invoice_id: id.invoice, description, quantity: 1, unit_price: amount, net_amount: amount, tax_amount: 0, total_price: amount, ...row });
  await charge(id.seatCharge, 'Managed seat', 18000, { service_id: id.seat });
  await charge(id.blockCharge, 'Prepaid hours', 90000, { service_id: id.support });
  await charge(id.usageCharge, 'Backup storage', 1250, { service_id: id.storage });

  // Dated quantities and prices, for every client of the contract and for this one, and what a change in the middle of a month came to.
  const revision = { contract_line_id: id.seats, service_id: id.seat, config_id: seatConfig };
  await put('contract_line_unit_pricing_revisions', { ...revision, revision_id: id.september, quantity: 10, unit_rate_cents: 1500, effective_period_start: '2026-09-01', created_by: user, updated_by: user, version: 2 });
  await put('contract_line_unit_pricing_revisions', { ...revision, revision_id: id.octoberSeats, quantity: 12, price_policy: 'catalog', effective_period_start: '2026-11-01', mid_period_effective_date: '2026-10-16', created_by: 'system', idempotency_key: 'key-1', request_fingerprint: 'print-1' });
  await put('contract_assignment_unit_pricing_revisions', { ...revision, revision_id: id.ownSeats, client_contract_id: id.assignment, quantity: 14, unit_rate_cents: 1400, version: 3, effective_period_start: '2026-12-01', mid_period_effective_date: '2026-11-16', created_by: user, updated_by: 'system',
    idempotency_key: 'key-2', request_fingerprint: 'print-2' });
  const before = { ...revision, quantity: 9, unit_rate_cents: 1500, effective_period_start: '2026-09-01', version: 1, superseded_by: user };
  await put('contract_line_unit_pricing_revision_history', { ...before, history_id: id.editedLine, revision_id: id.september, recorded_by: user, original_created_by: user, original_created_at: '2026-08-20T10:00:00Z', original_updated_by: 'system', original_updated_at: '2026-08-21T10:00:00Z', mid_period_effective_date: '2026-08-16' });
  await put('contract_line_unit_pricing_revision_history', { ...before, history_id: id.editedOwn, revision_id: id.ownSeats, client_contract_id: id.assignment, superseded_by: 'system', unit_rate_cents: null, price_policy: 'catalog', version: 2 });
  const change = { ...revision, contract_id: id.contract, client_contract_id: id.assignment, client_id: id.client, currency_code: 'USD', previous_quantity: 10, new_quantity: 12, quantity_delta: 2, unit_rate_cents: 1500, covered_days: 16, full_period_days: 31,
    reason: 'Two new starters', adjustment_period_start: '2026-10-01', adjustment_period_end: '2026-11-01', mid_period_effective_date: '2026-10-16' };
  await charge(id.changeCharge, 'Two seats from October 16', 1548, { service_id: id.seat, adjustment_source_kind: 'contract_change', adjustment_source_id: id.octoberSeats, adjustment_source_revision: 1 });
  await charge(id.segmentCharge, 'Fewer seats from November 16', -1400, { service_id: id.seat, adjustment_source_kind: 'contract_change', adjustment_source_id: id.november2, adjustment_source_revision: 3 });
  await charge(id.ownChangeCharge, 'Own seats', 700, { service_id: id.seat, adjustment_source_kind: 'contract_change', adjustment_source_id: id.ownSeats, adjustment_source_revision: 3 });
  await put('contract_recurring_unit_adjustments', { ...change, adjustment_id: id.settledChange, revision_id: id.octoberSeats, revision_version: 1, amount_cents: 1548, status: 'settled', settled_invoice_id: id.invoice, settled_charge_id: id.changeCharge, settled_at: '2026-10-20T00:00:00Z', created_by: user, updated_by: 'system' });
  await put('contract_recurring_unit_adjustments', { ...change, adjustment_id: id.ownChange, revision_id: id.ownSeats, revision_version: 3, amount_cents: 700, price_policy: 'catalog' });
  const segment = { ...change, revision_id: id.ownSeats, revision_version: 3, adjustment_period_start: '2026-11-01', adjustment_period_end: '2026-12-01' };
  await put('contract_recurring_unit_adjustment_segments', { ...segment, adjustment_id: id.november1, segment_key: '2026-11-06', mid_period_effective_date: '2026-11-06', segment_end_date: '2026-11-16', previous_quantity: 12, new_quantity: 15, quantity_delta: 3, covered_days: 10, full_period_days: 30, amount_cents: 1500, created_by: user });
  await put('contract_recurring_unit_adjustment_segments', { ...segment, adjustment_id: id.november2, segment_key: '2026-11-16', mid_period_effective_date: '2026-11-16', segment_end_date: '2026-12-01', previous_quantity: 15, new_quantity: 13, quantity_delta: -2, covered_days: 14, full_period_days: 30, amount_cents: -1400,
    status: 'settled', settled_invoice_id: id.invoice, settled_charge_id: id.segmentCharge, settled_at: '2026-10-20T00:00:00Z', created_by: 'system', updated_by: user });
  await put('invoice_charge_details', { item_detail_id: id.seatDetail, item_id: id.seatCharge, service_id: id.seat, config_id: seatConfig, quantity: 12, rate: 1500,
    effective_pricing: { quantity: 12, pricePolicy: 'catalog', unitRateCents: 1500, revisionId: id.octoberSeats, version: 1, effectivePeriodStart: '2026-11-01', catalogPriceId: id.seatPrice, catalogEffectiveDate: '2026-01-01' } });
  await put('invoice_charge_details', { item_detail_id: id.ownDetail, item_id: id.ownChangeCharge, service_id: id.seat, config_id: seatConfig, quantity: 14, rate: 1400,
    effective_pricing: { quantity: 14, pricePolicy: 'override', unitRateCents: 1400, revisionId: id.ownSeats, version: 3, effectivePeriodStart: '2026-12-01', catalogPriceId: null, catalogEffectiveDate: null } });

  // Usage entered as a total for the month, one already billed, and the prices it was measured with before.
  const total = { client_id: id.client, client_contract_line_id: id.usage, service_id: id.storage, config_id: storageConfig };
  await put('usage_period_totals', { ...total, period_total_id: id.billedTotal, period_start: '2026-09-01', period_end: '2026-09-30', quantity: 100, revision: 2, lifecycle_state: 'billed', invoice_id: id.invoice, invoice_charge_id: id.usageCharge, consumed_at: '2026-10-20T00:00:00Z', created_by: user, request_id: 'request-1' });
  await put('usage_period_totals', { ...total, period_total_id: id.openTotal, period_start: '2026-10-01', period_end: '2026-10-31', quantity: 140, created_by: 'system' });
  await put('usage_measurement_revisions', { config_id: storageConfig, effective_period_start: '2026-01-01', measurement_mode: 'additive', pricing: { baseConfig: { custom_rate: 1250 },
    typeConfig: { unit_of_measure: 'GB', minimum_usage: 0, enable_tiered_pricing: true, base_rate: null }, rateTiers: [{ tenant, tier_id: randomUUID(), config_id: storageConfig, min_quantity: 1, max_quantity: null, rate: '12.50' }] } });
  await put('usage_measurement_revisions', { config_id: storageConfig, effective_period_start: '2026-09-01', measurement_mode: 'period_total' });

  // Prepaid hours: what is sold, the purchase that brought the block, and the one that is due.
  await put('contract_line_prepaid_blocks', { contract_line_id: id.prepaid, sold_as_service_id: id.support, block_minutes: 600, block_price: 90000, expiry_months: 12, trigger_threshold_percent: 20, trigger_on_expiry: true, replenishment_tier: 'auto_issue' });
  await put('contract_line_prepaid_blocks', { contract_line_id: id.cadence, block_minutes: 120, block_price: 0, trigger_on_exhaustion: false, issue_mode: 'cadence', rollover_periods: 2 });
  const purchase = { contract_line_id: id.prepaid, client_contract_id: id.assignment, client_id: id.client };
  await put('contract_line_block_issuances', { ...purchase, issuance_id: id.firstPurchase, trigger_kind: 'contract_start', due_date: '2026-10-01', status: 'invoiced', invoice_id: id.invoice, invoice_charge_id: id.blockCharge, block_minutes: 600, block_price: 90000, currency_code: 'USD' });
  await put('hour_blocks', { block_id: id.contractBlock, client_id: id.client, service_id: id.support, contract_line_id: id.prepaid, client_contract_id: id.assignment, issuance_id: id.firstPurchase, source_type: 'contract', source_invoice_id: id.invoice, source_invoice_charge_id: id.blockCharge,
    total_minutes: 600, remaining_minutes: 100, hourly_rate: 9000, purchase_amount: 90000, currency_code: 'USD', status: 'active', purchased_at: '2026-10-20T00:00:00Z' });
  await db('contract_line_block_issuances').where({ tenant, issuance_id: id.firstPurchase }).update({ block_id: id.contractBlock });
  await put('contract_line_block_issuances', { ...purchase, issuance_id: id.nextPurchase, trigger_kind: 'threshold', due_date: '2026-12-01', source_block_id: id.contractBlock, alert_id: randomUUID() });
  await put('contract_line_block_issuances', { ...purchase, issuance_id: id.calledOff, trigger_kind: 'manual', due_date: '2026-10-05', status: 'cancelled', cancel_reason: 'Asked for by mistake' });
  await put('hour_blocks', { block_id: id.topUp, client_id: id.client, service_id: id.onsite, source_type: 'purchase', replenishment_bucket_usage_id: id.october, total_minutes: 240, remaining_minutes: 240, hourly_rate: 9000, purchase_amount: 36000, currency_code: 'USD', status: 'pending' });
  await put('hour_blocks', { block_id: id.expiredBlock, client_id: id.client, service_id: id.onsite, source_type: 'grant', total_minutes: 60, remaining_minutes: 15, hourly_rate: 9000, currency_code: 'USD', status: 'expired', expiration_date: '2026-06-30' });

  // Discounts of each kind of reach, and the charges they led to.
  const discount = (discount_id: string, discount_name: string, row: Record<string, unknown>) => put('discounts', { discount_id, discount_name, discount_type: 'percentage', value: 10, start_date: '2026-01-01T00:00:00Z', ...row });
  await discount(id.lineDiscount, 'Loyalty', { value: 7.1234, scope: 'line', priority: 1 });
  await discount(id.contractDiscount, 'Launch', { discount_type: 'fixed', value: 2500, end_date: '2026-12-31T23:59:59Z', scope: 'contract', priority: 2 });
  await discount(id.serviceDiscount, 'Seat promotion', { scope: 'service', scope_service_id: id.seat, is_active: false });
  await discount(id.chargeDiscount, 'Apology', { scope: 'item', applies_to_item_id: id.seatCharge });
  await put('contract_line_discounts', { discount_id: id.lineDiscount, contract_line_id: id.seats, client_id: id.client, client_contract_id: id.assignment });
  await put('contract_discount_assignments', { assignment_id: id.launchFor, discount_id: id.contractDiscount, client_contract_id: id.assignment });
  await charge(id.discountCharge, 'Loyalty', -1282, { is_discount: true, discount_type: 'percentage', adjustment_source_kind: 'discount', adjustment_source_id: id.lineDiscount, adjustment_scope: 'line' });
  await charge(id.assignedDiscountCharge, 'Launch', -2500, { is_discount: true, discount_type: 'fixed', adjustment_source_kind: 'discount', adjustment_source_id: id.launchFor, adjustment_scope: 'contract' });
  await charge(id.goneDiscountCharge, 'Summer', -100, { is_discount: true, discount_type: 'fixed', adjustment_source_kind: 'discount', adjustment_source_id: id.deletedDiscount, adjustment_scope: 'invoice' });
  await charge(id.manualCharge, 'Goodwill', -500, { is_manual: true, is_manual_credit: true, adjustment_source_kind: 'manual_adjustment', adjustment_source_id: 'CASE-1041', adjustment_scope: 'invoice', adjustment_reason: 'Late start' });

  // Tax the accounting system calculated, once with a mismatch.
  await put('external_tax_imports', { import_id: id.taxImport, invoice_id: id.invoice, adapter_type: 'quickbooks_online', external_invoice_ref: '1187', imported_at: '2026-10-21T08:00:00Z', imported_by: user, original_internal_tax: 8000, imported_external_tax: 8012, tax_difference: 12,
    metadata: { externalInvoiceId: id.externalInvoice, chargesUpdated: 3, rolledBackBy: user, charges: [{ lineId: '1', taxCode: 'TAX' }] } });
  await put('external_tax_imports', { import_id: id.failedTaxImport, invoice_id: id.invoice, adapter_type: 'xero', imported_at: '2026-10-21T07:00:00Z', import_status: 'failed' });
  return id;
}
