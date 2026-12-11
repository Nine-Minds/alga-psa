import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import '../../../../test-utils/nextApiMock';
import { setupCommonMocks } from '../../../../test-utils/testMocks';
import { v4 as uuidv4 } from 'uuid';
import { TextEncoder as NodeTextEncoder } from 'util';
import { TestContext } from '../../../../test-utils/testContext';
import { createTestService } from '../../../../test-utils/billingTestHelpers';

vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});

// The contract wizard imports withAuth from the subpath, not the barrel.
vi.mock('@alga-psa/auth/withAuth', async () => {
  const { createAuthModuleMock } = await import('../../../../test-utils/authModuleMock');
  return createAuthModuleMock();
});

vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: {
    capture: vi.fn(),
    identify: vi.fn(),
    trackPerformance: vi.fn(),
    getClient: () => null
  }
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  withTransaction: vi.fn(async (knex, callback) => callback(knex)),
  withAdminTransaction: vi.fn(async (callback, existingConnection) => callback(existingConnection as any))
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/workflows/persistence', () => ({
  WorkflowEventModel: { create: vi.fn() },
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/workflow-streams')>()),
  getRedisStreamClient: () => ({ publishEvent: vi.fn() }),
  toStreamEvent: (event: unknown) => event,
}));

const globalForVitest = globalThis as { TextEncoder: typeof NodeTextEncoder };
globalForVitest.TextEncoder = NodeTextEncoder;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext
} = TestContext.createHelpers();

import { addContractLine, fetchDetailedContractLines } from '@alga-psa/billing/repositories/contractLineRepository';
import { getDetailedContractLines } from '@alga-psa/billing/actions/contractLineMappingActions';
import { createClientContractFromWizard } from '@alga-psa/billing/actions/contractWizardActions';
import { createPricingSchedule, updatePricingSchedule } from '@alga-psa/billing/actions/contractPricingScheduleActions';
import { previewServicePriceChange } from '@alga-psa/billing/actions/servicePriceRolloutActions';
import { updateCatalogPrice, setLineProvenance } from '../../../../test-utils/billingTestHelpers';

