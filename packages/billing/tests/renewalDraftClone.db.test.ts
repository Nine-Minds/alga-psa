import { afterEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import knexLib from 'knex';
import type { Knex } from 'knex';

// Guarded DB tests for the renewal draft: it is a reviewable SUCCESSOR of the expiring term
// (correct dates, every line and every table hanging off it copied), not the empty one-day
// contract it used to be. Run with HOUR_BLOCK_DB_TESTS=1 (see prepaidBlockInvoicing.db.test.ts
// for the env vars).
const enabled = process.env.HOUR_BLOCK_DB_TESTS === '1';

const config = {
  host: process.env.HOUR_BLOCK_DB_HOST || '127.0.0.1',
  port: Number(process.env.HOUR_BLOCK_DB_PORT || 6472),
  user: process.env.HOUR_BLOCK_DB_USER || 'app_user',
  password: process.env.HOUR_BLOCK_DB_PASSWORD || '',
  database: process.env.HOUR_BLOCK_DB_NAME || 'server',
};

let db: Knex;
let tenant: string;
let userId: string;
/** Overridable so a test can act as a client-portal principal. */
let scopedClientId: string | null = null;

vi.mock('@alga-psa/authorization/clientScopeAuthorization', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, createClientScopeContext: async (...args: any[]) => scopedClientId ? {
    permits: async (_resource: string, id: string) => id === scopedClientId,
    narrowing: async (_resource: string, alias: string) => ({ narrowed: true,
      apply: (query: any) => query.where(`${alias}.client_id`, scopedClientId) }),
  } : actual.createClientScopeContext(...args) };
});

let principalOverride: Record<string, unknown> | null = null;

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn(principalOverride ?? { user_id: userId, user_type: 'internal', tenant }, { tenant }, ...args),
  getSession: vi.fn(async () => ({ user: { id: userId } })),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return { ...actual, createTenantKnex: vi.fn(async () => ({ knex: db, tenant })) };
});
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrlsBatch: vi.fn(async () => new Map()),
  getClientLogoUrl: vi.fn(async () => null),
}));

const dateOnly = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

interface World {
  clientId: string;
  profileId: string;
  serviceId: string;
  otherServiceId: string;
  usageServiceId: string;
  contractId: string;
  clientContractId: string;
  fixedLineId: string;
  blockLineId: string;
  usageLineId: string;
  fixedConfigId: string;
  usageConfigId: string;
  scheduleId: string;
}

