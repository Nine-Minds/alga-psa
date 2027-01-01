import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../test-utils/testMocks';
import {
  createBillingPermissionTestUser,
  createSeatCatalog,
  createSeatClient,
  ensureFixtureTenant,
  tenantTable,
} from '../../../test-utils/perSeatFixtures';
import { isActionMessageError } from '@alga-psa/ui/lib/errorHandling';

// Repeat Contract Lines save (CloudVBS / alga-2026-0002714 / bf9e4651):
// 1) Unchanged recurring-unit members are a true service-layer no-op (zero
//    revisions, zero base/fixed row writes).
// 2) Legitimate pending revision conflicts and transactional domain errors
//    return readable actionError payloads instead of throwing.

let db: Knex;
let tenantId: string;
let userId: string;
let createClientContractFromWizard: typeof import('@alga-psa/billing/actions/contractWizardActions').createClientContractFromWizard;
let getContractLineEditVersion: typeof import('@alga-psa/billing/actions/contractLineSaveAction').getContractLineEditVersion;
let saveContractLineEdit: typeof import('@alga-psa/billing/actions/contractLineSaveAction').saveContractLineEdit;
let updateConfiguration: typeof import('@alga-psa/billing/actions/contractLineServiceConfigurationActions').updateConfiguration;
let updateContractLineService: typeof import('@alga-psa/billing/actions/contractLineServiceActions').updateContractLineService;
let ContractLineServiceConfigurationService: typeof import('@alga-psa/billing/services/contractLineServiceConfigurationService').ContractLineServiceConfigurationService;

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    // Real transactions so transactional save rollbacks match production.
    withTransaction: vi.fn(async (knexOrTrx: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      (knexOrTrx as Knex).transaction((trx) => callback(trx)),
    ),
    requireTenantId: vi.fn(async () => tenantId),
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (...args: any[]) => Promise<unknown>) =>
    (...args: any[]) =>
      action(
        { user_id: userId, tenant: tenantId, user_type: 'internal', roles: [{ role_name: 'Admin' }] } as any,
        { tenant: tenantId },
        ...args,
      ),
}));

