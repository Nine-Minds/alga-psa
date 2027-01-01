import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Hoisted mock state ----------------------------------------------------
//
// Per-test control over: api-key auth result, tenant row, role-floor verdict,
// other-internal-user count, Apple identity rows the deletion loop sees, and whether/how the
// Apple revoke call behaves. We also capture the tenant-deletion-workflow
// input so tests can assert whether it was triggered.

const mockState = vi.hoisted(() => ({
  validateResult: null as { tenant: string; user_id: string } | null,
  tenantRow: null as
    | { tenant: string; billing_source: string | null; plan: string | null }
    | null,
  otherInternalUserCount: 0,
  floorRejects: false,
  floorCalls: [] as unknown[][],
  // Order of the floor call, headcount and writes; `trx` marks in-transaction.
  events: [] as string[],
  webhookCleanups: [] as unknown[][],
  appleIdentities: [] as {
    apple_user_id: string;
    apple_refresh_token_enc: string | null;
  }[],
  userUpdates: [] as { where: Record<string, unknown>; update: Record<string, unknown> }[],
  apiKeyUpdates: [] as { where: Record<string, unknown>; update: Record<string, unknown> }[],
  appleIdentityDeletes: [] as Record<string, unknown>[],
  revokeCalls: [] as string[],
  revokeShouldThrow: false,
  workflowCalls: [] as Array<{
    tenantId: string;
    triggerSource: string;
    triggeredBy: string;
    reason: string;
  }>,
  workflowResult: { available: true, workflowId: 'wf-abc' } as {
    available: boolean;
    workflowId?: string | null;
  },
}));

// The route authenticates via authenticateApiKeyRequest, which (in production)
// validates the key AND resolves the full user/tenant context from the DB. For
// this unit test we mock the boundary directly: a non-null validateResult yields
// an authenticated request whose context carries { tenant, userId }; otherwise
// we throw the same UnauthorizedError the real middleware would, so handleApiError
// maps it to a 401.
class FakeUnauthorizedError extends Error {
  statusCode = 401;
  code = 'UNAUTHORIZED';
  constructor(message = 'Unauthorized') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

vi.mock('@/lib/api/middleware/apiAuthMiddleware', () => ({
  authenticateApiKeyRequest: vi.fn(async (req: Request) => {
    const hasAuth =
      Boolean(req.headers.get('authorization')) || Boolean(req.headers.get('x-api-key'));
    if (!hasAuth) {
      throw new FakeUnauthorizedError('API key required');
    }
    if (!mockState.validateResult) {
      throw new FakeUnauthorizedError('Invalid API key');
    }
    const authed = req as Request & { context?: Record<string, unknown> };
    authed.context = {
      tenant: mockState.validateResult.tenant,
      userId: mockState.validateResult.user_id,
    };
    return authed;
  }),
}));

vi.mock('@/lib/mobileAuth/appleSignIn', () => ({
  decryptAppleRefreshToken: vi.fn(async (enc: string) => enc.replace(/^enc:/, '')),
  revokeAppleRefreshToken: vi.fn(async (token: string) => {
    if (mockState.revokeShouldThrow) {
      throw new Error('apple revoke network error');
    }
    mockState.revokeCalls.push(token);
  }),
}));

vi.mock('@ee/lib/tenant-management/workflowClient', () => ({
  startTenantDeletionWorkflow: vi.fn(async (args: {
    tenantId: string;
    triggerSource: string;
    triggeredBy: string;
    reason: string;
  }) => {
    mockState.workflowCalls.push(args);
    return mockState.workflowResult;
  }),
}));

// Only the floor decision is faked; its rules are covered against real Postgres
// in mobileAccountDeleteRoleFloor.integration.test.ts.
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  assertUserRoleFloor: vi.fn(async (...args: unknown[]) => {
    mockState.floorCalls.push(args);
    mockState.events.push('floor');
    return mockState.floorRejects
      ? { ok: false, violation: 'last_msp_admin', message: 'A tenant must keep at least one active MSP Admin user.' }
      : { ok: true };
  }),
}));

vi.mock('@/lib/webhooks/ownerLifecycle', () => ({
  deleteMcpWebhooksForOwner: vi.fn(async (...args: unknown[]) => {
    mockState.webhookCleanups.push(args);
    return 0;
  }),
}));