async function setup(opts: { withSchedule?: boolean; usageModeRevision?: boolean } = {}): Promise<World> {
  principalOverride = null;
  scopedClientId = null;
  db = knexLib({ client: 'pg', connection: config, pool: { min: 0, max: 4 } });
  tenant = uuidv4();
  userId = uuidv4();
  const clientId = uuidv4();
  const profileId = uuidv4();
  const typeId = uuidv4();
  const serviceId = uuidv4();
  const otherServiceId = uuidv4();
  const usageServiceId = uuidv4();
  const contractId = uuidv4();
  const clientContractId = uuidv4();
  const fixedLineId = uuidv4();
  const blockLineId = uuidv4();
  const usageLineId = uuidv4();
  const fixedConfigId = uuidv4();
  const blockConfigId = uuidv4();
  const usageConfigId = uuidv4();
  const bucketId = uuidv4();
  const scheduleId = uuidv4();
  const locationId = uuidv4();

  await db('tenants').insert({ tenant, client_name: 'RD Tenant', email: 'rd@test.local', billing_source: 'test' });
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'RD Client' });
  await db('client_locations').insert({
    tenant, location_id: locationId, client_id: clientId, location_name: 'HQ', address_line1: '1 Main St',
    city: 'Springfield', country_code: 'US', country_name: 'United States', is_default: true,
  });
  await db('users').insert({
    user_id: userId, tenant, username: `rd_${userId.slice(0, 8)}`, hashed_password: 'x',
    email: `rd_${userId.slice(0, 8)}@test.local`, user_type: 'internal', first_name: 'R', last_name: 'D',
  });
  await db('client_billing_profiles').insert({ tenant, billing_profile_id: profileId, client_id: clientId, name: 'RD Profile', is_default: true });
  await db('service_types').insert({ id: typeId, tenant, name: 'RD Type', is_active: true, order_number: 1 });
  for (const [id, name] of [[serviceId, 'Managed Workstation'], [otherServiceId, 'Remote Support']] as const) {
    await db('service_catalog').insert({
      service_id: id, tenant, service_name: name, custom_service_type_id: typeId,
      billing_method: 'fixed', default_rate: 10000, unit_of_measure: 'unit',
      category_id: null, tax_rate_id: null, item_kind: 'service', is_active: true, is_license: false,
    });
  }
  await db('service_catalog').insert({
    service_id: usageServiceId, tenant, service_name: 'Backup Storage', custom_service_type_id: typeId,
    billing_method: 'per_unit', default_rate: 500, unit_of_measure: 'GB',
    category_id: null, tax_rate_id: null, item_kind: 'service', is_active: true, is_license: false,
  });

  await db('contracts').insert({
    tenant, contract_id: contractId, contract_name: 'Gold Support', contract_description: 'The expiring term',
    owner_client_id: clientId, billing_frequency: 'monthly', currency_code: 'EUR',
    status: 'active', is_active: true, is_template: false, created_at: '2026-01-01T00:00:00Z',
  });
  await db('client_contracts').insert({
    tenant, client_contract_id: clientContractId, client_id: clientId, contract_id: contractId,
    start_date: '2026-01-01', end_date: '2026-12-31', is_active: true, status: 'pending',
    renewal_mode: 'manual', notice_period_days: 30, renewal_term_months: 12, use_tenant_renewal_defaults: false,
    billing_profile_id: profileId, po_required: true, po_number: 'PO-1', po_amount: 500000,
  });

  // A Fixed line with a per-service configuration, a fixed config, a pool and a line default.
  await db('contract_lines').insert({
    tenant, contract_line_id: fixedLineId, contract_id: contractId, contract_line_name: 'Managed Seats',
    description: 'Per seat', invoice_line_description: 'Managed seats', invoice_line_subtitle: 'Monthly',
    billing_frequency: 'monthly', contract_line_type: 'Fixed', is_custom: false, is_active: true,
    custom_rate: 250000, rate_provenance: 'custom', display_order: 1, billing_timing: 'advance',
    cadence_owner: 'client', enable_proration: true, billing_cycle_alignment: 'start',
    minimum_billable_time: 15, round_up_to_nearest: 15, location_id: locationId,
    created_at: '2026-01-01T00:00:00Z',
  });
  await db('contract_line_services').insert([
    { tenant, contract_line_id: fixedLineId, service_id: serviceId, quantity: 10, custom_rate: 20000 },
    { tenant, contract_line_id: fixedLineId, service_id: otherServiceId, quantity: 1, custom_rate: 50000 },
  ]);
  await db('contract_line_service_configuration').insert({
    tenant, config_id: fixedConfigId, contract_line_id: fixedLineId, service_id: serviceId,
    configuration_type: 'Fixed', custom_rate: null, quantity: 10,
  });
  await db('contract_line_service_fixed_config').insert({
    tenant, config_id: fixedConfigId, base_rate: 20000, base_rate_basis: 'per_unit',
    pricing_basis: 'unit', rate_provenance: 'custom',
  });
  await db('contract_line_service_defaults').insert({
    tenant, default_id: uuidv4(), contract_line_id: fixedLineId, service_id: serviceId,
    line_type: 'Fixed', default_tax_behavior: null, metadata: null,
  });
  await db('contract_line_unit_pricing_revisions').insert({
    tenant, revision_id: uuidv4(), contract_line_id: fixedLineId, service_id: serviceId, config_id: fixedConfigId,
    quantity: 12, unit_rate_cents: 21000, price_policy: 'override', version: 1, effective_period_start: '2026-06-01',
  });
  await db('contract_line_buckets').insert({
    tenant, bucket_id: bucketId, contract_line_id: fixedLineId, bucket_name: 'Included hours',
    total_minutes: 600, overage_rate: 15000, allow_rollover: true, billing_period: 'monthly',
    after_hours_multiplier: null, business_hours_schedule_id: null, covers_all_services: false,
  });
  await db('contract_line_bucket_services').insert({
    tenant, bucket_id: bucketId, service_id: otherServiceId, contract_line_id: fixedLineId, burn_multiplier: 2,
  });

  // An Hourly Prepaid Block line.
  await db('contract_lines').insert({
    tenant, contract_line_id: blockLineId, contract_id: contractId, contract_line_name: 'Block Line',
    billing_frequency: 'monthly', contract_line_type: 'Hourly', display_order: 2,
    custom_rate: null, rate_provenance: 'inherited', created_at: '2026-01-01T00:00:00Z',
  });
  await db('contract_line_services').insert({ tenant, contract_line_id: blockLineId, service_id: otherServiceId, quantity: 1, custom_rate: 11000 });
  await db('contract_line_service_configuration').insert({
    tenant, config_id: blockConfigId, contract_line_id: blockLineId, service_id: otherServiceId,
    configuration_type: 'Hourly', custom_rate: null, quantity: 1,
  });
  await db('contract_line_service_hourly_configs').insert({
    tenant, config_id: blockConfigId, hourly_rate: 11000, minimum_billable_time: 30, round_up_to_nearest: 15,
  });
  await db('contract_line_service_hourly_config').insert({
    tenant, config_id: blockConfigId, minimum_billable_time: 30, round_up_to_nearest: 15,
    enable_overtime: true, overtime_rate: 16500, overtime_threshold: 40,
    enable_after_hours_rate: true, after_hours_multiplier: 1.5,
  });
  await db('contract_line_prepaid_blocks').insert({
    tenant, contract_line_id: blockLineId, block_minutes: 600, block_price: 100000, expiry_months: 12,
    trigger_on_expiry: true, trigger_on_renewal: true, sold_as_service_id: otherServiceId,
  });

  // A Usage line that reports ONE count per period, prices in tiers, and carries a
  // line-level billing profile: the semantics a clone must not quietly rewrite.
  await db('contract_lines').insert({
    tenant, contract_line_id: usageLineId, contract_id: contractId, contract_line_name: 'Backup Storage',
    billing_frequency: 'monthly', contract_line_type: 'Usage', display_order: 3,
    custom_rate: null, rate_provenance: 'inherited', billing_profile_id: profileId,
    created_at: '2026-01-01T00:00:00Z',
  });
  await db('contract_line_services').insert({ tenant, contract_line_id: usageLineId, service_id: usageServiceId, quantity: 1, custom_rate: 600 });
  await db('contract_line_service_configuration').insert({
    tenant, config_id: usageConfigId, contract_line_id: usageLineId, service_id: usageServiceId,
    configuration_type: 'Usage', custom_rate: 600, quantity: 1,
  });
  await db('contract_line_service_usage_config').insert({
    tenant, config_id: usageConfigId, unit_of_measure: 'GB', unit_code: 'E34',
    enable_tiered_pricing: true, minimum_usage: 50, base_rate: 600, measurement_mode: 'period_total',
  });
  await db('contract_line_service_rate_tiers').insert([
    { tenant, tier_id: uuidv4(), config_id: usageConfigId, min_quantity: 0, max_quantity: 100, rate: 600 },
    { tenant, tier_id: uuidv4(), config_id: usageConfigId, min_quantity: 101, max_quantity: null, rate: 450 },
  ]);

  if (opts.usageModeRevision) {
    // The mode (and its pricing) can live on a dated revision instead of the config
    // row: the state in force on the successor's first day is what must carry over.
    await db('usage_measurement_revisions').insert([
      {
        tenant, config_id: usageConfigId, effective_period_start: '2026-03-01', measurement_mode: 'additive',
        pricing: JSON.stringify({ baseConfig: { custom_rate: 600 }, typeConfig: { minimum_usage: 50, base_rate: 600 } }),
      },
      {
        tenant, config_id: usageConfigId, effective_period_start: '2026-10-01', measurement_mode: 'period_total',
        pricing: JSON.stringify({
          baseConfig: { custom_rate: 725 },
          typeConfig: { unit_of_measure: 'TB', minimum_usage: 2, enable_tiered_pricing: false, base_rate: 725 },
          rateTiers: [],
        }),
      },
      // Prospective: effective after the successor opens, so it is the source's own future.
      {
        tenant, config_id: usageConfigId, effective_period_start: '2027-06-01', measurement_mode: 'additive',
        pricing: JSON.stringify({ baseConfig: { custom_rate: 900 }, typeConfig: { base_rate: 900 } }),
      },
    ]);
  }

  if (opts.withSchedule) {
    // A step price that is in force on the successor's first day: the draft bakes it in and the
    // schedule itself stays with the old term.
    await db('contract_pricing_schedules').insert({
      tenant, schedule_id: scheduleId, contract_id: contractId, contract_line_id: fixedLineId,
      effective_date: '2026-07-01', end_date: null, custom_rate: 275000,
    });
  }

  return {
    clientId, profileId, serviceId, otherServiceId, usageServiceId, contractId, clientContractId,
    fixedLineId, blockLineId, usageLineId, fixedConfigId, usageConfigId, scheduleId,
  };
}

