/**
 * Authorization of "add service to contract line" against the rows it writes
 * (card f1526cf7, plan docs/plans/2026-10-29-add-service-membership-authz.md).
 *
 * Adding a service that is already on a line is an upsert: it rewrites the
 * stored configuration with caller-controlled values. The permission therefore
 * follows the rows the call creates or changes, including writes that both
 * create a membership and update existing pricing.
 * Real DB (see the integration-testing skill); the auth mocks mirror
 * contractTemplateLineServiceTypes.integration.test.ts, except that
 * `hasPermission` honours a per-user permission set (via setupCommonMocks).
 */
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { runWithTenant, tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../../test-utils/testMocks';

let db: Knex;
let tenantId: string;
let otherTenantId: string;
let serviceTypeId: string;
let ContractLineService: typeof import('server/src/lib/api/services/ContractLineService').ContractLineService;
let addServiceToContractLine: typeof import('@alga-psa/billing/actions/contractLineServiceActions').addServiceToContractLine;
let authorizeMembershipWrite: typeof import('@alga-psa/billing/lib/billing/contractLineMembership').authorizeMembershipWrite;
let addServiceToContractLineInTransaction: typeof import('@alga-psa/billing/lib/billing/contractLineMembership').addServiceToContractLineInTransaction;

const t = (table: string) => tenantDb(db, tenantId).table(table);

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: async () => false }),
}));

vi.mock('server/src/lib/db', async () => {
  const actual = await vi.importActual<typeof import('server/src/lib/db')>('server/src/lib/db');
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    runWithTenant: vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn()),
  };
});

vi.mock('server/src/lib/tenant', () => ({
  getTenantForCurrentRequest: vi.fn(async () => tenantId ?? null),
  getTenantFromHeaders: vi.fn(() => tenantId ?? null),
}));

type TestUser = { user_id: string; tenant: string; user_type: string; roles: unknown[]; perms: Set<string> };
const authRef: { user: TestUser | null; tenant: string } = { user: null, tenant: '' };

const asUser = (perms: string[]): TestUser => ({
  user_id: authRef.user?.user_id ?? uuidv4(),
  tenant: tenantId,
  user_type: 'internal',
  roles: [],
  perms: new Set(perms),
});

vi.mock('@alga-psa/auth', () => ({
  getCurrentUser: vi.fn(async () => authRef.user),
  getSession: vi.fn(async () =>
    authRef.user ? { user: { id: authRef.user.user_id, tenant: authRef.tenant } } : null
  ),
  hasPermission: vi.fn(async () => true),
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

// Deletion publishes after commit; these tests cover the transaction only.
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: db, tenant: tenantId })),
    getCurrentTenantId: vi.fn(async () => tenantId ?? null),
    // A real transaction, so a rejected add rolls back like production.
    withTransaction: vi.fn(async (knexOrTrx: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      (knexOrTrx as Knex).transaction((trx) => callback(trx)),
    ),
  };
});

const CREATE_ONLY = ['billing:read', 'billing:create'];
const UPDATE_ONLY = ['billing:read', 'billing:update'];
const BOTH = ['billing:read', 'billing:create', 'billing:update'];

const permissionDenied = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null
    ? (value as { permissionError?: string }).permissionError
    : undefined;

async function insertService(name: string): Promise<{ serviceId: string; serviceName: string }> {
  const serviceId = uuidv4();
  const serviceName = `${name} ${serviceId.slice(0, 6)}`;
  await t('service_catalog').insert({
    tenant: tenantId,
    service_id: serviceId,
    service_name: serviceName,
    description: name,
    default_rate: 5000,
    unit_of_measure: 'each',
    billing_method: 'fixed',
    item_kind: 'service',
    custom_service_type_id: serviceTypeId,
    tax_rate_id: null,
    category_id: null,
  });
  await t('service_prices').insert({ tenant: tenantId, service_id: serviceId, currency_code: 'USD', rate: 5000 });
  return { serviceId, serviceName };
}

/** A bundled service may carry its own rate only when the line prices the bundle. */
async function insertPricedLiveLine(): Promise<string> {
  const lineId = await insertLiveLine();
  await t('contract_lines').where({ contract_line_id: lineId }).update({ custom_rate: 5000, rate_provenance: 'custom' });
  return lineId;
}

