import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import knexLib from 'knex';
import type { Knex } from 'knex';
import type { WasmInvoiceLineItemLocation } from '@alga-psa/types';

// Guarded DB suite verifying default location assignment across all direct
// contract-line creation paths against PostgreSQL. Run with HOUR_BLOCK_DB_TESTS=1
// (same env contract as quickAddContractSave.db.test.ts and prepaidBlockWizardSubmission.db.test.ts).
const enabled = process.env.HOUR_BLOCK_DB_TESTS === '1';

const connection = {
  host: process.env.HOUR_BLOCK_DB_HOST || '127.0.0.1',
  port: Number(process.env.HOUR_BLOCK_DB_PORT || 6472),
  user: process.env.HOUR_BLOCK_DB_USER || 'app_user',
  password: process.env.HOUR_BLOCK_DB_PASSWORD || '',
  database: process.env.HOUR_BLOCK_DB_NAME || 'server',
};

const hoisted = vi.hoisted(() => {
  const state = {
    db: null as any,
    tenant: '',
    userId: '00000000-0000-4000-8000-0000000000c1',
  };
  const withAuthMock = (fn: any) => async (...args: any[]) => {
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(state.tenant, () =>
      fn(
        { user_id: state.userId, tenant: state.tenant, user_type: 'internal', roles: [] },
        { tenant: state.tenant },
        ...args,
      ),
    );
  };
  return Object.assign(state, { withAuthMock });
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: hoisted.withAuthMock,
  getSession: vi.fn(async () => null),
  AuthenticationError: class AuthenticationError extends Error {},
}));
vi.mock('@alga-psa/auth/withAuth', () => ({ withAuth: hoisted.withAuthMock }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<any>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: hoisted.db, tenant: hoisted.tenant })),
  };
});
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('../src/lib/authHelpers', () => ({
  getAnalyticsAsync: vi.fn(async () => ({
    analytics: { capture: vi.fn() },
    AnalyticsEvents: {
      BILLING_RULE_CREATED: 'billing_rule_created',
      BILLING_RULE_UPDATED: 'billing_rule_updated',
    },
  })),
}));

const wizard = enabled ? await import('../src/actions/contractWizardActions') : (null as any);
const presetActions = enabled ? await import('../src/actions/contractLinePresetActions') : (null as any);
const contractLineActions = enabled ? await import('../src/actions/contractLineAction') : (null as any);
const contractLineRepo = enabled ? await import('../src/repositories/contractLineRepository') : (null as any);
const defaultLocationLib = enabled ? await import('../src/lib/billing/clientDefaultLocation') : (null as any);
const invoiceAdapters = enabled ? await import('../src/lib/adapters/invoiceAdapters') : (null as any);