afterEach(async () => {
  if (!db) return;
  for (const table of [
    'contract_line_discounts', 'contract_discount_assignments', 'discounts',
    'contract_pricing_schedules', 'contract_line_unit_pricing_revisions', 'contract_line_service_defaults',
    'contract_line_bucket_services', 'contract_line_buckets', 'contract_line_prepaid_blocks',
    'usage_measurement_revisions', 'contract_line_service_rate_tiers',
    'contract_line_service_usage_config', 'contract_line_service_hourly_config', 'contract_line_service_hourly_configs',
    'contract_line_service_fixed_config', 'contract_line_service_configuration', 'contract_line_services',
    'contract_lines',
  ]) {
    await db(table).where({ tenant }).delete();
  }
  await db('client_contracts').where({ tenant }).update({ created_draft_contract_id: null });
  // client_contracts references both the billing profile and (via its lines) the location,
  // so those two tables only empty once the assignments are gone.
  for (const table of [
    'client_contracts', 'client_billing_profiles', 'client_locations',
    'contracts', 'service_catalog', 'service_types', 'users', 'clients', 'tenants',
  ]) {
    await db(table).where({ tenant }).delete();
  }
  await db.destroy();
});

const createDraft = async (clientContractId: string) => {
  const { createRenewalDraftForQueueItem } = await import('../src/actions/renewalsQueueActions');
  return await createRenewalDraftForQueueItem(clientContractId) as any;
};
const replaceDraft = async (clientContractId: string) => {
  const { replaceRenewalDraftForQueueItem } = await import('../src/actions/renewalsQueueActions');
  return await replaceRenewalDraftForQueueItem(clientContractId) as any;
};

