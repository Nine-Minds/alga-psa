import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { TestContext } from '../../../../test-utils/testContext';
import { setupCommonMocks, createMockUser, mockGetCurrentUser } from '../../../../test-utils/testMocks';
import { createTestService } from '../../../../test-utils/billingTestHelpers';

import {
  AccountingExportService,
  AccountingExportRepository,
  AccountingExportValidation
} from '@alga-psa/billing/services';

const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 120_000;

describe('Accounting export validation – unmapped services', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await helpers.beforeAll({
      cleanupTables: [
        'accounting_export_errors',
        'accounting_export_lines',
        'accounting_export_batches',
        'tenant_external_entity_mappings',
        'invoice_charges',
        'invoices',
        'service_catalog'
      ]
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await helpers.afterAll();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    ctx = await helpers.beforeEach();
    await ctx.db('accounting_export_errors').where({ tenant: ctx.tenantId }).del();
    await ctx.db('accounting_export_lines').where({ tenant: ctx.tenantId }).del();
    await ctx.db('accounting_export_batches').where({ tenant: ctx.tenantId }).del();
    await ctx.db('tenant_external_entity_mappings').where({ tenant: ctx.tenantId }).del();
    await ctx.db('invoice_charges').where({ tenant: ctx.tenantId }).del();
    await ctx.db('invoices').where({ tenant: ctx.tenantId }).del();
    await ctx.db('service_catalog').where({ tenant: ctx.tenantId }).del();
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    vi.restoreAllMocks();
    await helpers.afterEach();
  }, HOOK_TIMEOUT);

  async function seedInvoice(options: { taxRegion?: string; invoiceNumber?: string } = {}) {
    const serviceId = await createTestService(ctx, {
      service_name: 'Managed Endpoint',
      billing_method: 'fixed',
      default_rate: 5000,
      unit_of_measure: 'device',
      description: 'Test service'
    });
    const invoiceId = uuidv4();
    const chargeId = uuidv4();

    await ctx.db('invoices').insert({
      invoice_id: invoiceId,
      tenant: ctx.tenantId,
      client_id: ctx.clientId,
      invoice_number: 'INV-1001',
      invoice_date: new Date().toISOString(),
      due_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      total_amount: 5000,
      currency_code: 'USD',
      status: 'draft',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    await ctx.db('invoice_charges').insert({
      item_id: chargeId,
      invoice_id: invoiceId,
      service_id: serviceId,
      tenant: ctx.tenantId,
      description: 'Endpoint management',
      quantity: 1,
      unit_price: 5000,
      net_amount: 5000,
      total_price: 5000,
      tax_amount: 0,
      tax_region: options.taxRegion ?? null,
      is_manual: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    // Map the customer so batch validation doesn't additionally flag
    // missing_customer_mapping — this suite exercises service/tax/term/realm
    // gaps, not the customer-provisioning gate.
    await ctx.db('tenant_external_entity_mappings').insert({
      id: uuidv4(),
      tenant: ctx.tenantId,
      integration_type: 'quickbooks_online',
      alga_entity_type: 'client',
      alga_entity_id: ctx.clientId,
      external_entity_id: 'QB-CUST-1',
      // Mapping resolution is realm-exact: the row must carry the batch's
      // target realm or validation flags missing_customer_mapping.
      external_realm_id: 'realm-1',
      sync_status: 'synced',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    return { serviceId, invoiceId, chargeId };
  }

  async function insertServiceMapping(serviceId: string) {
    await ctx.db('tenant_external_entity_mappings').insert({
      id: uuidv4(),
      tenant: ctx.tenantId,
      integration_type: 'quickbooks_online',
      alga_entity_type: 'service',
      alga_entity_id: serviceId,
      external_entity_id: 'QB-ITEM-1',
      external_realm_id: 'realm-1',
      sync_status: 'synced',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
  }

  async function stubValidationDependencies(): Promise<AccountingExportRepository> {
    // Validation resolves tenant via @alga-psa/db and loads its repository
    // through AccountingExportRepository.create(); pin both to the test context.
    const algaDbModule = await import('@alga-psa/db');
    vi.spyOn(algaDbModule, 'createTenantKnex').mockResolvedValue({ knex: ctx.db, tenant: ctx.tenantId });

    const stubRepo = {
      getBatch: async (id: string) =>
        ctx.db('accounting_export_batches')
          .where({ batch_id: id, tenant: ctx.tenantId })
          .first(),
      listLines: async (id: string) =>
        ctx.db('accounting_export_lines')
          .where({ batch_id: id, tenant: ctx.tenantId })
          .orderBy('created_at'),
      listErrors: async (id: string) =>
        ctx.db('accounting_export_errors')
          .where({ batch_id: id, tenant: ctx.tenantId })
          .orderBy('created_at'),
      addError: async (input: any) => {
        const record = {
          error_id: uuidv4(),
          tenant: ctx.tenantId,
          batch_id: input.batch_id,
          line_id: input.line_id ?? null,
          code: input.code,
          message: input.message,
          metadata: input.metadata ?? null,
          resolution_state: input.resolution_state ?? 'open',
          created_at: new Date().toISOString()
        };
        await ctx.db('accounting_export_errors').insert(record);
        return record;
      },
      updateBatchStatus: async (id: string, updates: any) => {
        await ctx.db('accounting_export_batches')
          .where({ batch_id: id, tenant: ctx.tenantId })
          .update({ ...updates, updated_at: new Date().toISOString() });
      }
    } as unknown as AccountingExportRepository;

    vi.spyOn(AccountingExportRepository, 'create').mockResolvedValue(stubRepo);
    return stubRepo;
  }

  it('marks batch as needs_attention when services lack mappings and clears once mapped', async () => {
    const financeUser = createMockUser('internal', {
      user_id: ctx.user.user_id,
      tenant: ctx.tenantId,
      roles: ctx.user.roles && ctx.user.roles.length > 0 ? ctx.user.roles : [
        {
          role_id: 'finance-admin-role',
          tenant: ctx.tenantId,
          role_name: 'Finance Admin',
          permissions: []
        }
      ]
    });
    setupCommonMocks({
      tenantId: ctx.tenantId,
      userId: financeUser.user_id,
      user: financeUser,
      permissionCheck: () => true
    });
    mockGetCurrentUser(financeUser);

    const { serviceId, invoiceId, chargeId } = await seedInvoice();
    const batchId = uuidv4();

    await ctx.db('accounting_export_batches').insert({
      batch_id: batchId,
      tenant: ctx.tenantId,
      adapter_type: 'quickbooks_online',
      export_type: 'invoice',
      status: 'pending',
      target_realm: 'realm-1',
      queued_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    await ctx.db('accounting_export_lines').insert({
      line_id: uuidv4(),
      batch_id: batchId,
      tenant: ctx.tenantId,
      document_id: invoiceId,
      document_line_id: chargeId,
      client_id: ctx.clientId,
      amount_cents: 5000,
      currency_code: 'USD',
      status: 'pending',
      payload: { service_period_source: 'financial_document_fallback' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    const repo = await stubValidationDependencies();

    await AccountingExportValidation.ensureMappingsForBatch(batchId);

    const errorsAfterValidation = await repo.listErrors(batchId);
    expect(errorsAfterValidation).toHaveLength(1);
    expect(errorsAfterValidation[0].code).toBe('missing_service_mapping');

    const batchAfterValidation = await repo.getBatch(batchId);
    expect(batchAfterValidation?.status).toBe('needs_attention');

    await insertServiceMapping(serviceId);

    await ctx.db('accounting_export_errors').where({ batch_id: batchId }).del();

    await AccountingExportValidation.ensureMappingsForBatch(batchId);

    const errorsAfterMapping = await repo.listErrors(batchId);
    expect(errorsAfterMapping).toHaveLength(0);

    const finalBatch = await repo.getBatch(batchId);
    expect(finalBatch?.status).toBe('ready');
  });

  it('flags missing tax mappings for QuickBooks exports', async () => {
    const financeUser = createMockUser('internal', {
      user_id: ctx.user.user_id,
      tenant: ctx.tenantId,
      roles: ctx.user.roles && ctx.user.roles.length > 0 ? ctx.user.roles : [
        {
          role_id: 'finance-admin-role',
          tenant: ctx.tenantId,
          role_name: 'Finance Admin',
          permissions: []
        }
      ]
    });
    setupCommonMocks({
      tenantId: ctx.tenantId,
      userId: financeUser.user_id,
      user: financeUser,
      permissionCheck: () => true
    });
    mockGetCurrentUser(financeUser);

    const { serviceId, invoiceId, chargeId } = await seedInvoice({ taxRegion: 'CA' });
    await insertServiceMapping(serviceId);

    const batchId = uuidv4();
    await ctx.db('accounting_export_batches').insert({
      batch_id: batchId,
      tenant: ctx.tenantId,
      adapter_type: 'quickbooks_online',
      export_type: 'invoice',
      status: 'pending',
      target_realm: 'realm-1',
      queued_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    await ctx.db('accounting_export_lines').insert({
      line_id: uuidv4(),
      batch_id: batchId,
      tenant: ctx.tenantId,
      document_id: invoiceId,
      document_line_id: chargeId,
      client_id: ctx.clientId,
      amount_cents: 5000,
      currency_code: 'USD',
      status: 'pending',
      payload: { service_period_source: 'financial_document_fallback' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    const repo = await stubValidationDependencies();

    await AccountingExportValidation.ensureMappingsForBatch(batchId);

    const errorsAfterValidation = await repo.listErrors(batchId);
    expect(errorsAfterValidation.some((error) => error.code === 'missing_tax_mapping')).toBe(true);

    const batchAfterValidation = await repo.getBatch(batchId);
    expect(batchAfterValidation?.status).toBe('needs_attention');
  });

  it('allows missing payment term mappings for QuickBooks exports', async () => {
    const financeUser = createMockUser('internal', {
      user_id: ctx.user.user_id,
      tenant: ctx.tenantId,
      roles: ctx.user.roles && ctx.user.roles.length > 0 ? ctx.user.roles : [
        {
          role_id: 'finance-admin-role',
          tenant: ctx.tenantId,
          role_name: 'Finance Admin',
          permissions: []
        }
      ]
    });
    setupCommonMocks({
      tenantId: ctx.tenantId,
      userId: financeUser.user_id,
      user: financeUser,
      permissionCheck: () => true
    });
    mockGetCurrentUser(financeUser);

    await ctx.db('clients')
      .where({ client_id: ctx.clientId, tenant: ctx.tenantId })
      .update({ payment_terms: 'NET30' });

    const { serviceId, invoiceId, chargeId } = await seedInvoice();
    await insertServiceMapping(serviceId);

    const batchId = uuidv4();
    await ctx.db('accounting_export_batches').insert({
      batch_id: batchId,
      tenant: ctx.tenantId,
      adapter_type: 'quickbooks_online',
      export_type: 'invoice',
      status: 'pending',
      target_realm: 'realm-1',
      queued_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    await ctx.db('accounting_export_lines').insert({
      line_id: uuidv4(),
      batch_id: batchId,
      tenant: ctx.tenantId,
      document_id: invoiceId,
      document_line_id: chargeId,
      client_id: ctx.clientId,
      amount_cents: 5000,
      currency_code: 'USD',
      status: 'pending',
      payload: { service_period_source: 'financial_document_fallback' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    const repo = await stubValidationDependencies();

    await AccountingExportValidation.ensureMappingsForBatch(batchId);

    const errorsAfterValidation = await repo.listErrors(batchId);
    expect(errorsAfterValidation.some((error) => error.code === 'missing_payment_term_mapping')).toBe(false);

    const batchAfterValidation = await repo.getBatch(batchId);
    expect(batchAfterValidation?.status).toBe('ready');
  });

  it('flags missing target realm for QuickBooks batches', async () => {
    const financeUser = createMockUser('internal', {
      user_id: ctx.user.user_id,
      tenant: ctx.tenantId,
      roles: ctx.user.roles && ctx.user.roles.length > 0 ? ctx.user.roles : [
        {
          role_id: 'finance-admin-role',
          tenant: ctx.tenantId,
          role_name: 'Finance Admin',
          permissions: []
        }
      ]
    });
    setupCommonMocks({
      tenantId: ctx.tenantId,
      userId: financeUser.user_id,
      user: financeUser,
      permissionCheck: () => true
    });
    mockGetCurrentUser(financeUser);

    const { serviceId, invoiceId, chargeId } = await seedInvoice();
    await insertServiceMapping(serviceId);

    const batchId = uuidv4();
    await ctx.db('accounting_export_batches').insert({
      batch_id: batchId,
      tenant: ctx.tenantId,
      adapter_type: 'quickbooks_online',
      export_type: 'invoice',
      status: 'pending',
      target_realm: null,
      queued_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    await ctx.db('accounting_export_lines').insert({
      line_id: uuidv4(),
      batch_id: batchId,
      tenant: ctx.tenantId,
      document_id: invoiceId,
      document_line_id: chargeId,
      client_id: ctx.clientId,
      amount_cents: 5000,
      currency_code: 'USD',
      status: 'pending',
      payload: { service_period_source: 'financial_document_fallback' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    const repo = await stubValidationDependencies();

    await AccountingExportValidation.ensureMappingsForBatch(batchId);

    const errorsAfterValidation = await repo.listErrors(batchId);
    expect(errorsAfterValidation.some((error) => error.code === 'missing_target_realm')).toBe(true);

    const batchAfterValidation = await repo.getBatch(batchId);
    expect(batchAfterValidation?.status).toBe('needs_attention');
  });

  it('flags missing Xero tax mappings for finalized invoices when DEFAULT is mapped and another active region is unmapped, then clears once mapped', async () => {
    const financeUser = createMockUser('internal', {
      user_id: ctx.user.user_id,
      tenant: ctx.tenantId,
      roles: ctx.user.roles && ctx.user.roles.length > 0 ? ctx.user.roles : [
        {
          role_id: 'finance-admin-role',
          tenant: ctx.tenantId,
          role_name: 'Finance Admin',
          permissions: []
        }
      ]
    });
    setupCommonMocks({
      tenantId: ctx.tenantId,
      userId: financeUser.user_id,
      user: financeUser,
      permissionCheck: () => true
    });
    mockGetCurrentUser(financeUser);

    const now = new Date().toISOString();
    const xeroRealm = 'xero-conn-val-1';
    const unmappedRegion = 'US-NY';

    await ctx.db('tax_regions')
      .insert([
        { tenant: ctx.tenantId, region_code: 'DEFAULT', region_name: 'Default', is_active: true },
        { tenant: ctx.tenantId, region_code: unmappedRegion, region_name: 'New York', is_active: true }
      ])
      .onConflict(['tenant', 'region_code'])
      .merge({ region_name: ctx.db.raw('EXCLUDED.region_name'), is_active: true });

    const { serviceId, invoiceId, chargeId } = await seedInvoice({ taxRegion: unmappedRegion });
    await ctx.db('invoices')
      .where({ invoice_id: invoiceId, tenant: ctx.tenantId })
      .update({ status: 'finalized', tax_source: 'internal', updated_at: now });
    await ctx.db('invoice_charges')
      .where({ item_id: chargeId, tenant: ctx.tenantId })
      .update({ is_taxable: true, updated_at: now });

    // Map service + DEFAULT tax region for Xero, leaving US-NY unmapped.
    await ctx.db('tenant_external_entity_mappings').insert([
      {
        id: uuidv4(),
        tenant: ctx.tenantId,
        integration_type: 'xero',
        alga_entity_type: 'service',
        alga_entity_id: serviceId,
        external_entity_id: 'XERO-ITEM-1',
        external_realm_id: xeroRealm,
        metadata: { xeroTargetKind: 'item' },
        sync_status: 'synced',
        created_at: now,
        updated_at: now
      },
      {
        id: uuidv4(),
        tenant: ctx.tenantId,
        integration_type: 'xero',
        alga_entity_type: 'tax_code',
        alga_entity_id: 'DEFAULT',
        external_entity_id: 'OUTPUT',
        external_realm_id: xeroRealm,
        sync_status: 'synced',
        created_at: now,
        updated_at: now
      }
    ]);

    const batchId = uuidv4();
    await ctx.db('accounting_export_batches').insert({
      batch_id: batchId,
      tenant: ctx.tenantId,
      adapter_type: 'xero',
      export_type: 'invoice',
      status: 'pending',
      target_realm: xeroRealm,
      queued_at: now,
      created_at: now,
      updated_at: now
    });
    await ctx.db('accounting_export_lines').insert({
      line_id: uuidv4(),
      batch_id: batchId,
      tenant: ctx.tenantId,
      document_id: invoiceId,
      document_line_id: chargeId,
      client_id: ctx.clientId,
      amount_cents: 5000,
      currency_code: 'USD',
      status: 'pending',
      payload: { service_period_source: 'financial_document_fallback' },
      created_at: now,
      updated_at: now
    });

    const repo = await stubValidationDependencies();
    await AccountingExportValidation.ensureMappingsForBatch(batchId);

    const errorsAfterValidation = await repo.listErrors(batchId);
    const openErrors = errorsAfterValidation.filter((err) => err.resolution_state === 'open');
    expect(openErrors).toHaveLength(1);
    expect(openErrors[0].code).toBe('missing_tax_mapping');
    expect(openErrors[0].message).toContain('INV-1001');
    expect(openErrors[0].message).toContain('New York (US-NY)');
    expect(openErrors[0].message).toContain('Settings → Integrations → Accounting → Xero → Tax codes');
    expect(openErrors[0].message).not.toContain(serviceId);
    expect(openErrors[0].metadata).toEqual(expect.objectContaining({
      adapter_type: 'xero',
      target_realm: xeroRealm,
      invoice_id: invoiceId,
      invoice_number: 'INV-1001',
      invoice_charge_id: chargeId,
      tax_region: unmappedRegion,
      tax_region_name: 'New York'
    }));
    expect((await repo.getBatch(batchId))?.status).toBe('needs_attention');

    // Insert the missing Xero tax_code mapping -> blocker clears and batch becomes ready.
    await ctx.db('tenant_external_entity_mappings').insert({
      id: uuidv4(),
      tenant: ctx.tenantId,
      integration_type: 'xero',
      alga_entity_type: 'tax_code',
      alga_entity_id: unmappedRegion,
      external_entity_id: 'OUTPUT2',
      external_realm_id: xeroRealm,
      sync_status: 'synced',
      created_at: now,
      updated_at: now
    });

    await AccountingExportValidation.ensureMappingsForBatch(batchId);
    const remainingOpenErrors = (await repo.listErrors(batchId)).filter(
      (err) => err.resolution_state === 'open'
    );
    expect(remainingOpenErrors).toHaveLength(0);
    expect((await repo.getBatch(batchId))?.status).toBe('ready');
  });
});
