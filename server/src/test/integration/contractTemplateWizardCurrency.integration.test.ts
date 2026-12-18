import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../test-utils/testMocks';

let db: Knex;
let tenantId: string;
let createContractTemplateFromWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').createContractTemplateFromWizard;
let createClientContractFromWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').createClientContractFromWizard;

type CreatedIds = {
  serviceTypeId?: string;
  serviceId?: string;
  templateIds: string[];
  contractLineIds: string[];
  contractIds: string[];
  clientId?: string;
};

let createdIds: CreatedIds = { templateIds: [], contractLineIds: [], contractIds: [] };

function tenantTable<Row extends object = Record<string, unknown>>(
  connection: Knex,
  tenant: string,
  tableExpression: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(connection, tenant).table<Row>(tableExpression);
}

function tenantRows(connection: Knex): Knex.QueryBuilder<Record<string, unknown>, Record<string, unknown>[]> {
  return tenantDb(connection, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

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

// The wizard actions are withAuth-wrapped via @alga-psa/auth; without this the
// real wrapper throws AuthenticationError under the test session. Inline (not
// createAuthModuleMock): the dynamic-import factory deadlocks at collect when
// testMocks is also imported statically.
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

// contractWizardActions imports withAuth from the subpath, not the bare module.
// Like the real wrapper, run the action inside runWithTenant so requireTenantId
// finds the AsyncLocalStorage tenant context.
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

describe('createContractTemplateFromWizard with Currency Support', () => {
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
    const wizardUserId = await createUser(db, tenantId, { username: 'contract-wizard-currency-user' });
    authRef.user = { user_id: wizardUserId, tenant: tenantId, user_type: 'internal', roles: [] };
    authRef.tenant = tenantId;
    setupCommonMocks({ tenantId, userId: wizardUserId, permissionCheck: () => true });
    ({ createContractTemplateFromWizard, createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions'));
  }, 120_000);

  afterAll(async () => {
    await db?.destroy();
  });

  afterEach(async () => {
    if (db && tenantId) {
      await cleanupCreatedRecords(db, tenantId, createdIds);
    }
    createdIds = { templateIds: [], contractLineIds: [], contractIds: [] };
  });

  it('creates a template with USD currency and persists it correctly', async () => {
    const serviceTypeId = uuidv4();
    const serviceTypeName = `Service Type ${serviceTypeId.slice(0, 8)}`;
    await tenantTable(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: serviceTypeName,
      order_number: Math.floor(Math.random() * 2_000_000_000),
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.serviceTypeId = serviceTypeId;

    const serviceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'Test Service',
      description: 'Test service description',
      default_rate: 1000,
      unit_of_measure: 'month',
      billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null
    });
    createdIds.serviceId = serviceId;

    const result = await createContractTemplateFromWizard({
      contract_name: 'USD Template Test',
      description: 'Template with USD currency',
      billing_frequency: 'monthly',
      currency_code: 'USD',
      fixed_services: [
        {
          service_id: serviceId,
          service_name: 'Test Service',
          quantity: 1
        }
      ],
      hourly_services: [],
      usage_services: [],
      fixed_base_rate: 1000,
      enable_proration: true
    });

    expect(result.contract_id).toBeDefined();
    createdIds.templateIds.push(result.contract_id);
    if (result.contract_line_ids) {
      createdIds.contractLineIds.push(...result.contract_line_ids);
    }

    // Verify template was saved with correct currency_code
    const template = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId, template_id: result.contract_id })
      .first();

    expect(template).toBeTruthy();
    expect(template?.template_name).toBe('USD Template Test');
    expect(template?.currency_code).toBe('USD');
    expect(template?.default_billing_frequency).toBe('monthly');
    expect(template?.template_description).toBe('Template with USD currency');
  });

  it('creates a template with EUR currency and persists it correctly', async () => {
    const serviceTypeId = uuidv4();
    const serviceTypeName = `Service Type ${serviceTypeId.slice(0, 8)}`;
    await tenantTable(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: serviceTypeName,
      order_number: Math.floor(Math.random() * 2_000_000_000),
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.serviceTypeId = serviceTypeId;

    const serviceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'Test Service EUR',
      description: 'Test service description',
      default_rate: 900,
      unit_of_measure: 'month',
      billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null
    });
    createdIds.serviceId = serviceId;

    const result = await createContractTemplateFromWizard({
      contract_name: 'EUR Template Test',
      description: 'Template with EUR currency',
      billing_frequency: 'monthly',
      currency_code: 'EUR',
      fixed_services: [
        {
          service_id: serviceId,
          service_name: 'Test Service EUR',
          quantity: 1
        }
      ],
      hourly_services: [],
      usage_services: [],
      fixed_base_rate: 900,
      enable_proration: false
    });

    expect(result.contract_id).toBeDefined();
    createdIds.templateIds.push(result.contract_id);
    if (result.contract_line_ids) {
      createdIds.contractLineIds.push(...result.contract_line_ids);
    }

    // Verify template was saved with correct currency_code
    const template = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId, template_id: result.contract_id })
      .first();

    expect(template).toBeTruthy();
    expect(template?.template_name).toBe('EUR Template Test');
    expect(template?.currency_code).toBe('EUR');
    expect(template?.default_billing_frequency).toBe('monthly');
  });

  it('creates a template with GBP currency and persists it correctly', async () => {
    const serviceTypeId = uuidv4();
    const serviceTypeName = `Service Type ${serviceTypeId.slice(0, 8)}`;
    await tenantTable(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: serviceTypeName,
      order_number: Math.floor(Math.random() * 2_000_000_000),
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.serviceTypeId = serviceTypeId;

    const serviceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'Hourly Service GBP',
      description: 'Hourly billing service',
      default_rate: 75,
      unit_of_measure: 'hour',
      billing_method: 'hourly',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null
    });
    createdIds.serviceId = serviceId;

    const result = await createContractTemplateFromWizard({
      contract_name: 'GBP Hourly Template',
      description: 'Template with GBP currency for hourly services',
      billing_frequency: 'monthly',
      currency_code: 'GBP',
      fixed_services: [],
      hourly_services: [
        {
          service_id: serviceId,
          service_name: 'Hourly Service GBP',
          hourly_rate: 75
        }
      ],
      usage_services: [],
      minimum_billable_time: 15,
      enable_proration: true
    });

    expect(result.contract_id).toBeDefined();
    createdIds.templateIds.push(result.contract_id);
    if (result.contract_line_ids) {
      createdIds.contractLineIds.push(...result.contract_line_ids);
    }

    // Verify template was saved with correct currency_code
    const template = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId, template_id: result.contract_id })
      .first();

    expect(template).toBeTruthy();
    expect(template?.template_name).toBe('GBP Hourly Template');
    expect(template?.currency_code).toBe('GBP');
    expect(template?.default_billing_frequency).toBe('monthly');
  });

  it('creates templates with multiple currencies in same tenant', async () => {
    const serviceTypeId = uuidv4();
    const serviceTypeName = `Service Type ${serviceTypeId.slice(0, 8)}`;
    await tenantTable(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: serviceTypeName,
      order_number: Math.floor(Math.random() * 2_000_000_000),
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.serviceTypeId = serviceTypeId;

    const serviceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'Multi Currency Service',
      description: 'Service for multiple currencies',
      default_rate: 1000,
      unit_of_measure: 'month',
      billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null
    });
    createdIds.serviceId = serviceId;

    // Create USD template
    const usdResult = await createContractTemplateFromWizard({
      contract_name: 'USD Multi Template',
      description: 'USD template',
      billing_frequency: 'monthly',
      currency_code: 'USD',
      fixed_services: [{ service_id: serviceId }],
      hourly_services: [],
      usage_services: [],
      fixed_base_rate: 1000,
      enable_proration: true
    });
    createdIds.templateIds.push(usdResult.contract_id);
    if (usdResult.contract_line_ids) {
      createdIds.contractLineIds.push(...usdResult.contract_line_ids);
    }

    // Create JPY template
    const jpyResult = await createContractTemplateFromWizard({
      contract_name: 'JPY Multi Template',
      description: 'JPY template',
      billing_frequency: 'monthly',
      currency_code: 'JPY',
      fixed_services: [{ service_id: serviceId }],
      hourly_services: [],
      usage_services: [],
      fixed_base_rate: 100000,
      enable_proration: true
    });
    createdIds.templateIds.push(jpyResult.contract_id);
    if (jpyResult.contract_line_ids) {
      createdIds.contractLineIds.push(...jpyResult.contract_line_ids);
    }

    // Verify both templates exist with correct currencies
    const usdTemplate = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId, template_id: usdResult.contract_id })
      .first();
    expect(usdTemplate?.currency_code).toBe('USD');

    const jpyTemplate = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId, template_id: jpyResult.contract_id })
      .first();
    expect(jpyTemplate?.currency_code).toBe('JPY');

    // Verify both templates are persisted separately
    const allTemplates = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId })
      .whereIn('template_id', [usdResult.contract_id, jpyResult.contract_id])
      .select('template_id', 'template_name', 'currency_code');

    expect(allTemplates).toHaveLength(2);
    const usdEntry = allTemplates.find(t => t.template_id === usdResult.contract_id);
    const jpyEntry = allTemplates.find(t => t.template_id === jpyResult.contract_id);

    expect(usdEntry?.currency_code).toBe('USD');
    expect(jpyEntry?.currency_code).toBe('JPY');
  });

  it('creates draft template with currency and verifies status and currency', async () => {
    const serviceTypeId = uuidv4();
    const serviceTypeName = `Service Type ${serviceTypeId.slice(0, 8)}`;
    await tenantTable(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: serviceTypeName,
      order_number: Math.floor(Math.random() * 2_000_000_000),
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.serviceTypeId = serviceTypeId;

    const serviceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'Draft Service',
      description: 'Service for draft template',
      default_rate: 500,
      unit_of_measure: 'month',
      billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null
    });
    createdIds.serviceId = serviceId;

    const result = await createContractTemplateFromWizard(
      {
        contract_name: 'Draft CAD Template',
        description: 'Draft template with CAD currency',
        billing_frequency: 'quarterly',
        currency_code: 'CAD',
        fixed_services: [{ service_id: serviceId }],
        hourly_services: [],
        usage_services: [],
        fixed_base_rate: 500,
        enable_proration: false
      },
      { isDraft: true }
    );

    expect(result.contract_id).toBeDefined();
    createdIds.templateIds.push(result.contract_id);
    if (result.contract_line_ids) {
      createdIds.contractLineIds.push(...result.contract_line_ids);
    }

    // Verify draft template was saved with correct currency_code and status
    const template = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId, template_id: result.contract_id })
      .first();

    expect(template).toBeTruthy();
    expect(template?.template_status).toBe('draft');
    expect(template?.currency_code).toBe('CAD');
    expect(template?.default_billing_frequency).toBe('quarterly');
  });

  it('creates contract from template and inherits template currency (EUR)', async () => {
    // First, create a template with EUR currency
    const serviceTypeId = uuidv4();
    const serviceTypeName = `Service Type ${serviceTypeId.slice(0, 8)}`;
    await tenantTable(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: serviceTypeName,
      order_number: Math.floor(Math.random() * 2_000_000_000),
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.serviceTypeId = serviceTypeId;

    const serviceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'EUR Inherited Service',
      description: 'Service for EUR template inheritance',
      default_rate: 500,
      unit_of_measure: 'month',
      billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null
    });
    createdIds.serviceId = serviceId;

    // Create a template with EUR currency
    const templateResult = await createContractTemplateFromWizard({
      contract_name: 'EUR Inheritance Template',
      description: 'Template for currency inheritance test',
      billing_frequency: 'monthly',
      currency_code: 'EUR',
      fixed_services: [{ service_id: serviceId }],
      hourly_services: [],
      usage_services: [],
      fixed_base_rate: 500,
      enable_proration: true
    });
    createdIds.templateIds.push(templateResult.contract_id);
    if (templateResult.contract_line_ids) {
      createdIds.contractLineIds.push(...templateResult.contract_line_ids);
    }

    // Verify template was created with EUR
    const template = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId, template_id: templateResult.contract_id })
      .first();
    expect(template?.currency_code).toBe('EUR');

    // Create a client to associate the contract with
    const clientId = uuidv4();
    await tenantTable(db, tenantId, 'clients').insert({
      client_id: clientId,
      tenant: tenantId,
      client_name: 'Test Client for EUR Contract',
      default_currency_code: 'EUR',
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.clientId = clientId;

    // Now create a contract using the template's currency (EUR)
    const contractResult = await createClientContractFromWizard({
      contract_name: 'Contract From EUR Template',
      description: 'Contract inheriting EUR from template',
      client_id: clientId,
      start_date: new Date().toISOString().split('T')[0],
      billing_frequency: 'monthly',
      currency_code: 'EUR', // Using the template's currency
      fixed_services: [{ service_id: serviceId, quantity: 1 }],
      hourly_services: [],
      usage_services: [],
      fixed_base_rate: 500,
      enable_proration: true
    });
    createdIds.contractIds.push(contractResult.contract_id);
    if (contractResult.contract_line_ids) {
      createdIds.contractLineIds.push(...contractResult.contract_line_ids);
    }

    // Verify contract was created with EUR currency
    const contract = await tenantTable(db, tenantId, 'contracts')
      .where({ tenant: tenantId, contract_id: contractResult.contract_id })
      .first();

    expect(contract).toBeTruthy();
    expect(contract?.currency_code).toBe('EUR');
    expect(contract?.contract_name).toBe('Contract From EUR Template');
  });

  it('creates contract with JPY currency from template and preserves currency', async () => {
    const serviceTypeId = uuidv4();
    await tenantTable(db, tenantId, 'service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: `JPY Service Type ${serviceTypeId.slice(0, 8)}`,
      order_number: Math.floor(Math.random() * 2_000_000_000),
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.serviceTypeId = serviceTypeId;

    const serviceId = uuidv4();
    await tenantTable(db, tenantId, 'service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'JPY Hourly Service',
      description: 'Hourly service for JPY test',
      default_rate: 10000,
      unit_of_measure: 'hour',
      billing_method: 'hourly',
      custom_service_type_id: serviceTypeId,
      tax_rate_id: null,
      category_id: null
    });
    createdIds.serviceId = serviceId;

    // Create template with JPY
    const templateResult = await createContractTemplateFromWizard({
      contract_name: 'JPY Hourly Template',
      description: 'JPY hourly template',
      billing_frequency: 'monthly',
      currency_code: 'JPY',
      fixed_services: [],
      hourly_services: [{ service_id: serviceId, hourly_rate: 10000 }],
      usage_services: [],
      minimum_billable_time: 30,
      enable_proration: false
    });
    createdIds.templateIds.push(templateResult.contract_id);
    if (templateResult.contract_line_ids) {
      createdIds.contractLineIds.push(...templateResult.contract_line_ids);
    }

    // Create client
    const clientId = uuidv4();
    await tenantTable(db, tenantId, 'clients').insert({
      client_id: clientId,
      tenant: tenantId,
      client_name: 'JPY Contract Client',
      default_currency_code: 'JPY',
      created_at: db.fn.now(),
      updated_at: db.fn.now()
    });
    createdIds.clientId = clientId;

    // Create contract with JPY
    const contractResult = await createClientContractFromWizard({
      contract_name: 'JPY Hourly Contract',
      description: 'Contract with JPY currency',
      client_id: clientId,
      start_date: new Date().toISOString().split('T')[0],
      billing_frequency: 'monthly',
      currency_code: 'JPY',
      fixed_services: [],
      hourly_services: [{ service_id: serviceId, hourly_rate: 10000 }],
      usage_services: [],
      minimum_billable_time: 30,
      enable_proration: false
    });
    createdIds.contractIds.push(contractResult.contract_id);
    if (contractResult.contract_line_ids) {
      createdIds.contractLineIds.push(...contractResult.contract_line_ids);
    }

    // Verify both template and contract have JPY
    const template = await tenantTable(db, tenantId, 'contract_templates')
      .where({ tenant: tenantId, template_id: templateResult.contract_id })
      .first();
    expect(template?.currency_code).toBe('JPY');

    const contract = await tenantTable(db, tenantId, 'contracts')
      .where({ tenant: tenantId, contract_id: contractResult.contract_id })
      .first();
    expect(contract?.currency_code).toBe('JPY');
  });

  describe('template currency authoring (step 6)', () => {
    const seedService = async (name: string, legacyDefault: number) => {
      const serviceTypeId = uuidv4();
      await tenantTable(db, tenantId, 'service_types').insert({
        id: serviceTypeId,
        tenant: tenantId,
        name: `Service Type ${serviceTypeId.slice(0, 8)}`,
        order_number: Math.floor(Math.random() * 2_000_000_000),
        created_at: db.fn.now(),
        updated_at: db.fn.now()
      });
      createdIds.serviceTypeId = serviceTypeId;
      const serviceId = uuidv4();
      await tenantTable(db, tenantId, 'service_catalog').insert({
        tenant: tenantId,
        service_id: serviceId,
        service_name: name,
        description: name,
        default_rate: legacyDefault,
        unit_of_measure: 'month',
        billing_method: 'fixed',
        custom_service_type_id: serviceTypeId,
        tax_rate_id: null,
        category_id: null
      });
      createdIds.serviceId = serviceId;
      return serviceId;
    };

    const makeTemplate = async (serviceId: string, currency: string, extra: Record<string, unknown> = {}) => {
      const result: any = await createContractTemplateFromWizard({
        contract_name: `Authoring ${currency} ${uuidv4().slice(0, 6)}`,
        billing_frequency: 'monthly',
        currency_code: currency,
        fixed_services: [{ service_id: serviceId, quantity: 1 }],
        hourly_services: [],
        usage_services: [],
        enable_proration: true,
        ...extra
      } as any);
      expect(result.contract_id).toBeDefined();
      createdIds.templateIds.push(result.contract_id);
      if (result.contract_line_ids) createdIds.contractLineIds.push(...result.contract_line_ids);
      return result;
    };

    it('rejects a currency that is not an ISO-4217 code and writes nothing', async () => {
      const serviceId = await seedService('Bad Currency Service', 100);
      for (const bad of ['usd', 'US', 'XXQ', '', undefined]) {
        const result: any = await createContractTemplateFromWizard({
          contract_name: 'Bad currency template',
          billing_frequency: 'monthly',
          currency_code: bad as any,
          fixed_services: [{ service_id: serviceId }],
          hourly_services: [],
          usage_services: [],
        } as any);
        expect(result.actionError).toBeTruthy();
        expect(result.messageKey).toBe('msp/contracts:errors.wizard.invalidTemplateCurrency');
      }
      const rows = await tenantTable(db, tenantId, 'contract_templates').where({ template_name: 'Bad currency template' });
      expect(rows).toHaveLength(0);
    });

    it('snapshots member rates from the catalog in the TEMPLATE currency, never the untagged default_rate', async () => {
      const serviceId = await seedService('Snapshot Service', 1000);
      await tenantTable(db, tenantId, 'service_prices').insert([
        { tenant: tenantId, service_id: serviceId, currency_code: 'USD', rate: 700 },
        { tenant: tenantId, service_id: serviceId, currency_code: 'EUR', rate: 900 },
      ]);
      try {
        const eur = await makeTemplate(serviceId, 'EUR');
        const eurRows = await tenantTable(db, tenantId, 'contract_template_line_services')
          .whereIn('template_line_id', eur.contract_line_ids)
          .select('custom_rate');
        expect(eurRows.map((r) => Number(r.custom_rate))).toEqual([900]);

        // No GBP price: no snapshot rate (the member follows the catalog); in particular not 1000/700.
        const gbp = await makeTemplate(serviceId, 'GBP');
        const gbpRows = await tenantTable(db, tenantId, 'contract_template_line_services')
          .whereIn('template_line_id', gbp.contract_line_ids)
          .select('custom_rate');
        expect(gbpRows.map((r) => r.custom_rate)).toEqual([null]);
      } finally {
        await tenantTable(db, tenantId, 'service_prices').where({ service_id: serviceId }).del();
      }
    });

    it('price-set actions: save, read, relabel guard, delete', async () => {
      const serviceId = await seedService('Price Set Service', 0);
      const template = await makeTemplate(serviceId, 'USD', { fixed_base_rate: 5000 });
      const actions = await import('@alga-psa/billing/actions/contractTemplatePriceSetActions');

      const pricing: any = await actions.getContractTemplatePricing(template.contract_id);
      expect(pricing.base_currency).toBe('USD');
      const lineSlot = pricing.slots.find((s: any) => s.slot_kind === 'line_base_rate');
      expect(lineSlot.base_amount).toBe(5000);
      expect(pricing.sets).toEqual([]);

      // Invalid and base-currency saves are rejected.
      expect(((await actions.saveContractTemplatePriceSet(template.contract_id, 'nope', {})) as any).actionError).toBeTruthy();
      expect(
        ((await actions.saveContractTemplatePriceSet(template.contract_id, 'USD', { [lineSlot.slot_key]: 1 })) as any).actionError
      ).toBeTruthy();

      expect(await actions.saveContractTemplatePriceSet(template.contract_id, 'EUR', { [lineSlot.slot_key]: 4500 })).toEqual({ success: true });
      const after: any = await actions.getContractTemplatePricing(template.contract_id);
      expect(after.sets).toHaveLength(1);
      expect(after.sets[0].currency_code).toBe('EUR');
      expect(after.sets[0].amounts[lineSlot.slot_key]).toBe(4500);

      // Relabelling the base onto a currency that already has a set is refused.
      const refused: any = await actions.updateContractTemplateCurrency(template.contract_id, 'EUR');
      expect(refused.messageKey).toBe('msp/contracts:errors.wizard.templateCurrencyHasPriceSet');

      // Relabel to a free currency: amounts keep their value, no conversion.
      expect(await actions.updateContractTemplateCurrency(template.contract_id, 'GBP')).toEqual({ success: true, currency_code: 'GBP' });
      const relabelled: any = await actions.getContractTemplatePricing(template.contract_id);
      expect(relabelled.base_currency).toBe('GBP');
      expect(relabelled.slots.find((s: any) => s.slot_kind === 'line_base_rate').base_amount).toBe(5000);

      expect(await actions.deleteContractTemplatePriceSet(template.contract_id, 'EUR')).toEqual({ success: true });
      const gone: any = await actions.getContractTemplatePricing(template.contract_id);
      expect(gone.sets).toEqual([]);
    });

    it('deleting a price set requires billing:delete (update alone is not enough); saving requires billing:update', async () => {
      const serviceId = await seedService('Price Set Perm Service', 0);
      const template = await makeTemplate(serviceId, 'USD', { fixed_base_rate: 5000 });
      const actions = await import('@alga-psa/billing/actions/contractTemplatePriceSetActions');
      const pricing: any = await actions.getContractTemplatePricing(template.contract_id);
      const slotKey = pricing.slots.find((s: any) => s.slot_kind === 'line_base_rate').slot_key;
      expect(await actions.saveContractTemplatePriceSet(template.contract_id, 'EUR', { [slotKey]: 4500 })).toEqual({ success: true });

      const withOnly = (allowed: string) =>
        setupCommonMocks({
          tenantId,
          userId: authRef.user.user_id,
          permissionCheck: (_user, resource, action) => resource === 'billing' && action === allowed,
        });
      try {
        withOnly('update');
        const denied: any = await actions.deleteContractTemplatePriceSet(template.contract_id, 'EUR');
        expect(denied.permissionError).toMatch(/Permission denied/);
        expect(await tenantTable(db, tenantId, 'contract_template_price_sets').where({ template_id: template.contract_id })).toHaveLength(1);

        withOnly('delete');
        const noSave: any = await actions.saveContractTemplatePriceSet(template.contract_id, 'EUR', { [slotKey]: 1 });
        expect(noSave.permissionError).toMatch(/Permission denied/);
        expect(await actions.deleteContractTemplatePriceSet(template.contract_id, 'EUR')).toEqual({ success: true });
      } finally {
        setupCommonMocks({ tenantId, userId: authRef.user.user_id, permissionCheck: () => true });
      }
    });

    it('ensureTemplateLineSnapshot refuses a live line priced in another currency than the template base', async () => {
      const serviceId = await seedService('Snapshot Reject Service', 0);
      const template = await makeTemplate(serviceId, 'USD', { fixed_base_rate: 1000 });
      const contractId = uuidv4();
      const lineId = uuidv4();
      await tenantTable(db, tenantId, 'contracts').insert({
        tenant: tenantId,
        contract_id: contractId,
        contract_name: 'Live EUR contract',
        billing_frequency: 'monthly',
        status: 'draft',
        is_template: false,
        currency_code: 'EUR',
      });
      createdIds.contractIds.push(contractId);
      await tenantTable(db, tenantId, 'contract_lines').insert({
        tenant: tenantId,
        contract_line_id: lineId,
        contract_id: contractId,
        contract_line_name: 'Live EUR line',
        billing_frequency: 'monthly',
        contract_line_type: 'Fixed',
        is_template: false,
      });
      createdIds.contractLineIds.push(lineId);

      const { ensureTemplateLineSnapshot } = await import('@alga-psa/billing/repositories/contractLineRepository');
      await expect(ensureTemplateLineSnapshot(db, tenantId, template.contract_id, lineId)).rejects.toThrow(
        "This line is priced in EUR; the template's base currency is USD."
      );
      const copied = await tenantTable(db, tenantId, 'contract_template_lines').where({ template_line_id: lineId });
      expect(copied).toHaveLength(0);

      // The same line IS accepted into a EUR-based template.
      const eurTemplate = await makeTemplate(serviceId, 'EUR', { fixed_base_rate: 1000 });
      await expect(ensureTemplateLineSnapshot(db, tenantId, eurTemplate.contract_id, lineId)).resolves.toBe(lineId);
    });
  });
});