describe.runIf(enabled)('renewal draft dates', () => {
  it('starts the day after the expiring term ends and runs renewal_term_months', async () => {
    const w = await setup();
    const result = await createDraft(w.clientContractId);

    expect(result.start_date).toBe('2027-01-01');
    expect(result.end_date).toBe('2027-12-31');
    const assignment = await db('client_contracts').where({ tenant, client_contract_id: result.draft_client_contract_id }).first();
    expect(dateOnly(assignment.start_date)).toBe('2027-01-01');
    expect(dateOnly(assignment.end_date)).toBe('2027-12-31');
    expect(assignment.is_active).toBe(false);
    // PO fields reset, billing profile carried.
    expect(assignment.po_required).toBe(false);
    expect(assignment.po_number).toBeNull();
    expect(assignment.po_amount).toBeNull();
    expect(assignment.billing_profile_id).toBe(w.profileId);

    const draftContract = await db('contracts').where({ tenant, contract_id: result.created_draft_contract_id }).first();
    expect(draftContract).toMatchObject({ status: 'draft', is_active: false, renewal_of_contract_id: w.contractId });
  });

  it('falls back to the expiring term length when no renewal_term_months is set', async () => {
    const w = await setup();
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).update({ renewal_term_months: null });

    const result = await createDraft(w.clientContractId);
    expect(result.start_date).toBe('2027-01-01');
    expect(result.end_date).toBe('2027-12-31');
  });

  it('preserves a future authored line start after the evergreen review anchor', async () => {
    const w = await setup();
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ end_date: null });
    await db('contract_lines').where({ tenant, contract_line_id: w.fixedLineId }).update({ start_date: '2027-03-01' });
    const result = await createDraft(w.clientContractId);
    const source = await db('contract_lines').where({ tenant, contract_line_id: w.fixedLineId }).first();
    const line = await db('contract_lines').where({ tenant, contract_id: result.created_draft_contract_id,
      contract_line_name: source.contract_line_name }).first();
    expect(dateOnly(line.start_date)).toBe('2027-03-01');
  });

  it('leaves an evergreen successor open-ended, starting at the next review anchor', async () => {
    const w = await setup();
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).update({ end_date: null });

    const result = await createDraft(w.clientContractId);
    expect(result.end_date).toBeNull();
    expect(result.start_date!.slice(5)).toBe('01-01');
    const assignment = await db('client_contracts').where({ tenant, client_contract_id: result.draft_client_contract_id }).first();
    expect(assignment.end_date).toBeNull();
  });
});