// Minimal knex-like builder. Shared by the top-level `knex` and the `trx`
// passed into knex.transaction(...). Only implements the surface the route
// actually calls.
function makeFakeKnex(inTransaction = false) {
  const scope = inTransaction ? 'trx' : 'root';
  const builder = {
    _table: '',
    _where: [] as Record<string, unknown>[],
    _whereNot: [] as Record<string, unknown>[],

    where(w: Record<string, unknown> | string, value?: unknown) {
      // tenantDb scopes each root query with where('<table>.tenant', tenant);
      // normalize the qualified column to its bare name so tenant scoping stays visible.
      this._where.push(typeof w === 'string' ? { [w.split('.').pop() as string]: value } : w);
      return this;
    },
    whereNot(w: Record<string, unknown>) {
      this._whereNot.push(w);
      return this;
    },
    first() {
      if (this._table === 'tenants') {
        return Promise.resolve(mockState.tenantRow ?? undefined);
      }
      return Promise.resolve(undefined);
    },
    count(_col: string) {
      if (this._table === 'users') {
        mockState.events.push(`${scope}:count`);
        return Promise.resolve([{ count: String(mockState.otherInternalUserCount) }]);
      }
      return Promise.resolve([{ count: '0' }]);
    },
    select(_cols?: string[]) {
      if (this._table === 'apple_user_identities') {
        return Promise.resolve(mockState.appleIdentities);
      }
      return Promise.resolve([]);
    },
    update(patch: Record<string, unknown>) {
      const whereClause = Object.assign({}, ...this._where);
      mockState.events.push(`${scope}:update:${this._table}`);
      if (this._table === 'users') {
        mockState.userUpdates.push({ where: whereClause, update: patch });
      } else if (this._table === 'api_keys') {
        mockState.apiKeyUpdates.push({ where: whereClause, update: patch });
      }
      return Promise.resolve(1);
    },
    del() {
      if (this._table === 'apple_user_identities') {
        mockState.appleIdentityDeletes.push(Object.assign({}, ...this._where));
      }
      return Promise.resolve(1);
    },
  };

  function client(table: string) {
    const inst = Object.create(builder);
    inst._table = table;
    inst._where = [];
    inst._whereNot = [];
    return inst;
  }

  (client as unknown as {
    transaction: (cb: (trx: unknown) => Promise<unknown>) => Promise<unknown>;
  }).transaction = async (cb) => {
    // Writes made inside the callback are discarded when it throws.
    const userUpdates = [...mockState.userUpdates];
    const apiKeyUpdates = [...mockState.apiKeyUpdates];
    try {
      return await cb(makeFakeKnex(true));
    } catch (error) {
      mockState.userUpdates = userUpdates;
      mockState.apiKeyUpdates = apiKeyUpdates;
      throw error;
    }
  };
  (client as unknown as { isTransaction: boolean }).isTransaction = inTransaction;

  return client;
}

vi.mock('@/lib/db/db', () => ({
  getConnection: vi.fn(async () => makeFakeKnex()),
}));

// --- Helpers ---------------------------------------------------------------

function makeRequest(headers: Record<string, string> = { authorization: 'Bearer fake-token' }) {
  return new Request('http://localhost/api/v1/mobile/account/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
  });
}

// --- Tests -----------------------------------------------------------------

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mockState.validateResult = { tenant: 'tenant-1', user_id: 'user-1' };
  mockState.tenantRow = {
    tenant: 'tenant-1',
    billing_source: 'apple_iap',
    plan: 'solo_monthly',
  };
  mockState.otherInternalUserCount = 0;
  mockState.floorRejects = false;
  mockState.floorCalls = [];
  mockState.events = [];
  mockState.webhookCleanups = [];
  mockState.appleIdentities = [];
  mockState.userUpdates = [];
  mockState.apiKeyUpdates = [];
  mockState.appleIdentityDeletes = [];
  mockState.revokeCalls = [];
  mockState.revokeShouldThrow = false;
  mockState.workflowCalls = [];
  mockState.workflowResult = { available: true, workflowId: 'wf-abc' };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/v1/mobile/account/delete — authentication', () => {
  it('returns 401 when no Authorization or x-api-key header is present', async () => {
    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const req = new Request('http://localhost/api/v1/mobile/account/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    const res = await route.POST(req as never);

    expect(res.status).toBe(401);
    expect(mockState.userUpdates).toEqual([]);
    expect(mockState.revokeCalls).toEqual([]);
  });

  it('returns 401 when the api-key lookup returns null', async () => {
    mockState.validateResult = null;

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    expect(res.status).toBe(401);
    expect(mockState.userUpdates).toEqual([]);
    expect(mockState.revokeCalls).toEqual([]);
  });
});

