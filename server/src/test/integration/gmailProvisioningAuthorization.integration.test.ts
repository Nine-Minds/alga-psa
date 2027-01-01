/**
 * alga-2026-0003775 — who may reach Gmail Pub/Sub provisioning.
 *
 * Runs the real callers (save actions, refresh-watch route, OAuth callback,
 * watch renewal job) with the real session, user and permission lookups against
 * a test database. Only the outer edges are faked: the session token, tenant
 * secrets, Google, and the Gmail watch call.
 *
 * "Untouched" means no service-account secret read and no Google call.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';

const describeDb = await describeWithDb();

const mocks = vi.hoisted(() => ({
  db: null as any,
  session: null as null | { user: { id: string; tenant: string } },
  secretReads: [] as string[],
  googleCalls: [] as string[],
  pushConfigs: [] as Array<{ pushEndpoint: string; audience: string }>,
  tokenExchange: vi.fn(),
  registerWatch: vi.fn(),
  permissionLookupFails: false,
  nonces: new Set<string>(),
}));

// Server setup signs every test in and grants every permission; not here.
vi.unmock('@alga-psa/auth');
// Two copies of hasPermission back the guards; both stay real, with a switch for
// a failing lookup. vi.mock is hoisted, so the wrapper lives in vi.hoisted too.
const failable = vi.hoisted(() => async (importOriginal: () => Promise<any>, failing: () => boolean) => {
  const actual = await importOriginal();
  return {
    ...actual,
    hasPermission: async (...args: unknown[]) => {
      if (failing()) throw new Error('permission lookup unavailable');
      return actual.hasPermission(...args);
    },
  };
});
vi.mock('@alga-psa/auth/rbac', (importOriginal) => failable(importOriginal, () => mocks.permissionLookupFails));
vi.mock('@/lib/auth/rbac', (importOriginal) => failable(importOriginal, () => mocks.permissionLookupFails));
vi.mock('../../../../packages/auth/src/lib/getSession', () => ({
  getSession: async () => mocks.session,
  getSessionWithRevocationCheck: async () => mocks.session,
  logSessionRejection: async () => undefined,
}));

// Signed OAuth state: single-use nonces live in memory, the signing secret is fixed.
vi.mock('@alga-psa/integrations/utils/oauth/oauthNonceStore', () => ({
  getOAuthStateSigningSecret: async () => 'gmail-authz-state-secret',
  storeOAuthNonce: async (_namespace: string, nonce: string) => void mocks.nonces.add(nonce),
  consumeOAuthNonce: async (_namespace: string, nonce: string) => mocks.nonces.delete(nonce),
}));

vi.mock('redis', () => ({
  createClient: () => {
    throw new Error('redis unavailable in gmail provisioning authorization tests');
  },
}));
vi.mock('next/headers.js', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: async (tenant?: string) => ({ knex: mocks.db, tenant: tenant ?? mocks.session?.user.tenant }) };
});
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => mocks.db }));
vi.mock('../../lib/db', () => ({
  createTenantKnex: async (tenant?: string) => ({ knex: mocks.db, tenant: tenant ?? mocks.session?.user.tenant }),
  getCurrentTenantId: () => mocks.session?.user.tenant,
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@alga-psa/core/secrets', () => {
  const provider = {
    getTenantSecret: async (tenant: string, key: string) => {
      mocks.secretReads.push(`${tenant}:${key}`);
      if (key === 'google_service_account_key') {
        return JSON.stringify({ client_email: 'sa@project.iam.gserviceaccount.com' });
      }
      return `tenant-${key}`;
    },
    setTenantSecret: async () => undefined,
    deleteTenantSecret: async () => undefined,
    getAppSecret: async () => undefined,
  };
  return { getSecretProviderInstance: async () => provider, getSecret: async (_n: string, env: string) => process.env[env] };
});

vi.mock('googleapis/build/src/apis/pubsub/index.js', () => {
  const call = (name: string) => async () => {
    mocks.googleCalls.push(name);
    return { data: {} };
  };
  let pushConfig: any = {};
  const write = (name: string) => async (request: any) => {
    mocks.googleCalls.push(name);
    pushConfig = request.requestBody.pushConfig;
    mocks.pushConfigs.push({ pushEndpoint: pushConfig.pushEndpoint, audience: pushConfig.oidcToken.audience });
    return { data: {} };
  };
  return {
    auth: { GoogleAuth: class { async getClient() { return {}; } } },
    pubsub: () => ({
      projects: {
        topics: {
          get: call('topics.get'),
          create: call('topics.create'),
          getIamPolicy: call('topics.getIamPolicy'),
          setIamPolicy: call('topics.setIamPolicy'),
        },
        subscriptions: {
          get: async () => {
            mocks.googleCalls.push('subscriptions.get');
            return { data: { pushConfig } };
          },
          create: write('subscriptions.create'),
          modifyPushConfig: write('subscriptions.modifyPushConfig'),
        },
      },
    }),
  };
});

vi.mock('@alga-psa/integrations/services/email/GmailWebhookService', () => ({
  GmailWebhookService: class {
    registerWatch = mocks.registerWatch;
  },
}));
vi.mock('axios', () => ({
  default: { post: mocks.tokenExchange, create: () => ({ interceptors: { request: { use() {} } } }) },
}));

const BASE_URL = 'https://gmail-authz.example.com';
const WEBHOOK_URL = `${BASE_URL}/api/email/webhooks/google`;

let tenantId: string;
let otherTenantId: string;
// The callback's own system_settings re-check passes for everyone, so the provider-mutation gate is what refuses.
const SETTINGS_WRITE: Array<[string, string]> = [['system_settings', 'update'], ['system_settings', 'create']];
const users: Record<'admin' | 'unprivileged' | 'client', string> = { admin: '', unprivileged: '', client: '' };

const scoped = (table: string, tenant = tenantId) => tenantDb(mocks.db as Knex, tenant).table(table);
const tenants = (tenant: string) => tenantDb(mocks.db as Knex, tenant).unscoped('tenants', 'test fixture tenant rows');

function signIn(who: keyof typeof users | null) {
  mocks.session = who ? { user: { id: users[who], tenant: tenantId } } : null;
}

async function seedUser(userType: 'internal' | 'client', permissionActions: string[], extra: Array<[resource: string, action: string]> = []) {
  const userId = uuidv4();
  const roleId = uuidv4();
  const isClient = userType === 'client';
  await scoped('users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `gmail-authz-${userId}`,
    email: `gmail-authz-${userId}@example.com`,
    hashed_password: 'unused',
    user_type: userType,
  });
  await scoped('roles').insert({
    tenant: tenantId,
    role_id: roleId,
    role_name: `gmail-authz-${roleId}`,
    msp: !isClient,
    client: isClient,
  });
  await scoped('user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
  const grants: Array<[string, string]> = [...permissionActions.map((action): [string, string] => ['ticket_settings', action]), ...extra];
  for (const [resource, action] of grants) {
    const permissionId = uuidv4();
    await scoped('permissions').insert({
      tenant: tenantId,
      permission_id: permissionId,
      resource,
      action,
      msp: !isClient,
      client: isClient,
    });
    await scoped('role_permissions').insert({ tenant: tenantId, role_id: roleId, permission_id: permissionId });
  }
  return userId;
}

async function seedProvider(options: { tenant?: string; type?: 'google' | 'imap' } = {}) {
  const tenant = options.tenant ?? tenantId;
  const providerId = uuidv4();
  await scoped('email_providers', tenant).insert({
    id: providerId,
    tenant,
    provider_type: options.type ?? 'google',
    provider_name: 'Gmail authorization',
    mailbox: `authz-${providerId}@example.com`,
    is_active: true,
    status: 'connected',
    error_message: null,
  });
  await scoped('google_email_provider_config', tenant).insert({
    email_provider_id: providerId,
    tenant,
    project_id: 'project',
    auto_process_emails: true,
    max_emails_per_sync: 50,
    label_filters: JSON.stringify([]),
    access_token: 'stored-access',
    refresh_token: 'stored-refresh',
    history_id: '100',
    watch_expiration: new Date(Date.now() - 864e5).toISOString(),
  });
  return providerId;
}

const providerRow = (id: string, tenant = tenantId) => scoped('email_providers', tenant).where({ id }).first();
const configRow = (id: string) => scoped('google_email_provider_config').where({ email_provider_id: id }).first();

function savePayload(providerId: string, tenant = tenantId) {
  return {
    tenant,
    providerType: 'google',
    providerName: 'Gmail authorization',
    mailbox: `authz-${providerId}@example.com`,
    isActive: true,
    googleConfig: { auto_process_emails: true, label_filters: [], max_emails_per_sync: 50 },
  } as any;
}

const actions = () => import('@alga-psa/integrations/actions/email-actions/emailProviderActions');

async function runSave(name: 'upsertEmailProvider' | 'createEmailProvider' | 'updateEmailProvider', providerId: string, payload = savePayload(providerId)) {
  const module: any = await actions();
  return name === 'updateEmailProvider' ? module[name](providerId, payload) : module[name]({ ...payload, id: providerId });
}

async function refresh(providerId: string) {
  const { POST } = await import('../../app/api/email/refresh-watch/route');
  return POST(
    new Request(`${BASE_URL}/api/email/refresh-watch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId }),
    }) as any
  );
}

async function oauthCallback(providerId: string, stateTenant = tenantId) {
  const { GET } = await import('../../app/api/auth/google/callback/route');
  const { issueGoogleEmailOAuthState } = await import('@alga-psa/integrations/utils/email/googleEmailOAuthState');
  // Signed, single-use state issued for whoever is signed in (the initiator), as the initiate step would.
  const state = await issueGoogleEmailOAuthState({
    tenant: stateTenant,
    userId: mocks.session?.user.id ?? users.admin,
    providerId,
    clientId: 'tenant-google_client_id',
    redirectUri: `${BASE_URL}/api/auth/google/callback`,
  });
  const response = await GET({
    nextUrl: new URL(`${BASE_URL}/api/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`),
  } as any);
  const html = await response.text();
  const encoded = html.match(/atob\('([^']+)'\)/)?.[1];
  return encoded ? JSON.parse(Buffer.from(encoded, 'base64').toString()) : { html };
}

function expectUntouched() {
  expect(mocks.secretReads.filter((read) => read.endsWith(':google_service_account_key'))).toEqual([]);
  expect(mocks.googleCalls).toEqual([]);
  expect(mocks.registerWatch).not.toHaveBeenCalled();
}

function expectProvisioned() {
  expect(mocks.secretReads).toContain(`${tenantId}:google_service_account_key`);
  expect(mocks.pushConfigs.at(-1)).toEqual({ pushEndpoint: WEBHOOK_URL, audience: WEBHOOK_URL });
  expect(mocks.registerWatch).toHaveBeenCalled();
}

async function expectCallbackRefused(providerId: string, result: any) {
  expect(result).toMatchObject({ type: 'oauth-callback', provider: 'google', success: false });
  expectUntouched();
  expect(mocks.tokenExchange).not.toHaveBeenCalled();
  expect(await configRow(providerId)).toMatchObject({ access_token: 'stored-access', refresh_token: 'stored-refresh' });
}

describeDb('Gmail provisioning authorization (DB-backed)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    delete process.env.NGROK_URL;
    process.env.NEXT_PUBLIC_BASE_URL = BASE_URL;
    mocks.db = await createTestDbConnection();
    tenantId = uuidv4();
    otherTenantId = uuidv4();
    for (const tenant of [tenantId, otherTenantId]) {
      await tenants(tenant).insert({ tenant, client_name: `Gmail authz ${tenant}`, email: `${tenant}@example.com` });
    }
    users.admin = await seedUser('internal', ['read', 'update'], SETTINGS_WRITE);
    users.unprivileged = await seedUser('internal', ['read'], SETTINGS_WRITE);
    // Holds the permission on the client side, so only the user type refuses it.
    users.client = await seedUser('client', ['read', 'update'], SETTINGS_WRITE);
  }, 180_000);

  afterAll(async () => {
    await mocks.db?.destroy().catch(() => undefined);
  });

  beforeEach(() => {
    signIn('admin');
    mocks.secretReads.length = 0;
    mocks.googleCalls.length = 0;
    mocks.pushConfigs.length = 0;
    mocks.permissionLookupFails = false;
    mocks.registerWatch.mockReset().mockResolvedValue({ success: true });
    mocks.tokenExchange
      .mockReset()
      .mockResolvedValue({ data: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 } });
  });

  describe.each(['upsertEmailProvider', 'createEmailProvider', 'updateEmailProvider'] as const)('%s', (name) => {
    it('rejects a caller with no session', async () => {
      const providerId = await seedProvider();
      signIn(null);
      await expect(runSave(name, providerId)).rejects.toThrow('User not authenticated');
      expectUntouched();
    });

    it.each(['client', 'unprivileged'] as const)('denies the %s user', async (who) => {
      const providerId = await seedProvider();
      signIn(who);
      expect(await runSave(name, providerId)).toMatchObject({ actionError: expect.any(String) });
      expectUntouched();
    });

    it('provisions for an administrator', async () => {
      const providerId = await seedProvider();
      const result: any = await runSave(name, providerId);
      expect(result.setupError).toBeUndefined();
      expectProvisioned();
    });
  });

  it('a save naming another tenant in its payload uses only the session tenant', async () => {
    const providerId = await seedProvider();
    await runSave('updateEmailProvider', providerId, savePayload(providerId, otherTenantId));
    expect(mocks.secretReads.filter((read) => read.startsWith(otherTenantId))).toEqual([]);
  });

  describe('refresh-watch route', () => {
    it.each([
      [null, 401],
      ['client', 403],
      ['unprivileged', 403],
    ] as const)('refuses %s with %i', async (who, status) => {
      const providerId = await seedProvider();
      signIn(who);
      expect((await refresh(providerId)).status).toBe(status);
      expectUntouched();
    });

    it('does not find another tenant’s provider', async () => {
      const providerId = await seedProvider({ tenant: otherTenantId });
      expect((await refresh(providerId)).status).toBe(404);
      expectUntouched();
    });

    it('provisions for an administrator', async () => {
      const providerId = await seedProvider();
      expect((await refresh(providerId)).status).toBe(200);
      expectProvisioned();
    });
  });

  describe('Google OAuth callback', () => {
    it.each([null, 'client', 'unprivileged'] as const)('refuses %s', async (who) => {
      const providerId = await seedProvider();
      signIn(who);
      const result = await oauthCallback(providerId);
      // A signed-in caller is refused by authority, not by a bad state.
      if (who) expect(result).toMatchObject({ error: 'forbidden' });
      await expectCallbackRefused(providerId, result);
    });

    it('refuses when the permission lookup throws', async () => {
      const providerId = await seedProvider();
      mocks.permissionLookupFails = true;
      await expectCallbackRefused(providerId, await oauthCallback(providerId));
    });

    it('refuses state for another tenant', async () => {
      const providerId = await seedProvider();
      await expectCallbackRefused(providerId, await oauthCallback(providerId, otherTenantId));
    });

    it('saves tokens and provisions for an administrator', async () => {
      const providerId = await seedProvider();
      expect(await oauthCallback(providerId)).toMatchObject({ success: true });
      expect(await configRow(providerId)).toMatchObject({ access_token: 'new-access' });
      expectProvisioned();
    });
  });

  describe('provider configuration', () => {
    const configure = async (providerId: string) => {
      const { configureGmailProvider } = await import('@alga-psa/integrations/services/email/gmailProviderConfiguration');
      return configureGmailProvider({ tenant: tenantId, providerId, projectId: 'project' });
    };

    async function expectNoEffect(providerId: string, tenant = tenantId) {
      const before = await providerRow(providerId, tenant);
      const result = await configure(providerId);
      expect(result).toMatchObject({ success: false, pubsubConfigured: false, watchRegistered: false });
      expect(result.error).toBeTruthy();
      expectUntouched();
      expect(mocks.secretReads).toEqual([]);
      expect(await providerRow(providerId, tenant)).toEqual(before);
    }

    it('does nothing for another tenant’s provider', async () => {
      await expectNoEffect(await seedProvider({ tenant: otherTenantId }), otherTenantId);
    });

    it('does nothing for a provider that is not Google', async () => {
      await expectNoEffect(await seedProvider({ type: 'imap' }));
    });

    it('does nothing for a Google provider with no Google configuration', async () => {
      const providerId = await seedProvider();
      await scoped('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await expectNoEffect(providerId);
    });
  });

  it('the renewal job provisions without a session', async () => {
    await scoped('email_providers').update({ is_active: false });
    const providerId = await seedProvider();
    signIn(null);
    const { renewGoogleGmailWatchSubscriptions } = await import(
      '../../../../packages/jobs/src/lib/handlers/googleGmailWatchRenewalHandler'
    );
    await renewGoogleGmailWatchSubscriptions({ tenantId });
    expectProvisioned();
    expect((await providerRow(providerId))?.status).toBe('connected');
  });
});