vi.mock('@alga-psa/auth', async () => {
  const { createAuthModuleMock } = await import('../../../test-utils/authModuleMock');
  const { withAuth } = await import('@alga-psa/auth/withAuth');
  return { ...createAuthModuleMock(), withAuth };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

const HOOK_TIMEOUT = 180_000;
const BOUNDARY = '2099-01-01';
const OCCUPIED_BOUNDARY_CONFLICT =
  'Another change was created at this effective date by someone else. Reload the period and review the newer values before saving.';

const configRow = (configId: string) =>
  tenantTable(db, tenantId, 'contract_line_service_configuration')
    .where({ tenant: tenantId, config_id: configId })
    .first();

const fixedRow = (configId: string) =>
  tenantTable(db, tenantId, 'contract_line_service_fixed_config')
    .where({ tenant: tenantId, config_id: configId })
    .first();

const revisionRows = (contractLineId: string) =>
  tenantTable(db, tenantId, 'contract_line_unit_pricing_revisions')
    .where({ tenant: tenantId, contract_line_id: contractLineId })
    .select('*');

const revisionHistoryRows = (contractLineId: string) =>
  tenantTable(db, tenantId, 'contract_line_unit_pricing_revision_history')
    .where({ tenant: tenantId, contract_line_id: contractLineId })
    .select('*');

async function createProductsLine(quantity = 5, rateCents = 4200) {
  const [product] = await createSeatCatalog(db, tenantId, [{ name: 'Router', rateCents }]);
  await tenantTable(db, tenantId, 'service_catalog')
    .where({ tenant: tenantId, service_id: product.serviceId })
    .update({ item_kind: 'product' });
  const client = await createSeatClient(db, tenantId);
  const result: any = await createClientContractFromWizard({
    contract_name: `Products ${uuidv4().slice(0, 6)}`,
    client_id: client.clientId,
    start_date: '2024-12-01',
    end_date: '2099-12-31',
    billing_frequency: 'monthly',
    enable_proration: false,
    fixed_services: [],
    hourly_services: [],
    usage_services: [],
    product_services: [{ service_id: product.serviceId, quantity }],
  } as any);
  expect(result, JSON.stringify(result)).toHaveProperty('contract_id');
  const lines: any[] = await tenantTable(db, tenantId, 'contract_lines')
    .where({ tenant: tenantId, contract_id: result.contract_id })
    .select('*');
  const line = lines.find((l) => /Products/.test(l.contract_line_name)) ?? lines[0];
  const config: any = await tenantTable(db, tenantId, 'contract_line_service_configuration')
    .where({ tenant: tenantId, contract_line_id: line.contract_line_id, service_id: product.serviceId })
    .first();
  expect(config).toBeTruthy();
  return {
    contractId: result.contract_id as string,
    lineId: line.contract_line_id as string,
    configId: config.config_id as string,
    serviceId: product.serviceId,
  };
}

async function editVersion(lineId: string): Promise<string> {
  const version = await getContractLineEditVersion(lineId);
  expect(typeof version, JSON.stringify(version)).toBe('string');
  return version as string;
}

describe('Repeat contract-line saves: unchanged recurring-unit no-op & readable conflicts', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection();
    await db.migrate.latest();
    tenantId = await ensureFixtureTenant(db);
    userId = await createBillingPermissionTestUser(db, tenantId);
    setupCommonMocks({ tenantId, userId, permissionCheck: () => true });
    ({ createClientContractFromWizard } = await import('@alga-psa/billing/actions/contractWizardActions'));
    ({ getContractLineEditVersion, saveContractLineEdit } = await import('@alga-psa/billing/actions/contractLineSaveAction'));
    ({ updateConfiguration } = await import('@alga-psa/billing/actions/contractLineServiceConfigurationActions'));
    ({ updateContractLineService } = await import('@alga-psa/billing/actions/contractLineServiceActions'));
    ({ ContractLineServiceConfigurationService } = await import('@alga-psa/billing/services/contractLineServiceConfigurationService'));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('repeat timing-only saves on a wizard Products line create zero revisions and leave member rows untouched', async () => {
    const { lineId, configId, serviceId } = await createProductsLine(5);
    const beforeConfig = await configRow(configId);
    const beforeFixed = await fixedRow(configId);

    // Save 1 via transactional saveContractLineEdit (timing-only, member re-sent unchanged).
    const first: any = await saveContractLineEdit(lineId, {
      line: { billing_timing: 'advance' },
      members: [{ config_id: configId, service_id: serviceId, quantity: 5, custom_rate: null, base_rate: null }],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: await editVersion(lineId),
    });
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'saved' });
    expect(await revisionRows(lineId)).toHaveLength(0);
    expect(await configRow(configId)).toEqual(beforeConfig);
    expect(await fixedRow(configId)).toEqual(beforeFixed);

    // Save 2 in the same period via saveContractLineEdit.
    const second: any = await saveContractLineEdit(lineId, {
      line: { billing_timing: 'arrears' },
      members: [{ config_id: configId, service_id: serviceId, quantity: 5, custom_rate: null, base_rate: null }],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: first.version,
    });
    expect(second, JSON.stringify(second)).toMatchObject({ status: 'saved' });
    expect(await revisionRows(lineId)).toHaveLength(0);
    expect(await configRow(configId)).toEqual(beforeConfig);
    expect(await fixedRow(configId)).toEqual(beforeFixed);

    // Direct service call & legacy updateConfiguration action with unchanged member qty/rate.
    const svc = new ContractLineServiceConfigurationService(db, tenantId);
    const svcResult = await svc.updateConfigurationWithResult(
      configId,
      { quantity: 5 },
      { base_rate: null, base_rate_basis: 'per_unit', effective_period_start: BOUNDARY } as any,
    );
    expect(svcResult).toEqual({
      updated: true,
      settledInvoiceId: null,
      replayed: false,
      unchanged: true,
    });

    const actionResult: any = await updateConfiguration(
      configId,
      { quantity: 5 } as any,
      { base_rate: null, base_rate_basis: 'per_unit', effective_period_start: BOUNDARY } as any,
    );
    expect(actionResult, JSON.stringify(actionResult)).toBe(true);

    expect(await revisionRows(lineId)).toHaveLength(0);
    expect(await configRow(configId)).toEqual(beforeConfig);
    expect(await fixedRow(configId)).toEqual(beforeFixed);
  }, HOOK_TIMEOUT);

  it('quantity change followed by timing-only save and direct unchanged update leaves the revision intact', async () => {
    const { lineId, configId, serviceId } = await createProductsLine(5);
    const beforeConfig = await configRow(configId);
    const beforeFixed = await fixedRow(configId);

    // Save 1: quantity change 5 -> 6 schedules one revision at BOUNDARY.
    const first: any = await saveContractLineEdit(lineId, {
      line: {},
      members: [{ config_id: configId, service_id: serviceId, quantity: 6, custom_rate: null, base_rate: null }],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: await editVersion(lineId),
    });
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'saved' });
    const revisionsAfterFirst = await revisionRows(lineId);
    expect(revisionsAfterFirst).toHaveLength(1);
    expect(Number(revisionsAfterFirst[0].quantity)).toBe(6);
    expect(Number(revisionsAfterFirst[0].version)).toBe(1);
    expect(revisionsAfterFirst[0].price_policy).toBe('catalog');
    expect(await revisionHistoryRows(lineId)).toHaveLength(0);

    // Save 2: timing-only save in the same period re-sending effective qty 6.
    const second: any = await saveContractLineEdit(lineId, {
      line: { billing_timing: 'advance' },
      members: [{ config_id: configId, service_id: serviceId, quantity: 6, custom_rate: null, base_rate: null }],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: first.version,
    });
    expect(second, JSON.stringify(second)).toMatchObject({ status: 'saved' });
    expect(await revisionRows(lineId)).toEqual(revisionsAfterFirst);
    expect(await revisionHistoryRows(lineId)).toHaveLength(0);
    expect(await configRow(configId)).toEqual(beforeConfig);
    expect(await fixedRow(configId)).toEqual(beforeFixed);

    // Direct updateConfigurationWithResult and updateConfiguration with unchanged qty 6 + catalog policy.
    const svc = new ContractLineServiceConfigurationService(db, tenantId);
    const svcResult = await svc.updateConfigurationWithResult(
      configId,
      { quantity: 6 },
      { base_rate: null, base_rate_basis: 'per_unit', effective_period_start: BOUNDARY } as any,
    );
    expect(svcResult).toEqual({
      updated: true,
      settledInvoiceId: null,
      replayed: false,
      unchanged: true,
    });

    const directAction: any = await updateConfiguration(
      configId,
      { quantity: 6 } as any,
      { base_rate: null, effective_period_start: BOUNDARY } as any,
    );
    expect(directAction, JSON.stringify(directAction)).toBe(true);

    expect(await revisionRows(lineId)).toEqual(revisionsAfterFirst);
    expect(await revisionHistoryRows(lineId)).toHaveLength(0);
    expect(await configRow(configId)).toEqual(beforeConfig);
    expect(await fixedRow(configId)).toEqual(beforeFixed);
  }, HOOK_TIMEOUT);

  it('legacy updateConfiguration and updateContractLineService return readable actionError on occupied-boundary conflict', async () => {
    const { lineId, configId, serviceId } = await createProductsLine(5);

    const initial: any = await updateConfiguration(
      configId,
      { quantity: 6 } as any,
      { base_rate: null, effective_period_start: BOUNDARY } as any,
    );
    expect(initial, JSON.stringify(initial)).toBe(true);
    const revisionsBefore = await revisionRows(lineId);
    expect(revisionsBefore).toHaveLength(1);
    expect(Number(revisionsBefore[0].quantity)).toBe(6);

    // Genuine conflicting edit at the occupied boundary (expectedRevisionVersion = null).
    const configConflict: any = await updateConfiguration(
      configId,
      { quantity: 7 } as any,
      { base_rate: null, effective_period_start: BOUNDARY } as any,
    );
    expect(isActionMessageError(configConflict), JSON.stringify(configConflict)).toBe(true);
    expect(configConflict.actionError).toBe(OCCUPIED_BOUNDARY_CONFLICT);

    // Same conflict surfaced through contractLineServiceActions.updateContractLineService.
    const serviceConflict: any = await updateContractLineService(lineId, serviceId, {
      quantity: 8,
      typeConfig: { base_rate: null, effective_period_start: BOUNDARY } as any,
    });
    expect(isActionMessageError(serviceConflict), JSON.stringify(serviceConflict)).toBe(true);
    expect(serviceConflict.actionError).toBe(OCCUPIED_BOUNDARY_CONFLICT);

    // Existing revision was not overwritten or duplicated.
    expect(await revisionRows(lineId)).toEqual(revisionsBefore);
    expect(await revisionHistoryRows(lineId)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('transactional saveContractLineEdit replaces its own pending revision via compare-and-set (5 -> 6 -> 7)', async () => {
    const { lineId, configId, serviceId } = await createProductsLine(5);

    const first: any = await saveContractLineEdit(lineId, {
      line: {},
      members: [{ config_id: configId, service_id: serviceId, quantity: 6, custom_rate: null, base_rate: null }],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: await editVersion(lineId),
    });
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'saved' });

    const second: any = await saveContractLineEdit(lineId, {
      line: {},
      members: [{ config_id: configId, service_id: serviceId, quantity: 7, custom_rate: null, base_rate: null }],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: first.version,
    });
    expect(second, JSON.stringify(second)).toMatchObject({ status: 'saved' });

    const rows = await revisionRows(lineId);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].quantity)).toBe(7);
    expect(Number(rows[0].version)).toBe(2);
    const history = await revisionHistoryRows(lineId);
    expect(history).toHaveLength(1);
    expect(Number(history[0].quantity)).toBe(6);
    expect(Number(history[0].version)).toBe(1);
  }, HOOK_TIMEOUT);

  it('domain errors inside saveContractLineEdit (revision, membership, bucket overlay) return readable actionError and roll back', async () => {
    const { lineId, configId, serviceId } = await createProductsLine(5);

    // 1. Recurring-unit revision error (non-integer quantity rejected by scheduleRecurringUnitRevisionInTransaction).
    const revisionErr: any = await saveContractLineEdit(lineId, {
      line: { invoice_line_description: 'Should roll back on revision error' },
      members: [{ config_id: configId, service_id: serviceId, quantity: 5.5, custom_rate: null, base_rate: null }],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: await editVersion(lineId),
    });
    expect(isActionMessageError(revisionErr), JSON.stringify(revisionErr)).toBe(true);
    expect(revisionErr.actionError).toContain('Quantity must be a whole number of 0 or more.');
    expect(
      (await tenantTable(db, tenantId, 'contract_lines').where({ tenant: tenantId, contract_line_id: lineId }).first())
        .invoice_line_description,
    ).not.toBe('Should roll back on revision error');

    // 2. Membership change domain error (removing a member that carries a scheduled revision).
    const scheduled: any = await saveContractLineEdit(lineId, {
      line: {},
      members: [{ config_id: configId, service_id: serviceId, quantity: 6, custom_rate: null, base_rate: null }],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: await editVersion(lineId),
    });
    expect(scheduled, JSON.stringify(scheduled)).toMatchObject({ status: 'saved' });

    const membershipErr: any = await saveContractLineEdit(lineId, {
      line: { invoice_line_description: 'Should roll back on membership error' },
      members: [],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [serviceId],
      bucket_overlays: [],
      effective_boundary: BOUNDARY,
      expected_version: scheduled.version,
    });
    expect(isActionMessageError(membershipErr), JSON.stringify(membershipErr)).toBe(true);
    expect(membershipErr.actionError).toContain('This item has scheduled recurring quantity/price revisions.');
    expect(
      (await tenantTable(db, tenantId, 'contract_lines').where({ tenant: tenantId, contract_line_id: lineId }).first())
        .invoice_line_description,
    ).not.toBe('Should roll back on membership error');

    // 3. Bucket overlay domain error (editing overlay for a service in a shared multi-member pool).
    const [otherService] = await createSeatCatalog(db, tenantId, [{ name: 'Shared Pool Peer', rateCents: 1500 }]);
    await tenantTable(db, tenantId, 'contract_line_services').insert({
      tenant: tenantId,
      contract_line_id: lineId,
      service_id: otherService.serviceId,
    });
    const svc = new ContractLineServiceConfigurationService(db, tenantId);
    await svc.createConfiguration(
      { tenant: tenantId, contract_line_id: lineId, service_id: otherService.serviceId, configuration_type: 'Fixed', quantity: 1 } as any,
      { base_rate: 1500, base_rate_basis: 'per_unit' } as any,
    );
    const bucketId = uuidv4();
    await tenantTable(db, tenantId, 'contract_line_buckets').insert({
      tenant: tenantId,
      bucket_id: bucketId,
      contract_line_id: lineId,
      bucket_name: null,
      total_minutes: 600,
      overage_rate: 100,
      allow_rollover: false,
      billing_period: 'monthly',
      after_hours_multiplier: null,
      business_hours_schedule_id: null,
      covers_all_services: false,
    });
    for (const memberServiceId of [serviceId, otherService.serviceId]) {
      await tenantTable(db, tenantId, 'contract_line_bucket_services').insert({
        tenant: tenantId,
        bucket_id: bucketId,
        service_id: memberServiceId,
        contract_line_id: lineId,
        burn_multiplier: 1,
      });
    }

    const overlayErr: any = await saveContractLineEdit(lineId, {
      line: { invoice_line_description: 'Should roll back on bucket overlay error' },
      members: [],
      removed_config_ids: [],
      added_service_ids: [],
      removed_service_ids: [],
      bucket_overlays: [{ service_id: serviceId, overlay: { total_minutes: 120, overage_rate: 500, billing_period: 'monthly' } }],
      effective_boundary: BOUNDARY,
      expected_version: await editVersion(lineId),
    });
    expect(isActionMessageError(overlayErr), JSON.stringify(overlayErr)).toBe(true);
    expect(overlayErr.actionError).toContain('Cannot edit bucket overlay: this service is part of a shared bucket pool with other services.');
    expect(
      (await tenantTable(db, tenantId, 'contract_lines').where({ tenant: tenantId, contract_line_id: lineId }).first())
        .invoice_line_description,
    ).not.toBe('Should roll back on bucket overlay error');
  }, HOOK_TIMEOUT);
});