describe('POST /api/v1/mobile/account/delete — soft-delete and Apple revoke', () => {
  it('soft-deletes the caller and deactivates their api keys when the tenant has other internal users', async () => {
    mockState.otherInternalUserCount = 2;

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, deleted: true, tenantDeleted: false });

    expect(mockState.userUpdates).toEqual([
      {
        where: { user_id: 'user-1', tenant: 'tenant-1' },
        update: { is_inactive: true },
      },
    ]);
    expect(mockState.apiKeyUpdates).toEqual([
      {
        where: { user_id: 'user-1', tenant: 'tenant-1' },
        update: { active: false },
      },
    ]);
    // No Apple rows → no revoke and no identity delete.
    expect(mockState.revokeCalls).toEqual([]);
    expect(mockState.appleIdentityDeletes).toEqual([]);
    // Other users on tenant → no workflow even on apple_iap.
    expect(mockState.workflowCalls).toEqual([]);
  });

  it('revokes the decrypted Apple refresh token and deletes the identity row (5.1.1(v))', async () => {
    mockState.otherInternalUserCount = 2;
    mockState.appleIdentities = [
      { apple_user_id: '001234.user', apple_refresh_token_enc: 'enc:apple-refresh-xyz' },
    ];

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    expect(res.status).toBe(200);
    expect(mockState.revokeCalls).toEqual(['apple-refresh-xyz']);
    expect(mockState.appleIdentityDeletes).toEqual([
      { tenant: 'tenant-1', user_id: 'user-1' },
    ]);
  });

  it('skips revoke when the identity row has no stored refresh token, but still deletes the row', async () => {
    mockState.otherInternalUserCount = 2;
    mockState.appleIdentities = [
      { apple_user_id: '001234.user', apple_refresh_token_enc: null },
    ];

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    expect(res.status).toBe(200);
    expect(mockState.revokeCalls).toEqual([]);
    expect(mockState.appleIdentityDeletes).toEqual([
      { tenant: 'tenant-1', user_id: 'user-1' },
    ]);
  });

  it('still completes account deletion when the Apple revoke call fails (best-effort)', async () => {
    mockState.otherInternalUserCount = 2;
    mockState.appleIdentities = [
      { apple_user_id: '001234.user', apple_refresh_token_enc: 'enc:apple-refresh-xyz' },
    ];
    mockState.revokeShouldThrow = true;

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    expect(res.status).toBe(200);
    // User deactivation and identity deletion still happened.
    expect(mockState.userUpdates).toHaveLength(1);
    expect(mockState.appleIdentityDeletes).toEqual([
      { tenant: 'tenant-1', user_id: 'user-1' },
    ]);
  });

  it('revokes and deletes every Apple identity row attached to the user', async () => {
    mockState.otherInternalUserCount = 2;
    mockState.appleIdentities = [
      { apple_user_id: '001234.user.a', apple_refresh_token_enc: 'enc:refresh-a' },
      { apple_user_id: '001234.user.b', apple_refresh_token_enc: 'enc:refresh-b' },
    ];

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    await route.POST(makeRequest() as never);

    expect(mockState.revokeCalls.sort()).toEqual(['refresh-a', 'refresh-b']);
    // Single DELETE scoped by user/tenant covers both rows.
    expect(mockState.appleIdentityDeletes).toEqual([
      { tenant: 'tenant-1', user_id: 'user-1' },
    ]);
  });
});

