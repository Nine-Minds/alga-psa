/**
 * Behavioral, DB-backed tests for the real Microsoft inbound-email OAuth
 * callback route (`server/src/app/api/auth/microsoft/callback/route.ts`).
 *
 * These invoke the actual `GET` handler with constructed signed-state requests
 * against real PostgreSQL, so every blocker below is proven on the production
 * code path — not on an extracted helper:
 *
 *  1. Microsoft-error callbacks are fully guarded: the handler consumes the
 *     single-use nonce and runs the same relationship guard (session user,
 *     purpose, provider existence/tenant/type, issuer readiness) before it may
 *     mutate provider status. Forged / foreign / replayed error callbacks
 *     change nothing.
 *  2. Unsigned state at the callback is rejected outright (no dual acceptance).
 *  4. A post-token persistence failure reaches the ledger compensation: the
 *     Graph subscription the failed setup created is deleted and neither Graph
 *     nor DB is left with a stale subscription id.
 *  5. After compensation restores the provider to its prior connected/polling
 *     snapshot, the callback's outer handling does NOT mark it `error`.
 *
 * External Microsoft/secret/Graph-token infrastructure is stubbed (axios,
 * Graph adapter, secret provider); every database operation the route performs
 * is real. The nonce store runs its in-memory fallback (redis mocked away).
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach, afterEach } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import {
  createMicrosoftEmailOAuthState,
  getMicrosoftEmailOAuthSigningSecret,
  type MicrosoftEmailOAuthPurpose,
} from '@alga-psa/integrations/utils/email/microsoftEmailOAuthState';
import { storeMicrosoftEmailOAuthNonce } from '@alga-psa/integrations/utils/email/microsoftEmailOAuthStateStore';
import { MICROSOFT_EMAIL_ISSUER_ERRORS, MicrosoftEmailIssuerError } from '@alga-psa/integrations/lib/microsoftEmailIssuerSelection';
import { NextRequest } from 'next/server';
import { GET } from '../../app/api/auth/microsoft/callback/route';
import { POST as initiatePost } from '../../app/api/email/oauth/initiate/route';

const REDIRECT_URI = 'https://psa.example.com/api/auth/microsoft/callback';

let testDb: Knex;
let testTenant: string;
let sessionUserId: string;
let profileId: string;
let profileSecretRef: string;

/** Profile secrets the route's issuer revalidation resolves (filesystem store
 * has no per-tenant rows in tests, so the secret provider is stubbed). */
const tenantSecrets = new Map<string, string>();
const appSecrets = new Map<string, string>();

const capturedAdapterConfigs: any[] = [];
const deletedSubscriptions: string[] = [];
const reconcileProviderMessages = vi.fn(async (_params: { providerId: string; tenant: string; since: Date }) => ({
  queuedMessages: 0,
  moreRemaining: false,
}));
const usePollingDeliveryCalls: Array<{ providerId: string; tenant: string; reason: string }> = [];
let registerWebhookCalls = 0;
let isSharedMailbox = false;
let connectError: Error | null = null;
let failSetupWebhook = false;
let failSetupWebhookMessage = 'graph subscription persistence failed';
// When set, the mocked adapter throws a MicrosoftSubscriptionError with this
// kind instead of a plain Error (mirrors how the real adapter classifies
// failures — including a DB persistence failure, which classifies as 'other').
let failSetupWebhookKind: string | null = null;
// When set, the mocked adapter classifies this Graph-shaped error via the real
// classifySubscriptionError() and throws a real MicrosoftSubscriptionError.
let failSetupWebhookGraphError: any = null;

function tenantTable<Row = Record<string, unknown>>(table: string) {
  return tenantDb(testDb, testTenant).table<Row>(table);
}

function tenantFixtureTable() {
  return tenantDb(testDb, testTenant).unscoped(
    'tenants',
    'Microsoft OAuth callback route test fixture creates and removes tenant rows'
  );
}

vi.mock('redis', () => ({
  createClient: () => {
    throw new Error('redis unavailable in Microsoft OAuth callback route tests');
  },
}));

// When set, issuer revalidation throws this instead of running.
let issuerResolutionError: Error | null = null;

vi.mock('@alga-psa/integrations/lib/microsoftEmailIssuerSelection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/integrations/lib/microsoftEmailIssuerSelection')>();
  return {
    ...actual,
    resolveMicrosoftEmailIssuerChoice: async (...args: Parameters<typeof actual.resolveMicrosoftEmailIssuerChoice>) => {
      if (issuerResolutionError) throw issuerResolutionError;
      return actual.resolveMicrosoftEmailIssuerChoice(...args);
    },
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: testDb, tenant: testTenant }),
    getConnection: async () => testDb,
  };
});

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => testDb,
}));

// The generic email OAuth initiate route now uses the shared mutation gate.
// This suite exercises its provider behavior, so supply the internal-user
// permission boundary without coupling it to a seeded role graph.
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: async () => true }));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: async (_name: string, envVar?: string, fallback = '') =>
    (envVar ? process.env[envVar] : undefined) ?? fallback,
  getSecretProviderInstance: async () => ({
    getTenantSecret: async (tenant: string, key: string) =>
      tenantSecrets.get(`${tenant}:${key}`) || undefined,
    setTenantSecret: async () => undefined,
    getAppSecret: async (key: string) => appSecrets.get(key) || undefined,
  }),
}));

const tokenPost = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { post: tokenPost } }));