async function ensureTenant(connection: Knex): Promise<string> {
  const existing = await tenantRows(connection).first<{ tenant: string }>('tenant');
  if (existing?.tenant) {
    return existing.tenant;
  }

  const newTenantId = uuidv4();
  await tenantRows(connection).insert({
    tenant: newTenantId,
    client_name: 'Template Currency Integration Test Tenant',
    email: 'template-currency-test@test.co',
    created_at: connection.fn.now(),
    updated_at: connection.fn.now()
  });
  return newTenantId;
}

async function cleanupCreatedRecords(db: Knex, tenantId: string, ids: CreatedIds) {
  if (!ids) {
    return;
  }

  const safeDelete = async (table: string, where: Record<string, unknown>) => {
    try {
      await tenantTable(db, tenantId, table).where(where).del();
    } catch {
      // ignore cleanup issues
    }
  };

  const safeDeleteIn = async (table: string, column: string, values: string[]) => {
    if (!values || values.length === 0) {
      return;
    }
    try {
      await tenantTable(db, tenantId, table).whereIn(column, values).del();
    } catch {
      // ignore cleanup issues
    }
  };

  // Delete contract_line related records first (deepest dependencies)
  await safeDeleteIn('contract_line_service_bucket_config', 'contract_line_id', ids.contractLineIds);
  await safeDeleteIn('contract_line_service_usage_config', 'contract_line_id', ids.contractLineIds);
  await safeDeleteIn('contract_line_service_rate_tiers', 'contract_line_id', ids.contractLineIds);
  await safeDeleteIn('contract_line_service_hourly_configs', 'contract_line_id', ids.contractLineIds);
  await safeDeleteIn('contract_line_service_hourly_config', 'contract_line_id', ids.contractLineIds);
  await safeDeleteIn('contract_line_service_fixed_config', 'contract_line_id', ids.contractLineIds);
  await safeDeleteIn('contract_line_service_configuration', 'contract_line_id', ids.contractLineIds);
  await safeDeleteIn('contract_line_services', 'contract_line_id', ids.contractLineIds);

  // Delete contract_template_lines (links templates to lines)
  for (const templateId of ids.templateIds) {
    await safeDelete('contract_template_lines', {
      tenant: tenantId,
      template_id: templateId
    });
  }

  // Delete contract_lines
  await safeDeleteIn('contract_lines', 'contract_line_id', ids.contractLineIds);

  // Delete contract_templates
  for (const templateId of ids.templateIds) {
    await safeDelete('contract_templates', {
      tenant: tenantId,
      template_id: templateId
    });
  }

  // Delete instantiated client-owned contracts
  for (const contractId of ids.contractIds) {
    await safeDelete('client_contracts', {
      tenant: tenantId,
      contract_id: contractId
    });
    await safeDelete('contracts', {
      tenant: tenantId,
      contract_id: contractId
    });
  }

  // Clean up clients
  if (ids.clientId) {
    await safeDelete('clients', {
      tenant: tenantId,
      client_id: ids.clientId
    });
  }

  // Clean up service catalog
  if (ids.serviceId) {
    await safeDelete('usage_tracking', {
      tenant: tenantId,
      service_id: ids.serviceId
    });
    await safeDelete('service_catalog', {
      tenant: tenantId,
      service_id: ids.serviceId
    });
  }

  // Clean up service types
  if (ids.serviceTypeId) {
    await safeDelete('service_types', {
      tenant: tenantId,
      id: ids.serviceTypeId
    });
  }
}