describe.runIf(enabled)('renewal draft content', () => {
  it('copies every line and every table hanging off it', async () => {
    const w = await setup();
    const result = await createDraft(w.clientContractId);

    const draftLines = await db('contract_lines').where({ tenant, contract_id: result.created_draft_contract_id }).orderBy('display_order');
    const sourceLines = await db('contract_lines').where({ tenant, contract_id: w.contractId }).orderBy('display_order');
    expect(draftLines).toHaveLength(sourceLines.length);

    const comparableLine = (row: any) => ({
      contract_line_name: row.contract_line_name,
      description: row.description,
      invoice_line_description: row.invoice_line_description,
      invoice_line_subtitle: row.invoice_line_subtitle,
      billing_frequency: row.billing_frequency,
      contract_line_type: row.contract_line_type,
      custom_rate: row.custom_rate === null ? null : Number(row.custom_rate),
      rate_provenance: row.rate_provenance,
      enable_overtime: row.enable_overtime,
      overtime_rate: row.overtime_rate,
      overtime_threshold: row.overtime_threshold,
      enable_after_hours_rate: row.enable_after_hours_rate,
      after_hours_multiplier: row.after_hours_multiplier,
      minimum_billable_time: row.minimum_billable_time,
      round_up_to_nearest: row.round_up_to_nearest,
      billing_timing: row.billing_timing,
      cadence_owner: row.cadence_owner,
      enable_proration: row.enable_proration,
      billing_cycle_alignment: row.billing_cycle_alignment,
      display_order: row.display_order,
      location_id: row.location_id,
      billing_profile_id: row.billing_profile_id,
    });
    expect(draftLines.map(comparableLine)).toEqual(sourceLines.map(comparableLine));

    const draftFixedLine = draftLines.find((l) => l.contract_line_name === 'Managed Seats')!;
    const draftBlockLine = draftLines.find((l) => l.contract_line_name === 'Block Line')!;

    // Services, with quantities and rates.
    const services = async (lineId: string) => (await db('contract_line_services').where({ tenant, contract_line_id: lineId }).orderBy('service_id'))
      .map((r: any) => ({ service_id: r.service_id, quantity: r.quantity, custom_rate: r.custom_rate === null ? null : Number(r.custom_rate) }));
    expect(await services(draftFixedLine.contract_line_id)).toEqual(await services(w.fixedLineId));
    expect(await services(draftBlockLine.contract_line_id)).toEqual(await services(w.blockLineId));

    // Configuration + Fixed typed config.
    const draftConfig = await db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: draftFixedLine.contract_line_id }).first();
    expect(draftConfig).toMatchObject({ configuration_type: 'Fixed', service_id: w.serviceId, quantity: 10 });
    const draftFixedConfig = await db('contract_line_service_fixed_config').where({ tenant, config_id: draftConfig.config_id }).first();
    expect(Number(draftFixedConfig.base_rate)).toBe(20000);
    expect(draftFixedConfig).toMatchObject({ pricing_basis: 'unit', base_rate_basis: 'per_unit', rate_provenance: 'custom' });

    // Hourly typed configs: both tables.
    const draftBlockConfig = await db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: draftBlockLine.contract_line_id }).first();
    const hourlyRate = await db('contract_line_service_hourly_configs').where({ tenant, config_id: draftBlockConfig.config_id }).first();
    const hourlyTerms = await db('contract_line_service_hourly_config').where({ tenant, config_id: draftBlockConfig.config_id }).first();
    expect(Number(hourlyRate.hourly_rate)).toBe(11000);
    expect(hourlyRate).toMatchObject({ minimum_billable_time: 30, round_up_to_nearest: 15 });
    expect(hourlyTerms).toMatchObject({ enable_overtime: true, overtime_threshold: 40, enable_after_hours_rate: true });
    expect(Number(hourlyTerms.overtime_rate)).toBe(16500);

    // Pools and their members.
    const draftPool = await db('contract_line_buckets').where({ tenant, contract_line_id: draftFixedLine.contract_line_id }).first();
    expect(draftPool).toMatchObject({ bucket_name: 'Included hours', total_minutes: 600, allow_rollover: true, billing_period: 'monthly' });
    expect(Number(draftPool.overage_rate)).toBe(15000);
    expect(draftPool.bucket_id).not.toBe(null);
    const draftPoolMembers = await db('contract_line_bucket_services').where({ tenant, bucket_id: draftPool.bucket_id });
    expect(draftPoolMembers).toHaveLength(1);
    expect(draftPoolMembers[0]).toMatchObject({ service_id: w.otherServiceId });
    expect(Number(draftPoolMembers[0].burn_multiplier)).toBe(2);

    // Prepaid Block overlay, including the triggers.
    const draftBlockConfigRow = await db('contract_line_prepaid_blocks').where({ tenant, contract_line_id: draftBlockLine.contract_line_id }).first();
    expect(draftBlockConfigRow).toMatchObject({
      block_minutes: 600, expiry_months: 12, trigger_on_expiry: true, trigger_on_renewal: true,
      sold_as_service_id: w.otherServiceId,
    });
    expect(Number(draftBlockConfigRow.block_price)).toBe(100000);

    // Line service defaults.
    expect(await db('contract_line_service_defaults').where({ tenant, contract_line_id: draftFixedLine.contract_line_id }))
      .toHaveLength(1);

    // The unit-pricing state in force opens the successor line at its start date.
    const revisions = await db('contract_line_unit_pricing_revisions').where({ tenant, contract_line_id: draftFixedLine.contract_line_id });
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({ quantity: 12, price_policy: 'override', version: 1, service_id: w.serviceId });
    expect(Number(revisions[0].unit_rate_cents)).toBe(21000);
    expect(dateOnly(revisions[0].effective_period_start)).toBe('2027-01-01');
    expect(revisions[0].config_id).toBe(draftConfig.config_id);
  });

  it('keeps usage measurement semantics and tier bands on the successor', async () => {
    const w = await setup();
    const result = await createDraft(w.clientContractId);

    const draftUsageLine = await db('contract_lines')
      .where({ tenant, contract_id: result.created_draft_contract_id, contract_line_name: 'Backup Storage' }).first();
    // Step 2 of invoice profile resolution is a line property, not only a contract one.
    expect(draftUsageLine.billing_profile_id).toBe(w.profileId);

    const draftUsageConfig = await db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: draftUsageLine.contract_line_id }).first();
    expect(Number(draftUsageConfig.custom_rate)).toBe(600);

    const draftUsage = await db('contract_line_service_usage_config')
      .where({ tenant, config_id: draftUsageConfig.config_id }).first();
    const sourceUsage = await db('contract_line_service_usage_config')
      .where({ tenant, config_id: w.usageConfigId }).first();
    // One reported count per period stays one reported count per period.
    expect(draftUsage.measurement_mode).toBe('period_total');
    expect(draftUsage).toMatchObject({
      unit_of_measure: sourceUsage.unit_of_measure,
      unit_code: sourceUsage.unit_code,
      enable_tiered_pricing: true,
      minimum_usage: 50,
    });
    expect(Number(draftUsage.base_rate)).toBe(Number(sourceUsage.base_rate));

    const comparableTier = (row: any) => ({
      min_quantity: row.min_quantity,
      max_quantity: row.max_quantity,
      rate: Number(row.rate),
    });
    const draftTiers = await db('contract_line_service_rate_tiers')
      .where({ tenant, config_id: draftUsageConfig.config_id }).orderBy('min_quantity');
    const sourceTiers = await db('contract_line_service_rate_tiers')
      .where({ tenant, config_id: w.usageConfigId }).orderBy('min_quantity');
    expect(draftTiers.map(comparableTier)).toEqual(sourceTiers.map(comparableTier));
    // Fresh tier ids; the source bands are untouched.
    expect(draftTiers.map((t: any) => t.tier_id)).not.toEqual(sourceTiers.map((t: any) => t.tier_id));
  });

  it('opens the successor under the usage state in force on its first day, not a stale config row', async () => {
    const w = await setup({ usageModeRevision: true });
    const result = await createDraft(w.clientContractId);

    const draftUsageLine = await db('contract_lines')
      .where({ tenant, contract_id: result.created_draft_contract_id, contract_line_name: 'Backup Storage' }).first();
    const draftUsageConfig = await db('contract_line_service_configuration')
      .where({ tenant, contract_line_id: draftUsageLine.contract_line_id }).first();
    const draftUsage = await db('contract_line_service_usage_config')
      .where({ tenant, config_id: draftUsageConfig.config_id }).first();

    // The 2026-10-01 revision governs 2027-01-01; the 2027-06-01 one is the source's own future.
    expect(draftUsage.measurement_mode).toBe('period_total');
    expect(draftUsage).toMatchObject({ unit_of_measure: 'TB', minimum_usage: 2, enable_tiered_pricing: false });
    expect(Number(draftUsage.base_rate)).toBe(725);
    expect(Number(draftUsageConfig.custom_rate)).toBe(725);
    // That revision cleared the bands, so the successor opens with none.
    expect(await db('contract_line_service_rate_tiers').where({ tenant, config_id: draftUsageConfig.config_id })).toHaveLength(0);

    // The clone carries no revision history of its own, and the source keeps all of its.
    expect(await db('usage_measurement_revisions').where({ tenant, config_id: draftUsageConfig.config_id })).toHaveLength(0);
    expect(await db('usage_measurement_revisions').where({ tenant, config_id: w.usageConfigId })).toHaveLength(3);
  });

  it('bakes in the pricing-schedule step in force at the draft start and leaves the source schedules alone', async () => {
    const w = await setup({ withSchedule: true });
    const result = await createDraft(w.clientContractId);

    const draftFixedLine = await db('contract_lines')
      .where({ tenant, contract_id: result.created_draft_contract_id, contract_line_name: 'Managed Seats' }).first();
    expect(Number(draftFixedLine.custom_rate)).toBe(275000);
    expect(draftFixedLine.rate_provenance).toBe('custom');

    // Term-scoped step pricing stays with the expiring term, and none is copied to the draft.
    const sourceSchedules = await db('contract_pricing_schedules').where({ tenant, contract_id: w.contractId });
    expect(sourceSchedules).toHaveLength(1);
    expect(Number(sourceSchedules[0].custom_rate)).toBe(275000);
    expect(await db('contract_pricing_schedules').where({ tenant, contract_id: result.created_draft_contract_id })).toHaveLength(0);
  });

  it('refuses to draft from a system-managed default contract, in the operator\'s language', async () => {
    const w = await setup();
    await db('contracts').where({ tenant, contract_id: w.contractId }).update({ is_system_managed_default: true });
    // Returned as a translated action error, not thrown: the queue shows it on the row.
    await expect(createDraft(w.clientContractId)).resolves.toMatchObject({
      messageKey: 'msp/contracts:errors.renewals.draftSystemManaged',
    });
  });

  it.each(['non_renewing', 'completed'])('refuses to draft from a %s work item with localized copy', async (status) => {
    const w = await setup();
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ status });
    // The localized refusal describes the rule without interpolating a raw status enum.
    await expect(createDraft(w.clientContractId)).resolves.toEqual({
      actionError: 'A renewal draft can only be created while the renewal is open.',
      messageKey: 'msp/contracts:errors.renewals.draftStatusNotEligible',
    });
  });

  it('does not clone a line the MSP ended inside the expiring term', async () => {
    const w = await setup();
    // The block line was ended mid-term: an in-place extension leaves it ended, so the
    // successor must not resurrect it and bill for it again.
    await db('contract_lines').where({ tenant, contract_line_id: w.blockLineId })
      .update({ end_date: '2026-09-01' });

    const result = await createDraft(w.clientContractId);
    const draftLineNames = await db('contract_lines')
      .where({ tenant, contract_id: result.created_draft_contract_id })
      .pluck('contract_line_name');
    expect(draftLineNames).not.toContain('Block Line');
    expect(draftLineNames).toEqual(expect.arrayContaining(['Managed Seats', 'Backup Storage']));
  });

  it('carries the discounts still in force and leaves the spent ones behind', async () => {
    const w = await setup();
    const liveLineDiscount = uuidv4();
    const spentLineDiscount = uuidv4();
    const inactiveLineDiscount = uuidv4();
    const liveAssignmentDiscount = uuidv4();
    const nowIso = '2026-01-01T00:00:00.000Z';
    await db('discounts').insert([
      {
        tenant, discount_id: liveLineDiscount, discount_name: 'Seat loyalty', discount_type: 'percentage',
        value: 10, start_date: nowIso, end_date: null, is_active: true, created_at: nowIso, updated_at: nowIso,
      },
      {
        tenant, discount_id: spentLineDiscount, discount_name: 'Onboarding credit', discount_type: 'fixed',
        value: 5000, start_date: nowIso, end_date: '2026-07-01T00:00:00.000Z', is_active: true,
        created_at: nowIso, updated_at: nowIso,
      },
      {
        tenant, discount_id: inactiveLineDiscount, discount_name: 'Switched off', discount_type: 'percentage',
        value: 25, start_date: nowIso, end_date: null, is_active: false, created_at: nowIso, updated_at: nowIso,
      },
      {
        tenant, discount_id: liveAssignmentDiscount, discount_name: 'Account rebate', discount_type: 'percentage',
        value: 5, start_date: nowIso, end_date: null, is_active: true, created_at: nowIso, updated_at: nowIso,
      },
    ]);
    for (const discountId of [liveLineDiscount, spentLineDiscount, inactiveLineDiscount]) {
      await db('contract_line_discounts').insert({
        tenant, discount_id: discountId, contract_line_id: w.fixedLineId,
        client_id: w.clientId, client_contract_id: w.clientContractId,
      });
    }
    await db('contract_discount_assignments').insert({
      tenant, assignment_id: uuidv4(), client_contract_id: w.clientContractId,
      discount_id: liveAssignmentDiscount, created_at: nowIso,
    });

    const result = await createDraft(w.clientContractId);
    const draftFixedLineId = await db('contract_lines')
      .where({ tenant, contract_id: result.created_draft_contract_id, contract_line_name: 'Managed Seats' })
      .first('contract_line_id')
      .then((row: any) => row.contract_line_id as string);

    const copiedLineLinks = await db('contract_line_discounts as cld')
      .join('discounts as d', function joinDiscount(this: any) {
        this.on('d.discount_id', '=', 'cld.discount_id').andOn('d.tenant', '=', 'cld.tenant');
      })
      .where({ 'cld.tenant': tenant, 'cld.contract_line_id': draftFixedLineId })
      .select('d.discount_id', 'd.discount_name', 'd.discount_type', 'd.value', 'd.is_active');
    // Only the live one, as a new independent definition with the same terms.
    expect(copiedLineLinks).toHaveLength(1);
    expect(copiedLineLinks[0].discount_name).toBe('Seat loyalty');
    expect(Number(copiedLineLinks[0].value)).toBe(10);
    expect(copiedLineLinks[0].discount_id).not.toBe(liveLineDiscount);

    const copiedAssignmentLinks = await db('contract_discount_assignments as a')
      .join('discounts as d', function joinDiscount(this: any) {
        this.on('d.discount_id', '=', 'a.discount_id').andOn('d.tenant', '=', 'a.tenant');
      })
      .where({ 'a.tenant': tenant, 'a.client_contract_id': result.draft_client_contract_id })
      .select('d.discount_id', 'd.discount_name');
    expect(copiedAssignmentLinks).toHaveLength(1);
    expect(copiedAssignmentLinks[0].discount_name).toBe('Account rebate');
    expect(copiedAssignmentLinks[0].discount_id).not.toBe(liveAssignmentDiscount);

    // The old term keeps billing with its own discounts to its last day.
    const sourceLinks = await db('contract_line_discounts')
      .where({ tenant, contract_line_id: w.fixedLineId })
      .pluck('discount_id');
    expect(sourceLinks.sort()).toEqual([liveLineDiscount, spentLineDiscount, inactiveLineDiscount].sort());
  });

  // The permission catalog grants billing:update to the client-portal Admin role, and the
  // queue reads and changes every client's terms: the principal has to be an MSP one.
  it('refuses a client-portal principal, even one holding billing permissions', async () => {
    const w = await setup();
    principalOverride = { user_id: userId, user_type: 'client', tenant, clientId: w.clientId };

    await expect(createDraft(w.clientContractId)).resolves.toMatchObject({
      permissionError: expect.stringContaining('Permission denied'),
    });
    const source = await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).first();
    expect(source.created_draft_contract_id).toBeNull();
  });

  it('refuses a principal from another tenant', async () => {
    const w = await setup();
    principalOverride = { user_id: userId, user_type: 'internal', tenant: uuidv4() };

    await expect(createDraft(w.clientContractId)).resolves.toMatchObject({
      permissionError: expect.stringContaining('Permission denied'),
    });
  });

  it('is a clone of the live contract, never of a template', async () => {
    const w = await setup();
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ template_contract_id: null });
    const result = await createDraft(w.clientContractId);
    const assignment = await db('client_contracts')
      .where({ tenant, client_contract_id: result.draft_client_contract_id }).first();
    // Carrying the source's template id would let the wizard's resume re-clone the template
    // over the cloned lines; provenance lives on renewal_of_contract_id instead.
    expect(assignment.template_contract_id).toBeNull();
    const draftContract = await db('contracts')
      .where({ tenant, contract_id: result.created_draft_contract_id }).first();
    expect(draftContract.renewal_of_contract_id).toBe(w.contractId);
  });
});

