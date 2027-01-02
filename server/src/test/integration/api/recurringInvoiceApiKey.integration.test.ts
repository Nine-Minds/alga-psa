import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { TestContext } from '../../../../test-utils/testContext';
import {
  assignServiceTaxRate,
  createFixedPlanAssignment,
  createTestService,
  ensureClientPlanBundlesTable,
  ensureDefaultBillingSettings,
  setupClientTaxConfiguration,
} from '../../../../test-utils/billingTestHelpers';
import { seedBillingCycle } from '../../../../test-utils/billingProfileTestHelpers';
import { buildClientCadenceDueSelectionInput } from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import { findUserByIdForApi } from '@alga-psa/users/actions';

// Use REAL @alga-psa/auth (withAuth + runWithApiKeyUser + getCurrentUserWithRevocationCheck)
// while forcing NextAuth getServerSession to return null — proving API-key requests
// succeed without any interactive session.
vi.mock('next-auth', () => ({
  default: () => ({
    auth: vi.fn(async () => null),
    handlers: {},
    signIn: vi.fn(),
    signOut: vi.fn(),
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock('next-auth/next', () => ({
  getServerSession: vi.fn(async () => null),
}));

const servicePrincipalUserIds = vi.hoisted(() => new Set<string>());

// Wrap findUserByIdForApi so seeded service-principal users present as
// user_type: 'service' even on CE test DBs whose users_user_type_check
// constraint only permits 'internal'/'client'.
vi.mock('@alga-psa/users/actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/users/actions')>();
  return {
    ...actual,
    findUserByIdForApi: vi.fn(async (userId: string, tenantId: string) => {
      const user = await actual.findUserByIdForApi(userId, tenantId);
      if (user && servicePrincipalUserIds.has(userId)) {
        return { ...user, user_type: 'service' };
      }
      return user;
    }),
  };
});

// Approve service-principal keys in CE vitest while exercising the real
// buildAuthenticatedApiContext, delegated principal (viaPrincipalUserId) resolution, and DB RBAC checks.
vi.mock('@product/service-principals/entry', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    servicePrincipalKeyGate: vi.fn(async (owner: { user_id?: string; user_type?: string; is_inactive?: boolean }) =>
      (owner?.user_type === 'service' || (owner?.user_id ? servicePrincipalUserIds.has(owner.user_id) : false))
      && !owner?.is_inactive,
    ),
    resolveServicePrincipalApiContext: vi.fn(async (
      keyRecord: { tenant: string; user_id: string; api_key_id?: string },
      owner: { user_id: string; user_type?: string | null },
      req?: Request,
    ) => {
      const isServicePrincipal =
        owner?.user_type === 'service' || servicePrincipalUserIds.has(keyRecord.user_id);
      if (!isServicePrincipal || owner.user_id !== keyRecord.user_id) {
        return null;
      }
      const delegatedUserId = req?.headers.get('x-test-delegated-user-id')?.trim() || null;
      let effectiveUser: unknown = owner;
      let effectiveUserId = keyRecord.user_id;
      let viaPrincipalUserId: string | null = null;
      if (delegatedUserId) {
        const target = await findUserByIdForApi(delegatedUserId, keyRecord.tenant);
        if (!target || target.user_type !== 'internal') {
          throw Object.assign(new Error('Invalid delegation target'), { statusCode: 422, code: 'DELEGATION_INVALID_TARGET' });
        }
        effectiveUser = target;
        effectiveUserId = target.user_id;
        viaPrincipalUserId = keyRecord.user_id;
      }
      return {
        tenant: keyRecord.tenant,
        user: effectiveUser,
        userId: effectiveUserId,
        viaPrincipalUserId,
        kind: 'service_principal',
        apiKeyId: keyRecord.api_key_id,
      };
    }),
    mapServicePrincipalError: (err: unknown) => err,
  };
});

// Stub Redis / event bus / rate limiters (not under test here).
vi.mock('../../../lib/eventBus/publishers', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    publishEvent: vi.fn().mockResolvedValue(undefined),
    publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
    publishUnregisteredEventType: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock('../../../lib/api/rateLimit/enforce', () => ({
  enforceApiRateLimit: vi.fn(async () => undefined),
}));
vi.mock('@/lib/productAccess', () => ({
  getTenantProduct: vi.fn(async () => 'psa'),
}));
vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRedisStreamClient: () => ({ publishEvent: vi.fn() }),
  toStreamEvent: (event: unknown) => event,
}));
vi.mock('@alga-psa/workflows/persistence', () => ({ WorkflowEventModel: { create: vi.fn() } }));
vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: { capture: vi.fn(), identify: vi.fn(), trackPerformance: vi.fn(), getClient: () => null },
}));