vi.mock('@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter')>();
  return {
    ...actual,
    MicrosoftGraphAdapter: class MicrosoftGraphAdapter {
      lifecycle: {
        onSubscriptionDeleted?: (id: string) => void;
        onSubscriptionCreated?: (id: string) => void;
      } | null = null;

      constructor(public config: Record<string, any>) {
        capturedAdapterConfigs.push(config);
      }

      attachWebhookLifecycle(lifecycle: {
        onSubscriptionDeleted?: (id: string) => void;
        onSubscriptionCreated?: (id: string) => void;
      }) {
        this.lifecycle = lifecycle;
      }

      async connect() {
        if (connectError) {
          throw connectError;
        }
      }

      isSharedOrDelegatedMailbox() {
        return isSharedMailbox;
      }

      async registerWebhookSubscription() {
        registerWebhookCalls += 1;
        if (failSetupWebhookGraphError !== null) {
          const kind = actual.classifySubscriptionError(failSetupWebhookGraphError);
          const status = failSetupWebhookGraphError?.response?.status ?? failSetupWebhookGraphError?.status;
          const code = String(
            failSetupWebhookGraphError?.response?.data?.error?.code ?? failSetupWebhookGraphError?.code ?? ''
          );
          const message = String(
            failSetupWebhookGraphError?.response?.data?.error?.message ??
              failSetupWebhookGraphError?.message ??
              'Graph subscription failed'
          );
          throw new actual.MicrosoftSubscriptionError(message, kind, status, code, {
            cause: failSetupWebhookGraphError,
          });
        }
        if (failSetupWebhook) {
          // Simulates the real adapter deleting the old subscription, creating a
          // replacement, and then failing while persisting subscription state.
          this.lifecycle?.onSubscriptionDeleted?.('old-sub');
          this.lifecycle?.onSubscriptionCreated?.('new-sub');
          if (failSetupWebhookKind !== null) {
            throw new actual.MicrosoftSubscriptionError(
              failSetupWebhookMessage,
              failSetupWebhookKind as any
            );
          }
          throw new Error(failSetupWebhookMessage);
        }
        return {};
      }

      async deleteSubscription(subscriptionId: string) {
        deletedSubscriptions.push(subscriptionId);
      }
    },
  };
});

vi.mock('@alga-psa/shared/services/email/EmailWebhookMaintenanceService', () => ({
  EmailWebhookMaintenanceService: class {
    async recordWebhookDeliveryMode() {}
    reconcileProviderMessages = reconcileProviderMessages;
    async usePollingDelivery(params: { providerId: string; tenant: string; reason: string }) {
      usePollingDeliveryCalls.push(params);
      const nextProbeAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await tenantDb(testDb, params.tenant)
        .table('microsoft_email_provider_config')
        .where({ email_provider_id: params.providerId })
        .update({
          delivery_mode: 'polling',
          webhook_subscription_id: null,
          webhook_expires_at: null,
          webhook_silent_runs: 0,
          next_subscription_probe_at: nextProbeAt,
          updated_at: new Date().toISOString(),
        });
      await tenantDb(testDb, params.tenant)
        .table('email_providers')
        .where({ id: params.providerId })
        .update({
          status: 'connected',
          error_message: null,
          updated_at: new Date().toISOString(),
        });
      return nextProbeAt;
    }
  },
}));

async function parsePostMessage(res: Response): Promise<Record<string, any>> {
  const html = await res.text();
  const match = /atob\('([^']+)'\)/.exec(html);
  if (!match) {
    throw new Error(`No postMessage payload found in callback response. Body: ${html.slice(0, 400)}`);
  }
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
}

function callbackRequest(params: Record<string, string>): NextRequest {
  const qs = new URLSearchParams(params).toString();
  return new NextRequest(`http://localhost:3000/api/auth/microsoft/callback?${qs}`, {
    method: 'GET',
  });
}

async function invokeCallback(
  params: Record<string, string>,
  session: { user_id?: string; tenant?: string } = { user_id: sessionUserId, tenant: testTenant }
): Promise<{ response: Response; payload: Record<string, any> }> {
  const response = await runWithApiKeyUser(
    { user_id: session.user_id ?? sessionUserId, tenant: session.tenant ?? testTenant, user_type: 'internal' },
    () => GET(callbackRequest(params))
  );
  return { response, payload: await parsePostMessage(response) };
}

async function signAndStoreState(params: {
  purpose: MicrosoftEmailOAuthPurpose;
  providerId?: string;
  userId?: string;
  tenant?: string;
  clientId?: string;
  profileIdArg?: string;
}): Promise<string> {
  const secret = await getMicrosoftEmailOAuthSigningSecret();
  if (!secret) throw new Error('No state signing secret available');
  const signed = createMicrosoftEmailOAuthState({
    purpose: params.purpose,
    tenant: params.tenant ?? testTenant,
    userId: params.userId ?? sessionUserId,
    ...(params.providerId ? { providerId: params.providerId } : {}),
    issuer: {
      kind: 'profile',
      profileId: params.profileIdArg ?? profileId,
      clientId: params.clientId ?? 'profile-client-id',
    },
    clientId: params.clientId ?? 'profile-client-id',
    redirectUri: REDIRECT_URI,
    secret,
  });
  await storeMicrosoftEmailOAuthNonce(signed.payload.nonce);
  return signed.token;
}

async function seedProfile(overrides: Record<string, unknown> = {}): Promise<string> {
  const id = uuidv4();
  const secretRef = `microsoft_profile_${id}_client_secret`;
  const clientId = String(overrides.client_id ?? 'profile-client-id');
  await tenantTable('microsoft_profiles').insert({
    tenant: testTenant,
    profile_id: id,
    display_name: 'Mailbox Email App',
    display_name_normalized: 'mailbox email app',
    client_id: clientId,
    tenant_id: 'directory-tenant-guid',
    client_secret_ref: secretRef,
    capabilities: JSON.stringify(['email']),
    is_default: true,
    is_archived: false,
    archived_at: null,
    created_by: null,
    updated_by: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  });
  tenantSecrets.set(`${testTenant}:${secretRef}`, 'profile-secret-value');
  return id;
}