describe.runIf(enabled)('Default client location on direct contract-line creation (DB)', () => {
  let db: Knex;
  let tenant: string;
  let clientWithDefault: string;
  let clientWithoutLocations: string;
  let defaultLocId: string;
  let secondaryLocId: string;
  let svcFixed: string;
  let svcProduct: string;
  let svcHourly: string;
  let svcUsage: string;
  let svcBlock: string;
  let presetId: string;
  let publishedTemplateId: string;
  let publishedTemplateLineId: string;

  async function seedLocation(params: {
    clientId: string;
    name: string;
    isDefault?: boolean;
    isBilling?: boolean;
    isActive?: boolean;
  }): Promise<string> {
    const locationId = uuidv4();
    await db('client_locations').insert({
      location_id: locationId,
      tenant,
      client_id: params.clientId,
      location_name: params.name,
      address_line1: '100 Main St',
      city: 'Austin',
      state_province: 'TX',
      postal_code: '78701',
      country_code: 'US',
      country_name: 'United States',
      is_default: params.isDefault ?? false,
      is_billing_address: params.isBilling ?? false,
      is_active: params.isActive ?? true,
    });
    return locationId;
  }

  beforeAll(async () => {
    process.env.E2E_AUTH_BYPASS = 'true';
    db = knexLib({ client: 'pg', connection, pool: { min: 0, max: 4 } });
    hoisted.db = db;
    tenant = uuidv4();
    hoisted.tenant = tenant;
    clientWithDefault = uuidv4();
    clientWithoutLocations = uuidv4();
    svcFixed = uuidv4();
    svcProduct = uuidv4();
    svcHourly = uuidv4();
    svcUsage = uuidv4();
    svcBlock = uuidv4();
    presetId = uuidv4();
    publishedTemplateId = uuidv4();
    publishedTemplateLineId = uuidv4();
    const typeId = uuidv4();

    await db('tenants').insert({
      tenant,
      client_name: 'Default Location Test Tenant',
      email: 'default-loc@test.local',
      billing_source: 'test',
    });
    await db('clients').insert([
      {
        tenant,
        client_id: clientWithDefault,
        client_name: 'Client With Default Location',
        default_currency_code: 'USD',
        billing_cycle: 'monthly',
      },
      {
        tenant,
        client_id: clientWithoutLocations,
        client_name: 'Client Without Active Locations',
        default_currency_code: 'USD',
        billing_cycle: 'monthly',
      },
    ]);

    // Seed inactive default on clientWithoutLocations to verify inactive rows are ignored.
    await seedLocation({
      clientId: clientWithoutLocations,
      name: 'Closed Branch',
      isDefault: true,
      isBilling: true,
      isActive: false,
    });

    // Seed multiple active locations on clientWithDefault (default should beat billing and alpha).
    secondaryLocId = await seedLocation({
      clientId: clientWithDefault,
      name: 'Alpha Billing Office',
      isDefault: false,
      isBilling: true,
      isActive: true,
    });
    defaultLocId = await seedLocation({
      clientId: clientWithDefault,
      name: 'Zeta Default HQ',
      isDefault: true,
      isBilling: false,
      isActive: true,
    });

    await db('service_types').insert({
      id: typeId,
      tenant,
      name: 'Default Loc Type',
      is_active: true,
      order_number: 1,
    });
    for (const [id, name, method, itemKind] of [
      [svcFixed, 'Managed Support', 'fixed', 'service'],
      [svcProduct, 'Firewall Appliance', 'fixed', 'product'],
      [svcHourly, 'Engineering Hours', 'hourly', 'service'],
      [svcUsage, 'Backup Storage GB', 'usage', 'service'],
      [svcBlock, 'Prepaid Consulting', 'hourly', 'service'],
    ] as const) {
      await db('service_catalog').insert({
        service_id: id,
        tenant,
        service_name: name,
        custom_service_type_id: typeId,
        billing_method: method,
        default_rate: 15000,
        unit_of_measure: method === 'hourly' ? 'hour' : method === 'usage' ? 'GB' : 'month',
        category_id: null,
        tax_rate_id: null,
        item_kind: itemKind,
        is_active: true,
        is_license: false,
      });
      await db('service_prices').insert({
        price_id: uuidv4(),
        tenant,
        service_id: id,
        currency_code: 'USD',
        rate: 15000,
        effective_date: '2025-01-01',
      });
    }

    // Seed a reusable Fixed preset
    await db('contract_line_presets').insert({
      tenant,
      preset_id: presetId,
      preset_name: 'Standard Monitoring Preset',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
      cadence_owner: 'client',
    });
    await db('contract_line_preset_fixed_config').insert({
      tenant,
      preset_id: presetId,
      base_rate: 20000,
      enable_proration: false,
      billing_cycle_alignment: 'start',
    });
    await db('contract_line_preset_services').insert({
      tenant,
      preset_id: presetId,
      service_id: svcFixed,
      quantity: 1,
      pricing_basis: 'bundle',
    });

    // Seed a published contract template with one Fixed template line
    await db('contract_templates').insert({
      tenant,
      template_id: publishedTemplateId,
      template_name: 'Published Default Location Template',
      currency_code: 'USD',
      template_status: 'published',
    });
    await db('contract_template_lines').insert({
      tenant,
      template_line_id: publishedTemplateLineId,
      template_id: publishedTemplateId,
      template_line_name: 'Template Managed Line',
      line_type: 'Fixed',
      billing_frequency: 'monthly',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      custom_rate: 30000,
      display_order: 0,
      is_active: true,
    });
    await db('contract_template_line_fixed_config').insert({
      tenant,
      template_line_id: publishedTemplateLineId,
      base_rate: 30000,
      enable_proration: false,
      billing_cycle_alignment: 'start',
    });
    await db('contract_template_line_services').insert({
      tenant,
      template_line_id: publishedTemplateLineId,
      service_id: svcFixed,
      quantity: 1,
      display_order: 0,
    });
  });

  afterAll(async () => {
    if (!db) return;
    for (const table of [
      'recurring_service_periods',
      'contract_line_block_issuances',
      'contract_line_prepaid_blocks',
      'contract_template_line_prepaid_blocks',
      'contract_line_service_hourly_configs',
      'contract_line_service_hourly_config',
      'contract_line_service_usage_config',
      'contract_line_service_fixed_config',
      'contract_line_service_configuration',
      'contract_line_services',
      'contract_line_fixed_config',
      'contract_line_preset_services',
      'contract_line_preset_fixed_config',
      'contract_line_presets',
      'contract_template_line_service_hourly_config',
      'contract_template_line_service_usage_config',
      'contract_template_line_service_fixed_config',
      'contract_template_line_service_configuration',
      'contract_template_line_services',
      'contract_template_line_fixed_config',
      'contract_template_lines',
      'contract_templates',
      'contract_lines',
      'client_contracts',
      'contracts',
      'service_prices',
      'service_catalog',
      'service_types',
      'client_locations',
      'clients',
      'tenants',
    ]) {
      await db(table).where({ tenant }).delete().catch(() => undefined);
    }
    await db.destroy();
  });

  it('resolves client default location precedence in SQL and ignores templates / inactive locations', async () => {
    expect(
      await defaultLocationLib.resolveDefaultClientLocationId(db, tenant, clientWithDefault),
    ).toBe(defaultLocId);
    expect(
      await defaultLocationLib.resolveDefaultClientLocationId(db, tenant, clientWithoutLocations),
    ).toBeNull();

    const templateContractId = uuidv4();
    await db('contracts').insert({
      tenant,
      contract_id: templateContractId,
      contract_name: 'Legacy Template Contract',
      owner_client_id: clientWithDefault,
      is_template: true,
      status: 'active',
      currency_code: 'USD',
    });
    expect(
      await defaultLocationLib.resolveDefaultLocationIdForContract(db, tenant, templateContractId),
    ).toBeNull();
  });

  it('defaults location_id on all wizard flat line types (fixed, product, hourly, usage, prepaid block, preset) while preserving explicit fixed location_id', async () => {
    const result = await wizard.createClientContractFromWizard({
      contract_name: 'Full Wizard Default Loc',
      client_id: clientWithDefault,
      start_date: '2026-05-01',
      currency_code: 'USD',
      billing_frequency: 'monthly',
      cadence_owner: 'client',
      enable_proration: false,
      fixed_lines: [
        {
          contract_line_name: 'Defaulted Fixed Line',
          base_rate: 50000,
          services: [{ service_id: svcFixed, quantity: 1, pricing_basis: 'bundle' }],
        },
        {
          contract_line_name: 'Explicit Location Fixed Line',
          location_id: secondaryLocId,
          base_rate: 40000,
          services: [{ service_id: svcFixed, quantity: 1, pricing_basis: 'bundle' }],
        },
      ],
      product_services: [{ service_id: svcProduct, quantity: 2, custom_rate: 10000 }],
      hourly_services: [{ service_id: svcHourly, hourly_rate: 15000 }],
      usage_services: [{ service_id: svcUsage, unit_rate: 500, unit_of_measure: 'GB' }],
      prepaid_block_lines: [
        {
          name: 'Prepaid Block Line',
          services: [{ service_id: svcBlock, hourly_rate: 18000 }],
          block: {
            block_minutes: 600,
            block_price: 150000,
            expiry_months: 12,
            trigger_on_expiry: true,
            replenishment_tier: 'draft',
          },
        },
      ],
      preset_lines: [{ preset_id: presetId }],
    });

    expect(result.contract_id).toBeTruthy();
    const lines = await db('contract_lines')
      .where({ tenant, contract_id: result.contract_id })
      .orderBy('display_order', 'asc')
      .select('contract_line_name', 'contract_line_type', 'location_id');

    expect(lines).toHaveLength(7);
    const byName = new Map(lines.map((row: any) => [row.contract_line_name, row.location_id]));
    expect(byName.get('Defaulted Fixed Line')).toBe(defaultLocId);
    expect(byName.get('Explicit Location Fixed Line')).toBe(secondaryLocId);
    expect(byName.get('Full Wizard Default Loc - Products')).toBe(defaultLocId);
    expect(byName.get('Full Wizard Default Loc - Hourly')).toBe(defaultLocId);
    expect(byName.get('Full Wizard Default Loc - Usage')).toBe(defaultLocId);
    expect(byName.get('Prepaid Block Line')).toBe(defaultLocId);
    expect(byName.get('Standard Monitoring Preset')).toBe(defaultLocId);

    // Location-grouped invoice verification from the persisted contract line
    const persistedDefaultLine = lines.find((row: any) => row.contract_line_name === 'Defaulted Fixed Line');
    const locationRow = await db('client_locations')
      .where({ tenant, location_id: persistedDefaultLine.location_id })
      .first();

    const vm = invoiceAdapters.mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-DEFAULT-LOC-1',
      invoice_date: '2026-05-01',
      due_date: '2026-05-31',
      client: { name: 'Client With Default Location', address: '100 Main St' },
      subtotal: 50000,
      tax: 0,
      total: 50000,
      currency_code: 'USD',
      invoice_charges: [
        {
          item_id: 'chg-1',
          description: persistedDefaultLine.contract_line_name,
          quantity: 1,
          unit_price: 50000,
          total_price: 50000,
          net_amount: 50000,
          tax_amount: 0,
          location_id: persistedDefaultLine.location_id,
        },
      ],
    });
    const locationsById = new Map<string, WasmInvoiceLineItemLocation>([
      [
        locationRow.location_id,
        {
          id: locationRow.location_id,
          location_name: locationRow.location_name,
          address_line1: locationRow.address_line1,
          address_line2: locationRow.address_line2,
          address_line3: locationRow.address_line3,
          city: locationRow.city,
          state_province: locationRow.state_province,
          postal_code: locationRow.postal_code,
          country_code: locationRow.country_code,
          country_name: locationRow.country_name,
        },
      ],
    ]);
    invoiceAdapters.applyInvoiceLocations(vm, locationsById);
    expect(vm.groupsByLocation).toHaveLength(1);
    expect(vm.groupsByLocation[0]).toMatchObject({
      location_id: defaultLocId,
      name: 'Zeta Default HQ',
      subtotal: 50000,
      total: 50000,
    });
    expect(vm.groupsByLocation[0].address).toContain('100 Main St');
  });

  it('saves wizard contract lines with location_id = null when client has no active locations', async () => {
    const result = await wizard.createClientContractFromWizard({
      contract_name: 'No Locations Wizard',
      client_id: clientWithoutLocations,
      start_date: '2026-05-01',
      currency_code: 'USD',
      billing_frequency: 'monthly',
      cadence_owner: 'client',
      enable_proration: false,
      fixed_lines: [
        {
          contract_line_name: 'Fixed No Loc',
          base_rate: 25000,
          services: [{ service_id: svcFixed, quantity: 1, pricing_basis: 'bundle' }],
        },
      ],
      preset_lines: [{ preset_id: presetId }],
    });

    expect(result.contract_id).toBeTruthy();
    const lines = await db('contract_lines')
      .where({ tenant, contract_id: result.contract_id })
      .select('contract_line_name', 'location_id');
    expect(lines).toHaveLength(2);
    expect(lines.every((row: any) => row.location_id === null)).toBe(true);
  });

  it('defaults location_id on template cloning via wizard, cloneTemplateLineToContract, and addContractLine', async () => {
    const wizardFromTemplate = await wizard.createClientContractFromWizard({
      contract_name: 'From Template Default Loc',
      client_id: clientWithDefault,
      template_id: publishedTemplateId,
      start_date: '2026-05-01',
      currency_code: 'USD',
      billing_frequency: 'monthly',
      cadence_owner: 'client',
      enable_proration: false,
    });
    expect(wizardFromTemplate.contract_id).toBeTruthy();

    const wizardLines = await db('contract_lines')
      .where({ tenant, contract_id: wizardFromTemplate.contract_id })
      .select('location_id');
    expect(wizardLines).toHaveLength(1);
    expect(wizardLines[0].location_id).toBe(defaultLocId);

    // Direct cloneTemplateLineToContract with omitted, explicit, and null locationId
    const directDefault = await db.transaction((trx) =>
      contractLineRepo.cloneTemplateLineToContract(
        trx,
        tenant,
        wizardFromTemplate.contract_id,
        publishedTemplateLineId,
        { currencyCode: 'USD' },
      ),
    );
    const directExplicit = await db.transaction((trx) =>
      contractLineRepo.cloneTemplateLineToContract(
        trx,
        tenant,
        wizardFromTemplate.contract_id,
        publishedTemplateLineId,
        { currencyCode: 'USD', locationId: secondaryLocId },
      ),
    );
    const directNull = await db.transaction((trx) =>
      contractLineRepo.cloneTemplateLineToContract(
        trx,
        tenant,
        wizardFromTemplate.contract_id,
        publishedTemplateLineId,
        { currencyCode: 'USD', locationId: null },
      ),
    );
    const addedViaRepo = await db.transaction((trx) =>
      contractLineRepo.addContractLine(
        trx,
        tenant,
        wizardFromTemplate.contract_id,
        publishedTemplateLineId,
      ),
    );

    const fetched = await db('contract_lines')
      .where({ tenant })
      .whereIn('contract_line_id', [
        directDefault.contract_line_id,
        directExplicit.contract_line_id,
        directNull.contract_line_id,
        addedViaRepo.contract_line_id,
      ])
      .select('contract_line_id', 'location_id');
    const locByLine = new Map(fetched.map((row: any) => [row.contract_line_id, row.location_id]));
    expect(locByLine.get(directDefault.contract_line_id)).toBe(defaultLocId);
    expect(locByLine.get(directExplicit.contract_line_id)).toBe(secondaryLocId);
    expect(locByLine.get(directNull.contract_line_id)).toBeNull();
    expect(locByLine.get(addedViaRepo.contract_line_id)).toBe(defaultLocId);
  });

  it('defaults and respects explicit overrides in copyPresetToContractLine, createCustomContractLine, and createContractLine', async () => {
    const createLiveContract = async (clientId: string) => {
      const contractId = uuidv4();
      await db('contracts').insert({
        tenant,
        contract_id: contractId,
        contract_name: `Live ${contractId.slice(0, 6)}`,
        owner_client_id: clientId,
        is_template: false,
        status: 'active',
        is_active: true,
        currency_code: 'USD',
      });
      await db('client_contracts').insert({
        tenant,
        client_contract_id: uuidv4(),
        client_id: clientId,
        contract_id: contractId,
        start_date: '2026-05-01',
        is_active: true,
      });
      return contractId;
    };

    const contractWithLoc = await createLiveContract(clientWithDefault);
    const contractWithoutLoc = await createLiveContract(clientWithoutLocations);

    // Preset copy
    const presetDefaultId = await presetActions.copyPresetToContractLine(contractWithLoc, presetId);
    const presetExplicitId = await presetActions.copyPresetToContractLine(contractWithLoc, presetId, {
      location_id: secondaryLocId,
    });
    const presetNoLocId = await presetActions.copyPresetToContractLine(contractWithoutLoc, presetId);

    // Custom line
    const customDefaultId = await presetActions.createCustomContractLine(contractWithLoc, {
      contract_line_name: 'Custom Default',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      base_rate: 12000,
      services: [{ service_id: svcFixed, quantity: 1 }],
    });
    const customExplicitId = await presetActions.createCustomContractLine(contractWithLoc, {
      contract_line_name: 'Custom Explicit',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      base_rate: 12000,
      location_id: secondaryLocId,
      services: [{ service_id: svcFixed, quantity: 1 }],
    });
    const customNoLocId = await presetActions.createCustomContractLine(contractWithoutLoc, {
      contract_line_name: 'Custom No Loc',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      base_rate: 12000,
      services: [{ service_id: svcFixed, quantity: 1 }],
    });

    // Direct createContractLine
    const directDefault = await contractLineActions.createContractLine({
      contract_id: contractWithLoc,
      contract_line_name: 'Direct Default',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      tenant,
    });
    const directExplicit = await contractLineActions.createContractLine({
      contract_id: contractWithLoc,
      contract_line_name: 'Direct Explicit',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      location_id: secondaryLocId,
      tenant,
    });
    const directNoLoc = await contractLineActions.createContractLine({
      contract_id: contractWithoutLoc,
      contract_line_name: 'Direct No Loc',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      tenant,
    });
    const directUnattached = await contractLineActions.createContractLine({
      contract_line_name: 'Direct Unattached',
      contract_line_type: 'Fixed',
      billing_frequency: 'monthly',
      tenant,
    });

    const rows = await db('contract_lines')
      .where({ tenant })
      .whereIn('contract_line_id', [
        presetDefaultId,
        presetExplicitId,
        presetNoLocId,
        customDefaultId,
        customExplicitId,
        customNoLocId,
        directDefault.contract_line_id,
        directExplicit.contract_line_id,
        directNoLoc.contract_line_id,
        directUnattached.contract_line_id,
      ])
      .select('contract_line_id', 'location_id');
    const byId = new Map(rows.map((row: any) => [row.contract_line_id, row.location_id]));

    expect(byId.get(presetDefaultId)).toBe(defaultLocId);
    expect(byId.get(presetExplicitId)).toBe(secondaryLocId);
    expect(byId.get(presetNoLocId)).toBeNull();

    expect(byId.get(customDefaultId)).toBe(defaultLocId);
    expect(byId.get(customExplicitId)).toBe(secondaryLocId);
    expect(byId.get(customNoLocId)).toBeNull();

    expect(byId.get(directDefault.contract_line_id)).toBe(defaultLocId);
    expect(byId.get(directExplicit.contract_line_id)).toBe(secondaryLocId);
    expect(byId.get(directNoLoc.contract_line_id)).toBeNull();
    expect(byId.get(directUnattached.contract_line_id)).toBeNull();
  });

  it('leaves template lines created by createContractTemplateFromWizard without a location', async () => {
    const templateResult = await wizard.createContractTemplateFromWizard({
      contract_name: `Template No Loc ${uuidv4().slice(0, 6)}`,
      currency_code: 'USD',
      billing_frequency: 'monthly',
      cadence_owner: 'client',
      enable_proration: false,
      fixed_services: [{ service_id: svcFixed }],
      hourly_services: [{ service_id: svcHourly }],
      usage_services: [],
    });

    expect(templateResult.contract_id).toBeTruthy();
    const templateLines = await db('contract_template_lines')
      .where({ tenant, template_id: templateResult.contract_id })
      .select('template_line_id');
    expect(templateLines).toHaveLength(2);

    // Backing contract_lines rows created during template wizard must remain null-location
    const backingRows = await db('contract_lines')
      .where({ tenant })
      .whereIn(
        'contract_line_id',
        templateLines.map((row: any) => row.template_line_id),
      )
      .select('contract_line_id', 'location_id');
    expect(backingRows).toHaveLength(2);
    expect(backingRows.every((row: any) => row.location_id === null)).toBe(true);
  });
});