// Route tenant DB connections to TestContext.db so every real query (API key
// lookup, RBAC, recurring preview/generation) runs on the isolated test DB.
const dbState = vi.hoisted(() => ({
  db: null as any,
  tenantId: '' as string,
}));

vi.mock('../../../lib/db/db', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getConnection: vi.fn(async () => dbState.db),
    getMasterKnex: vi.fn(async () => dbState.db),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    getConnection: vi.fn(async () => dbState.db),
    createTenantKnex: vi.fn(async () => ({
      knex: dbState.db,
      tenant: actual.getCurrentTenant() || dbState.tenantId,
    })),
    withTransaction: vi.fn(async (knexOrTrx: any, cb: (trx: any) => Promise<unknown>) => {
      if (typeof knexOrTrx?.isTransaction === 'boolean' && knexOrTrx.isTransaction) {
        return cb(knexOrTrx);
      }
      return knexOrTrx.transaction((trx: any) => cb(trx));
    }),
  };
});

import { ApiInvoiceController } from '@/lib/api/controllers/ApiInvoiceController';
import { InvoiceService } from '@/lib/api/services/InvoiceService';

const { beforeAll: setupContext, beforeEach: resetContext, afterEach: rollbackContext, afterAll: cleanupContext } =
  TestContext.createHelpers();

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function createRoleWithPermissions(
  context: TestContext,
  roleName: string,
  pairs: Array<{ resource: string; action: string }>,
): Promise<string> {
  const roleId = uuidv4();
  await context.db('roles').insert({
    tenant: context.tenantId,
    role_id: roleId,
    role_name: roleName,
    description: `Test role ${roleName}`,
    msp: true,
    client: false,
  });

  for (const { resource, action } of pairs) {
    let perm = await context.db('permissions')
      .where({ tenant: context.tenantId, resource, action })
      .first('permission_id');
    if (!perm) {
      const permissionId = uuidv4();
      await context.db('permissions').insert({
        tenant: context.tenantId,
        permission_id: permissionId,
        resource,
        action,
        description: `${resource}:${action}`,
      });
      perm = { permission_id: permissionId };
    }
    await context.db('role_permissions').insert({
      tenant: context.tenantId,
      role_id: roleId,
      permission_id: perm.permission_id,
    });
  }
  return roleId;
}

async function seedPrincipalWithApiKey(
  context: TestContext,
  opts: {
    userType: 'service' | 'internal';
    emailPrefix: string;
    roleId: string;
  },
): Promise<{ userId: string; plaintextKey: string }> {
  const userId = uuidv4();
  const plaintextKey = `alga_test_${uuidv4().replace(/-/g, '')}`;
  if (opts.userType === 'service') {
    servicePrincipalUserIds.add(userId);
  }

  // CE test DB constraint `users_user_type_check` permits 'internal'/'client'
  // (EE widens it for 'service'). Store 'internal' so the test runs on both CE
  // and EE test DBs while `servicePrincipalUserIds` routes the principal through
  // the service-principal boundary context builder.
  await context.db('users').insert({
    tenant: context.tenantId,
    user_id: userId,
    username: `${opts.emailPrefix}-${userId.slice(0, 8)}`,
    email: `${opts.emailPrefix}-${userId.slice(0, 8)}@example.com`,
    first_name: opts.emailPrefix,
    last_name: 'Principal',
    hashed_password: 'not-used',
    user_type: 'internal',
    is_inactive: false,
  });

  await context.db('user_roles').insert({
    tenant: context.tenantId,
    user_id: userId,
    role_id: opts.roleId,
  });

  await context.db('api_keys').insert({
    tenant: context.tenantId,
    api_key_id: uuidv4(),
    api_key: sha256(plaintextKey),
    user_id: userId,
    description: `Key for ${opts.emailPrefix}`,
    active: true,
    purpose: 'api',
    usage_count: 0,
  });

  return { userId, plaintextKey };
}