describe.runIf(enabled)('renewal draft dates after an auto-renewal', () => {
  it('measures the successor from the term that is ending, not from the assignment start', async () => {
    const w = await setup();
    // The state one auto-renew extension leaves: end_date moved on a year, the rolled term's
    // own first day recorded in renewal_cycle_start, start_date untouched.
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).update({
      end_date: '2027-12-31',
      renewal_cycle_start: '2027-01-01',
      renewal_cycle_end: '2027-12-31',
      renewal_term_months: null,
    });

    const result = await createDraft(w.clientContractId);
    // 12 months, not the 24 that start_date -> end_date would measure.
    expect(result.start_date).toBe('2028-01-01');
    expect(result.end_date).toBe('2028-12-31');
  });

  it('opens a lapsed term\'s successor today instead of back-dating the gap', async () => {
    const w = await setup();
    await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId })
      .update({ start_date: '2024-01-01', end_date: '2024-12-31', renewal_cycle_start: '2024-01-01' });

    const result = await createDraft(w.clientContractId);
    const today = new Date().toISOString().slice(0, 10);
    expect(result.starts_after_lapse).toBe(true);
    expect(result.start_date).toBe(today);
    // Same term length, opening today: activating it never back-bills the lapse.
    expect(result.end_date! > today).toBe(true);
  });
});