async function insertLiveLine(): Promise<string> {
  const contractId = uuidv4();
  await t('contracts').insert({
    tenant: tenantId,
    contract_id: contractId,
    contract_name: `Authz Contract ${contractId.slice(0, 6)}`,
    billing_frequency: 'monthly',
    is_template: false,
    status: 'draft',
    currency_code: 'USD',
  });
  const lineId = uuidv4();
  await t('contract_lines').insert({
    tenant: tenantId,
    contract_line_id: lineId,
    contract_id: contractId,
    contract_line_name: `Authz Line ${lineId.slice(0, 6)}`,
    contract_line_type: 'Fixed',
    billing_frequency: 'monthly',
    display_order: 1,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return lineId;
}

async function insertTemplateLine(lineId = uuidv4()): Promise<string> {
  const templateId = uuidv4();
  await t('contract_templates').insert({
    tenant: tenantId,
    template_id: templateId,
    template_name: `Authz Template ${templateId.slice(0, 6)}`,
    default_billing_frequency: 'monthly',
    template_status: 'published',
    currency_code: 'USD',
  });
  await t('contract_template_lines').insert({
    tenant: tenantId,
    template_line_id: lineId,
    template_id: templateId,
    template_line_name: `Authz Template Line ${lineId.slice(0, 6)}`,
    billing_frequency: 'monthly',
    line_type: 'Fixed',
  });
  return lineId;
}

const liveConfig = (lineId: string, serviceId: string) =>
  t('contract_line_service_configuration').where({ contract_line_id: lineId, service_id: serviceId }).first();
const liveMembership = (lineId: string, serviceId: string) =>
  t('contract_line_services').where({ contract_line_id: lineId, service_id: serviceId }).first();
const templateConfig = (lineId: string, serviceId: string) =>
  t('contract_template_line_service_configuration').where({ template_line_id: lineId, service_id: serviceId }).first();

/** Start `operation` while another transaction holds the billing lock, then release that transaction once it waits. */
async function runBehindBillingLock<T>(
  change: (holder: Knex.Transaction) => Promise<unknown>,
  operation: () => Promise<T>,
): Promise<T> {
  const { lockTenantBilling } = await import('@alga-psa/billing/lib/billing/billingMutationLock');
  const holder = await db.transaction();
  let reachedLock!: () => void;
  const waiting = new Promise<void>(resolve => { reachedLock = resolve; });
  const onQuery = ({ sql }: { sql: string }) => {
    if (sql.includes('pg_advisory_xact_lock')) reachedLock();
  };
  let pending: Promise<T> | undefined;
  try {
    await holder.raw("SET LOCAL lock_timeout = '2s'");
    await lockTenantBilling(holder, tenantId);
    db.on('query', onQuery);
    pending = operation();
    await Promise.race([waiting, pending.then(() => { throw new Error('Operation bypassed the billing lock'); })]);
    await change(holder);
    await holder.commit();
    return await pending;
  } finally {
    db.removeListener('query', onQuery);
    if (!holder.isCompleted()) await holder.rollback();
    await pending?.catch(() => undefined);
  }
}

/** BaseService resolves its own pool; use the suite's so lock waits are observable. */
function restService() {
  const service = new ContractLineService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  return service;
}

async function insertClient(): Promise<string> {
  const clientId = uuidv4();
  await t('clients').insert({ tenant: tenantId, client_id: clientId, client_name: `Portfolio ${clientId}` });
  return clientId;
}

async function asFullUser<T>(fn: () => Promise<T>): Promise<T> {
  const previous = authRef.user;
  authRef.user = asUser(BOTH);
  try {
    return await fn();
  } finally {
    authRef.user = previous;
  }
}

describe('addServiceToContractLine authorizes against the rows it writes', () => {
  beforeAll(async () => {
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.E2E_AUTH_BYPASS = 'false';

    // This suite creates its own tenants. Avoid truncating every shard for unrelated dev seeds.
    db = await createTestDbConnection({ runSeeds: false });
    tenantId = await ensureTenant(db, 'Membership Authz Tenant');
    otherTenantId = await ensureTenant(db, 'Membership Authz Other Tenant');
    const { createUser } = await import('../../../../test-utils/testDataFactory');
    const userId = await createUser(db, tenantId, { username: `membership-authz-${uuidv4().slice(0, 6)}` });
    authRef.user = asUser(BOTH);
    authRef.user.user_id = userId;
    authRef.tenant = tenantId;
    // The point of this suite: permissions come from the calling user, not a blanket true.
    // (setupCommonMocks owns the '@alga-psa/auth/rbac' mock; a local one would be overridden.)
    setupCommonMocks({
      tenantId,
      userId,
      permissionCheck: (user, resource, action) =>
        (user as unknown as TestUser).perms?.has(`${resource}:${action}`) ?? false,
    });

    serviceTypeId = uuidv4();
    await t('service_types').insert({
      id: serviceTypeId,
      tenant: tenantId,
      name: `Membership Authz Type ${serviceTypeId.slice(0, 6)}`,
      order_number: Math.floor(Math.random() * 2_000_000_000),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    ({ ContractLineService } = await import('server/src/lib/api/services/ContractLineService'));
    ({ addServiceToContractLine } = await import('@alga-psa/billing/actions/contractLineServiceActions'));
    ({ authorizeMembershipWrite, addServiceToContractLineInTransaction } = await import(
      '@alga-psa/billing/lib/billing/contractLineMembership'
    ));
  }, 180_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('1. refuses a create-only user on an already-attached, configured service and leaves the configuration unchanged', async () => {
    const lineId = await insertPricedLiveLine();
    const { serviceId, serviceName } = await insertService('Managed Backup');
    const seeded = await asFullUser(() => addServiceToContractLine(lineId, serviceId, 2, 1000));
    expect(typeof seeded, JSON.stringify(seeded)).toBe('string');
    const before = await liveConfig(lineId, serviceId);
    expect(Number(before.quantity)).toBe(2);

    authRef.user = asUser(CREATE_ONLY);
    const result = await addServiceToContractLine(lineId, serviceId, 99, 1);

    const denied = permissionDenied(result);
    expect(denied, JSON.stringify(result)).toMatch(/^Permission denied:/);
    expect(denied).toContain('billing:update');
    expect(denied).toContain(serviceName);
    const after = await liveConfig(lineId, serviceId);
    expect(after).toEqual(before);
    expect(Number(after.quantity)).toBe(2);
  }, 60_000);

  it('2. lets a create-only user attach a service that is not on the line yet', async () => {
    const lineId = await insertLiveLine();
    const { serviceId } = await insertService('New Attach');

    authRef.user = asUser(CREATE_ONLY);
    const result = await addServiceToContractLine(lineId, serviceId, 3);

    expect(typeof result, JSON.stringify(result)).toBe('string');
    expect(await liveMembership(lineId, serviceId)).toBeTruthy();
    expect(Number((await liveConfig(lineId, serviceId)).quantity)).toBe(3);
  }, 60_000);

  it('3. refuses an update-only user when the call would create the missing configuration', async () => {
    const lineId = await insertLiveLine();
    const { serviceId } = await insertService('Member Without Config');
    await t('contract_line_services').insert({ tenant: tenantId, contract_line_id: lineId, service_id: serviceId });

    authRef.user = asUser(UPDATE_ONLY);
    const result = await addServiceToContractLine(lineId, serviceId, 5);

    expect(permissionDenied(result), JSON.stringify(result)).toContain('billing:create');
    expect(await liveConfig(lineId, serviceId)).toBeUndefined();
  }, 60_000);

  it('4. lets an update-only user reprice an attached, configured service', async () => {
    const lineId = await insertPricedLiveLine();
    const { serviceId } = await insertService('Reprice Me');
    await asFullUser(() => addServiceToContractLine(lineId, serviceId, 2, 1000));

    authRef.user = asUser(UPDATE_ONLY);
    const result = await addServiceToContractLine(lineId, serviceId, 7, 2500);

    expect(typeof result, JSON.stringify(result)).toBe('string');
    const config = await liveConfig(lineId, serviceId);
    expect(Number(config.quantity)).toBe(7);
    expect(Number(config.custom_rate)).toBe(2500);
  }, 60_000);

  it.each(['standalone', 'batch'] as const)('requires both grants to attach and reprice an existing configuration through the %s action', async (path) => {
    const lineId = await insertLiveLine();
    await t('contract_lines').where({ contract_line_id: lineId }).update({ contract_line_type: 'Hourly' });
    const { serviceId } = await insertService('Configured labor');
    const { serviceId: freshServiceId } = await insertService('New labor');
    const { upsertPlanServiceHourlyConfiguration } = await import('@alga-psa/billing/actions/contractLineServiceConfigurationActions');
    const { applyContractLineServiceMembershipChanges } = await import('@alga-psa/billing/actions/contractLineServiceActions');

    authRef.user = asUser(CREATE_ONLY);
    const configId = await runWithTenant(tenantId, () =>
      upsertPlanServiceHourlyConfiguration(lineId, serviceId, { hourly_rate: 1200 }));
    expect(configId).toEqual(expect.any(String));

    const hourlyConfig = () => t('contract_line_service_hourly_configs').where({ config_id: configId }).first();
    const before = await liveConfig(lineId, serviceId);
    const hourlyBefore = await hourlyConfig();
    expect(Number(hourlyBefore.hourly_rate)).toBe(1200);
    expect(await liveMembership(lineId, serviceId)).toBeUndefined();

    const typeConfig = { hourly_rate: 300 };
    const attach = () => runWithTenant(tenantId, () => path === 'standalone'
      ? addServiceToContractLine(lineId, serviceId, 2, 300, 'Hourly', typeConfig)
      : applyContractLineServiceMembershipChanges(lineId, {
        removals: [],
        additions: [
          { serviceId: freshServiceId, configurationType: 'Hourly', typeConfig },
          { serviceId, quantity: 2, customRate: 300, configurationType: 'Hourly', typeConfig },
        ],
      }));
    expect(await attach()).toMatchObject({ permissionError: expect.stringContaining('billing:update') });
    expect(await liveConfig(lineId, serviceId)).toEqual(before);
    expect(await hourlyConfig()).toEqual(hourlyBefore);
    expect(await liveMembership(lineId, serviceId)).toBeUndefined();
    expect(await liveMembership(lineId, freshServiceId)).toBeUndefined();
    expect(await liveConfig(lineId, freshServiceId)).toBeUndefined();

    authRef.user = asUser(UPDATE_ONLY);
    expect(await attach()).toMatchObject({ permissionError: expect.stringContaining('billing:create') });
    expect(await hourlyConfig()).toEqual(hourlyBefore);
    expect(await liveMembership(lineId, serviceId)).toBeUndefined();

    authRef.user = asUser(BOTH);
    expect(await attach()).toBe(path === 'standalone' ? configId : true);
    expect(await liveMembership(lineId, serviceId)).toBeTruthy();
    expect(Number((await hourlyConfig()).hourly_rate)).toBe(300);
  });

  it('5. authorizeMembershipWrite names the service and permission, and never sees another tenant\'s line', async () => {
    const lineId = await insertLiveLine();
    const { serviceId, serviceName } = await insertService('Helper Subject');

    const noPerms = asUser(['billing:read']);
    await expect(
      db.transaction((trx) => authorizeMembershipWrite(trx, tenantId, noPerms as any, lineId, serviceId)),
    ).rejects.toThrow(new RegExp(`^Permission denied: billing:create required.*"${serviceName}"`));

    const createUser = asUser(CREATE_ONLY);
    await expect(
      db.transaction((trx) => authorizeMembershipWrite(trx, tenantId, createUser as any, lineId, serviceId)),
    ).resolves.toEqual({ membershipExists: false, configurationExists: false });

    // The same line id under another tenant is invisible: not found, not a classification.
    await expect(
      db.transaction((trx) => authorizeMembershipWrite(trx, otherTenantId, { ...createUser, tenant: otherTenantId } as any, lineId, serviceId)),
    ).rejects.toThrow(/not found/);
  }, 60_000);

  it('6. serializes concurrent adds on the line lock: the second sees the first\'s membership and never double-inserts', async () => {
    const lineId = await insertLiveLine();
    const { serviceId } = await insertService('Concurrent Add');
    const user = asUser(BOTH) as any;

    const first = await db.transaction();
    await addServiceToContractLineInTransaction(first, tenantId, user, lineId, serviceId, 1);

    let secondSettled = false;
    const second = db
      .transaction((trx) => authorizeMembershipWrite(trx, tenantId, user, lineId, serviceId))
      .finally(() => { secondSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(secondSettled, 'second transaction must wait on the line lock').toBe(false);

    await first.commit();
    await expect(second).resolves.toEqual({ membershipExists: true, configurationExists: true });

    const rows = await t('contract_line_services').where({ contract_line_id: lineId, service_id: serviceId });
    expect(rows).toHaveLength(1);
    const configs = await t('contract_line_service_configuration').where({ contract_line_id: lineId, service_id: serviceId });
    expect(configs).toHaveLength(1);
  }, 60_000);

  it('updates hourly rates without waiting on a second billing transaction', async () => {
    const { updateContractLineService } = await import('@alga-psa/billing/actions/contractLineServiceActions');
    const lineId = await insertLiveLine();
    await t('contract_lines').where({ contract_line_id: lineId }).update({ contract_line_type: 'Hourly' });
    const { serviceId } = await insertService('Hourly member');
    await runWithTenant(tenantId, () => asFullUser(async () => {
      const configId = await addServiceToContractLine(lineId, serviceId, 1, undefined, 'Hourly', { hourly_rate: 8000 });
      if (typeof configId !== 'string') throw new Error('Missing hourly configuration');
      expect(await updateContractLineService(lineId, serviceId, { typeConfig: { hourly_rate: 9500 } })).toBe(true);
      const hourly = await t('contract_line_service_hourly_configs').where({ config_id: configId }).first();
      expect(Number(hourly.hourly_rate)).toBe(9500);
    }));
  }, 60_000);

  it('checks the committed client when an attachment holds the billing lock', async () => {
    const { lockTenantBilling } = await import('@alga-psa/billing/lib/billing/billingMutationLock');
    const lineId = await insertLiveLine();
    const { serviceId } = await insertService('Scoped member');
    const { contract_id } = await t('contract_lines').where({ contract_line_id: lineId }).first();
    const clientId = uuidv4();
    await t('clients').insert({ tenant: tenantId, client_id: clientId, client_name: `Outside portfolio ${clientId}` });
    await t('contracts').where({ contract_id }).update({ owner_client_id: clientId });
    await t('contract_lines').where({ contract_line_id: lineId }).update({ contract_id: null });

    const attachment = await db.transaction();
    try {
      await lockTenantBilling(attachment, tenantId);
      await tenantDb(attachment, tenantId).table('contract_lines')
        .where({ contract_line_id: lineId }).update({ contract_id });

      // Release the attachment only once the editor reaches the lock. A scope
      // check before that point sees the old, unattached row.
      let reachedLock!: () => void;
      const waiting = new Promise<void>(resolve => { reachedLock = resolve; });
      const onQuery = ({ sql }: { sql: string }) => {
        if (sql.includes('pg_advisory_xact_lock')) reachedLock();
      };
      db.on('query', onQuery);
      try {
        const edit = asFullUser(() => addServiceToContractLine(lineId, serviceId, 1));
        await Promise.race([waiting, edit.then(() => { throw new Error('Edit bypassed lock'); })]);
        await attachment.commit();
        expect(permissionDenied(await edit)).toContain('outside your client scope');
        expect(await liveMembership(lineId, serviceId)).toBeUndefined();
        expect(await liveConfig(lineId, serviceId)).toBeUndefined();
      } finally {
        db.removeListener('query', onQuery);
      }
    } finally {
      if (!attachment.isCompleted()) await attachment.rollback();
    }
  }, 60_000);

  it.each(['mapping', 'contract'] as const)('rechecks the destination client when the %s attachment waits for an owner change', async (path) => {
    const actions = path === 'mapping'
      ? await import('@alga-psa/billing/actions/contractLineMappingActions')
      : await import('@alga-psa/billing/actions/contractActions');
    const destination = await t('contract_lines').where({ contract_line_id: await insertLiveLine() }).first();
    let sourceId: string;
    if (path === 'mapping') {
      sourceId = await insertLiveLine();
      await t('contract_lines').where({ contract_line_id: sourceId }).update({ contract_id: null });
    } else {
      sourceId = await insertTemplateLine();
    }
    const clientId = await insertClient();

    const result = await runBehindBillingLock(
      holder => tenantDb(holder, tenantId).table('contracts')
        .where({ contract_id: destination.contract_id }).update({ owner_client_id: clientId }),
      () => asFullUser(() => actions.addContractLine(destination.contract_id, sourceId)),
    );

    expect(permissionDenied(result)).toContain('outside your client scope');
    expect(result).not.toHaveProperty('clientBillingCycle');
    expect(await t('contract_lines').where({ contract_id: destination.contract_id }).pluck('contract_line_id'))
      .toEqual([destination.contract_line_id]);
  }, 60_000);

  it('copies a line with its services without waiting on its own billing lock', async () => {
    const lineId = await insertPricedLiveLine();
    const { serviceId } = await insertService('Copied through REST');
    await asFullUser(() => addServiceToContractLine(lineId, serviceId, 4, 1200));

    const copy = await runWithTenant(tenantId, () => restService().copyPlan({
      source_contract_line_id: lineId, new_contract_line_name: 'Copy', copy_services: true, copy_configurations: false,
    } as any, { tenant: tenantId, userId: authRef.user!.user_id } as any));

    expect(copy.contract_line_id).not.toBe(lineId);
    expect(await liveMembership(copy.contract_line_id, serviceId)).toBeTruthy();
    expect(Number((await liveConfig(copy.contract_line_id, serviceId)).quantity)).toBe(4);
  }, 60_000);

  describe('REST copy keeps how each service bills', () => {
    const copyLine = async (sourceId: string, modify_rates?: Record<string, number>) => {
      const copy = await runWithTenant(tenantId, () => restService().copyPlan({
        source_contract_line_id: sourceId, new_contract_line_name: 'Copy',
        copy_services: true, copy_configurations: true, modify_rates,
      } as any, { tenant: tenantId, userId: authRef.user!.user_id } as any));
      expect(copy.contract_line_id).not.toBe(sourceId);
      return copy;
    };
    const numbers = (rows: any[], ...columns: string[]) =>
      rows.map(row => columns.map(column => (row[column] === null ? null : Number(row[column]))));
    const day = (value: any) => db.raw('select ?::date::text as day', [value]).then(({ rows }: any) => rows[0].day);

    async function insertTypedLine(type: 'Usage' | 'Hourly' | 'Fixed', custom_rate: number | null = null) {
      const lineId = await insertPricedLiveLine();
      await t('contract_lines').where({ contract_line_id: lineId }).update({
        contract_line_type: type, custom_rate, rate_provenance: custom_rate === null ? 'inherited' : 'custom',
      });
      const { serviceId } = await insertService(`${type} copy`);
      const config_id = uuidv4();
      await t('contract_line_services').insert({ tenant: tenantId, contract_line_id: lineId, service_id: serviceId, quantity: 1 });
      await t('contract_line_service_configuration').insert({
        tenant: tenantId, config_id, contract_line_id: lineId, service_id: serviceId, configuration_type: type, quantity: 1,
      });
      return { lineId, serviceId, config_id };
    }

    async function insertUsageLine() {
      const line = await insertTypedLine('Usage');
      const { lineId, serviceId, config_id } = line;
      await t('contract_line_service_usage_config').insert({
        tenant: tenantId, config_id, unit_of_measure: 'GB', unit_code: 'E34', enable_tiered_pricing: true, minimum_usage: 100,
        measurement_mode: 'period_total', base_rate: 1000,
      });
      const tiers = [
        { min_quantity: 1, max_quantity: 100, rate: 900 },
        { min_quantity: 101, max_quantity: null, rate: 0.5 },
      ];
      for (const tier of tiers) {
        await t('contract_line_service_rate_tiers').insert({ tenant: tenantId, tier_id: uuidv4(), config_id, ...tier });
      }
      await t('usage_measurement_revisions').insert({
        tenant: tenantId, config_id, effective_period_start: '2027-03-01', measurement_mode: 'additive',
        pricing: JSON.stringify({ baseConfig: { custom_rate: null }, typeConfig: { minimum_usage: 50, base_rate: '1200.00' }, rateTiers: [{ ...tiers[0], rate: '800.00' }] }),
      });
      const bucket_id = uuidv4();
      await t('contract_line_buckets').insert({
        tenant: tenantId, bucket_id, contract_line_id: lineId, bucket_name: 'Included', total_minutes: 600,
        overage_rate: 300, allow_rollover: true, billing_period: 'monthly', covers_all_services: false,
      });
      await t('contract_line_bucket_services').insert({
        tenant: tenantId, bucket_id, service_id: serviceId, contract_line_id: lineId, burn_multiplier: 1.5,
      });
      return line;
    }

    it.each([
      ['unchanged', undefined, { base: 1000, tiers: [900, 0.5], overage: 300, revised: [1200, 800] }],
      ['with a rate change', { percentage_change: 10, fixed_adjustment: 5 }, { base: 1105, tiers: [995, 5.55], overage: 335, revised: [1325, 885] }],
    ] as const)('copies usage tiers, minimum, mode, allowance and dated prices %s', async (_name, change, expected) => {
      const source = await insertUsageLine();
      const copy = await copyLine(source.lineId, change as any);

      const config = await liveConfig(copy.contract_line_id, source.serviceId);
      expect(config).toMatchObject({ configuration_type: 'Usage', custom_rate: null });
      const usage = await t('contract_line_service_usage_config').where({ config_id: config.config_id }).first();
      expect(usage).toMatchObject({
        unit_of_measure: 'GB', enable_tiered_pricing: true, minimum_usage: 100, measurement_mode: 'period_total',
      });
      expect(Number(usage.base_rate)).toBe(expected.base);
      expect(numbers(
        await t('contract_line_service_rate_tiers').where({ config_id: config.config_id }).orderBy('min_quantity'),
        'min_quantity', 'max_quantity', 'rate',
      )).toEqual([[1, 100, expected.tiers[0]], [101, null, expected.tiers[1]]]);

      const [revision, ...others] = await t('usage_measurement_revisions').where({ config_id: config.config_id });
      expect(others).toHaveLength(0);
      expect(await day(revision.effective_period_start)).toBe('2027-03-01');
      expect(revision).toMatchObject({ measurement_mode: 'additive', pricing: { baseConfig: { custom_rate: null }, typeConfig: { minimum_usage: 50 } } });
      expect([Number(revision.pricing.typeConfig.base_rate), Number(revision.pricing.rateTiers[0].rate)]).toEqual(expected.revised);

      const [pool] = await t('contract_line_buckets').where({ contract_line_id: copy.contract_line_id });
      expect(pool).toMatchObject({ total_minutes: 600, allow_rollover: true });
      expect(Number(pool.overage_rate)).toBe(expected.overage);
      expect(numbers(await t('contract_line_bucket_services').where({ bucket_id: pool.bucket_id }), 'burn_multiplier')).toEqual([[1.5]]);
      // The source keeps its own prices.
      expect(numbers(await t('contract_line_service_rate_tiers').where({ config_id: source.config_id }).orderBy('min_quantity'), 'rate'))
        .toEqual([[900], [0.5]]);
    }, 60_000);

    const BY_LINE = [
      'contract_lines', 'contract_line_services', 'contract_line_service_configuration', 'contract_line_buckets',
      'contract_line_bucket_services', 'contract_line_prepaid_blocks', 'contract_pricing_schedules',
      'contract_line_unit_pricing_revisions',
    ];
    const BY_CONFIG = [
      'contract_line_service_fixed_config', 'contract_line_service_hourly_configs', 'contract_line_service_hourly_config',
      'contract_line_service_usage_config', 'contract_line_service_rate_tiers', 'contract_line_service_bucket_config',
      'user_type_rates', 'usage_measurement_revisions',
    ];
    const IDENTITY = new Set([
      'contract_line_id', 'contract_line_name', 'config_id', 'tier_id', 'rate_id', 'bucket_id', 'schedule_id',
      'revision_id', 'is_custom', 'created_at', 'updated_at',
    ]);
    /** Every stored pricing row of a line, without its own identity. */
    async function pricingOf(lineId: string) {
      const configIds = await t('contract_line_service_configuration').where({ contract_line_id: lineId }).pluck('config_id');
      const result: Record<string, string[]> = {};
      for (const table of [...BY_LINE, ...BY_CONFIG]) {
        const rows = BY_LINE.includes(table)
          ? await t(table).where({ contract_line_id: lineId })
          : await t(table).whereIn('config_id', configIds);
        if (rows.length === 0) continue;
        result[table] = rows.map((row: any) => JSON.stringify(
          Object.entries(row).filter(([column]) => !IDENTITY.has(column)).sort(([a], [b]) => a.localeCompare(b)),
        )).sort();
      }
      return result;
    }

    async function insertHourlyLine() {
      const line = await insertTypedLine('Hourly');
      await t('contract_lines').where({ contract_line_id: line.lineId }).update({ billing_timing: 'arrears' });
      const { config_id } = line;
      await t('contract_line_service_hourly_configs').insert({
        tenant: tenantId, config_id, hourly_rate: 15000, minimum_billable_time: 30, round_up_to_nearest: 5,
      });
      await t('contract_line_service_hourly_config').insert({
        tenant: tenantId, config_id, minimum_billable_time: 30, round_up_to_nearest: 5,
        enable_overtime: true, overtime_rate: 22500, overtime_threshold: 40, enable_after_hours_rate: true, after_hours_multiplier: 1.5,
      });
      await t('user_type_rates').insert({ tenant: tenantId, rate_id: uuidv4(), config_id, user_type: 'senior', rate: 20000 });
      return line;
    }

    const LINE_TYPES: Record<string, { insert: () => Promise<{ lineId: string }>; tables: string[] }> = {
      'usage with tiers and an allowance': {
        insert: async () => {
          const line = await insertUsageLine();
          await t('contract_lines').where({ contract_line_id: line.lineId }).update({ billing_timing: 'arrears' });
          return line;
        },
        tables: ['contract_line_service_usage_config', 'contract_line_service_rate_tiers', 'contract_line_buckets', 'contract_line_bucket_services', 'usage_measurement_revisions'],
      },
      hourly: {
        insert: insertHourlyLine,
        tables: ['contract_line_service_hourly_configs', 'contract_line_service_hourly_config', 'user_type_rates'],
      },
      'prepaid block': {
        insert: async () => {
          const line = await insertHourlyLine();
          await t('contract_line_prepaid_blocks').insert({
            tenant: tenantId, contract_line_id: line.lineId, sold_as_service_id: line.serviceId, block_minutes: 600, block_price: 90000,
          });
          return line;
        },
        tables: ['contract_line_prepaid_blocks', 'contract_line_service_hourly_configs'],
      },
      'fixed bundle': {
        insert: async () => {
          const line = await insertTypedLine('Fixed', 10000);
          await t('contract_line_service_fixed_config').insert({
            tenant: tenantId, config_id: line.config_id, pricing_basis: 'bundle', base_rate: 10000, base_rate_basis: 'share', rate_provenance: 'custom',
          });
          return line;
        },
        tables: ['contract_line_service_fixed_config'],
      },
      'fixed per unit': {
        insert: async () => {
          const line = await insertTypedLine('Fixed');
          await t('contract_line_service_fixed_config').insert({
            tenant: tenantId, config_id: line.config_id, pricing_basis: 'unit', base_rate: 2000, base_rate_basis: 'per_unit', rate_provenance: 'custom',
          });
          return line;
        },
        tables: ['contract_line_service_fixed_config'],
      },
      'legacy bucket service': {
        insert: async () => {
          const line = await insertTypedLine('Fixed');
          await t('contract_line_service_configuration').where({ config_id: line.config_id }).update({ configuration_type: 'Bucket' });
          await t('contract_line_service_bucket_config').insert({
            tenant: tenantId, config_id: line.config_id, total_minutes: 300, billing_period: 'monthly', overage_rate: 12000, allow_rollover: true,
          });
          return line;
        },
        tables: ['contract_line_service_bucket_config'],
      },
    };

    it.each(Object.keys(LINE_TYPES))('gives a copied line identical pricing: %s', async (type) => {
      const { insert, tables } = LINE_TYPES[type];
      const { lineId } = await insert();
      const before = await pricingOf(lineId);
      expect(Object.keys(before)).toEqual(expect.arrayContaining(tables));

      const copy = await copyLine(lineId);

      expect(await pricingOf(copy.contract_line_id)).toEqual(before);
      expect(await pricingOf(lineId)).toEqual(before);
    }, 60_000);

    it('copies hourly rates, rounding and user type overrides', async () => {
      const { lineId, serviceId, config_id } = await insertTypedLine('Hourly');
      await t('contract_line_service_hourly_configs').insert({
        tenant: tenantId, config_id, hourly_rate: 15000, minimum_billable_time: 30, round_up_to_nearest: 5,
      });
      await t('user_type_rates').insert({ tenant: tenantId, rate_id: uuidv4(), config_id, user_type: 'senior', rate: 20000 });

      const copy = await copyLine(lineId, { percentage_change: 10 });
      const { config_id: copied } = await liveConfig(copy.contract_line_id, serviceId);
      expect(numbers(await t('contract_line_service_hourly_configs').where({ config_id: copied }), 'hourly_rate', 'minimum_billable_time', 'round_up_to_nearest'))
        .toEqual([[16500, 30, 5]]);
      expect(numbers(await t('user_type_rates').where({ config_id: copied, user_type: 'senior' }), 'rate')).toEqual([[22000]]);
    }, 60_000);

    it('copies a fixed line rate, its seats, dated seat prices and pricing schedule', async () => {
      const { lineId, serviceId, config_id } = await insertTypedLine('Fixed', 10000);
      await t('contract_line_service_fixed_config').insert({
        tenant: tenantId, config_id, pricing_basis: 'unit', base_rate: 2000, base_rate_basis: 'per_unit', rate_provenance: 'custom',
      });
      await t('contract_line_unit_pricing_revisions').insert({
        tenant: tenantId, revision_id: uuidv4(), contract_line_id: lineId, service_id: serviceId, config_id,
        quantity: 7, unit_rate_cents: 2500, price_policy: 'override', version: 3, effective_period_start: '2027-02-01',
        mid_period_effective_date: '2027-01-15', idempotency_key: 'source-key',
      });
      const { contract_id } = await t('contract_lines').where({ contract_line_id: lineId }).first();
      await t('contract_pricing_schedules').insert({
        tenant: tenantId, schedule_id: uuidv4(), contract_id, contract_line_id: lineId, effective_date: '2027-06-01', custom_rate: 12000,
      });

      const copy = await copyLine(lineId, { percentage_change: 10 });
      expect(Number((copy as any).custom_rate)).toBe(11000);
      const config = await liveConfig(copy.contract_line_id, serviceId);
      expect(numbers(await t('contract_line_service_fixed_config').where({ config_id: config.config_id, pricing_basis: 'unit' }), 'base_rate')).toEqual([[2200]]);
      const [revision] = await t('contract_line_unit_pricing_revisions').where({ contract_line_id: copy.contract_line_id });
      expect(revision).toMatchObject({ config_id: config.config_id, quantity: 7, mid_period_effective_date: null, idempotency_key: null });
      expect([Number(revision.unit_rate_cents), await day(revision.effective_period_start)]).toEqual([2750, '2027-02-01']);
      const [schedule] = await t('contract_pricing_schedules').where({ contract_line_id: copy.contract_line_id });
      expect([Number(schedule.custom_rate), await day(schedule.effective_date)]).toEqual([13200, '2027-06-01']);
    }, 60_000);

    it('creates no line when a rate change would reduce a rate to zero', async () => {
      const { lineId } = await insertUsageLine();
      const { contract_id } = await t('contract_lines').where({ contract_line_id: lineId }).first();
      await expect(copyLine(lineId, { percentage_change: -100 })).rejects.toThrow(/zero or less/);
      expect(await t('contract_lines').where({ contract_id })).toHaveLength(1);
    }, 60_000);
  });

  it('rechecks the destination client when a REST assignment waits for an owner change', async () => {
    const { contract_id } = await t('contract_lines').where({ contract_line_id: await insertLiveLine() }).first();
    const sourceId = await insertLiveLine();
    await t('contract_lines').where({ contract_line_id: sourceId }).update({ contract_id: null });
    const clientId = await insertClient();
    // Template provenance is missing, so scope must be refused before that conflict.
    const client_contract_id = uuidv4();
    await t('client_contracts').insert({
      tenant: tenantId, client_contract_id, contract_id, client_id: clientId, start_date: '2026-12-01', is_active: false,
    });

    await expect(runBehindBillingLock(
      holder => tenantDb(holder, tenantId).table('contracts').where({ contract_id }).update({ owner_client_id: clientId }),
      () => runWithTenant(tenantId, () => restService().assignPlanToClient({
        client_id: clientId, client_contract_id, contract_line_id: sourceId, start_date: '2026-12-01',
      } as any, { tenant: tenantId, userId: authRef.user!.user_id } as any)),
    )).rejects.toThrow(/outside your client scope/);
  }, 60_000);

  it('decides line terms, fixed pricing and deletion from the row committed while they waited', async () => {
    const actions = await import('@alga-psa/billing/actions/contractLineAction');
    const line = (id: string) => t('contract_lines').where({ contract_line_id: id });
    const asHourly = (id: string) => (holder: Knex.Transaction) => tenantDb(holder, tenantId)
      .table('contract_lines').where({ contract_line_id: id }).update({ contract_line_type: 'Hourly', billing_timing: 'arrears' });
    const behind = <T>(change: (holder: Knex.Transaction) => Promise<unknown>, operation: () => Promise<T>) =>
      runBehindBillingLock(change, () => runWithTenant(tenantId, operation));
    authRef.user = asUser([...BOTH, 'billing:delete']);

    const termsId = await insertLiveLine();
    expect(await behind(asHourly(termsId), () => actions.upsertContractLineTerms(termsId, 'advance')))
      .toHaveProperty('actionError');
    expect(await line(termsId).first()).toMatchObject({ billing_timing: 'arrears' });

    const fixedId = await insertLiveLine();
    expect(await behind(asHourly(fixedId), () => actions.updateContractLineFixedConfig(fixedId, { base_rate: 900 })))
      .toHaveProperty('actionError');
    expect(await line(fixedId).first()).toMatchObject({ custom_rate: null });

    const deletedId = await insertLiveLine();
    const { contract_id } = await line(deletedId).first();
    await line(deletedId).update({ contract_id: null });
    expect(await behind(
      holder => tenantDb(holder, tenantId).table('contract_lines').where({ contract_line_id: deletedId }).update({ contract_id }),
      () => actions.deleteContractLine(deletedId),
    )).toMatchObject({ success: false, code: 'DEPENDENCIES_EXIST' });
    expect(await line(deletedId).first()).toBeTruthy();

    await line(deletedId).update({ contract_id: null });
    expect(await runWithTenant(tenantId, () => actions.deleteContractLine(deletedId))).toMatchObject({ success: true });
    expect(await line(deletedId).first()).toBeUndefined();
  }, 60_000);

  it('does not attribute usage that an invoice run billed while the assignment waited', async () => {
    const { assignContractLineToUnresolvedItem } = await import('@alga-psa/billing/actions/unresolvedChargeActions');
    const lineId = await insertLiveLine();
    const { serviceId } = await insertService('Unresolved usage');
    const usage_id = uuidv4();
    await t('usage_tracking').insert({
      tenant: tenantId, usage_id, client_id: await insertClient(), service_id: serviceId,
      usage_date: '2026-12-01', quantity: 1, invoiced: false,
    });

    const result = await runBehindBillingLock(
      holder => tenantDb(holder, tenantId).table('usage_tracking').where({ usage_id }).update({ invoiced: true }),
      () => asFullUser(() => assignContractLineToUnresolvedItem({ kind: 'usage_record', recordId: usage_id, contractLineId: lineId })),
    );

    expect(result).toHaveProperty('actionError', 'That item has already been invoiced.');
    expect(await t('usage_tracking').where({ usage_id }).first()).toMatchObject({ contract_line_id: null });
  }, 60_000);

  it('keeps a client whose usage was recorded while its deletion waited', async () => {
    const { ClientService } = await import('server/src/lib/api/services/ClientService');
    const service = new ClientService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
    vi.spyOn(service as any, 'assertClientInScope').mockResolvedValue(undefined);
    const clientId = await insertClient();
    const { contract_id } = await t('contract_lines').where({ contract_line_id: await insertLiveLine() }).first();
    await t('client_contracts').insert({
      tenant: tenantId, client_contract_id: uuidv4(), contract_id, client_id: clientId, start_date: '2026-12-01', is_active: false,
    });
    const { serviceId } = await insertService('Usage during deletion');

    // The usage row references the client, so a deletion that locked the client
    // before billing would deadlock here instead of waiting.
    await expect(runBehindBillingLock(
      holder => tenantDb(holder, tenantId).table('usage_tracking').insert({
        tenant: tenantId, usage_id: uuidv4(), client_id: clientId, service_id: serviceId,
        usage_date: '2026-12-01', quantity: 1, invoiced: false,
      }),
      () => runWithTenant(tenantId, () => service.delete(clientId, { tenant: tenantId, userId: authRef.user!.user_id } as any)),
    )).rejects.toThrow(/usage record/i);
    expect(await t('clients').where({ client_id: clientId }).first()).toBeTruthy();
  }, 60_000);

  it('lets a draft save finish before a waiting contract deletion touches its assignment', async () => {
    const { deleteContractWithEvents } = await import('@alga-psa/billing/lib/contractDeletion');
    const { contract_id } = await t('contract_lines').where({ contract_line_id: await insertLiveLine() }).first();
    const clientId = await insertClient();
    const assignment = { tenant: tenantId, contract_id, client_id: clientId, start_date: '2026-12-01', is_active: false };
    await t('client_contracts').insert({ ...assignment, client_contract_id: uuidv4() });

    // The holder repeats the wizard's order: billing lock, then replace the assignment.
    // Its lock_timeout fails the test if deletion already holds that row.
    await runBehindBillingLock(
      async holder => {
        const scoped = tenantDb(holder, tenantId);
        await scoped.table('client_contracts').where({ contract_id }).delete();
        await scoped.table('client_contracts').insert({ ...assignment, client_contract_id: uuidv4() });
      },
      () => runWithTenant(tenantId, () => deleteContractWithEvents(db, tenantId, contract_id, authRef.user!.user_id)),
    );
    for (const table of ['client_contracts', 'contract_lines', 'contracts']) {
      expect(await t(table).where({ contract_id })).toHaveLength(0);
    }
  }, 60_000);

  it('keeps standalone and live editor writes independent when a template shares the live ID', async () => {
    const lineId = await insertPricedLiveLine();
    const { serviceId } = await insertService('Shared identity');
    const membership = await import('@alga-psa/billing/lib/billing/contractLineMembership');
    const { lockTenantBilling } = await import('@alga-psa/billing/lib/billing/billingMutationLock');
    await insertTemplateLine(lineId);
    const editor = await db.transaction();
    const standalone = await db.transaction();
    try {
      await editor.raw("SET LOCAL lock_timeout = '2s'");
      await standalone.raw("SET LOCAL lock_timeout = '2s'");
      await lockTenantBilling(editor, tenantId);
      await tenantDb(editor, tenantId).table('contract_lines')
        .where({ contract_line_id: lineId }).forUpdate().first();
      // Neither side may need the line held by the other transaction.
      await addServiceToContractLineInTransaction(standalone, tenantId, asUser(CREATE_ONLY) as any, lineId, serviceId, 2, 1000);
      await membership.applyContractLineServiceMembershipChangesInTransaction(
        editor, tenantId, asUser(CREATE_ONLY) as any, lineId,
        { additions: [{ serviceId, quantity: 3, customRate: 900, configurationType: 'Fixed' }], removals: [] }, 'live',
      );
      await standalone.commit();
      await editor.commit();
    } finally {
      if (!standalone.isCompleted()) await standalone.rollback();
      if (!editor.isCompleted()) await editor.rollback();
    }
    expect(Number((await templateConfig(lineId, serviceId)).quantity)).toBe(2);
    expect(Number((await liveConfig(lineId, serviceId)).quantity)).toBe(3);
    await db.transaction(trx => membership.applyContractLineServiceMembershipChangesInTransaction(
      trx, tenantId, asUser([...BOTH, 'billing:delete']) as any, lineId, { additions: [], removals: [serviceId] }, 'live',
    ));
    expect(await liveMembership(lineId, serviceId)).toBeUndefined();
    // A missing live membership cannot give create-only access to an existing template one.
    await expect(db.transaction(trx => addServiceToContractLineInTransaction(
      trx, tenantId, asUser(CREATE_ONLY) as any, lineId, serviceId, 5, 500,
    ))).rejects.toThrow(/billing:update/);
    expect(Number((await templateConfig(lineId, serviceId)).quantity)).toBe(2);
  }, 60_000);

  it('loads and saves the live line when a committed snapshot already contains the service', async () => {
    const { getContractLineServicesWithConfigurations } = await import('@alga-psa/billing/actions/contractLineServiceActions');
    const { getContractLineEditVersion, saveContractLineEdit } = await import('@alga-psa/billing/actions/contractLineSaveAction');
    const lineId = await insertLiveLine();
    const { serviceId } = await insertService('Snapshot member');
    await insertTemplateLine(lineId);
    authRef.user = asUser(BOTH);
    const snapshotId = await addServiceToContractLine(lineId, serviceId, 2, 1000);
    expect(typeof snapshotId).toBe('string');
    const snapshot = () => t('contract_template_lines').where({ template_line_id: lineId }).first();
    const before = await snapshot();
    const beforeConfig = await templateConfig(lineId, serviceId);
    expect(await getContractLineServicesWithConfigurations(lineId, 'live')).toEqual([]);

    const version = await getContractLineEditVersion(lineId);
    if (typeof version !== 'string') throw new Error('Missing live edit version');
    const saved = await runWithTenant(tenantId, () => saveContractLineEdit(lineId, {
      expected_version: version,
      line: { invoice_line_description: 'Live invoice text' },
      members: [{ service_id: serviceId, configuration_type: 'Fixed', quantity: 3, custom_rate: 900 }],
      added_service_ids: [serviceId], removed_service_ids: [], removed_config_ids: [], bucket_overlays: [],
    }));
    expect(saved).toMatchObject({ status: 'saved', line: { invoice_line_description: 'Live invoice text' } });
    const live = await liveConfig(lineId, serviceId);
    expect(live.config_id).not.toBe(snapshotId);
    expect(await getContractLineServicesWithConfigurations(lineId, 'live')).toMatchObject([
      { configuration: { config_id: live.config_id, quantity: 3 } },
    ]);
    expect(await snapshot()).toEqual(before);
    expect(await templateConfig(lineId, serviceId)).toEqual(beforeConfig);
  }, 60_000);

  it('refuses to read line pricing for a client outside the reader\'s scope', async () => {
    const { getContractLineServicesWithConfigurations } = await import('@alga-psa/billing/actions/contractLineServiceActions');
    const lineId = await insertLiveLine();
    const { contract_id } = await t('contract_lines').where({ contract_line_id: lineId }).first('contract_id');
    expect(await asFullUser(() => getContractLineServicesWithConfigurations(lineId, 'live', '2026-12-01'))).toEqual([]);
    await t('contracts').where({ contract_id }).update({ owner_client_id: await insertClient() });
    expect(permissionDenied(
      await asFullUser(() => getContractLineServicesWithConfigurations(lineId, 'live', '2026-12-01')),
    )).toContain('outside your client scope');
  }, 60_000);

  it('deletes only the snapshot when it copied live line and configuration IDs', async () => {
    const { default: templates } = await import('@alga-psa/billing/models/contractTemplate');
    const lineId = await insertPricedLiveLine();
    const { serviceId } = await insertService('Copied member');
    const configId = await asFullUser(() => addServiceToContractLine(lineId, serviceId, 4, 1200));
    if (typeof configId !== 'string') throw new Error('Missing source configuration');
    const member = { tenant: tenantId, service_id: serviceId };
    await t('contract_line_service_defaults').insert({ ...member, contract_line_id: lineId });
    await insertTemplateLine(lineId);
    const line = { template_line_id: lineId };
    const { template_id } = await t('contract_template_lines').where(line).first();
    await t('contract_template_line_services').insert({ ...member, ...line });
    await t('contract_template_line_service_configuration').insert({
      ...member, ...line, config_id: configId, configuration_type: 'Fixed',
    });
    await t('contract_template_line_service_fixed_config').insert({ tenant: tenantId, config_id: configId, base_rate: 1200 });
    const source = () => Promise.all([
      t('contract_lines').where({ contract_line_id: lineId }).first(),
      liveMembership(lineId, serviceId), liveConfig(lineId, serviceId),
      t('contract_line_service_fixed_config').where({ config_id: configId }).first(),
      t('contract_line_service_defaults').where({ contract_line_id: lineId }).first(),
    ]);
    const original = await source();
    for (const row of original) expect(row).toBeDefined();
    await templates.delete(template_id, tenantId);
    expect(await t('contract_templates').where({ template_id }).first()).toBeUndefined();
    expect(await t('contract_template_lines').where(line).first()).toBeUndefined();
    expect(await templateConfig(lineId, serviceId)).toBeUndefined();
    expect(await source()).toEqual(original);
  }, 60_000);

  it('takes the billing lock before the live line lock for ordinary edits and associations', async () => {
    const { updateContractLineInTransaction } = await import('@alga-psa/billing/lib/billing/contractLineUpdate');
    const { assertContractLineMutationAuthorized } = await import('@alga-psa/billing/lib/billing/contractAuthorization');
    const lineId = await insertLiveLine();
    const { contract_id } = await t('contract_lines').where({ contract_line_id: lineId }).first();
    for (const edit of [
      (trx: Knex.Transaction) => updateContractLineInTransaction(trx, tenantId, lineId, { invoice_line_description: 'Edit' }),
      (trx: Knex.Transaction) => assertContractLineMutationAuthorized(trx, asUser(BOTH) as any, tenantId, contract_id, lineId),
    ]) {
      const sql: string[] = [];
      await runWithTenant(tenantId, () => db.transaction(async trx => {
        trx.on('query', query => sql.push(query.sql));
        await edit(trx);
      }));
      const billing = sql.findIndex(statement => statement.includes('pg_advisory_xact_lock'));
      expect(billing).toBeGreaterThanOrEqual(0);
      expect(sql.findIndex(statement => /contract_lines.*for update/i.test(statement))).toBeGreaterThan(billing);
    }
  }, 60_000);

  it('resolves live and template ownership and gives foreign and missing ids the same refusal', async () => {
    const { assertContractLineMutationById } = await import('@alga-psa/billing/lib/billing/contractAuthorization');
    const live = await insertLiveLine();
    const template = await insertTemplateLine();
    const actor = asUser(UPDATE_ONLY) as any;
    const foreignLineId = uuidv4();
    await tenantDb(db, otherTenantId).table('contract_lines').insert({
      tenant: otherTenantId, contract_line_id: foreignLineId, contract_line_name: 'Other tenant',
      contract_line_type: 'Fixed', billing_frequency: 'monthly',
    });
    const authorize = (id: string, user = actor) => db.transaction((trx) =>
      assertContractLineMutationById(trx, user, tenantId, id, 'update'));
    await expect(authorize(live)).resolves.toMatchObject({ kind: 'live' });
    await expect(authorize(template)).resolves.toMatchObject({ kind: 'template' });
    for (const id of [uuidv4(), foreignLineId]) {
      await expect(authorize(id)).rejects.toThrow('Contract line not found.');
    }
    await expect(authorize(live, { ...actor, user_type: 'client' })).rejects.toThrow('Permission denied');
  });

  it('refuses client rate and configuration writes and preserves their rows', async () => {
    const lineId = await insertLiveLine();
    const { serviceId } = await insertService('Protected service');
    // A bundled service may only carry a custom rate on a line that has its own price.
    await t('contract_lines').where({ contract_line_id: lineId }).update({ custom_rate: 1500 });
    await asFullUser(() => addServiceToContractLine(lineId, serviceId, 1, 1500));
    const { updateContractLine } = await import('@alga-psa/billing/actions/contractLineAction');
    const { updateContractLineService, removeServiceFromContractLine } = await import('@alga-psa/billing/actions/contractLineServiceActions');
    const configs = await import('@alga-psa/billing/actions/contractLineServiceConfigurationActions');
    const config = await liveConfig(lineId, serviceId);
    const snapshot = async () => [
      await t('contract_lines').where({ contract_line_id: lineId }).first(),
      await liveMembership(lineId, serviceId),
      await liveConfig(lineId, serviceId),
      await t('contract_line_service_fixed_config').where({ config_id: config.config_id }).first(),
      await t('contract_line_service_rate_tiers').where({ config_id: config.config_id }).select(),
    ];
    const before = await snapshot();
    authRef.user = { ...asUser([...BOTH, 'billing:delete']), user_type: 'client' };
    for (const result of [
      await updateContractLine(lineId, { custom_rate: 100 }),
      await updateContractLineService(lineId, serviceId, { quantity: 9, customRate: 100 }),
      await removeServiceFromContractLine(lineId, serviceId),
      await configs.updateConfiguration(config.config_id, { quantity: 7 }),
      await configs.deleteConfiguration(config.config_id),
    ]) expect(result).toHaveProperty('permissionError');
    expect(await snapshot()).toEqual(before);

    authRef.user = asUser(['billing:update']);
    expect(await updateContractLineService(lineId, serviceId, { quantity: 2, customRate: 1400 })).toBe(true);
    expect(Number((await liveConfig(lineId, serviceId)).quantity)).toBe(2);
  });

  it.each(['usage', 'hourly', 'bucket'] as const)('classifies %s upserts from committed configuration state', async (kind) => {
    const lineId = await insertLiveLine();
    await t('contract_lines').where({ contract_line_id: lineId }).update({
      contract_line_type: kind === 'usage' ? 'Usage' : 'Hourly',
    });
    const { serviceId } = await insertService(`New ${kind} configuration`);
    const { serviceId: freshServiceId } = await insertService(`Second ${kind} configuration`);
    const configs = await import('@alga-psa/billing/actions/contractLineServiceConfigurationActions');
    const upsert = (id: string, rate: number) => runWithTenant(tenantId, async () => {
      if (kind === 'usage') return configs.upsertPlanServiceConfiguration({
        contractLineId: lineId,
        serviceId: id,
        base_rate: rate,
        measurement_mode: rate === 2000 ? 'period_total' : undefined,
        enable_tiered_pricing: true,
        tiers: [{ min_quantity: 1, rate }],
      });
      if (kind === 'hourly') return configs.upsertPlanServiceHourlyConfiguration(lineId, id, { hourly_rate: rate });
      return configs.upsertPlanServiceBucketConfigurationAction(lineId, id, { total_minutes: 60, overage_rate: rate });
    });
    const lineConfigs = () => t('contract_line_service_configuration')
      .where({ contract_line_id: lineId }).select('config_id');
    const snapshot = async () => {
      if (kind === 'bucket') return t('contract_line_buckets').where({ contract_line_id: lineId }).select();
      const configs = await t(kind === 'usage' ? 'contract_line_service_usage_config' : 'contract_line_service_hourly_configs')
        .whereIn('config_id', lineConfigs()).select();
      if (kind !== 'usage') return configs;
      const tiers = await t('contract_line_service_rate_tiers').whereIn('config_id', lineConfigs()).select();
      return configs.map((config) => ({ ...config, tiers: tiers.filter((tier) => tier.config_id === config.config_id) }));
    };

    authRef.user = asUser(['billing:create']);
    const created = await upsert(serviceId, 1000);
    expect(created).toEqual(kind === 'bucket' ? { configId: expect.any(String) } : expect.any(String));
    const before = await snapshot();
    expect(before).toHaveLength(1);
    expect(await upsert(serviceId, 2000)).toHaveProperty('permissionError');
    expect(await snapshot()).toEqual(before);

    authRef.user = asUser(['billing:update']);
    expect(await upsert(freshServiceId, 2000)).toHaveProperty('permissionError');
    expect(await snapshot()).toEqual(before);
    expect(await upsert(serviceId, 3000)).not.toHaveProperty('permissionError');
    expect(await snapshot()).not.toEqual(before);
  });

  it('classifies replacement of stored user-type rates under the live line lock', async () => {
    const lineId = await insertLiveLine();
    await t('contract_lines').where({ contract_line_id: lineId }).update({ contract_line_type: 'Hourly' });
    const { serviceId } = await insertService('Tiered labor');
    const { serviceId: secondService } = await insertService('Other labor');
    const configs = await import('@alga-psa/billing/actions/contractLineServiceConfigurationActions');
    authRef.user = asUser(['billing:create']);
    const create = (id: string) => runWithTenant(tenantId, () =>
      configs.upsertPlanServiceHourlyConfiguration(lineId, id, { hourly_rate: 1250 }));
    const configId = await create(serviceId) as string;
    const secondConfig = await create(secondService) as string;
    expect(configId).toEqual(expect.any(String));
    expect(secondConfig).toEqual(expect.any(String));
    const snapshot = () => t('user_type_rates').where({ config_id: configId }).select();
    const rate = { user_type: 'internal', rate: 8000 } as any;
    const setRates = (id: string, rates: typeof rate[]) => runWithTenant(tenantId, () =>
      configs.upsertUserTypeRatesForConfig(id, rates));
    expect(await setRates(configId, [rate])).toBeUndefined();
    const before = await snapshot();
    expect(before).toHaveLength(1);
    expect(await setRates(configId, [])).toHaveProperty('permissionError');
    expect(await snapshot()).toEqual(before);
    authRef.user = asUser(['billing:update']);
    expect(await setRates(secondConfig, [rate])).toHaveProperty('permissionError');
    expect(await setRates(configId, [])).toBeUndefined();
    expect(await snapshot()).toEqual([]);
  });

  it('7. template line: a create-only user cannot rewrite an existing template configuration', async () => {
    const lineId = await insertTemplateLine();
    const { serviceId, serviceName } = await insertService('Template Member');
    const seeded = await asFullUser(() => addServiceToContractLine(lineId, serviceId, 2, 1000));
    expect(typeof seeded, JSON.stringify(seeded)).toBe('string');
    const before = await templateConfig(lineId, serviceId);
    const membershipBefore = await t('contract_template_line_services')
      .where({ template_line_id: lineId, service_id: serviceId }).first();
    expect(Number(before.quantity)).toBe(2);

    authRef.user = asUser(CREATE_ONLY);
    const result = await addServiceToContractLine(lineId, serviceId, 50, 1);

    const denied = permissionDenied(result);
    expect(denied, JSON.stringify(result)).toMatch(/^Permission denied:/);
    expect(denied).toContain('billing:update');
    expect(denied).toContain(serviceName);
    expect(await templateConfig(lineId, serviceId)).toEqual(before);
    expect(await t('contract_template_line_services')
      .where({ template_line_id: lineId, service_id: serviceId }).first()).toEqual(membershipBefore);
  }, 60_000);

  it('8. template line: create-only may attach a new service, update-only may reprice it, and neither crosses over', async () => {
    const lineId = await insertTemplateLine();
    const { serviceId } = await insertService('Template Flow');

    authRef.user = asUser(UPDATE_ONLY);
    expect(permissionDenied(await addServiceToContractLine(lineId, serviceId, 1))).toContain('billing:create');
    expect(await templateConfig(lineId, serviceId)).toBeUndefined();

    authRef.user = asUser(CREATE_ONLY);
    expect(typeof await addServiceToContractLine(lineId, serviceId, 1)).toBe('string');

    authRef.user = asUser(UPDATE_ONLY);
    expect(typeof await addServiceToContractLine(lineId, serviceId, 4, 900)).toBe('string');
    const config = await templateConfig(lineId, serviceId);
    expect(Number(config.quantity)).toBe(4);
    expect(Number(config.custom_rate)).toBe(900);
  }, 60_000);
});

async function ensureTenant(connection: Knex, name: string): Promise<string> {
  const existing = await tenantDb(connection, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture reads tenant rows')
    .where({ client_name: name })
    .first<{ tenant: string }>('tenant');
  if (existing?.tenant) return existing.tenant;
  const newTenantId = uuidv4();
  await tenantDb(connection, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates tenant rows')
    .insert({
      tenant: newTenantId,
      client_name: name,
      email: `${newTenantId.slice(0, 8)}@membership-authz.test.co`,
      created_at: connection.fn.now(),
      updated_at: connection.fn.now(),
    });
  return newTenantId;
}