async function seedMonthlyRecurringContractWindow(context: TestContext) {
  await ensureDefaultBillingSettings(context);
  await ensureClientPlanBundlesTable(context);

  const existingNumber = await context.db('next_number')
    .where({ tenant: context.tenantId, entity_type: 'INVOICE' })
    .first();
  if (!existingNumber) {
    await context.db('next_number').insert({
      tenant: context.tenantId,
      entity_type: 'INVOICE',
      prefix: 'INV-',
      last_number: 0,
      initial_value: 1,
      padding_length: 6,
    });
  }

  await context.db('clients')
    .where({ tenant: context.tenantId, client_id: context.clientId })
    .update({
      billing_cycle: 'monthly',
      billing_email: 'billing@techsquad-test.example',
      region_code: 'US-NY',
      is_tax_exempt: false,
    });

  await setupClientTaxConfiguration(context, {
    regionCode: 'US-NY',
    regionName: 'New York',
    description: 'NY Zero Tax',
    startDate: '2023-01-01T00:00:00.000Z',
    taxPercentage: 0,
  });
  await assignServiceTaxRate(context, '*', 'US-NY', { onlyUnset: true });

  await seedBillingCycle(context.db, context.tenantId, {
    billing_cycle_id: uuidv4(),
    tenant: context.tenantId,
    client_id: context.clientId,
    billing_cycle: 'monthly',
    effective_date: '2026-03-01',
    period_start_date: '2026-03-01',
    period_end_date: '2026-04-01',
    is_active: true,
    created_at: new Date(),
    updated_at: new Date(),
  });

  const serviceId = await createTestService(context, {
    service_name: 'Managed Endpoint Bundle',
    billing_method: 'fixed',
    default_rate: 15000,
    tax_region: 'US-NY',
  });

  const assignment = await createFixedPlanAssignment(context, serviceId, {
    planName: 'Monthly Retainer',
    billingTiming: 'advance',
    baseRateCents: 15000,
    startDate: '2026-03-01',
    enableProration: false,
    billingCycleAlignment: 'start',
    materializeServicePeriods: true,
  });

  const period = await context.db('recurring_service_periods')
    .where({ tenant: context.tenantId, obligation_id: assignment.contractLineId })
    .whereNotIn('lifecycle_state', ['superseded', 'archived'])
    .orderBy('service_period_start')
    .first();

  expect(period).toBeTruthy();

  const selectorInput = buildClientCadenceDueSelectionInput({
    clientId: context.clientId,
    scheduleKey: period.schedule_key,
    periodKey: period.period_key,
    windowStart: '2026-03-01',
    windowEnd: '2026-04-01',
  });

  return { selectorInput, contractId: assignment.contractId, contractLineId: assignment.contractLineId };
}