describe.runIf(enabled)('renewal draft linkage', () => {
  it('hands back a linked draft untouched, even after the operator re-dated it', async () => {
    const w = await setup();
    const first = await createDraft(w.clientContractId);
    // The operator moved the draft's dates (the lapsed-list and invoice-guard advice).
    await db('client_contracts').where({ tenant, client_contract_id: first.draft_client_contract_id })
      .update({ start_date: '2027-02-01', end_date: '2028-01-31' });

    const second = await createDraft(w.clientContractId);
    expect(second.created_draft_contract_id).toBe(first.created_draft_contract_id);
    expect(second.reused_existing_draft).toBe(true);

    const assignment = await db('client_contracts').where({ tenant, client_contract_id: first.draft_client_contract_id }).first();
    expect(dateOnly(assignment.start_date)).toBe('2027-02-01');
    const draftContract = await db('contracts').where({ tenant, contract_id: first.created_draft_contract_id }).first();
    // Still a renewal of the source: activating it completes and truncates.
    expect(draftContract.renewal_of_contract_id).toBe(w.contractId);
  });

  it('only an explicit replacement unlinks a draft, on both sides, and creates a fresh one', async () => {
    const w = await setup();
    const first = await createDraft(w.clientContractId);
    const replaced = await replaceDraft(w.clientContractId);

    expect(replaced.created_draft_contract_id).not.toBe(first.created_draft_contract_id);
    const orphan = await db('contracts').where({ tenant, contract_id: first.created_draft_contract_id }).first();
    expect(orphan.renewal_of_contract_id).toBeNull();
    expect(orphan.status).toBe('draft');
    const source = await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).first();
    expect(source.created_draft_contract_id).toBe(replaced.created_draft_contract_id);
    expect(source.last_action).toBe('replace_renewal_draft');
  });
});


