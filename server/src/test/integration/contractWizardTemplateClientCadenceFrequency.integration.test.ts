/**
 * Creating a contract FROM A TEMPLATE whose line frequency is not the client's
 * billing cycle: the wizard asks which cadence the line means, and each answer
 * must create the contract. The browser reproduction — a quarterly template
 * (header default AND line) applied to a monthly client — is the fixture here.
 *
 * Real DB (see the integration-testing skill); same auth/tenant mocks as
 * createContractFromTemplate.integration.test.ts.
 */
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../test-utils/testMocks';

let db: Knex;
let tenantId: string;
let createClientContractFromWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').createClientContractFromWizard;
let getContractTemplateLinesForClientWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').getContractTemplateLinesForClientWizard;
let getDraftContractForResume: typeof import('@alga-psa/billing/actions/contractWizardActions').getDraftContractForResume;

const t = (table: string) => tenantDb(db, tenantId).table(table);

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn())
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null)
}));

const authRef: { user: any; tenant: string } = { user: null, tenant: '' };
vi.mock('@alga-psa/auth', () => ({
  getCurrentUser: vi.fn(async () => authRef.user),
  getSession: vi.fn(async () =>
    authRef.user ? { user: { id: authRef.user.user_id, tenant: authRef.tenant } } : null
  ),
  hasPermission: vi.fn(async () => true),
  throwPermissionError: (action: string, additionalInfo?: string): never => {
    throw new Error(`Permission denied: Cannot ${action}${additionalInfo ? `. ${additionalInfo}` : ''}`);
  },
  withAuth: (action: any) => async (...args: any[]) => {
    if (!authRef.user) throw new Error('User not authenticated');
    return action(authRef.user, { tenant: authRef.tenant }, ...args);
  },
  withOptionalAuth: (action: any) => async (...args: any[]) =>
    action(authRef.user ?? null, authRef.user ? { tenant: authRef.tenant } : null, ...args),
  withAuthCheck: (action: any) => async (...args: any[]) => {
    if (!authRef.user) throw new Error('User not authenticated');
    return action(authRef.user, ...args);
  },
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: any) => async (...args: any[]) => {
    if (!authRef.user) throw new Error('User not authenticated');
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(authRef.tenant, () => action(authRef.user, { tenant: authRef.tenant }, ...args));
  },
  withOptionalAuth: (action: any) => async (...args: any[]) =>
    action(authRef.user ?? null, authRef.user ? { tenant: authRef.tenant } : null, ...args),
  withAuthCheck: (action: any) => async (...args: any[]) => {
    if (!authRef.user) throw new Error('User not authenticated');
    return action(authRef.user, ...args);
  },
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null)
  };
});

const created = {
  templateIds: [] as string[],
  contractIds: [] as string[],
  clientIds: [] as string[],
  serviceIds: [] as string[],
  serviceTypeIds: [] as string[],
};

const today = () => new Date().toISOString().split('T')[0];

type Fixture = { templateId: string; templateLineId: string; serviceId: string; clientId: string };

/**
 * The reproduction: a published template whose header default AND whose single
 * client-cadence Fixed line are quarterly, applied to a MONTHLY client.
 */