describe('Recurring invoice preview & generate with service-principal API keys (real Postgres, no session)', () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupContext({ runSeeds: false });
    // The service checks permissions itself, so it must read the test's transaction.
    vi.spyOn(InvoiceService.prototype as any, 'getKnex')
      .mockImplementation(async () => ({ knex: dbState.db, tenant: dbState.tenantId }));
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    dbState.db = context.db;
    dbState.tenantId = context.tenantId;
  }, 30000);

  afterEach(async () => {
    servicePrincipalUserIds.clear();
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 120000);

  it('previews (200) and generates (201) a recurring invoice for an authorized service-principal API key without a session', async () => {
    const { selectorInput } = await seedMonthlyRecurringContractWindow(context);
    const billingRoleId = await createRoleWithPermissions(context, 'Automation Billing', [
      { resource: 'invoice', action: 'create' },
      { resource: 'invoice', action: 'generate' },
      { resource: 'invoice', action: 'read' },
    ]);
    const servicePrincipal = await seedPrincipalWithApiKey(context, {
      userType: 'service',
      emailPrefix: 'n8n-billing',
      roleId: billingRoleId,
    });

    const controller = new ApiInvoiceController();

    const previewReq = new NextRequest('http://localhost/api/v1/invoices/preview', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': servicePrincipal.plaintextKey,
        'x-tenant-id': context.tenantId,
      },
      body: JSON.stringify({ selector_input: selectorInput }),
    });
    const previewRes = await controller.previewRecurringInvoice()(previewReq);
    const previewBody = await previewRes.json();

    expect(previewRes.status).toBe(200);
    expect(previewBody.data?.success).toBe(true);
    expect(previewBody.data?.data).toBeTruthy();

    const generateReq = new NextRequest('http://localhost/api/v1/invoices/generate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': servicePrincipal.plaintextKey,
        'x-tenant-id': context.tenantId,
      },
      body: JSON.stringify({ selector_input: selectorInput }),
    });
    const generateRes = await controller.generateRecurringInvoice()(generateReq);
    const generateBody = await generateRes.json();

    expect(generateRes.status).toBe(201);
    expect(generateBody.data?.invoice_id || generateBody.data?.id).toBeTruthy();
  }, 60000);

  it('returns 403 FORBIDDEN on both preview and generate for invoice:read-only keys and unpermitted delegated principals', async () => {
    const { selectorInput } = await seedMonthlyRecurringContractWindow(context);

    const readOnlyRoleId = await createRoleWithPermissions(context, 'Invoice Reader', [
      { resource: 'invoice', action: 'read' },
    ]);
    const fullBillingRoleId = await createRoleWithPermissions(context, 'Finance Admin', [
      { resource: 'invoice', action: 'create' },
      { resource: 'invoice', action: 'generate' },
      { resource: 'invoice', action: 'read' },
    ]);

    const readOnlyPrincipal = await seedPrincipalWithApiKey(context, {
      userType: 'service',
      emailPrefix: 'n8n-readonly',
      roleId: readOnlyRoleId,
    });
    const permittedTargetUser = await seedPrincipalWithApiKey(context, {
      userType: 'internal',
      emailPrefix: 'finance-user',
      roleId: fullBillingRoleId,
    });

    const controller = new ApiInvoiceController();

    // 1) Read-only service principal cannot preview or generate
    for (const [path, handler] of [
      ['/api/v1/invoices/preview', controller.previewRecurringInvoice()],
      ['/api/v1/invoices/generate', controller.generateRecurringInvoice()],
    ] as const) {
      const req = new NextRequest(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': readOnlyPrincipal.plaintextKey,
          'x-tenant-id': context.tenantId,
        },
        body: JSON.stringify({ selector_input: selectorInput }),
      });
      const res = await handler(req);
      expect(res.status).toBe(403);
    }

    // 2) Delegated principal (viaPrincipalUserId): unpermitted delegating principal acting for permitted target user -> 403
    for (const [path, handler] of [
      ['/api/v1/invoices/preview', controller.previewRecurringInvoice()],
      ['/api/v1/invoices/generate', controller.generateRecurringInvoice()],
    ] as const) {
      const req = new NextRequest(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': readOnlyPrincipal.plaintextKey,
          'x-tenant-id': context.tenantId,
          'x-test-delegated-user-id': permittedTargetUser.userId,
        },
        body: JSON.stringify({ selector_input: selectorInput }),
      });
      const res = await handler(req);
      expect(res.status).toBe(403);
    }
  }, 60000);

  it('rejects cross-tenant x-tenant-id mismatch with 401 and does not leak or create invoices', async () => {
    const { selectorInput } = await seedMonthlyRecurringContractWindow(context);
    const billingRoleId = await createRoleWithPermissions(context, 'Automation Billing CrossTenant', [
      { resource: 'invoice', action: 'create' },
      { resource: 'invoice', action: 'generate' },
      { resource: 'invoice', action: 'read' },
    ]);
    const servicePrincipal = await seedPrincipalWithApiKey(context, {
      userType: 'service',
      emailPrefix: 'n8n-tenant-a',
      roleId: billingRoleId,
    });

    const otherTenantId = uuidv4();
    const controller = new ApiInvoiceController();

    const previewReq = new NextRequest('http://localhost/api/v1/invoices/preview', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': servicePrincipal.plaintextKey,
        'x-tenant-id': otherTenantId,
      },
      body: JSON.stringify({ selector_input: selectorInput }),
    });
    const previewRes = await controller.previewRecurringInvoice()(previewReq);
    expect(previewRes.status).toBe(401);

    const generateReq = new NextRequest('http://localhost/api/v1/invoices/generate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': servicePrincipal.plaintextKey,
        'x-tenant-id': otherTenantId,
      },
      body: JSON.stringify({ selector_input: selectorInput }),
    });
    const generateRes = await controller.generateRecurringInvoice()(generateReq);
    expect(generateRes.status).toBe(401);

    const createdInvoices = await context.db('invoices').where({
      tenant: context.tenantId,
      client_id: context.clientId,
    });
    expect(createdInvoices).toHaveLength(0);
  }, 60000);
});