describe('Catalog price provenance — clone, wizard, constraints and schedule overlap', () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: true,
      cleanupTables: [
        'contract_line_services',
        'contract_line_service_configuration',
        'contract_line_service_fixed_config',
        'contract_template_line_services',
        'contract_template_line_service_configuration',
        'contract_template_lines',
        'contract_templates',
        'service_catalog',
        'service_prices',
        'contract_lines',
        'contracts',
        'client_contracts',
        'client_contract_lines',
        'contract_pricing_schedules'
      ],
      clientName: 'Catalog Provenance Actions Client',
      userType: 'internal'
    });

    setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    setupCommonMocks({
      tenantId: context.tenantId,
      userId: context.userId,
      permissionCheck: () => true
    });
  }, 60000);

  afterEach(async () => {
    await rollbackContext();
  }, 60000);

  afterAll(async () => {
    await cleanupContext();
  }, 30000);

  /**
   * Set up a template line plus the live contract it will be cloned into. The
   * template stores its rate on `contract_template_lines.custom_rate` (the
   * line-level snapshot source) and one fixed service config so the cloned live
   * line carries a config to resolve against.
   */
  async function seedTemplateAndContract(options: {
    serviceId: string;
    templateCustomRate: number | null;
    configCustomRate?: number | null;
  }) {
    const { serviceId, templateCustomRate, configCustomRate = null } = options;

    const templateId = uuidv4();
    const templateLineId = uuidv4();
    const templateConfigId = uuidv4();
    await context.db('contract_templates').insert({
      tenant: context.tenantId,
      template_id: templateId,
      template_name: `Template ${templateId.slice(0, 6)}`,
      currency_code: 'USD',
    });
    await context.db('contract_template_lines').insert({
      tenant: context.tenantId,
      template_line_id: templateLineId,
      template_id: templateId,
      template_line_name: 'Template Fixed line',
      billing_frequency: 'monthly',
      line_type: 'Fixed',
      custom_rate: templateCustomRate,
      display_order: 0
    });
    await context.db('contract_template_line_services').insert({
      tenant: context.tenantId,
      template_line_id: templateLineId,
      service_id: serviceId,
      quantity: 1,
      custom_rate: configCustomRate
    });
    await context.db('contract_template_line_service_configuration').insert({
      tenant: context.tenantId,
      config_id: templateConfigId,
      template_line_id: templateLineId,
      service_id: serviceId,
      configuration_type: 'Fixed',
      custom_rate: configCustomRate,
      quantity: 1
    });

    const contractId = await context.createEntity('contracts', {
      contract_name: `Live contract ${templateId.slice(0, 6)}`,
      billing_frequency: 'monthly',
      is_active: true,
      status: 'active',
      is_template: false,
      currency_code: 'USD',
      owner_client_id: context.clientId
    }, 'contract_id');
    await context.createEntity('client_contracts', {
      client_id: context.clientId,
      contract_id: contractId,
      start_date: '2023-01-01',
      end_date: null,
      is_active: true,
      status: 'pending'
    }, 'client_contract_id');

    return { templateId, templateLineId, contractId };
  }

  it('T11: an inherited template line clones to NULL/inherited and a later catalog change reaches it', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'T11 Service',
      billing_method: 'fixed',
      default_rate: 10000
    });
    const { templateLineId, contractId } = await seedTemplateAndContract({
      serviceId,
      templateCustomRate: null,
      configCustomRate: null
    });

    const mapping = await addContractLine(
      context.transaction!,
      context.tenantId,
      contractId,
      templateLineId,
    );
    const liveLineId = mapping.contract_line_id;
    expect(liveLineId).toBeTruthy();

    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: liveLineId })
      .first('custom_rate', 'rate_provenance', 'is_template');
    expect(line.custom_rate).toBeNull();
    expect(line.rate_provenance).toBe('inherited');
    expect(line.is_template).toBe(false);

    // No member snapshot rate was written, so the line resolves to the catalog.
    // The member still gets its fixed config row (NULL base_rate, inherited),
    // the same shape the wizard and createConfiguration write, so a later
    // member-rate edit has a row to update.
    const configs = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: liveLineId });
    expect(configs.length).toBeGreaterThan(0);
    const fixedConfigs = await context.db('contract_line_service_fixed_config')
      .whereIn('config_id', configs.map((config) => config.config_id));
    expect(fixedConfigs).toHaveLength(configs.length);
    for (const fixedConfig of fixedConfigs) {
      expect(fixedConfig.base_rate).toBeNull();
      expect(fixedConfig.rate_provenance).toBe('inherited');
    }

    await updateCatalogPrice(context, serviceId, { rateCents: 12000, effectiveDate: '2023-02-01' });
    const preview = await previewServicePriceChange(serviceId, 15000, '2023-03-01');
    if (!('willChange' in preview)) throw new Error('preview failed');
    expect(preview.willChange.find((row) => row.contractLineId === liveLineId)).toMatchObject({
      currentRateCents: 12000,
      newRateCents: 15000,
    });
  });

  it('T12: a custom template line clones to custom, and a later template edit does not move it', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'T12 Service',
      billing_method: 'fixed',
      default_rate: 10000
    });
    const { templateLineId, contractId } = await seedTemplateAndContract({
      serviceId,
      templateCustomRate: 5000
    });

    const mapping = await addContractLine(
      context.transaction!,
      context.tenantId,
      contractId,
      templateLineId,
    );
    const liveLineId = mapping.contract_line_id;

    const cloned = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: liveLineId })
      .first('custom_rate', 'rate_provenance');
    expect(Number(cloned.custom_rate)).toBe(5000);
    expect(cloned.rate_provenance).toBe('custom');

    // A later template price edit is provenance-only for an existing live line.
    await context.db('contract_template_lines')
      .where({ tenant: context.tenantId, template_line_id: templateLineId })
      .update({ custom_rate: 9999 });

    const afterEdit = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: liveLineId })
      .first('custom_rate', 'rate_provenance');
    expect(Number(afterEdit.custom_rate)).toBe(5000);
    expect(afterEdit.rate_provenance).toBe('custom');

    // And a catalog change does not reach it either.
    await updateCatalogPrice(context, serviceId, { rateCents: 12000, effectiveDate: '2023-02-01' });
    const preview = await previewServicePriceChange(serviceId, 12000, '2023-02-01');
    if (!('willChange' in preview)) throw new Error('preview failed');
    expect(preview.custom.some((row) => row.contractLineId === liveLineId)).toBe(true);
    expect(preview.willChange.some((row) => row.contractLineId === liveLineId)).toBe(false);
  });

  it('T13: a wizard-created fixed line is inherited with no member snapshot', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'T13 Service',
      billing_method: 'fixed',
      default_rate: 10000
    });

    const result = await createClientContractFromWizard({
      contract_name: 'T13 Wizard Contract',
      description: 'T13',
      client_id: context.clientId,
      start_date: '2023-01-01',
      end_date: null,
      billing_frequency: 'monthly',
      currency_code: 'USD',
      enable_proration: false,
      // No explicit fixed_base_rate: the operator did not choose a rate.
      fixed_services: [{ service_id: serviceId, quantity: 1 }],
      hourly_services: [],
      usage_services: [],
      po_required: false,
    });
    if ('actionError' in result || 'permissionError' in result) {
      throw new Error(JSON.stringify(result));
    }
    const contractLineId = result.contract_line_id;
    expect(contractLineId).toBeTruthy();

    const line = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .first('custom_rate', 'rate_provenance');
    expect(line.custom_rate).toBeNull();
    expect(line.rate_provenance).toBe('inherited');

    const configs = await context.db('contract_line_service_configuration')
      .where({ tenant: context.tenantId, contract_line_id: contractLineId })
      .select('config_id');
    const fixedConfigs = await context.db('contract_line_service_fixed_config')
      .whereIn('config_id', configs.map((config) => config.config_id))
      .select('base_rate', 'rate_provenance');
    expect(fixedConfigs).toHaveLength(1);
    // The catalog must not be snapshotted into the member.
    expect(fixedConfigs[0].base_rate).toBeNull();
    expect(fixedConfigs[0].rate_provenance).toBe('inherited');
  });

  it('T14: the CHECK constraints reject inherited + a rate and custom + no rate', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'T14 Service',
      billing_method: 'fixed',
      default_rate: 10000
    });
    const contractId = await context.createEntity('contracts', {
      contract_name: 'T14 Contract',
      billing_frequency: 'monthly',
      is_active: true,
      status: 'active',
      is_template: false,
      currency_code: 'USD'
    }, 'contract_id');
    const lineId = await context.createEntity('contract_lines', {
      contract_id: contractId,
      contract_line_name: 'T14 line',
      billing_frequency: 'monthly',
      contract_line_type: 'Fixed',
      is_template: false,
      is_active: true,
      custom_rate: 5000,
      rate_provenance: 'unreviewed'
    }, 'contract_line_id');

    // A failed statement aborts the surrounding test transaction, so bound each
    // attempt with a savepoint and roll back to it.
    await context.db.raw('SAVEPOINT t14_inherited_with_rate');
    await expect(
      context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_line_id: lineId })
        .update({ rate_provenance: 'inherited', custom_rate: 5 }),
    ).rejects.toThrow(/check/i);
    await context.db.raw('ROLLBACK TO SAVEPOINT t14_inherited_with_rate');

    await context.db.raw('SAVEPOINT t14_custom_without_rate');
    await expect(
      context.db('contract_lines')
        .where({ tenant: context.tenantId, contract_line_id: lineId })
        .update({ rate_provenance: 'custom', custom_rate: null }),
    ).rejects.toThrow(/check/i);
    await context.db.raw('ROLLBACK TO SAVEPOINT t14_custom_without_rate');

    // The member-level constraint has the same two invariants.
    const configId = uuidv4();
    await context.db('contract_line_service_configuration').insert({
      tenant: context.tenantId,
      config_id: configId,
      contract_line_id: lineId,
      service_id: serviceId,
      configuration_type: 'Fixed',
      quantity: 1,
      custom_rate: null
    });
    await context.db('contract_line_service_fixed_config').insert({
      tenant: context.tenantId,
      config_id: configId,
      base_rate: 5000,
      base_rate_basis: 'share',
      rate_provenance: 'unreviewed'
    });

    await context.db.raw('SAVEPOINT t14_member_inherited_with_rate');
    await expect(
      context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: configId })
        .update({ rate_provenance: 'inherited', base_rate: 5 }),
    ).rejects.toThrow(/check/i);
    await context.db.raw('ROLLBACK TO SAVEPOINT t14_member_inherited_with_rate');

    await context.db.raw('SAVEPOINT t14_member_custom_without_rate');
    await expect(
      context.db('contract_line_service_fixed_config')
        .where({ tenant: context.tenantId, config_id: configId })
        .update({ rate_provenance: 'custom', base_rate: null, base_rate_basis: null }),
    ).rejects.toThrow(/check/i);
    await context.db.raw('ROLLBACK TO SAVEPOINT t14_member_custom_without_rate');
  });

  it('T22: rate_provenance survives the detailed contract-line repository round-trip', async () => {
    const serviceId = await createTestService(context, {
      service_name: 'T22 Service',
      billing_method: 'fixed',
      default_rate: 10000
    });
    const { templateLineId, contractId } = await seedTemplateAndContract({
      serviceId,
      templateCustomRate: 5000
    });

    const mapping = await addContractLine(
      context.transaction!,
      context.tenantId,
      contractId,
      templateLineId,
    );
    const liveLineId = mapping.contract_line_id;

    // The Standard/Custom/Unreviewed badge in ContractLines.tsx reads
    // `line.rate_provenance`. It is dead unless the action's model select
    // projects it, so assert the path the running app actually calls.
    const actionRows = await getDetailedContractLines(contractId);
    if ('actionError' in (actionRows as object)) {
      throw new Error(`getDetailedContractLines failed: ${JSON.stringify(actionRows)}`);
    }
    const actionLine = (actionRows as Array<{ contract_line_id: string; rate_provenance?: string | null; custom_rate?: number | null }>)
      .find((row) => row.contract_line_id === liveLineId);
    expect(actionLine).toBeDefined();
    expect(actionLine!.rate_provenance).toBe('custom');
    expect(Number(actionLine!.custom_rate)).toBe(5000);

    const detailed = await fetchDetailedContractLines(
      context.transaction!,
      context.tenantId,
      contractId,
    );
    const line = detailed.find((row) => row.contract_line_id === liveLineId);
    expect(line).toBeDefined();
    expect(line!.rate_provenance).toBe('custom');
    expect(Number(line!.custom_rate)).toBe(5000);

    // The Standard badge is the same projection for an inherited row.
    await setLineProvenance(context, liveLineId, 'inherited');
    const inheritedRows = await getDetailedContractLines(contractId);
    if ('actionError' in (inheritedRows as object)) {
      throw new Error(`getDetailedContractLines failed: ${JSON.stringify(inheritedRows)}`);
    }
    const inheritedLine = (inheritedRows as Array<{ contract_line_id: string; rate_provenance?: string | null }>)
      .find((row) => row.contract_line_id === liveLineId);
    expect(inheritedLine?.rate_provenance).toBe('inherited');
  });

  it('T18: overlapping schedules are rejected on create and on update', async () => {
    const contractId = await context.createEntity('contracts', {
      contract_name: 'T18 Contract',
      billing_frequency: 'monthly',
      is_active: true,
      status: 'active',
      is_template: false,
      currency_code: 'USD'
    }, 'contract_id');

    const lineId = await context.createEntity('contract_lines', {
      contract_id: contractId,
      contract_line_name: 'T18 fixed-fee line',
      billing_frequency: 'monthly',
      contract_line_type: 'Fixed',
      is_template: false,
      is_active: true,
      custom_rate: 10000,
      rate_provenance: 'custom'
    }, 'contract_line_id');

    // A schedule needs a billable bundle service, not just an empty Fixed line.
    const serviceId = await createTestService(context, {
      service_name: 'T18 Bundle service',
      billing_method: 'fixed',
      default_rate: 10000,
    });
    await context.db('contract_line_services').insert({
      tenant: context.tenantId,
      contract_line_id: lineId,
      service_id: serviceId,
      quantity: 1,
    });
    await context.db('contract_line_service_configuration').insert({
      tenant: context.tenantId,
      config_id: uuidv4(),
      contract_line_id: lineId,
      service_id: serviceId,
      configuration_type: 'Fixed',
      quantity: 1,
    });

    // A bounded existing schedule: Feb 1 – Mar 1, on the same fixed-fee line.
    const bounded = await createPricingSchedule({
      contract_id: contractId,
      contract_line_id: lineId,
      effective_date: '2023-02-01',
      end_date: '2023-03-01',
      custom_rate: 10000,
    });
    expect('actionError' in bounded).toBe(false);

    // The case the old pre-check missed: a new unbounded schedule that starts
    // *before* the existing bounded one and so fully contains it.
    const overlapping = await createPricingSchedule({
      contract_id: contractId,
      contract_line_id: lineId,
      effective_date: '2023-01-01',
      end_date: null,
      custom_rate: 12000,
    });
    expect(overlapping).toMatchObject({ messageKey: 'msp/contracts:errors.pricingSchedule.overlaps' });

    // A non-overlapping schedule still lands.
    const adjacent = await createPricingSchedule({
      contract_id: contractId,
      contract_line_id: lineId,
      effective_date: '2023-03-01',
      end_date: '2023-04-01',
      custom_rate: 14000,
    });
    expect('actionError' in adjacent).toBe(false);

    // The write path is the only overlap guard (no DB constraint under Citus),
    // so an update that slides a schedule into its neighbour is rejected too.
    const moved = await updatePricingSchedule((adjacent as { schedule_id: string }).schedule_id, {
      effective_date: '2023-02-15',
    });
    expect(moved).toMatchObject({ messageKey: 'msp/contracts:errors.pricingSchedule.wouldOverlap' });
  });
});