async function seedQuarterlyTemplateAndMonthlyClient(): Promise<Fixture> {
  const serviceTypeId = uuidv4();
  await t('service_types').insert({
    id: serviceTypeId,
    tenant: tenantId,
    name: `Cadence Type ${serviceTypeId.slice(0, 6)}`,
    order_number: Math.floor(Math.random() * 2_000_000_000),
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  created.serviceTypeIds.push(serviceTypeId);

  const serviceId = uuidv4();
  await t('service_catalog').insert({
    tenant: tenantId,
    service_id: serviceId,
    service_name: `Basic Support ${serviceId.slice(0, 6)}`,
    description: 'Basic Support',
    default_rate: 90000,
    unit_of_measure: 'month',
    billing_method: 'fixed',
    custom_service_type_id: serviceTypeId,
    tax_rate_id: null,
    category_id: null,
  });
  created.serviceIds.push(serviceId);

  const templateId = uuidv4();
  await t('contract_templates').insert({
    tenant: tenantId,
    template_id: templateId,
    template_name: `Quarterly 900 Template ${templateId.slice(0, 6)}`,
    template_description: 'Quarterly 900 browser reproduction',
    default_billing_frequency: 'quarterly',
    currency_code: 'USD',
    template_status: 'published',
  });
  created.templateIds.push(templateId);

  const templateLineId = uuidv4();
  await t('contract_template_lines').insert({
    tenant: tenantId,
    template_line_id: templateLineId,
    template_id: templateId,
    template_line_name: 'Quarterly 900 - Fixed Fee',
    billing_frequency: 'quarterly',
    line_type: 'Fixed',
    display_order: 0,
    custom_rate: 90000,
    billing_timing: 'arrears',
    cadence_owner: 'client',
  });
  await t('contract_template_line_fixed_config').insert({
    tenant: tenantId,
    template_line_id: templateLineId,
    base_rate: 90000,
    enable_proration: false,
  });
  await t('contract_template_line_services').insert({
    tenant: tenantId,
    template_line_id: templateLineId,
    service_id: serviceId,
    quantity: 1,
    custom_rate: 90000,
    display_order: 0,
  });
  await t('contract_template_line_service_configuration').insert({
    tenant: tenantId,
    config_id: uuidv4(),
    template_line_id: templateLineId,
    service_id: serviceId,
    configuration_type: 'Fixed',
    custom_rate: 90000,
    quantity: 1,
  });

  const clientId = uuidv4();
  await t('clients').insert({
    client_id: clientId,
    tenant: tenantId,
    client_name: `Brightline Logistics ${clientId.slice(0, 6)}`,
    default_currency_code: 'USD',
    billing_cycle: 'monthly',
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  created.clientIds.push(clientId);

  return { templateId, templateLineId, serviceId, clientId };
}

/** The wizard's submission for this template, with the per-line answer. */
const submissionFor = (
  fixture: Fixture,
  resolution: 'contract-cadence' | 'client-period' | undefined,
  headerFrequency: string,
) => ({
  contract_name: `Cadence Template Contract ${uuidv4().slice(0, 6)}`,
  client_id: fixture.clientId,
  start_date: today(),
  // The wizard copies the template's default onto the header; under client
  // cadence it never offers it as a choice, and a slow template load can leave
  // it stale, so the server must cope with exactly this value.
  billing_frequency: headerFrequency,
  cadence_owner: 'client' as const,
  currency_code: 'USD',
  fixed_services: [],
  hourly_services: [],
  usage_services: [],
  enable_proration: false,
  template_id: fixture.templateId,
  template_lines: [
    {
      template_line_id: fixture.templateLineId,
      services: [{ service_id: fixture.serviceId, quantity: 1 }],
      ...(resolution ? { divergent_frequency_resolution: resolution } : {}),
    },
  ],
});

describe('create a contract from a template whose frequency is not the client cycle', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.DB_USER_ADMIN = process.env.DB_USER_ADMIN || 'postgres';
    process.env.DB_NAME_SERVER = process.env.DB_NAME_SERVER || 'test_database';
    process.env.DB_HOST = process.env.DB_HOST || 'localhost';
    process.env.DB_PORT = process.env.DB_PORT || '5432';
    process.env.DB_PASSWORD_ADMIN = process.env.DB_PASSWORD_ADMIN || 'postpass123';
    process.env.DB_USER_SERVER = process.env.DB_USER_SERVER || 'app_user';
    process.env.DB_PASSWORD_SERVER = process.env.DB_PASSWORD_SERVER || 'postpass123';
    process.env.E2E_AUTH_BYPASS = 'true';

    db = await createTestDbConnection();
    tenantId = await ensureTenant(db);
    const { createUser } = await import('../../../test-utils/testDataFactory');
    const userId = await createUser(db, tenantId, { username: 'template-cadence-frequency-user' });
    authRef.user = { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [] };
    authRef.tenant = tenantId;
    setupCommonMocks({ tenantId, userId, permissionCheck: () => true });
    ({ createClientContractFromWizard, getContractTemplateLinesForClientWizard, getDraftContractForResume } =
      await import('@alga-psa/billing/actions/contractWizardActions'));
  }, 120_000);

  afterAll(async () => {
    await db?.destroy();
  });

  afterEach(async () => {
    const safe = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch {
        /* ignore cleanup issues */
      }
    };
    for (const contractId of created.contractIds) {
      const lines = (await t('contract_lines').where({ contract_id: contractId }).select('contract_line_id')) as any[];
      const lineIds = lines.map((l) => l.contract_line_id);
      if (lineIds.length) {
        const cfg = (await t('contract_line_service_configuration')
          .whereIn('contract_line_id', lineIds)
          .select('config_id')) as any[];
        await safe(() => t('contract_line_service_fixed_config').whereIn('config_id', cfg.map((c) => c.config_id)).del());
        await safe(() => t('contract_line_service_configuration').whereIn('contract_line_id', lineIds).del());
        await safe(() => t('contract_line_services').whereIn('contract_line_id', lineIds).del());
        await safe(() => t('recurring_service_periods').whereIn('contract_line_id', lineIds).del());
        await safe(() => t('contract_lines').whereIn('contract_line_id', lineIds).del());
      }
      await safe(() => t('client_contracts').where({ contract_id: contractId }).del());
      await safe(() => t('contracts').where({ contract_id: contractId }).del());
    }
    for (const templateId of created.templateIds) {
      const lines = (await t('contract_template_lines')
        .where({ template_id: templateId })
        .select('template_line_id')) as any[];
      const lineIds = lines.map((l) => l.template_line_id);
      if (lineIds.length) {
        await safe(() => t('contract_template_line_service_configuration').whereIn('template_line_id', lineIds).del());
        await safe(() => t('contract_template_line_services').whereIn('template_line_id', lineIds).del());
        await safe(() => t('contract_template_line_fixed_config').whereIn('template_line_id', lineIds).del());
        await safe(() => t('contract_template_lines').whereIn('template_line_id', lineIds).del());
      }
      await safe(() => t('contract_templates').where({ template_id: templateId }).del());
    }
    for (const clientId of created.clientIds) await safe(() => t('clients').where({ client_id: clientId }).del());
    for (const serviceId of created.serviceIds) {
      await safe(() => t('service_prices').where({ service_id: serviceId }).del());
      await safe(() => t('service_catalog_mode_defaults').where({ service_id: serviceId }).del());
      await safe(() => t('service_catalog').where({ service_id: serviceId }).del());
    }
    for (const id of created.serviceTypeIds) await safe(() => t('service_types').where({ id }).del());
    created.templateIds = [];
    created.contractIds = [];
    created.clientIds = [];
    created.serviceIds = [];
    created.serviceTypeIds = [];
  });

  it('tells the wizard the client cycle and the line frequency that differs from it', async () => {
    const fixture = await seedQuarterlyTemplateAndMonthlyClient();
    const view = (await getContractTemplateLinesForClientWizard(fixture.templateId, fixture.clientId)) as any;
    expect(view.client_billing_cycle).toBe('monthly');
    expect(view.billing_frequency).toBe('quarterly');
    expect(view.lines[0]).toMatchObject({ billing_frequency: 'quarterly', cadence_owner: 'client' });
  });

  it('bills the quoted rate every client period when the answer is the client schedule', async () => {
    const fixture = await seedQuarterlyTemplateAndMonthlyClient();

    const result = (await createClientContractFromWizard(
      submissionFor(fixture, 'client-period', 'quarterly') as any,
    )) as any;
    expect(result.actionError ?? null).toBeNull();
    expect(result.contract_id).toBeDefined();
    created.contractIds.push(result.contract_id);

    const line = await t('contract_lines').where({ contract_id: result.contract_id }).first();
    expect(line).toMatchObject({ cadence_owner: 'client', billing_frequency: 'monthly' });
    expect(Number(line.custom_rate)).toBe(90000);

    // The header records the cadence that actually bills, not the template's.
    const contract = await t('contracts').where({ contract_id: result.contract_id }).first();
    expect(contract.billing_frequency).toBe('monthly');
  });

  it("keeps the authored frequency when the answer is the contract's own schedule", async () => {
    const fixture = await seedQuarterlyTemplateAndMonthlyClient();

    const result = (await createClientContractFromWizard(
      submissionFor(fixture, 'contract-cadence', 'quarterly') as any,
    )) as any;
    expect(result.actionError ?? null).toBeNull();
    expect(result.contract_id).toBeDefined();
    created.contractIds.push(result.contract_id);

    const line = await t('contract_lines').where({ contract_id: result.contract_id }).first();
    expect(line).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
    expect(Number(line.custom_rate)).toBe(90000);
  });

  it('carries the answer through Save as Draft and resume', async () => {
    const fixture = await seedQuarterlyTemplateAndMonthlyClient();

    const draft = (await createClientContractFromWizard(
      submissionFor(fixture, 'contract-cadence', 'quarterly') as any,
      { isDraft: true },
    )) as any;
    expect(draft.contract_id).toBeDefined();
    created.contractIds.push(draft.contract_id);

    const resumed = (await getDraftContractForResume(draft.contract_id)) as any;
    expect(resumed.template_lines[0].divergent_frequency_resolution).toBe('contract-cadence');

    // Re-saving the resumed draft must not ask the question again.
    const resaved = (await createClientContractFromWizard({
      ...(submissionFor(fixture, undefined, 'quarterly') as any),
      contract_id: draft.contract_id,
      template_lines: resumed.template_lines,
    })) as any;
    expect(resaved.actionError ?? null).toBeNull();
    expect(resaved.contract_id).toBe(draft.contract_id);
    const line = await t('contract_lines').where({ contract_id: draft.contract_id }).first();
    expect(line).toMatchObject({ cadence_owner: 'contract', billing_frequency: 'quarterly' });
  });

  it('leaves the per-client-period answer to be made again, and never pre-answers it', async () => {
    const fixture = await seedQuarterlyTemplateAndMonthlyClient();

    const draft = (await createClientContractFromWizard(
      submissionFor(fixture, 'client-period', 'quarterly') as any,
      { isDraft: true },
    )) as any;
    expect(draft.contract_id).toBeDefined();
    created.contractIds.push(draft.contract_id);

    const resumed = (await getDraftContractForResume(draft.contract_id)) as any;
    // A client-cadence line carries no answer: the step asks the user when the
    // frequency still differs from the cycle. Here the stored line already
    // states the cycle, so the edit answers it and nothing is asked.
    expect(resumed.template_lines[0].divergent_frequency_resolution).toBeUndefined();
    expect(resumed.template_lines[0].billing_frequency).toBe('monthly');

    const resaved = (await createClientContractFromWizard({
      ...(submissionFor(fixture, undefined, 'quarterly') as any),
      contract_id: draft.contract_id,
      template_lines: resumed.template_lines,
    })) as any;
    expect(resaved.actionError ?? null).toBeNull();
    const line = await t('contract_lines').where({ contract_id: draft.contract_id }).first();
    expect(line).toMatchObject({ cadence_owner: 'client', billing_frequency: 'monthly' });
  });

  it('refuses the copy and writes nothing when the question was not answered', async () => {
    const fixture = await seedQuarterlyTemplateAndMonthlyClient();

    const result = (await createClientContractFromWizard(
      submissionFor(fixture, undefined, 'quarterly') as any,
    )) as any;
    expect(result.contract_id).toBeUndefined();
    expect(String(result.actionError)).toContain('monthly');
    const contracts = await t('contracts').where({ owner_client_id: fixture.clientId });
    expect(contracts).toHaveLength(0);
  });
});

async function ensureTenant(connection: Knex): Promise<string> {
  const existing = await tenantDb(connection, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture reads tenant rows')
    .first<{ tenant: string }>('tenant');
  if (existing?.tenant) return existing.tenant;
  const newTenantId = uuidv4();
  await tenantDb(connection, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates tenant rows')
    .insert({
      tenant: newTenantId,
      client_name: 'Template Cadence Frequency Integration Test Tenant',
      email: 'template-cadence-frequency@test.co',
      created_at: connection.fn.now(),
      updated_at: connection.fn.now(),
    });
  return newTenantId;
}
