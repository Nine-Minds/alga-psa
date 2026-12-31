/**
 * Integration test for email provider creation functionality
 *
 * Exercises the live createEmailProvider/upsertEmailProvider action contract:
 * per-vendor snake_case config payloads (googleConfig/microsoftConfig), rows in
 * email_providers plus the per-vendor config tables, and Google OAuth client
 * credentials owned by tenant secrets rather than the database.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import process from 'node:process';
import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import axios from 'axios';
import { ImapFlow } from 'imapflow';
import { NextRequest } from 'next/server';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { getImapOauthSecretNames } from '@alga-psa/shared/services/email/imapOutboundTarget';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createUser } from '../../../test-utils/testDataFactory';
import { createEmailProvider, testEmailProviderConnection, updateEmailProvider } from '@alga-psa/integrations/actions/email-actions/emailProviderActions';

const outboundRequest = axios.post;

// This suite exercises persistence with a real database. Authorization is
// covered behaviorally in the action unit suite, so grant the action boundary
// here rather than depending on the test fixture user's roles.
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
// The IMAP OAuth route's shared mutation gate imports the source alias rather
// than the package entrypoint used by the email actions above.
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ user_id: oauthTestUserId, tenant: testTenant, user_type: 'internal' }),
}));
vi.mock('@/lib/productAccess', () => ({
  assertTenantProductAccess: async () => {},
  isProductAccessError: () => false,
}));
vi.mock('axios', () => ({ default: { post: vi.fn() } }));
// Keep URL validation real while resolving fixture-only DNS names without
// depending on public DNS. HTTP and IMAP transports remain mocked below.
// Core safeFetch uses dns.promises; the shared IMAP policy imports the
// promises module directly, so both entry points need the fixture resolver.
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  return {
    ...actual,
    default: {
      ...actual.default,
      promises: {
        ...actual.default.promises,
        lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
      },
    },
  };
});
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) },
}));
vi.mock('imapflow', () => ({
  ImapFlow: vi.fn(function ImapFlow() {
    return { connect: vi.fn(async () => undefined), logout: vi.fn(async () => undefined), close: vi.fn() };
  }),
}));
vi.mock('imapflow', () => ({ ImapFlow: vi.fn() }));

let testDb: Knex;
let testTenant: string;
let oauthTestUserId: string;
let microsoftProfileId: string;
let microsoftProfileSecretRef: string;
let microsoftProfileSecretEnvKey: string;

const microsoftProfileClientId = 'profile-client-id';
const microsoftProfileClientSecret = 'profile-client-secret';
const microsoftProfileTenantId = 'profile-tenant-id';

function tenantTable<Row extends object = Record<string, unknown>>(table: string) {
  return tenantDb(testDb, testTenant).table<Row>(table);
}

function tenantFixtureTable() {
  return tenantDb(testDb, testTenant).unscoped(
    'tenants',
    'Email provider creation test fixture creates and removes tenant rows'
  );
}

// Route the action's tenant resolution (global withAuth mock) and any
// createTenantKnex callers at our test database/tenant.
// Opt in to the allow-by-default '@alga-psa/auth/rbac' mock (not global on purpose;
// see ../helpers/allowAllRbac.ts). Fixture tenants here don't seed role_permissions.
vi.mock('@alga-psa/auth/rbac', async (importOriginal) =>
  (await import('../helpers/allowAllRbac')).allowAllRbac(importOriginal as any));

vi.mock('../../lib/db', () => ({
  getCurrentTenantId: () => testTenant,
  createTenantKnex: vi.fn().mockImplementation(async () => ({
    knex: testDb,
    tenant: testTenant
  }))
}));

// The action gets its connection from @alga-psa/db; keep the real facade but
// point the connection at the test database.
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: testDb, tenant: testTenant })),
  };
});

function googleConfig(overrides: Record<string, unknown> = {}) {
  return {
    client_id: 'test-client-id.apps.googleusercontent.com',
    client_secret: 'test-client-secret',
    project_id: 'test-project-id',
    redirect_uri: 'http://localhost:3000/api/auth/google/callback',
    label_filters: ['INBOX', 'UNREAD'],
    auto_process_emails: true,
    max_emails_per_sync: 50,
    ...overrides
  } as any;
}

function tokenResponse(tokens: Record<string, unknown>) {
  return { status: 200, data: tokens } as any;
}

describe('Email Provider Creation', () => {

  beforeAll(async () => {
    testDb = await createTestDbConnection();
    testTenant = uuidv4();

    // Create test tenant
    await tenantFixtureTable().insert({
      tenant: testTenant,
      client_name: 'Test Client',
      email: 'test@client.com',
      created_at: new Date(),
      updated_at: new Date()
    });
    oauthTestUserId = await createUser(testDb, testTenant, { username: 'email-provider-oauth-admin' });

    microsoftProfileId = uuidv4();
    microsoftProfileSecretRef = `microsoft_profile_${microsoftProfileId}_client_secret`;
    microsoftProfileSecretEnvKey = `TENANT_${testTenant}_${microsoftProfileSecretRef}`;
    // Exercise the resolver's real environment-backed tenant secret provider.
    process.env[microsoftProfileSecretEnvKey] = microsoftProfileClientSecret;

    const now = new Date();
    await tenantTable('microsoft_profiles').insert({
      tenant: testTenant,
      profile_id: microsoftProfileId,
      display_name: 'Email Provider Creation Profile',
      display_name_normalized: 'email provider creation profile',
      client_id: microsoftProfileClientId,
      tenant_id: microsoftProfileTenantId,
      client_secret_ref: microsoftProfileSecretRef,
      capabilities: JSON.stringify(['email']),
      is_default: true,
      is_archived: false,
      archived_at: null,
      created_by: null,
      updated_by: null,
      created_at: now,
      updated_at: now
    });
    await tenantTable('microsoft_profile_consumer_bindings').insert({
      tenant: testTenant,
      consumer_type: 'email',
      profile_id: microsoftProfileId,
      created_by: null,
      updated_by: null,
      created_at: now,
      updated_at: now
    });
  });

  afterAll(async () => {
    // Cleanup
    delete process.env[microsoftProfileSecretEnvKey];
    await tenantTable('google_email_provider_config').delete();
    await tenantTable('microsoft_email_provider_config').delete();
    await tenantTable('imap_oauth_states').delete();
    await tenantTable('email_oauth_grants').delete();
    await tenantTable('users').where({ user_id: oauthTestUserId }).delete();
    await tenantTable('email_providers').delete();
    await tenantTable('microsoft_profile_consumer_bindings').delete();
    await tenantTable('microsoft_profiles').delete();
    await tenantFixtureTable().where('tenant', testTenant).delete();
    await testDb.destroy();
  });

  describe('Google Provider', () => {
    it('should create a new Google email provider with all required fields', async () => {
      // Arrange
      const providerData = {
        tenant: testTenant,
        providerType: 'google' as const,
        providerName: 'Client Gmail Support',
        mailbox: 'support@client.com',
        isActive: true,
        googleConfig: googleConfig()
      };

      // Act (skipAutomation: no live Pub/Sub or Gmail watch setup in tests)
      const result = await createEmailProvider(providerData, true);

      // Assert
      expect(result).toBeDefined();
      expect(result.provider).toBeDefined();
      expect(result.provider.id).toBeDefined();
      expect(result.provider.providerName).toBe('Client Gmail Support');
      expect(result.provider.mailbox).toBe('support@client.com');
      expect(result.provider.providerType).toBe('google');
      expect(result.provider.isActive).toBe(true);
      expect(result.provider.status).toBe('configuring');

      // Verify it was saved to the database
      const dbRecord = await tenantTable<any>('email_providers')
        .where('id', result.provider.id)
        .first();

      expect(dbRecord).toBeDefined();
      expect(dbRecord.tenant).toBe(testTenant);
      expect(dbRecord.mailbox).toBe('support@client.com');

      // Vendor config row: pubsub names are derived per tenant, and OAuth
      // client credentials live in tenant secrets, not the database.
      const configRecord = await tenantTable<any>('google_email_provider_config')
        .where('email_provider_id', result.provider.id)
        .first();

      expect(configRecord).toBeDefined();
      expect(configRecord.project_id).toBe('test-project-id');
      expect(configRecord.pubsub_topic_name).toBe(`gmail-notifications-${testTenant}`);
      expect(configRecord.pubsub_subscription_name).toBe(`gmail-webhook-${testTenant}`);
      expect(configRecord.label_filters).toEqual(['INBOX', 'UNREAD']);
      expect(configRecord.client_id).toBeNull();
      expect(configRecord.client_secret).toBeNull();
    });

    it('should create a Google provider with OAuth tokens', async () => {
      // Arrange
      const tokenExpiry = new Date(Date.now() + 3600000);
      const providerData = {
        tenant: testTenant,
        providerType: 'google' as const,
        providerName: 'Authenticated Gmail',
        mailbox: 'authenticated@gmail.com',
        isActive: true,
        googleConfig: googleConfig({
          refresh_token: 'refresh-token-abc123',
          access_token: 'access-token-xyz789',
          token_expires_at: tokenExpiry.toISOString()
        })
      };

      // Act
      const result = await createEmailProvider(providerData, true);

      // Assert
      expect(result.provider).toBeDefined();

      const configRecord = await tenantTable<any>('google_email_provider_config')
        .where('email_provider_id', result.provider.id)
        .first();

      expect(configRecord.refresh_token).toBe('refresh-token-abc123');
      expect(configRecord.access_token).toBe('access-token-xyz789');
      expect(configRecord.token_expires_at).toBeDefined();
    });
  });

  describe('Microsoft Provider', () => {
    it('should create a new Microsoft email provider with an explicit issuer choice', async () => {
      // Arrange
      const providerData = {
        tenant: testTenant,
        providerType: 'microsoft' as const,
        providerName: 'Client Outlook',
        mailbox: 'outlook-support@client.com',
        isActive: true,
        microsoftIssuer: {
          kind: 'profile' as const,
          profileId: microsoftProfileId,
          clientId: microsoftProfileClientId,
        },
        microsoftConfig: {
          client_id: '',
          client_secret: '',
          tenant_id: '',
          redirect_uri: 'http://localhost:3000/api/auth/microsoft/callback',
          max_emails_per_sync: 100
        } as any
      };

      // Act
      const result = await createEmailProvider(providerData, true);

      // Assert
      expect(result.provider).toBeDefined();
      expect(result.provider.providerName).toBe('Client Outlook');
      expect(result.provider.mailbox).toBe('outlook-support@client.com');
      expect(result.provider.providerType).toBe('microsoft');
      expect(result.provider.isActive).toBe(true);

      const configRecord = await tenantTable<any>('microsoft_email_provider_config')
        .where('email_provider_id', result.provider.id)
        .first();

      // The explicit issuer selection is pinned per-provider as authoritative
      // issuer metadata, agreeing with the chosen profile.
      expect(configRecord).toMatchObject({
        client_id: microsoftProfileClientId,
        client_secret: microsoftProfileClientSecret,
        tenant_id: microsoftProfileTenantId,
        microsoft_profile_id: microsoftProfileId,
        client_secret_ref: microsoftProfileSecretRef,
        max_emails_per_sync: 100
      });
    });

    it('should reject switching to a different Microsoft app without a reconnect', async () => {
      // Arrange: a second eligible profile represents the "other" app.
      const otherProfileId = uuidv4();
      const otherSecretRef = `microsoft_profile_${otherProfileId}_client_secret`;
      const otherSecretEnvKey = `TENANT_${testTenant}_${otherSecretRef}`;
      process.env[otherSecretEnvKey] = 'other-profile-client-secret';
      const otherNow = new Date();
      await tenantTable('microsoft_profiles').insert({
        tenant: testTenant,
        profile_id: otherProfileId,
        display_name: 'Other Email App',
        display_name_normalized: 'other email app',
        client_id: 'other-profile-client-id',
        tenant_id: 'other-tenant-id',
        client_secret_ref: otherSecretRef,
        capabilities: JSON.stringify(['email']),
        is_default: false,
        is_archived: false,
        archived_at: null,
        created_by: null,
        updated_by: null,
        created_at: otherNow,
        updated_at: otherNow
      });

      // A connected provider pinned to the bound profile.
      const created = await createEmailProvider({
        tenant: testTenant,
        providerType: 'microsoft' as const,
        providerName: 'Connected Outlook',
        mailbox: 'connected-outlook@client.com',
        isActive: true,
        microsoftIssuer: {
          kind: 'profile' as const,
          profileId: microsoftProfileId,
          clientId: microsoftProfileClientId,
        },
        microsoftConfig: {
          client_id: '',
          client_secret: '',
          tenant_id: '',
          redirect_uri: 'http://localhost:3000/api/auth/microsoft/callback',
          auto_process_emails: true,
          max_emails_per_sync: 50,
          refresh_token: 'refresh-token-abc',
          access_token: 'access-token-xyz',
          token_expires_at: new Date(Date.now() + 3600000).toISOString(),
        } as any,
      }, true);

      const connectedProviderId = (created as { provider: { id: string } }).provider.id;

      // Act: a settings save that swaps the issuer to a different valid app
      // without carrying a fresh token (i.e. without a reconnect).
      const { updateEmailProvider } = await import('@alga-psa/integrations/actions/email-actions/emailProviderActions');
      const result = await updateEmailProvider(connectedProviderId, {
        tenant: testTenant,
        providerType: 'microsoft' as const,
        providerName: 'Connected Outlook',
        mailbox: 'connected-outlook@client.com',
        isActive: true,
        microsoftIssuer: {
          kind: 'profile' as const,
          profileId: otherProfileId,
          clientId: 'other-profile-client-id',
        },
        microsoftConfig: {
          client_id: '',
          client_secret: '',
          tenant_id: '',
          redirect_uri: 'http://localhost:3000/api/auth/microsoft/callback',
          auto_process_emails: true,
          max_emails_per_sync: 50,
        } as any,
      }, true);

      // Assert: stable reconnect-required rejection, old issuer preserved.
      expect((result as any).actionError).toContain('Reconnect the mailbox to switch Microsoft applications');
      expect((result as any).errorCode).toBe('ms_email_client_mismatch_reconnect_required');

      const configRecord = await tenantTable<any>('microsoft_email_provider_config')
        .where('email_provider_id', connectedProviderId)
        .first();
      expect(configRecord.client_id).toBe(microsoftProfileClientId);
      expect(configRecord.refresh_token).toBe('refresh-token-abc');

      delete process.env[otherSecretEnvKey];
    });

    it('fails loudly when creating a Microsoft provider without an explicit issuer choice', async () => {
      // No microsoftIssuer: the server must reject rather than silently
      // resolving the tenant Email binding.
      const result = await createEmailProvider({
        tenant: testTenant,
        providerType: 'microsoft' as const,
        providerName: 'No Issuer',
        mailbox: 'no-issuer@client.com',
        isActive: true,
        microsoftConfig: {
          client_id: '',
          client_secret: '',
          tenant_id: '',
          redirect_uri: 'http://localhost:3000/api/auth/microsoft/callback',
          auto_process_emails: true,
          max_emails_per_sync: 50,
        } as any,
      }, true);

      expect((result as any).actionError).toContain('Choose which Microsoft application authorizes this mailbox');
      expect((result as any).errorCode).toBe('ms_email_issuer_required');

      const dbRecord = await tenantTable<any>('email_providers')
        .where('mailbox', 'no-issuer@client.com')
        .first();
      expect(dbRecord).toBeUndefined();
    });
  });

  describe('Provider Management', () => {
    it('should list all providers for a tenant', async () => {
      // Arrange - Create multiple providers
      await createEmailProvider({
        tenant: testTenant,
        providerType: 'google',
        providerName: 'Gmail Provider 1',
        mailbox: 'gmail1@client.com',
        isActive: true,
        googleConfig: googleConfig({ client_id: 'client1.apps.googleusercontent.com' })
      }, true);

      // Microsoft client credentials resolve through the tenant's bound profile.
      await createEmailProvider({
        tenant: testTenant,
        providerType: 'microsoft',
        providerName: 'Outlook Provider',
        mailbox: 'outlook@client.com',
        isActive: true,
        microsoftIssuer: {
          kind: 'profile',
          profileId: microsoftProfileId,
          clientId: microsoftProfileClientId,
        },
        microsoftConfig: {
          client_id: 'microsoft-client-id',
          client_secret: 'microsoft-client-secret',
          tenant_id: 'common',
          redirect_uri: 'http://localhost:3000/api/auth/microsoft/callback'
        } as any
      }, true);

      // Act - Query the database directly to verify
      const providers = await tenantTable<any>('email_providers').select('*');

      // Assert
      expect(providers.length).toBeGreaterThanOrEqual(2);
      expect(providers.some(p => p.mailbox === 'gmail1@client.com')).toBe(true);
      expect(providers.some(p => p.mailbox === 'outlook@client.com')).toBe(true);
    });

    it('should set default values correctly', async () => {
      // Arrange
      const minimalProviderData = {
        tenant: testTenant,
        providerType: 'google' as const,
        providerName: 'Minimal Gmail',
        mailbox: 'minimal@gmail.com',
        isActive: true,
        googleConfig: googleConfig({ client_id: 'minimal.apps.googleusercontent.com' })
      };

      // Act
      const result = await createEmailProvider(minimalProviderData, true);

      // Assert - Check default values
      expect(result.provider.isActive).toBe(true);
      expect(result.provider.status).toBe('configuring'); // Default before webhook automation runs
      expect(result.provider.createdAt).toBeDefined();
      expect(result.provider.updatedAt).toBeDefined();
    });
  });

  describe('IMAP OAuth issuer binding', () => {
    it('authorizes and reauthorizes a confidential client with single-use state and without old fallbacks', async () => {
      const issuerA = 'https://93.184.216.34/issuer-a/token';
      const issuerB = 'https://93.184.216.34/issuer-b/token';
      const original = {
        tenant: testTenant, providerType: 'imap' as const, providerName: 'IMAP confidential OAuth',
        mailbox: 'imap-confidential@example.test', isActive: true,
        imapConfig: {
          host: '93.184.216.34', port: 993, secure: true, auth_type: 'oauth2',
          username: 'imap-confidential@example.test', oauth_token_url: issuerA,
          oauth_authorize_url: 'https://issuer.example.test/authorize',
          oauth_client_id: 'confidential-client', oauth_client_secret: 'initial-client-secret',
        },
      };
      const created = await createEmailProvider(original as any, true);
      expect(created).toHaveProperty('provider.id');
      const providerId = created.provider.id;
      const secretProvider = await getSecretProviderInstance();
      const originalSigningKey = process.env.OAUTH_STATE_SIGNING_KEY;
      const names = [0, 1].flatMap((version) => [issuerA, issuerB].map((endpoint) =>
        getImapOauthSecretNames({ id: providerId, oauth_token_url: endpoint, oauth_credentials_secret_version: version })
      ));
      const secretNames = [...new Set(names.flatMap((name) => [name.clientSecret, name.refreshToken]))];
      const environmentKeys = secretNames.map((name) => `TENANT_${testTenant}_${name}`);
      const { GET } = await import('@/app/api/email/oauth/imap/callback/route');
      const { POST } = await import('@/app/api/email/oauth/imap/initiate/route');
      const callback = (state: string) => {
        return GET(new NextRequest(`https://app.example.test/api/email/oauth/imap/callback?code=fresh-code&state=${encodeURIComponent(state)}`));
      };

      try {
        // OAuth state signing is required by the public route. Keep this
        // database integration independent of the runner's deployment env.
        process.env.OAUTH_STATE_SIGNING_KEY = 'email-provider-integration-test-signing-key';
        for (const key of environmentKeys) process.env[key] = 'old-fallback-credential';
        const getSecretSpy = vi.spyOn(secretProvider, 'getTenantSecret');
        try {
          for (const [endpoint, clientSecret, refreshToken] of [
            [issuerA, 'initial-client-secret', 'first-refresh'],
            [issuerB, 'replacement-client-secret', 'second-refresh'],
          ]) {
            if (endpoint === issuerB) {
              await updateEmailProvider(providerId, {
                ...original,
                imapConfig: { ...original.imapConfig, oauth_token_url: issuerB },
              } as any, true);
              const invalidated = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
              expect(invalidated.oauth_client_secret).toBeNull();
              expect(invalidated.oauth_credentials_token_url).toBeNull();

              await updateEmailProvider(providerId, {
                ...original,
                imapConfig: { ...original.imapConfig, oauth_token_url: issuerB, oauth_client_secret: clientSecret },
              } as any, true);
            }

            const pending = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
            expect(pending.oauth_client_secret).toBe(clientSecret);
            expect(pending.oauth_credentials_token_url).toBeNull();
            expect(pending.refresh_token).toBeNull();
            // Use the public initiation route so signing and nonce persistence
            // are exercised together with the callback against real Postgres.
            const initiated = await POST(new NextRequest('https://app.example.test/api/email/oauth/imap/initiate', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ providerId }),
            }));
            expect(initiated.status).toBe(200);
            const { state, authUrl } = await initiated.json();
            expect(new URL(authUrl).searchParams.get('state')).toBe(state);
            const grant = await tenantTable<any>('email_oauth_grants')
              .where({ tenant: testTenant, provider_id: providerId })
              .orderBy('created_at', 'desc')
              .first();
            const statePayload = JSON.parse(Buffer.from(state.split('.')[0], 'base64url').toString('utf8'));
            expect(grant.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
            expect(grant.nonce).toBe(statePayload.nonce);
            const persistedStates = await tenantTable<any>('imap_oauth_states').select('*');
            expect(persistedStates).toHaveLength(1);
            expect(persistedStates[0].state).toMatchObject({ tenant: testTenant, providerId, userId: oauthTestUserId });
            getSecretSpy.mockClear();
            vi.mocked(outboundRequest).mockClear();
            vi.mocked(outboundRequest).mockImplementation(async (_url, options) => {
              if (new URLSearchParams(options as URLSearchParams).get('client_secret') !== clientSecret) {
                throw new Error('invalid_client: client secret required');
              }
              return tokenResponse({ access_token: 'fresh-access', refresh_token: refreshToken, expires_in: 3600 });
            });

            // Two deliveries of the same callback may race. Only the request
            // that atomically consumes the persisted nonce may exchange tokens.
            const responses = await Promise.all([callback(state), callback(state)]);
            expect(responses.map((response) => response.status).sort()).toEqual([307, 400]);
            const rejected = responses.find((response) => response.status === 400)!;
            expect(await rejected.json()).toEqual({ error: 'OAuth state expired or already used' });
            expect(getSecretSpy).not.toHaveBeenCalled();
            expect(vi.mocked(outboundRequest)).toHaveBeenCalledTimes(1);
            expect(vi.mocked(outboundRequest)).toHaveBeenCalledWith(endpoint, expect.any(URLSearchParams), expect.objectContaining({ maxRedirects: 0, proxy: false, lookup: expect.any(Function), headers: expect.objectContaining({ 'Content-Type': 'application/x-www-form-urlencoded' }) }));
            expect(await tenantTable('imap_oauth_states').select('*')).toHaveLength(0);
            const authorized = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
            expect(authorized.oauth_credentials_token_url).toBe(endpoint);
            expect(authorized.oauth_credentials_secret_version).toBe(1);
            expect(authorized.oauth_reauthorization_required).toBe(false);
            expect(authorized.refresh_token).toBe(refreshToken);
          }
        } finally {
          getSecretSpy.mockRestore();
        }
      } finally {
        if (originalSigningKey === undefined) delete process.env.OAUTH_STATE_SIGNING_KEY;
        else process.env.OAUTH_STATE_SIGNING_KEY = originalSigningKey;
        for (const key of environmentKeys) delete process.env[key];
        await Promise.all(secretNames.map((name) => secretProvider.deleteTenantSecret(testTenant, name)));
      }
    });

    it('preserves credentials on the same endpoint and commits their clearing when the endpoint changes', async () => {
      const original = {
        tenant: testTenant,
        providerType: 'imap' as const,
        providerName: 'IMAP issuer binding',
        mailbox: 'imap-issuer-binding@example.test',
        isActive: true,
        imapConfig: {
          host: 'imap.example.test',
          port: 993,
          secure: true,
          auth_type: 'oauth2',
          username: 'imap-issuer-binding@example.test',
          oauth_token_url: 'https://issuer-one.example.test/token',
          oauth_client_id: 'imap-client',
          oauth_client_secret: 'stored-client-secret',
          refresh_token: 'stored-refresh-token',
          access_token: 'stored-access-token',
          token_expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      };
      const created = await createEmailProvider(original as any, true);
      expect(created).toHaveProperty('provider.id');
      expect(created.provider.imapConfig).not.toHaveProperty('oauth_client_secret');
      expect(created.provider.imapConfig).not.toHaveProperty('refresh_token');
      expect(created.provider.imapConfig).not.toHaveProperty('access_token');
      const providerId = created.provider.id;

      await updateEmailProvider(providerId, { ...original, imapConfig: {
        ...original.imapConfig,
        oauth_client_secret: undefined,
        refresh_token: undefined,
        access_token: undefined,
        token_expires_at: undefined,
      } } as any, true);
      let row = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
      expect(row.oauth_token_url).toBe('https://issuer-one.example.test/token');
      expect(row.oauth_credentials_token_url).toBe('https://issuer-one.example.test/token');
      expect(row.oauth_credentials_secret_version).toBe(1);
      expect(row.oauth_client_secret).toBe('stored-client-secret');
      expect(row.refresh_token).toBe('stored-refresh-token');
      expect(row.access_token).toBe('stored-access-token');

      const changed = await updateEmailProvider(providerId, { ...original, imapConfig: {
        ...original.imapConfig,
        oauth_token_url: 'https://issuer-two.example.test/token',
        // A stale form can submit the old values together with the new issuer.
        // Persistence must discard them rather than re-bind them to that URL.
        oauth_client_secret: 'stored-client-secret',
        refresh_token: 'stored-refresh-token',
        access_token: 'stored-access-token',
        token_expires_at: new Date(Date.now() + 60_000).toISOString(),
      } } as any, true);
      expect(changed.reconnectRequired).toBe(true);
      expect(changed.setupWarnings).toContainEqual(expect.stringContaining('Reconnect the mailbox'));
      expect(changed.provider.imapConfig).not.toHaveProperty('oauth_client_secret');
      expect(changed.provider.imapConfig).not.toHaveProperty('refresh_token');
      expect(changed.provider.imapConfig).not.toHaveProperty('access_token');
      row = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
      expect(row.oauth_token_url).toBe('https://issuer-two.example.test/token');
      expect(row.oauth_credentials_token_url).toBeNull();
      expect(row.oauth_credentials_secret_version).toBe(0);
      expect(row.oauth_reauthorization_required).toBe(true);
      expect(row.oauth_client_secret).toBeNull();
      expect(row.refresh_token).toBeNull();
      expect(row.access_token).toBeNull();
      expect(row.token_expires_at).toBeNull();
    });

    it.each(['in the database', 'in tenant secrets', 'absent'])('invalidates tokens but stages a replacement when the previous client secret is %s', async (storage) => {
      const endpoint = 'https://93.184.216.34/rotation/token';
      const original = {
        tenant: testTenant, providerType: 'imap' as const, providerName: 'IMAP secret rotation',
        mailbox: `imap-rotation-${uuidv4()}@example.test`, isActive: true,
        imapConfig: {
          host: '93.184.216.34', port: 993, secure: true, auth_type: 'oauth2',
          username: 'imap-rotation@example.test', oauth_token_url: endpoint,
          oauth_client_id: 'rotation-client', oauth_client_secret: storage === 'absent' ? undefined : 'old-client-secret',
          refresh_token: 'old-refresh-token', access_token: 'old-access-token',
        },
      };
      const created = await createEmailProvider(original as any, true);
      expect(created).toHaveProperty('provider.id');
      const providerId = created.provider.id;
      const secretProvider = await getSecretProviderInstance();
      const before = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
      const scoped = getImapOauthSecretNames({ ...before, id: providerId });
      let pending = scoped;
      try {
        if (storage === 'in tenant secrets') {
          await tenantTable('imap_email_provider_config').where({ email_provider_id: providerId })
            .update({ oauth_client_secret: null, refresh_token: null });
        }
        const updated = await updateEmailProvider(providerId, {
          ...original,
          imapConfig: { ...original.imapConfig, oauth_client_secret: 'replacement-client-secret' },
        } as any, true);
        expect(updated.reconnectRequired).toBe(true);
        expect(updated.provider.imapConfig).not.toHaveProperty('oauth_client_secret');
        const row = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
        pending = getImapOauthSecretNames({ ...row, id: providerId });
        expect(row.credential_generation).not.toBe(before.credential_generation);
        expect(row.oauth_client_secret).toBe('replacement-client-secret');
        expect(row.oauth_credentials_token_url).toBeNull();
        expect(row.oauth_credentials_secret_version).toBe(0);
        expect(row.oauth_reauthorization_required).toBe(true);
        expect(row.refresh_token).toBeNull();
        expect(row.access_token).toBeNull();
        expect(await secretProvider.getTenantSecret(testTenant, scoped.refreshToken)).toBeFalsy();
        expect(await secretProvider.getTenantSecret(testTenant, scoped.clientSecret)).toBeFalsy();
        expect(await secretProvider.getTenantSecret(testTenant, pending.clientSecret)).toBe('replacement-client-secret');
      } finally {
        await Promise.all([scoped.clientSecret, scoped.refreshToken, pending.clientSecret, pending.refreshToken]
          .map((name) => secretProvider.deleteTenantSecret(testTenant, name)));
      }
    });

    it('migrates legacy same-issuer secrets when saving same-endpoint OAuth credentials', async () => {
      const endpoint = 'https://legacy-issuer.example.test/token';
      const original = {
        tenant: testTenant,
        providerType: 'imap' as const,
        providerName: 'IMAP legacy credential migration',
        mailbox: 'imap-legacy-migration@example.test',
        isActive: true,
        imapConfig: {
          host: 'imap.example.test', port: 993, secure: true, auth_type: 'oauth2',
          username: 'imap-legacy-migration@example.test', oauth_token_url: endpoint,
          oauth_client_id: 'legacy-client', oauth_client_secret: 'old-client-secret',
          refresh_token: 'legacy-refresh-token', access_token: 'old-access-token',
        },
      };
      const created = await createEmailProvider(original as any, true);
      const providerId = created.provider.id;
      const secretProvider = await getSecretProviderInstance();
      const legacy = getImapOauthSecretNames({ id: providerId, oauth_token_url: endpoint, oauth_credentials_secret_version: 0 });
      let scoped = getImapOauthSecretNames({ id: providerId, oauth_token_url: endpoint, oauth_credentials_secret_version: 1 });

      await secretProvider.setTenantSecret(testTenant, legacy.clientSecret, 'legacy-secret-store-client');
      await secretProvider.setTenantSecret(testTenant, legacy.refreshToken, 'legacy-secret-store-refresh');
      await secretProvider.deleteTenantSecret(testTenant, scoped.clientSecret);
      await secretProvider.deleteTenantSecret(testTenant, scoped.refreshToken);
      await tenantTable('imap_email_provider_config').where({ email_provider_id: providerId }).update({
        oauth_credentials_token_url: endpoint,
        oauth_credentials_secret_version: 0,
        credential_generation: null,
        oauth_client_secret: null,
        refresh_token: null,
      });

      await updateEmailProvider(providerId, {
        ...original,
        imapConfig: { ...original.imapConfig, oauth_client_secret: 'legacy-secret-store-client', refresh_token: undefined, access_token: undefined },
      } as any, true);

      const saved = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
      expect(saved.credential_generation).toBeTruthy();
      scoped = getImapOauthSecretNames({ ...saved, id: providerId });
      expect(await secretProvider.getTenantSecret(testTenant, scoped.clientSecret)).toBe('legacy-secret-store-client');
      expect(await secretProvider.getTenantSecret(testTenant, scoped.refreshToken)).toBe('legacy-secret-store-refresh');
      const migrated = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
      expect(migrated.oauth_credentials_token_url).toBe(endpoint);
      expect(migrated.oauth_credentials_secret_version).toBe(1);
      expect(migrated.refresh_token).toBeNull();
      await Promise.all([
        legacy.clientSecret, legacy.refreshToken, scoped.clientSecret, scoped.refreshToken,
      ].map((name) => secretProvider.deleteTenantSecret(testTenant, name)));
    });

    it('does not forward environment fallback credentials after changing the token endpoint', async () => {
      const oldEndpoint = 'https://issuer-old.example.test/token';
      const newEndpoint = 'https://93.184.216.34/token';
      let oldRefreshKey: string | undefined;
      let oldClientSecretKey: string | undefined;
      let providerId: string | undefined;
      vi.mocked(outboundRequest).mockClear();

      try {
        const original = {
          tenant: testTenant,
          providerType: 'imap' as const,
          providerName: 'IMAP fallback issuer binding',
          mailbox: 'imap-fallback-binding@example.test',
          isActive: true,
          imapConfig: {
            host: '93.184.216.34', port: 993, secure: true, auth_type: 'oauth2',
            username: 'imap-fallback-binding@example.test', oauth_token_url: oldEndpoint,
            oauth_client_id: 'imap-fallback-client', oauth_client_secret: 'stored-client',
            refresh_token: 'stored-refresh', access_token: 'stored-access',
          },
        };
        const created = await createEmailProvider(original as any, true);
        expect(created).toHaveProperty('provider.id');
        providerId = created.provider.id;
        oldRefreshKey = `TENANT_${testTenant}_imap_refresh_token_${providerId}`;
        oldClientSecretKey = `TENANT_${testTenant}_imap_oauth_client_secret_${providerId}`;
        process.env[oldRefreshKey] = 'fallback-old-refresh-token';
        process.env[oldClientSecretKey] = 'fallback-old-client-secret';

        await updateEmailProvider(providerId, {
          ...original,
          imapConfig: { ...original.imapConfig, oauth_token_url: newEndpoint, oauth_client_secret: undefined,
            refresh_token: undefined, access_token: undefined },
        } as any, true);

        const secretProvider = await getSecretProviderInstance();
        expect(await secretProvider.getTenantSecret(testTenant, `imap_refresh_token_${providerId}`))
          .toBe('fallback-old-refresh-token');
        expect(await secretProvider.getTenantSecret(testTenant, `imap_oauth_client_secret_${providerId}`))
          .toBe('fallback-old-client-secret');

        const result = await testEmailProviderConnection(providerId);
        expect(result).toMatchObject({ success: false, errorCode: 'missing_config' });
        expect(vi.mocked(outboundRequest)).not.toHaveBeenCalled();

        // Reauthorizing the new issuer switches to endpoint-scoped secret
        // names, so the still-readable legacy environment values stay inert.
        await updateEmailProvider(providerId, {
          ...original,
          imapConfig: {
            ...original.imapConfig,
            oauth_token_url: newEndpoint,
            oauth_client_secret: 'new-client-secret',
            refresh_token: 'new-refresh-token',
            access_token: undefined,
            token_expires_at: undefined,
          },
        } as any, true);
        vi.mocked(outboundRequest).mockResolvedValue(tokenResponse({ access_token: 'new-access-token', expires_in: 3600 }));
        const reauthorized = await testEmailProviderConnection(providerId);
        expect(reauthorized).toMatchObject({ success: false, errorCode: 'connection_failed' });
        expect(vi.mocked(outboundRequest)).toHaveBeenCalledTimes(1);
        const tokenBody = new URLSearchParams(vi.mocked(outboundRequest).mock.calls[0][1] as URLSearchParams);
        expect(tokenBody.get('refresh_token')).toBe('new-refresh-token');
        expect(tokenBody.get('client_secret')).toBe('new-client-secret');
      } finally {
        if (oldRefreshKey) delete process.env[oldRefreshKey];
        if (oldClientSecretKey) delete process.env[oldClientSecretKey];
        if (providerId) {
          const secretProvider = await getSecretProviderInstance();
          const names = getImapOauthSecretNames({
            id: providerId,
            oauth_token_url: newEndpoint,
            oauth_credentials_secret_version: 1,
          });
          await secretProvider.deleteTenantSecret(testTenant, names.clientSecret);
          await secretProvider.deleteTenantSecret(testTenant, names.refreshToken);
        }
      }
    });

    it('keeps legacy and scoped environment fallbacks unusable after an A-to-B-to-A endpoint change', async () => {
      const issuerA = 'https://issuer-a.example.test/token';
      const issuerB = 'https://issuer-b.example.test/token';
      let providerId: string | undefined;
      const environmentKeys: string[] = [];
      vi.mocked(outboundRequest).mockClear();

      try {
        const original = {
          tenant: testTenant,
          providerType: 'imap' as const,
          providerName: 'IMAP issuer cycle',
          mailbox: 'imap-issuer-cycle@example.test',
          isActive: true,
          imapConfig: {
            host: '93.184.216.34', port: 993, secure: true, auth_type: 'oauth2',
            username: 'imap-issuer-cycle@example.test', oauth_token_url: issuerA,
            oauth_client_id: 'imap-cycle-client', oauth_client_secret: 'initial-client',
            refresh_token: 'initial-refresh', access_token: 'initial-access',
          },
        };
        const created = await createEmailProvider(original as any, true);
        providerId = created.provider.id;
        const legacyNames = getImapOauthSecretNames({ id: providerId, oauth_token_url: issuerA, oauth_credentials_secret_version: 0 });
        const scopedNames = getImapOauthSecretNames({ id: providerId, oauth_token_url: issuerA, oauth_credentials_secret_version: 1 });
        environmentKeys.push(
          `TENANT_${testTenant}_${legacyNames.refreshToken}`,
          `TENANT_${testTenant}_${legacyNames.clientSecret}`,
          `TENANT_${testTenant}_${scopedNames.refreshToken}`,
          `TENANT_${testTenant}_${scopedNames.clientSecret}`
        );
        for (const key of environmentKeys) process.env[key] = `fallback-${key}`;

        for (const endpoint of [issuerB, issuerA]) {
          await updateEmailProvider(providerId, {
            ...original,
            imapConfig: {
              ...original.imapConfig,
              oauth_token_url: endpoint,
              oauth_client_secret: undefined,
              refresh_token: undefined,
              access_token: undefined,
              token_expires_at: undefined,
            },
          } as any, true);

          const row = await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first();
          expect(row.oauth_credentials_token_url).toBeNull();
          expect(row.oauth_reauthorization_required).toBe(true);
          const secretProvider = await getSecretProviderInstance();
          const getSecretSpy = vi.spyOn(secretProvider, 'getTenantSecret');
          getSecretSpy.mockClear();

          const result = await testEmailProviderConnection(providerId);

          expect(result).toMatchObject({ success: false, errorCode: 'missing_config' });
          expect(getSecretSpy).not.toHaveBeenCalled();
          expect(vi.mocked(outboundRequest)).not.toHaveBeenCalled();
          getSecretSpy.mockRestore();
        }
      } finally {
        for (const key of environmentKeys) delete process.env[key];
        if (providerId) {
          const secretProvider = await getSecretProviderInstance();
          const scopedNames = getImapOauthSecretNames({ id: providerId, oauth_token_url: issuerA, oauth_credentials_secret_version: 1 });
          await Promise.all([scopedNames.clientSecret, scopedNames.refreshToken].map((name) => secretProvider.deleteTenantSecret(testTenant, name)));
        }
      }
    });

    it('does not connect to a prohibited host when updating an auth-paused IMAP provider', async () => {
      vi.mocked(ImapFlow).mockClear();
      vi.mocked(outboundRequest).mockClear();
      const data = {
        tenant: testTenant,
        providerType: 'imap' as const,
        providerName: 'Paused private IMAP',
        mailbox: 'paused-private@example.test',
        isActive: true,
        imapConfig: {
          host: '93.184.216.34', port: 993, secure: true, auth_type: 'password',
          username: 'paused-private@example.test',
        },
      };
      const created = await createEmailProvider(data as any, true);
      expect(created).toHaveProperty('provider.id');
      const providerId = created.provider.id;
      await tenantTable('email_providers').where({ id: providerId }).update({
        inbound_paused_at: new Date(Date.now() - 60_000),
        inbound_pause_reason: 'auth_failure',
      });

      const updated = await updateEmailProvider(providerId, { ...data, imapConfig: { ...data.imapConfig, host: '127.0.0.1' } } as any, true);

      expect(updated.actionError).toMatch(/IMAP destination is not allowed/);
      expect((await tenantTable<any>('imap_email_provider_config').where({ email_provider_id: providerId }).first()).host).toBe('93.184.216.34');
      expect(vi.mocked(ImapFlow)).not.toHaveBeenCalled();
      expect(vi.mocked(outboundRequest)).not.toHaveBeenCalled();
    });
  });
});