async function seedProvider(overrides: {
  refreshToken?: string | null;
  status?: string;
  microsoftProfileId?: string | null;
} = {}): Promise<string> {
  const providerId = uuidv4();
  const now = new Date();
  const hasTokens = overrides.refreshToken !== null;
  const refreshToken = overrides.refreshToken === undefined ? 'old-refresh' : overrides.refreshToken;
  await tenantTable('email_providers').insert({
    id: providerId,
    tenant: testTenant,
    provider_type: 'microsoft',
    provider_name: 'Mailbox',
    mailbox: `box-${providerId.slice(0, 8)}@client.com`,
    is_active: true,
    status: overrides.status ?? (hasTokens ? 'connected' : 'configuring'),
    error_message: null,
    created_at: now,
    updated_at: now,
  });
  await tenantTable('microsoft_email_provider_config').insert({
    email_provider_id: providerId,
    tenant: testTenant,
    client_id: 'profile-client-id',
    client_secret: 'stored-secret',
    tenant_id: 'directory-tenant-guid',
    microsoft_profile_id: overrides.microsoftProfileId ?? profileId,
    client_secret_ref: profileSecretRef,
    redirect_uri: REDIRECT_URI,
    auto_process_emails: true,
    max_emails_per_sync: 50,
    folder_filters: JSON.stringify(['Inbox']),
    access_token: 'old-access',
    refresh_token: refreshToken,
    token_expires_at: new Date(Date.now() + 3600000).toISOString(),
    webhook_subscription_id: 'old-sub',
    webhook_verification_token: 'old-token',
    webhook_expires_at: new Date(Date.now() + 7200000).toISOString(),
    last_subscription_renewal: now,
    delivery_mode: 'webhook',
    webhook_silent_runs: 0,
    next_subscription_probe_at: null,
    created_at: now,
    updated_at: now,
  });
  return providerId;
}

async function readProviderRow(providerId: string) {
  return tenantTable<any>('microsoft_email_provider_config')
    .where('email_provider_id', providerId)
    .first();
}

async function readProviderStatus(providerId: string) {
  return tenantTable<any>('email_providers').where('id', providerId).first();
}