describe('POST /api/v1/mobile/account/delete — tenant lifecycle', () => {
  it('starts the tenant-deletion workflow when the caller was the last internal user on an apple_iap tenant', async () => {
    mockState.floorRejects = true;
    mockState.otherInternalUserCount = 0;
    mockState.tenantRow = { tenant: 'tenant-1', billing_source: 'apple_iap', plan: 'solo_monthly' };

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      deleted: true,
      tenantDeleted: true,
      tenantDeletionWorkflowId: 'wf-abc',
    });
    expect(mockState.workflowCalls).toEqual([
      {
        tenantId: 'tenant-1',
        triggerSource: 'manual',
        triggeredBy: 'user-1',
        reason: 'apple_iap_account_deletion',
      },
    ]);
  });

  it('does not start the workflow when the caller is not the last internal user', async () => {
    mockState.otherInternalUserCount = 1;
    mockState.tenantRow = { tenant: 'tenant-1', billing_source: 'apple_iap', plan: 'solo_monthly' };

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    expect(res.status).toBe(200);
    expect(mockState.workflowCalls).toEqual([]);
    expect((await res.json()).tenantDeleted).toBe(false);
  });

  async function postWithAppleIdentity() {
    mockState.appleIdentities = [
      { apple_user_id: '001234.user', apple_refresh_token_enc: 'enc:apple-refresh-xyz' },
    ];
    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);
    return { status: res.status, body: await res.json() };
  }

  function expectNothingChanged() {
    expect(mockState.userUpdates).toEqual([]);
    expect(mockState.apiKeyUpdates).toEqual([]);
    expect(mockState.webhookCleanups).toEqual([]);
    expect(mockState.revokeCalls).toEqual([]);
    expect(mockState.appleIdentityDeletes).toEqual([]);
  }

  it.each([
    { name: 'other internal users exist on an apple_iap tenant', billing: 'apple_iap', others: 1 },
    { name: 'the caller is the only user of a non-Apple tenant', billing: 'stripe', others: 0 },
  ])('refuses the last admin with 409 and no side effects when $name', async ({ billing, others }) => {
    mockState.floorRejects = true;
    mockState.otherInternalUserCount = others;
    mockState.tenantRow = { tenant: 'tenant-1', billing_source: billing, plan: 'pro' };

    const { status, body } = await postWithAppleIdentity();

    expect(status).toBe(409);
    expect(body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'last_msp_admin' } });
    expectNothingChanged();
    expect(mockState.workflowCalls).toEqual([]);
  });

  it('returns a retryable 503 and rolls back when the workflow client is unavailable', async () => {
    mockState.floorRejects = true;
    mockState.workflowResult = { available: false };

    const { status, body } = await postWithAppleIdentity();

    expect(status).toBe(503);
    expect(body.error.code).toBe('TENANT_DELETION_UNAVAILABLE');
    expect(mockState.workflowCalls).toHaveLength(1);
    // The writes were attempted inside the transaction, then discarded.
    expect(mockState.events).toContain('trx:update:users');
    expectNothingChanged();
  });

  it('never starts tenant deletion when the floor passes, even with no other internal users', async () => {
    const { status, body } = await postWithAppleIdentity();

    expect(status).toBe(200);
    expect(body.tenantDeleted).toBe(false);
    expect(mockState.userUpdates).toHaveLength(1);
    expect(mockState.workflowCalls).toEqual([]);
  });

  it('asks the floor inside the transaction, before the headcount and any write', async () => {
    mockState.floorRejects = true;

    const { status } = await postWithAppleIdentity();

    expect(status).toBe(200);
    expect(mockState.floorCalls).toEqual([
      [expect.objectContaining({ isTransaction: true }), 'tenant-1', { kind: 'deactivate_user', userId: 'user-1' }],
    ]);
    expect(mockState.events).toEqual(['floor', 'trx:count', 'trx:update:users', 'trx:update:api_keys']);
  });

  it('returns ok:true deleted:false when the tenant row cannot be found', async () => {
    mockState.tenantRow = null;

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, deleted: false });
    // No deactivation, no revoke, no workflow.
    expect(mockState.userUpdates).toEqual([]);
    expect(mockState.revokeCalls).toEqual([]);
    expect(mockState.workflowCalls).toEqual([]);
  });
});

describe('POST /api/v1/mobile/account/delete — response contents', () => {
  it('always returns Apple-subscription cancellation instructions for the mobile client to show', async () => {
    mockState.otherInternalUserCount = 2;

    const route = await import('@/app/api/v1/mobile/account/delete/route');
    const res = await route.POST(makeRequest() as never);

    const body = await res.json();
    expect(typeof body.subscriptionCancellationInstructions).toBe('string');
    expect(body.subscriptionCancellationInstructions).toMatch(/Subscriptions/i);
  });
});