describe.runIf(enabled)('lapsed auto-renew listing pages', () => {
  it('applies client scope to the initial view and continuation before pagination', async () => {
    const w = await setup();
    const hiddenClientId = uuidv4();
    await db('clients').insert({ tenant, client_id: hiddenClientId, client_name: 'Outside scope' });
    const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const hidden = Array.from({ length: 101 }, () => ({ tenant, client_contract_id: uuidv4(),
      contract_id: w.contractId, client_id: hiddenClientId, start_date: ago(800), end_date: ago(1),
      is_active: true, renewal_mode: 'auto', use_tenant_renewal_defaults: false, status: 'pending' }));
    await db.batchInsert('client_contracts', hidden, 100);
    await db('client_contracts').insert({ ...hidden[0], client_contract_id: uuidv4(), client_id: w.clientId, end_date: ago(500) });
    await db('client_contracts').insert({ ...hidden[0], client_contract_id: uuidv4(), end_date: '2026-12-31' });
    scopedClientId = w.clientId;
    const { listRenewalQueueRows, listLapsedAutoRenewAssignments } = await import('../src/actions/renewalsQueueActions');
    const view: any = await listRenewalQueueRows();
    expect(view.rows.length).toBeGreaterThan(0);
    expect(view.rows.every((row: any) => row.client_id === w.clientId)).toBe(true);
    expect(view.lapsed_auto_renewals).toHaveLength(1);
    const page: any = await listLapsedAutoRenewAssignments();
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0].client_id).toBe(w.clientId);
    expect(page.truncated).toBe(false);
  });

  it('filters before limiting and exposes all eligible rows across continuation pages', async () => {
    const w = await setup();
    const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const rows = Array.from({ length: 606 }, (_, index) => ({
      tenant, client_contract_id: uuidv4(), contract_id: w.contractId, client_id: w.clientId,
      start_date: ago(800), end_date: ago(index < 501 ? 1 : 500), is_active: true,
      renewal_mode: index < 501 ? 'manual' : 'auto', use_tenant_renewal_defaults: false, status: 'pending',
    }));
    await db.batchInsert('client_contracts', rows, 100);
    const { listLapsedAutoRenewAssignments } = await import('../src/actions/renewalsQueueActions');
    const first: any = await listLapsedAutoRenewAssignments();
    expect(first.rows).toHaveLength(100);
    expect(first.truncated).toBe(true);
    const second: any = await listLapsedAutoRenewAssignments(100);
    expect(second.rows).toHaveLength(5);
    expect(second.truncated).toBe(false);
    expect(new Set([...first.rows, ...second.rows].map((r: any) => r.client_contract_id)).size).toBe(105);
    expect([...first.rows, ...second.rows].every((r: any) => r.end_date === ago(500))).toBe(true);
  });
});

 describe.runIf(enabled)('renewal draft serialization', () => {
   it('concurrent creates return the same populated successor', async () => {
     const w = await setup();
     const results = await Promise.all([createDraft(w.clientContractId), createDraft(w.clientContractId)]);
     expect(results[0].created_draft_contract_id).toBeTruthy();
     expect(results[0].created_draft_contract_id).toBe(results[1].created_draft_contract_id);
     expect(results.map(r => r.reused_existing_draft).sort()).toEqual([false, true]);
     const successors = await db('contracts').where({ tenant, renewal_of_contract_id: w.contractId });
     expect(successors).toHaveLength(1);
     expect(await db('contract_lines').where({ tenant, contract_id: successors[0].contract_id })).toHaveLength(3);
   });

   it('concurrent replacement and create leave only one linked successor', async () => {
     const w = await setup();
     const original = await createDraft(w.clientContractId);
     const results = await Promise.all([replaceDraft(w.clientContractId), createDraft(w.clientContractId)]);
     expect(results.every(r => r.created_draft_contract_id)).toBe(true);
     const successors = await db('contracts').where({ tenant, renewal_of_contract_id: w.contractId });
     expect(successors).toHaveLength(1);
     const source = await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).first();
     expect(source.created_draft_contract_id).toBe(successors[0].contract_id);
     expect((await db('contracts').where({ tenant, contract_id: original.created_draft_contract_id }).first()).renewal_of_contract_id).toBeNull();
   });

   it('client scope blocks both renewal decisions before changing status or audit fields', async () => {
     const w = await setup();
     const { markRenewalQueueItemRenewing, markRenewalQueueItemNonRenewing } = await import('../src/actions/renewalsQueueActions');
     scopedClientId = uuidv4();
     const before = await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).first();
     for (const action of [markRenewalQueueItemRenewing, markRenewalQueueItemNonRenewing]) {
       expect(await action(w.clientContractId)).toHaveProperty('permissionError');
       expect(await db('client_contracts').where({ tenant, client_contract_id: w.clientContractId }).first()).toEqual(before);
     }
   });
 });