describe('Microsoft email OAuth callback route (DB-backed behavioral)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();

    testDb = await createTestDbConnection({ recreate: false });
    testTenant = uuidv4();
    sessionUserId = uuidv4();
    await tenantFixtureTable().insert({
      tenant: testTenant,
      client_name: 'MS Callback Test Client',
      email: 'ms-callback@client.com',
      created_at: new Date(),
      updated_at: new Date(),
    });
    profileId = await seedProfile();
    profileSecretRef = `microsoft_profile_${profileId}_client_secret`;
  }, 180_000);

  afterAll(async () => {
    if (testTenant) {
      await tenantTable('microsoft_email_provider_config').delete();
      await tenantTable('email_providers').delete();
      await tenantTable('microsoft_profiles').delete();
      await tenantFixtureTable().where('tenant', testTenant).delete();
    }
    await testDb?.destroy().catch(() => undefined);
  }, 30_000);

  beforeEach(() => {
    tokenPost.mockReset().mockResolvedValue({
      data: { access_token: 'new-access-token', refresh_token: 'new-refresh-token', expires_in: 3600 },
    });
    reconcileProviderMessages.mockClear();
    capturedAdapterConfigs.length = 0;
    deletedSubscriptions.length = 0;
    usePollingDeliveryCalls.length = 0;
    registerWebhookCalls = 0;
    isSharedMailbox = false;
    connectError = null;
    failSetupWebhook = false;
    failSetupWebhookMessage = 'graph subscription persistence failed';
    failSetupWebhookKind = null;
    failSetupWebhookGraphError = null;
    issuerResolutionError = null;
    vi.stubEnv('PUBLIC_WEBHOOK_BASE_URL', 'https://psa.example.com');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('issuer revalidation failure', () => {
    /** The page as sent, plus the payload it posts to the opener. */
    async function failIssuerRevalidation(error: Error) {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });
      issuerResolutionError = error;
      const response = await runWithApiKeyUser(
        { user_id: sessionUserId, tenant: testTenant, user_type: 'internal' },
        () => GET(callbackRequest({ code: 'auth-code', state }))
      );
      const html = await response.text();
      const payload = await parsePostMessage(new Response(html));
      return { visible: html.split('<script>')[0], payload };
    }

    it('shows fixed text for an unexpected error, not its message', async () => {
      const { visible, payload } = await failIssuerRevalidation(new Error('INTERNAL-DETAIL-MARKER'));

      const fallback = 'The selected Microsoft application could not be verified. Check the Microsoft app setup and try again.';
      expect(payload).toMatchObject({ success: false, errorDescription: fallback });
      expect(visible).toContain(fallback);
      expect(visible).not.toContain('INTERNAL-DETAIL-MARKER');
      expect(JSON.stringify(payload)).not.toContain('INTERNAL-DETAIL-MARKER');
    });

    it('still shows the message of an issuer error', async () => {
      const message = 'The chosen Microsoft application is not ready.';
      const { visible, payload } = await failIssuerRevalidation(
        new MicrosoftEmailIssuerError(MICROSOFT_EMAIL_ISSUER_ERRORS.ISSUER_NOT_READY, message)
      );

      expect(payload).toMatchObject({
        success: false,
        error: MICROSOFT_EMAIL_ISSUER_ERRORS.ISSUER_NOT_READY,
        errorDescription: message,
      });
      expect(visible).toContain(message);
    });
  });

  describe('success path', () => {
    it('success create: writes tokens + issuer pin atomically and returns success', async () => {
      const providerId = await seedProvider({ refreshToken: null });
      const state = await signAndStoreState({ purpose: 'create', providerId });

      const startedAt = Date.now();
      const { payload } = await invokeCallback({ code: 'auth-code-create', state });
      const finishedAt = Date.now();

      expect(payload).toEqual({
        type: 'oauth-callback', provider: 'microsoft', success: true, providerId,
      });
      expect(JSON.stringify(payload)).not.toContain(state);
      expect(JSON.stringify(payload)).not.toMatch(/auth-code-create|new-access-token|new-refresh-token/);

      const config = await readProviderRow(providerId);
      // The mocked token lifetime is 3600 seconds.
      const expiresAt = new Date(config.token_expires_at).getTime();
      expect(expiresAt).toBeGreaterThanOrEqual(startedAt + 3600_000);
      expect(expiresAt).toBeLessThanOrEqual(finishedAt + 3600_000);
      expect(config).toMatchObject({
        client_id: 'profile-client-id',
        microsoft_profile_id: profileId,
        client_secret_ref: profileSecretRef,
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
      });
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
    });

    it('the success page carries status only and posts to no wildcard origin', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });

      const response = await runWithApiKeyUser(
        { user_id: sessionUserId, tenant: testTenant, user_type: 'internal' },
        () => GET(callbackRequest({ code: 'auth-code-status-only', state }))
      );
      const html = await response.text();
      const decoded = Buffer.from(/atob\('([^']+)'\)/.exec(html)![1], 'base64').toString('utf8');

      expect(JSON.parse(decoded).success).toBe(true);
      for (const secret of ['new-access-token', 'new-refresh-token', 'auth-code-status-only', state]) {
        expect(decoded).not.toContain(secret);
        expect(html).not.toContain(secret);
      }
      expect(html).not.toContain("'*'");
    });

    it('a persistence failure whose message carries tokens exposes none to the browser', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });
      // Database errors interpolate bound values, so the message can hold tokens.
      failSetupWebhook = true;
      failSetupWebhookMessage = `update failed: 'new-access-token', 'new-refresh-token'`;

      const response = await runWithApiKeyUser(
        { user_id: sessionUserId, tenant: testTenant, user_type: 'internal' },
        () => GET(callbackRequest({ code: 'auth-code-leak', state }))
      );
      const html = await response.text();
      const decoded = Buffer.from(/atob\('([^']+)'\)/.exec(html)![1], 'base64').toString('utf8');

      expect(JSON.parse(decoded).success).toBe(false);
      expect(decoded).not.toContain('new-access-token');
      expect(decoded).not.toContain('new-refresh-token');
    });

    it.each(['a code', 'a Microsoft error'])(
      'a user without the permission changes nothing when the callback carries %s',
      async (kind) => {
        const providerId = await seedProvider({});
        const state = await signAndStoreState({ purpose: 'reconnect', providerId });
        const before = await readProviderRow(providerId);
        const statusBefore = await readProviderStatus(providerId);

        // A client-portal user is refused whatever the permission check says.
        const response = await runWithApiKeyUser(
          { user_id: sessionUserId, tenant: testTenant, user_type: 'client' },
          () => GET(callbackRequest(
            kind === 'a code' ? { code: 'auth-code-denied', state } : { error: 'access_denied', state }
          ))
        );

        expect(await parsePostMessage(response)).toMatchObject({
          success: false,
          error: kind === 'a code' ? 'forbidden' : 'access_denied',
        });
        expect(await readProviderRow(providerId)).toEqual(before);
        expect(await readProviderStatus(providerId)).toEqual(statusBefore);
        expect(capturedAdapterConfigs).toHaveLength(0);
      }
    );

    it('success reconnect: refreshes tokens and keeps the pinned issuer', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });

      const { payload } = await invokeCallback({ code: 'auth-code-reconnect', state });

      expect(payload).toMatchObject({ type: 'oauth-callback', provider: 'microsoft', success: true });

      const config = await readProviderRow(providerId);
      expect(config).toMatchObject({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        client_id: 'profile-client-id',
        microsoft_profile_id: profileId,
        client_secret_ref: profileSecretRef,
      });
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
    });

    it('a signed state is single-use: the second callback with the same state is a replay and changes nothing', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });

      const first = await invokeCallback({ code: 'auth-code-once', state });
      expect(first.payload.success).toBe(true);

      const second = await invokeCallback({ code: 'auth-code-twice', state });
      expect(second.payload.success).toBe(false);
      expect(second.payload.error).toBe(MICROSOFT_EMAIL_ISSUER_ERRORS.REPLAYED_STATE);

      // Tokens reflect only the first (consumed) callback.
      const config = await readProviderRow(providerId);
      expect(config.refresh_token).toBe('new-refresh-token');
    });
  });

  describe('blocker 2: the unsigned HTTP initiate path is gone for Microsoft', () => {
    it('rejects Microsoft initiation with no unsigned state (the signed server action is the only Microsoft path)', async () => {
      const request = new NextRequest('http://localhost:3000/api/email/oauth/initiate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'microsoft' }),
      });

      const response = await runWithApiKeyUser(
        { user_id: sessionUserId, tenant: testTenant, user_type: 'internal' },
        () => initiatePost(request)
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body).not.toHaveProperty('authUrl');
      expect(body).not.toHaveProperty('state');
      expect(String(body.error)).toContain('explicit application selection');
    });

    it('still serves the Google initiate, with a signed state', async () => {
      tenantSecrets.set(`${testTenant}:google_client_id`, 'google-client');
      // Google initiate resolves the tenant's client as an ID + secret pair.
      tenantSecrets.set(`${testTenant}:google_client_secret`, 'google-secret');
      vi.stubEnv('NEXT_PUBLIC_BASE_URL', 'https://psa.example.com');
      vi.stubEnv('NEXTAUTH_SECRET', 'initiate-route-test-secret');
      const providerId = uuidv4();
      await tenantTable('email_providers').insert({
        id: providerId,
        tenant: testTenant,
        provider_type: 'google',
        provider_name: 'Gmail',
        mailbox: `gmail-${providerId.slice(0, 8)}@client.com`,
        is_active: true,
        status: 'configuring',
        created_at: new Date(),
        updated_at: new Date(),
      });
      const request = new NextRequest('http://localhost:3000/api/email/oauth/initiate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'google', providerId }),
      });

      const response = await runWithApiKeyUser(
        { user_id: sessionUserId, tenant: testTenant, user_type: 'internal' },
        () => initiatePost(request)
      );
      tenantSecrets.delete(`${testTenant}:google_client_id`);
      tenantSecrets.delete(`${testTenant}:google_client_secret`);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.provider).toBe('google');
      expect(body.state.split('.')).toHaveLength(2);
    });
  });

  it('writes safe OAuth guidance and references, then recovers an authorization-paused mailbox', async () => {
    const providerId = await seedProvider({});
    const pausedAt = new Date();
    await tenantTable('email_providers').where({ id: providerId }).update({
      inbound_paused_at: pausedAt,
      inbound_pause_reason: 'auth_failure',
      inbound_auth_failure_count: 3,
    });
    await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).update({
      last_callback_diagnostic: JSON.stringify({ status: 'stale-diagnostic' }),
    });

    const traceId = uuidv4();
    const correlationId = uuidv4();
    const fakeDescription = "private-description redirect URI 'https://provider.example/fake-url-secret'";
    const redirectState = await signAndStoreState({ purpose: 'reconnect', providerId });
    const exchangeState = await signAndStoreState({ purpose: 'reconnect', providerId });
    const fallbackState = await signAndStoreState({ purpose: 'reconnect', providerId });
    const logs = (['error', 'warn', 'log', 'info'] as const)
      .map(method => vi.spyOn(console, method).mockImplementation(() => undefined));
    const checkFailure = async (payload: Record<string, unknown>, code: string, message: RegExp, reference = '') => {
      expect(payload).toMatchObject({
        type: 'oauth-callback', provider: 'microsoft', success: false, error: code,
        errorDescription: expect.stringMatching(message),
      });
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('error');
      expect(provider.error_message).toBe(`${code}: ${payload.errorDescription}${reference}`);
      const emitted = JSON.stringify([payload, provider.error_message, logs.flatMap(spy => spy.mock.calls)]);
      for (const secret of [
        'private-description', 'fake-url-secret', 'fake-id-secret', 'fake-auth-code', 'fake-provider-code',
        'fake-token-secret', 'profile-secret-value', redirectState, exchangeState, fallbackState,
      ]) expect(emitted).not.toContain(secret);
      return provider;
    };

    try {
      const redirect = await invokeCallback({
        state: redirectState,
        error: 'fake-provider-code',
        error_description: `AADSTS50011: ${fakeDescription}\nTrace ID: ${traceId}`,
        correlation_id: `${correlationId}-fake-id-secret`,
      });
      expect(redirect.payload).not.toHaveProperty('support');
      const afterRedirect = await checkFailure(redirect.payload, 'aadsts_50011_redirect_uri', /Web redirect URIs/,
        ` (Microsoft reference: AADSTS50011, Trace ID: ${traceId})`);

      const tampered = await invokeCallback({ error: 'fake-provider-code', state: redirectState + 'fake-token-secret' });
      expect(tampered.payload.error).toBe(MICROSOFT_EMAIL_ISSUER_ERRORS.INVALID_STATE);
      await invokeCallback({ error: 'fake-provider-code', state: redirectState });
      expect(await readProviderStatus(providerId)).toEqual(afterRedirect);

      tokenPost.mockImplementationOnce(async (_url, data) => {
        expect(new URLSearchParams(data).get('code')).toBe('fake-auth-code');
        throw Object.assign(new Error('fake-token-secret'), {
          config: { data },
          response: { status: 401, data: {
            error: 'invalid_client', error_codes: [7000222],
            error_description: `AADSTS50011: ${fakeDescription}`, trace_id: 'fake-id-secret', correlation_id: correlationId,
          } },
        });
      });
      const exchange = await invokeCallback({ code: 'fake-auth-code', state: exchangeState });
      expect(exchange.payload).not.toHaveProperty('support');
      await checkFailure(exchange.payload, 'aadsts_7000222_expired_secret', /create a new secret in Azure/i,
        ` (Microsoft reference: AADSTS7000222, Correlation ID: ${correlationId})`);

      tokenPost.mockRejectedValueOnce({
        response: { status: 400, data: { error: 'fake-provider-code', error_description: fakeDescription } },
        config: { data: 'client_secret=fake-token-secret' },
      });
      const fallback = await invokeCallback({ code: 'fake-auth-code', state: fallbackState });
      await checkFailure(fallback.payload, 'token_exchange_failed', /Start authorization again/);
      expect((await readProviderRow(providerId)).refresh_token).toBe('old-refresh');

      isSharedMailbox = true;
      const freshState = await signAndStoreState({ purpose: 'reconnect', providerId });
      const recovered = await invokeCallback({ code: 'fresh-code', state: freshState });
      expect(recovered.payload.success).toBe(true);
      expect(reconcileProviderMessages).toHaveBeenCalledWith(expect.objectContaining({
        providerId, tenant: testTenant, since: pausedAt,
      }));
      expect(usePollingDeliveryCalls).toHaveLength(1);
      expect(registerWebhookCalls).toBe(0);
      expect(await readProviderRow(providerId)).toMatchObject({
        refresh_token: 'new-refresh-token',
        access_token: 'new-access-token',
        webhook_subscription_id: null,
        delivery_mode: 'polling',
        last_callback_diagnostic: null,
      });
      expect(await readProviderStatus(providerId)).toMatchObject({
        status: 'connected', error_message: null,
        inbound_paused_at: null, inbound_pause_reason: null, inbound_auth_failure_count: 0,
      });
    } finally {
      logs.forEach(spy => spy.mockRestore());
    }
  });

  it.each([
    { label: 'zero', expiresIn: 0 },
    { label: 'negative', expiresIn: -3600 },
    { label: 'outside the Date range', expiresIn: 9e12 },
    { label: 'too short to represent a future Date', expiresIn: 0.0001 },
  ])('rejects a 200 token response with a $label lifetime before persisting credentials', async ({ expiresIn }) => {
    const providerId = await seedProvider();
    const originalConfig = await readProviderRow(providerId);
    const state = await signAndStoreState({ purpose: 'reconnect', providerId });
    tokenPost.mockResolvedValueOnce({
      status: 200,
      data: {
        access_token: 'private-new-access',
        refresh_token: 'private-new-refresh',
        expires_in: expiresIn,
        error_description: 'private-provider-text',
      },
    });

    const logs = (['error', 'warn', 'log', 'info'] as const)
      .map(method => vi.spyOn(console, method).mockImplementation(() => undefined));
    try {
      const { payload } = await invokeCallback({ code: 'private-auth-code', state });
      expect(payload).toMatchObject({
        success: false, error: 'token_exchange_failed',
        errorDescription: expect.stringMatching(/Start authorization again/),
      });
      const provider = await readProviderStatus(providerId);
      expect(provider).toMatchObject({
        status: 'error', error_message: `token_exchange_failed: ${payload.errorDescription}`,
      });
      const emitted = JSON.stringify([payload, provider.error_message, logs.flatMap(spy => spy.mock.calls)]);
      expect(emitted).not.toMatch(/private-|profile-secret-value|error_description/);
      expect(emitted).not.toContain(state);
      expect(await readProviderRow(providerId)).toEqual(originalConfig);
      expect(capturedAdapterConfigs).toHaveLength(0);
      expect(registerWebhookCalls).toBe(0);
      expect(deletedSubscriptions).toHaveLength(0);
      expect(usePollingDeliveryCalls).toHaveLength(0);
      expect(reconcileProviderMessages).not.toHaveBeenCalled();
    } finally {
      logs.forEach(spy => spy.mockRestore());
    }
  });

  describe('blocker 1: Microsoft-error callbacks are fully guarded', () => {
    it('does not log authorization code, signed state or provider error description on denial', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });
      const code = 'synthetic-sensitive-authorization-code';
      const description = 'synthetic-private-provider-description';
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const { payload } = await invokeCallback({ error: 'access_denied', error_description: description, code, state });
        expect(payload).toMatchObject({ success: false, error: 'access_denied' });
        expect((await readProviderStatus(providerId)).status).toBe('error');
        const logged = JSON.stringify(errors.mock.calls);
        expect(logged).toContain('[MS OAuth] OAuth error from Microsoft:');
        for (const sensitive of [code, state, description]) expect(logged).not.toContain(sensitive);
      } finally {
        errors.mockRestore();
      }
    });

    it('a valid signed error callback attributes the failure after consuming the nonce and running the guard', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });

      const { payload } = await invokeCallback({ error: 'access_denied', state });
      expect(payload.success).toBe(false);

      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('error');
      expect(String(provider.error_message)).toContain('access_denied');

      // The error path consumed the nonce: a later success callback using the
      // same state is a replay and must NOT write tokens.
      const replay = await invokeCallback({ code: 'auth-code-after-error', state });
      expect(replay.payload.success).toBe(false);
      expect(replay.payload.error).toBe(MICROSOFT_EMAIL_ISSUER_ERRORS.REPLAYED_STATE);
      const config = await readProviderRow(providerId);
      expect(config.refresh_token).toBe('old-refresh');
    });

    it('a forged (tampered) error callback changes nothing', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });
      const forged = `${state.slice(0, -1)}${state.endsWith('A') ? 'B' : 'A'}`;

      const { payload } = await invokeCallback({ error: 'access_denied', state: forged });
      expect(payload.success).toBe(false);

      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });

    it('an unsigned base64 state at the callback is rejected outright (blocker 2 — no dual acceptance)', async () => {
      const providerId = await seedProvider({});
      const unsigned = Buffer.from(
        JSON.stringify({ tenant: testTenant, userId: sessionUserId, providerId, timestamp: Date.now() })
      ).toString('base64');

      const { payload } = await invokeCallback({ error: 'access_denied', state: unsigned });
      expect(payload.success).toBe(false);
      expect(payload.error).toBe(MICROSOFT_EMAIL_ISSUER_ERRORS.INVALID_STATE);

      const successPayload = await invokeCallback({ code: 'unsigned-code', state: unsigned });
      expect(successPayload.payload.success).toBe(false);
      expect(successPayload.payload.error).toBe(MICROSOFT_EMAIL_ISSUER_ERRORS.INVALID_STATE);

      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });

    it('a state signed for another user cannot attribute an error (foreign session)', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId, userId: 'some-other-user' });

      const { payload } = await invokeCallback({ error: 'access_denied', state }, {
        user_id: sessionUserId,
        tenant: testTenant,
      });
      expect(payload.success).toBe(false);

      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });

    it('a state signed for another workspace cannot attribute an error', async () => {
      const providerId = await seedProvider({});
      const otherTenant = uuidv4();
      await tenantFixtureTable()
        .insert({
          tenant: otherTenant,
          client_name: 'Other Workspace',
          email: 'other@workspace.com',
          created_at: new Date(),
          updated_at: new Date(),
        })
        .onConflict('tenant')
        .ignore();
      try {
        const state = await signAndStoreState({ purpose: 'reconnect', providerId, tenant: otherTenant });

        const { payload } = await invokeCallback({ error: 'access_denied', state }, {
          user_id: sessionUserId,
          tenant: testTenant,
        });
        expect(payload.success).toBe(false);

        const provider = await readProviderStatus(providerId);
        expect(provider.status).toBe('connected');
        expect(provider.error_message).toBeNull();
      } finally {
        await tenantFixtureTable().where('tenant', otherTenant).delete();
      }
    });

    it('a replayed error callback (nonce already consumed) does not write again', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });

      const first = await invokeCallback({ error: 'access_denied', state });
      expect(first.payload.success).toBe(false);

      // Second error callback with the same state: nonce already consumed.
      const second = await invokeCallback({ error: 'access_denied', state });
      expect(second.payload.success).toBe(false);

      // Exactly one attribution; error_message is stable.
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('error');
      expect(String(provider.error_message)).toContain('access_denied');
    });
  });

  describe('blockers 4+5: post-token persistence failure reaches compensation and never marks error', () => {
    it('a non-validation subscription error (e.g. a DB persistence failure) propagates to compensation and is NOT treated as a polling fallback', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });

      // The real adapter classifies a failed webhook_subscription_id UPDATE as
      // kind 'other' (it has no Graph status/code). Such a failure must NOT be
      // silently downgraded to the polling fallback — that would leave the
      // config row pointing at a subscription deleted from Graph.
      failSetupWebhook = true;
      failSetupWebhookKind = 'other';
      failSetupWebhookMessage = 'Failed to persist Microsoft webhook subscription state with private-credential';
      const warningLog = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const { payload } = await invokeCallback({ code: 'auth-code-db-persist-fail', state });
        expect(payload).toMatchObject({
          success: false,
          error: MICROSOFT_EMAIL_ISSUER_ERRORS.CALLBACK_PERSISTENCE_FAILED,
          errorDescription: expect.stringMatching(/Reconnect the mailbox/),
        });
        expect(JSON.stringify([payload, warningLog.mock.calls])).not.toContain('private-credential');
      } finally {
        warningLog.mockRestore();
      }

      // Compensation ran and deleted the created Graph subscription; the row
      // landed on coherent polling (never the new or deleted-prior id).
      expect(deletedSubscriptions).toEqual(['new-sub']);
      const config = await readProviderRow(providerId);
      expect(config.webhook_subscription_id).not.toBe('new-sub');
      expect(config.webhook_subscription_id).not.toBe('old-sub');
      expect(config).toMatchObject({
        delivery_mode: 'polling',
        webhook_silent_runs: 0,
        last_webhook_delivery_at: null,
      });
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });

    it('when subscription persistence fails after Graph create/delete, compensation deletes the created subscription, the restored row has no stale subscription id, and the provider is NOT marked error', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });

      failSetupWebhook = true;
      failSetupWebhookMessage = 'failed persisting webhook subscription state to database';

      const { payload } = await invokeCallback({ code: 'auth-code-persist-fail', state });
      expect(payload.success).toBe(false);
      expect(payload.error).toBe(MICROSOFT_EMAIL_ISSUER_ERRORS.CALLBACK_PERSISTENCE_FAILED);

      // The compensation deleted the Graph subscription the failed setup created.
      expect(deletedSubscriptions).toEqual(['new-sub']);

      // DB is restored to the prior connected snapshot with NO stale
      // subscription id (the old subscription was deleted from Graph by the
      // failed setup, so the row lands on coherent polling).
      const config = await readProviderRow(providerId);
      expect(config).toMatchObject({
        client_id: 'profile-client-id',
        microsoft_profile_id: profileId,
        client_secret_ref: profileSecretRef,
        access_token: 'old-access',
        refresh_token: 'old-refresh',
        webhook_subscription_id: null,
        webhook_expires_at: null,
        delivery_mode: 'polling',
        webhook_silent_runs: 0,
        last_webhook_delivery_at: null,
      });
      expect(config.webhook_subscription_id).not.toBe('new-sub');
      expect(config.webhook_subscription_id).not.toBe('old-sub');

      // Blocker 5: the outer callback error handling must NOT have marked the
      // restored provider `error`.
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });

    it('a retry after a compensated persistence failure completes cleanly with no duplicate subscriptions', async () => {
      const providerId = await seedProvider({});
      const deletedSubs: string[] = [];

      failSetupWebhook = true;
      const state1 = await signAndStoreState({ purpose: 'reconnect', providerId });
      const first = await invokeCallback({ code: 'code-attempt-1', state: state1 });
      expect(first.payload.success).toBe(false);
      deletedSubs.push(...deletedSubscriptions);
      expect(deletedSubs).toEqual(['new-sub']);

      // Retry with a fresh signed state completes cleanly.
      failSetupWebhook = false;
      const state2 = await signAndStoreState({ purpose: 'reconnect', providerId });
      const second = await invokeCallback({ code: 'code-attempt-2', state: state2 });
      expect(second.payload.success).toBe(true);

      // Single coherent row, no stale deleted subscription id, no error status.
      const rows = await tenantTable<any>('microsoft_email_provider_config')
        .where('email_provider_id', providerId)
        .select('*');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        client_id: 'profile-client-id',
        microsoft_profile_id: profileId,
      });
      // The failed attempt's subscription was deleted from Graph; neither the
      // deleted id nor the failed attempt's id is persisted (the stub adapter
      // records no replacement subscription on the clean retry).
      expect(rows[0].webhook_subscription_id).not.toBe('new-sub');
      expect(rows[0].webhook_subscription_id).not.toBe('old-sub');
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });
  });

  describe('T002 & T003: polling fallback for non-public URLs, Graph 400 InvalidRequest, and shared mailboxes', () => {
    it('T002: retains newly exchanged tokens and enters polling mode when Graph POST /subscriptions returns 400 InvalidRequest', async () => {
      const providerId = await seedProvider({ refreshToken: null });
      const state = await signAndStoreState({ purpose: 'create', providerId });
      failSetupWebhookGraphError = {
        message: 'Request failed with status code 400',
        response: {
          status: 400,
          data: {
            error: {
              code: 'InvalidRequest',
              message: 'Subscription request could not be completed for target endpoint',
            },
          },
        },
      };

      const { payload } = await invokeCallback({ code: 'auth-code-400-invalid-request', state });

      expect(payload).toMatchObject({ type: 'oauth-callback', provider: 'microsoft', success: true });
      expect(registerWebhookCalls).toBe(1);
      expect(usePollingDeliveryCalls).toHaveLength(1);

      const config = await readProviderRow(providerId);
      expect(config).toMatchObject({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        delivery_mode: 'polling',
        webhook_subscription_id: null,
      });
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });

    it('T002: retains newly exchanged tokens and enters polling mode without calling POST /subscriptions when webhook base URL is non-public', async () => {
      vi.stubEnv('PUBLIC_WEBHOOK_BASE_URL', 'http://192.168.1.50:3000');
      const providerId = await seedProvider({ refreshToken: null });
      const state = await signAndStoreState({ purpose: 'create', providerId });

      const { payload } = await invokeCallback({ code: 'auth-code-private-url', state });

      expect(payload).toMatchObject({ type: 'oauth-callback', provider: 'microsoft', success: true });
      expect(registerWebhookCalls).toBe(0);
      expect(usePollingDeliveryCalls).toHaveLength(1);
      expect(usePollingDeliveryCalls[0].reason).toMatch(/HTTPS/i);

      const config = await readProviderRow(providerId);
      expect(config).toMatchObject({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        delivery_mode: 'polling',
        webhook_subscription_id: null,
      });
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });

    it('T002: still rolls back prior tokens when Graph returns 401 authentication error', async () => {
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });
      failSetupWebhookGraphError = {
        message: 'Request failed with status code 401',
        response: {
          status: 401,
          data: {
            error: {
              code: 'InvalidAuthenticationToken',
              message: 'Access token is invalid',
            },
          },
        },
      };

      const { payload } = await invokeCallback({ code: 'auth-code-401', state });

      expect(payload.success).toBe(false);
      expect(payload.error).toBe(MICROSOFT_EMAIL_ISSUER_ERRORS.CALLBACK_PERSISTENCE_FAILED);
      expect(usePollingDeliveryCalls).toHaveLength(0);

      const config = await readProviderRow(providerId);
      expect(config).toMatchObject({
        access_token: 'old-access',
        refresh_token: 'old-refresh',
      });
    });

    it('T003: retains newly exchanged tokens and enters polling mode without calling POST /subscriptions for a verified shared/delegated mailbox', async () => {
      isSharedMailbox = true;
      const providerId = await seedProvider({ refreshToken: null });
      const state = await signAndStoreState({ purpose: 'create', providerId });

      const { payload } = await invokeCallback({ code: 'auth-code-shared-mailbox', state });

      expect(payload).toMatchObject({ type: 'oauth-callback', provider: 'microsoft', success: true });
      expect(registerWebhookCalls).toBe(0);
      expect(usePollingDeliveryCalls).toEqual([
        expect.objectContaining({
          providerId,
          tenant: testTenant,
          reason: 'Shared or delegated mailbox uses polling delivery',
        }),
      ]);

      const config = await readProviderRow(providerId);
      expect(config).toMatchObject({
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        delivery_mode: 'polling',
        webhook_subscription_id: null,
      });
      const provider = await readProviderStatus(providerId);
      expect(provider.status).toBe('connected');
      expect(provider.error_message).toBeNull();
    });

    it('T003: rolls back prior tokens when connect() fails with 403 before shared mailbox polling fallback', async () => {
      isSharedMailbox = true;
      connectError = Object.assign(new Error('Request failed with status code 403'), {
        status: 403,
        code: 'ErrorAccessDenied',
      });
      const providerId = await seedProvider({});
      const state = await signAndStoreState({ purpose: 'reconnect', providerId });

      const { payload } = await invokeCallback({ code: 'auth-code-shared-403', state });

      expect(payload.success).toBe(false);
      expect(registerWebhookCalls).toBe(0);
      expect(usePollingDeliveryCalls).toHaveLength(0);

      const config = await readProviderRow(providerId);
      expect(config).toMatchObject({
        access_token: 'old-access',
        refresh_token: 'old-refresh',
      });
    });
  });
});
