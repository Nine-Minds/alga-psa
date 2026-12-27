import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAdminConnection: vi.fn(),
  graphDelete: vi.fn(),
  graphInitialize: vi.fn(),
  gmailStop: vi.fn(),
  gmailRegister: vi.fn(),
  usePollingDelivery: vi.fn(),
  recordWebhookDeliveryMode: vi.fn(),
  imapConstructed: vi.fn(),
  imapConnect: vi.fn(),
  request: vi.fn(),
  dnsLookup: vi.fn(),
  getTenantSecret: vi.fn(),
  operations: [] as string[],
  secretValues: {} as Record<string, string>,
  secretReads: [] as string[],
  imapOptions: [] as any[],
}));

vi.mock('axios', () => ({ default: { post: mocks.request } }));
vi.mock('node:dns', () => ({
  default: { promises: { lookup: (...args: unknown[]) => mocks.dnsLookup(...args) } },
}));
vi.mock('node:dns/promises', () => ({
  default: { lookup: (...args: unknown[]) => mocks.dnsLookup(...args) },
  lookup: (...args: unknown[]) => mocks.dnsLookup(...args),
}));
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: mocks.getAdminConnection,
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (knex: any) => ({ table: (table: string) => knex(table) }),
}));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: async (_tenant: string, key: string) => {
      mocks.secretReads.push(key);
      return mocks.secretValues[key] ?? mocks.getTenantSecret(_tenant, key);
    },
  }),
}));
vi.mock('imapflow', () => ({
  ImapFlow: class {
    options: any;
    constructor(options: any) { this.options = options; mocks.imapOptions.push(options); mocks.imapConstructed(options); }
    connect = (...args: any[]) => mocks.imapConnect(...args);
    logout = vi.fn(async () => undefined);
    close = vi.fn();
  },
}));
vi.mock('@alga-psa/shared/services/email/microsoftEmailProviderConfig', () => ({
  buildMicrosoftEmailProviderConfig: vi.fn(async (config) => config),
}));
vi.mock('@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter', () => ({
  MicrosoftGraphAdapter: vi.fn(function MicrosoftGraphAdapter() {
    return {
      deleteSubscription: (...args: any[]) => mocks.graphDelete(...args),
      initializeWebhook: (...args: any[]) => mocks.graphInitialize(...args),
    };
  }),
}));
vi.mock('@alga-psa/shared/services/email/providers/GmailAdapter', () => ({
  GmailAdapter: vi.fn(function GmailAdapter() {
    return {
      stopWatch: (...args: any[]) => mocks.gmailStop(...args),
      registerWebhookSubscription: (...args: any[]) => mocks.gmailRegister(...args),
    };
  }),
}));
vi.mock('@alga-psa/shared/services/email/EmailWebhookMaintenanceService', () => ({
  EmailWebhookMaintenanceService: vi.fn(function EmailWebhookMaintenanceService() {
    return {
      usePollingDelivery: (...args: any[]) => mocks.usePollingDelivery(...args),
      recordWebhookDeliveryMode: (...args: any[]) => mocks.recordWebhookDeliveryMode(...args),
    };
  }),
}));

import { EmailProviderLifecycleService } from '@alga-psa/shared/services/email/EmailProviderLifecycleService';
import { getImapOauthSecretNames } from '@alga-psa/shared/services/email/imapOutboundTarget';

function createState(providerType: 'microsoft' | 'google' | 'imap') {
  const state: any = {
    provider: {
      id: `provider-${providerType}`,
      tenant: 'tenant-1',
      provider_type: providerType,
      provider_name: 'Support',
      mailbox: 'support@example.com',
      is_active: true,
      status: 'connected',
      inbound_paused_at: null,
      inbound_pause_reason: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    microsoft_email_provider_config: {
      email_provider_id: 'provider-microsoft',
      tenant: 'tenant-1',
      delivery_mode: 'webhook',
      webhook_subscription_id: 'graph-sub-1',
      webhook_expires_at: new Date(Date.now() + 60_000).toISOString(),
      access_token: 'access',
      refresh_token: 'refresh',
      token_expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
    google_email_provider_config: {
      email_provider_id: 'provider-google',
      tenant: 'tenant-1',
      watch_expiration: new Date(Date.now() + 60_000).toISOString(),
      access_token: 'access',
      refresh_token: 'refresh',
      token_expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
    imap_email_provider_config: {
      email_provider_id: 'provider-imap',
      tenant: 'tenant-1',
    },
  };

  const knex: any = vi.fn((table: string) => {
    let requireNull = false;
    let requireNotNull = false;
    const builder: any = {
      where() {
        return builder;
      },
      andWhere() { return builder; },
      whereNull() {
        requireNull = true;
        return builder;
      },
      whereNotNull() {
        requireNotNull = true;
        return builder;
      },
      async first() {
        if (table === 'email_providers') return state.provider;
        return state[table];
      },
      async update(values: any) {
        if (table === 'email_providers') {
          if (requireNull && state.provider.inbound_paused_at) return 0;
          if (requireNotNull && !state.provider.inbound_paused_at) return 0;
          Object.assign(state.provider, values);
        } else {
          Object.assign(state[table], values);
        }
        mocks.operations.push(`update:${table}`);
        return 1;
      },
      async del() {
        mocks.operations.push(`delete:${table}`);
        if (table === 'email_providers') state.provider = null;
        else state[table] = null;
        return 1;
      },
    };
    return builder;
  });
  knex.fn = {
    now: vi.fn(() => '2026-07-23T18:00:00.000Z'),
  };
  mocks.getAdminConnection.mockResolvedValue(knex);
  return state;
}

describe('EmailProviderLifecycleService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Registration needs a public address; setup.ts restores this after each test.
    process.env.PUBLIC_WEBHOOK_BASE_URL = 'https://psa.example.com';
    mocks.operations.length = 0;
    mocks.secretReads.length = 0;
    mocks.imapOptions.length = 0;
    for (const key of Object.keys(mocks.secretValues)) delete mocks.secretValues[key];
    mocks.dnsLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    mocks.request.mockResolvedValue({ data: { access_token: 'recovered-access-token', expires_in: 3600 } });
    mocks.getTenantSecret.mockImplementation(async (_tenant: string, key: string) => key.startsWith('imap_oauth_legacy_') ? 'endpoint-scoped-secret' : undefined);
    mocks.imapConnect.mockReset().mockResolvedValue(undefined);
    mocks.graphDelete.mockImplementation(async () => {
      mocks.operations.push('external:graph-delete');
    });
    mocks.graphInitialize.mockResolvedValue({ success: true, subscriptionId: 'graph-sub-new' });
    mocks.gmailStop.mockImplementation(async () => {
      mocks.operations.push('external:gmail-stop');
    });
    mocks.gmailRegister.mockResolvedValue(undefined);
    mocks.usePollingDelivery.mockResolvedValue('polling');
    mocks.recordWebhookDeliveryMode.mockResolvedValue(undefined);
  });

  it('validates lifecycle reconnect credentials from the committed generation across rollback and rotation', async () => {
    const service = new EmailProviderLifecycleService() as any;
    mocks.secretValues['imap_password_provider-imap_generation-old'] = 'old-committed-password';
    mocks.secretValues['imap_password_provider-imap_generation-staged'] = 'uncommitted-password';
    const oldConfig = {
      host: 'imap.example.test', port: 993, secure: true, allow_starttls: false,
      auth_type: 'password', username: 'user@example.test', credential_generation: 'generation-old',
    };

    await service.validateImapCredentials('provider-imap', 'tenant-1', oldConfig);
    expect(mocks.imapOptions.at(-1).auth.pass).toBe('old-committed-password');
    expect(mocks.secretReads).toContain('imap_password_provider-imap_generation-old');
    expect(mocks.secretReads).not.toContain('imap_password_provider-imap');

    mocks.secretValues['imap_password_provider-imap_generation-new'] = 'new-committed-password';
    await service.validateImapCredentials('provider-imap', 'tenant-1', {
      ...oldConfig,
      host: 'imap.new.example.test',
      credential_generation: 'generation-new',
    });
    expect(mocks.imapOptions.at(-1).host).toBe('imap.new.example.test');
    expect(mocks.imapOptions.at(-1).auth.pass).toBe('new-committed-password');

    await expect(service.validateImapCredentials('provider-imap', 'tenant-1', {
      ...oldConfig,
      credential_generation: 'generation-missing',
    })).rejects.toThrow(/credentials missing/i);
    expect(mocks.imapOptions).toHaveLength(2);
  });

  it.each([
    ['T019', 'microsoft', 'external:graph-delete', 'webhook_subscription_id'],
    ['T020', 'google', 'external:gmail-stop', 'watch_expiration'],
    ['T021', 'imap', null, null],
  ] as const)('%s: pauses %s and tears down its notification source', async (
    _id,
    providerType,
    expectedExternalOperation,
    clearedField
  ) => {
    const state = createState(providerType);

    await expect(
      new EmailProviderLifecycleService().pauseProvider(
        `provider-${providerType}`,
        'tenant-1',
        'manual'
      )
    ).resolves.toBe(true);

    expect(state.provider).toMatchObject({
      inbound_paused_at: '2026-07-23T18:00:00.000Z',
      inbound_pause_reason: 'manual',
    });
    if (expectedExternalOperation) expect(mocks.operations).toContain(expectedExternalOperation);
    if (clearedField) {
      expect(state[`${providerType === 'microsoft' ? 'microsoft' : 'google'}_email_provider_config`][clearedField])
        .toBeNull();
    }
  });

  it('keeps an auth-paused IMAP provider paused without connecting to a prohibited host', async () => {
    const state = createState('imap');
    state.provider.inbound_paused_at = '2026-07-23T17:00:00.000Z';
    state.provider.inbound_pause_reason = 'auth_failure';
    Object.assign(state.imap_email_provider_config, {
      host: '127.0.0.1', port: 993, secure: true, allow_starttls: false,
      auth_type: 'password', username: 'support@example.com',
    });

    const result = await new EmailProviderLifecycleService().recoverAuthPausedProvider(
      state.provider.id,
      'tenant-1'
    );

    expect(result).toMatchObject({ resumed: false, reconnectRequired: true });
    expect(result.error).toMatch(/non-public address/);
    expect(state.provider.inbound_paused_at).toBe('2026-07-23T17:00:00.000Z');
    expect(mocks.imapConstructed).not.toHaveBeenCalled();
  });

  it('recovers an OAuth IMAP provider using its scoped secret, normalized identity, and persisted refreshed token', async () => {
    const state = createState('imap');
    state.provider.inbound_paused_at = '2026-07-23T17:00:00.000Z';
    state.provider.inbound_pause_reason = 'auth_failure';
    const tokenUrl = 'https://oauth.example.test/token';
    Object.assign(state.imap_email_provider_config, {
      host: 'imap.example.test', port: 993, secure: true, allow_starttls: false,
      auth_type: 'oauth2', username: 'support@example.com',
      oauth_token_url: tokenUrl, oauth_credentials_token_url: tokenUrl,
      oauth_credentials_secret_version: 1, oauth_client_id: 'imap-client',
      oauth_client_secret: null, refresh_token: null, access_token: null,
      token_expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const expectedSecrets = getImapOauthSecretNames({
      id: state.provider.id,
      oauth_token_url: tokenUrl,
      oauth_credentials_secret_version: 1,
    });
    const service = new EmailProviderLifecycleService();
    vi.spyOn(service as any, 'reconcileImapPausedInterval').mockResolvedValue({ queuedMessages: 0 });
    vi.spyOn(service as any, 'clearAuthPause').mockResolvedValue(undefined);

    const result = await service.recoverAuthPausedProvider(state.provider.id, 'tenant-1');

    expect(result).toMatchObject({ resumed: true, reconciliation: { status: 'started', queuedMessages: 0 } });
    expect(mocks.getTenantSecret).toHaveBeenCalledWith('tenant-1', expectedSecrets.refreshToken);
    expect(mocks.getTenantSecret).toHaveBeenCalledWith('tenant-1', expectedSecrets.clientSecret);
    expect(mocks.request).toHaveBeenCalledWith(
      tokenUrl,
      expect.any(URLSearchParams),
      expect.objectContaining({ maxRedirects: 0, proxy: false })
    );
    const requestOptions = mocks.request.mock.calls[0][2];
    const form = new URLSearchParams(mocks.request.mock.calls[0][1]);
    expect(form.get('refresh_token')).toBe('endpoint-scoped-secret');
    expect(form.get('client_secret')).toBe('endpoint-scoped-secret');
    mocks.dnsLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const pinnedRequest = await new Promise((resolve, reject) =>
      requestOptions.lookup('oauth.example.test', { all: true },
        (error: Error | null, addresses: unknown) => error ? reject(error) : resolve(addresses))
    );
    expect(pinnedRequest).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(state.imap_email_provider_config.access_token).toBe('recovered-access-token');
    expect(mocks.imapConstructed).toHaveBeenCalledWith(expect.objectContaining({
      host: 'imap.example.test', auth: { user: 'support@example.com', accessToken: 'recovered-access-token', method: 'XOAUTH2' },
    }));
    const [imapOptions] = mocks.imapConstructed.mock.calls[0];
    const pinnedImap = await new Promise((resolve, reject) =>
      imapOptions.tls.lookup('imap.example.test', { all: true },
        (error: Error | null, addresses: unknown) => error ? reject(error) : resolve(addresses))
    );
    expect(pinnedImap).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(mocks.getTenantSecret).toHaveBeenCalledWith('tenant-1', expectedSecrets.refreshToken);
    expect(mocks.imapConnect).toHaveBeenCalledTimes(1);
  });

  it('T022: keeps the database pause when external teardown fails', async () => {
    const state = createState('microsoft');
    mocks.graphDelete.mockRejectedValue(new Error('Graph unavailable'));

    await expect(
      new EmailProviderLifecycleService().pauseProvider('provider-microsoft', 'tenant-1', 'manual')
    ).resolves.toBe(true);

    expect(state.provider.inbound_pause_reason).toBe('manual');
    expect(state.microsoft_email_provider_config.webhook_subscription_id).toBeNull();
  });

  it('T023: an already-paused provider is an idempotent no-op', async () => {
    const state = createState('google');
    const service = new EmailProviderLifecycleService();
    await service.pauseProvider('provider-google', 'tenant-1', 'manual');
    const originalPausedAt = state.provider.inbound_paused_at;

    await expect(
      service.pauseProvider('provider-google', 'tenant-1', 'tenant_cancelled')
    ).resolves.toBe(false);

    expect(state.provider.inbound_paused_at).toBe(originalPausedAt);
    expect(state.provider.inbound_pause_reason).toBe('manual');
    expect(mocks.gmailStop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['T024', 'microsoft', 'graph'],
    ['T025', 'google', 'gmail'],
    ['T026', 'imap', null],
  ] as const)('%s: resumes %s with the appropriate registration behavior', async (
    _id,
    providerType,
    registration
  ) => {
    const state = createState(providerType);
    state.provider.inbound_paused_at = '2026-07-23T18:00:00.000Z';
    state.provider.inbound_pause_reason = 'manual';

    const result = await new EmailProviderLifecycleService().resumeProvider(
      `provider-${providerType}`,
      'tenant-1'
    );

    expect(state.provider.inbound_paused_at).toBeNull();
    expect(state.provider.inbound_pause_reason).toBeNull();
    expect(result).toMatchObject({
      resumed: true,
      webhookRegistered: registration !== null,
    });
    expect(mocks.graphInitialize).toHaveBeenCalledTimes(registration === 'graph' ? 1 : 0);
    expect(mocks.gmailRegister).toHaveBeenCalledTimes(registration === 'gmail' ? 1 : 0);
  });

  it('T027: registration failure leaves the provider resumed and surfaces error status', async () => {
    const state = createState('microsoft');
    state.provider.inbound_paused_at = '2026-07-23T18:00:00.000Z';
    state.provider.inbound_pause_reason = 'manual';
    mocks.graphInitialize.mockRejectedValue(new Error('expired refresh token'));

    const result = await new EmailProviderLifecycleService().resumeProvider(
      'provider-microsoft',
      'tenant-1'
    );

    expect(result).toMatchObject({
      resumed: true,
      webhookRegistered: false,
      error: 'expired refresh token',
    });
    expect(state.provider).toMatchObject({
      inbound_paused_at: null,
      inbound_pause_reason: null,
      status: 'error',
      error_message: 'expired refresh token',
    });
  });

  it('endpoint-validation failure on resume degrades to polling instead of erroring', async () => {
    const state = createState('microsoft');
    state.provider.inbound_paused_at = '2026-07-23T18:00:00.000Z';
    state.provider.inbound_pause_reason = 'manual';
    mocks.graphInitialize.mockResolvedValue({
      success: false,
      error: 'Microsoft webhook endpoint validation failed',
      errorKind: 'validation',
    });

    const result = await new EmailProviderLifecycleService().resumeProvider(
      'provider-microsoft',
      'tenant-1'
    );

    expect(result).toEqual({ resumed: true, webhookRegistered: false });
    expect(mocks.usePollingDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'provider-microsoft', tenant: 'tenant-1' })
    );
    expect(state.provider).toMatchObject({
      inbound_paused_at: null,
      status: 'connected',
      error_message: null,
    });
  });

  it('T028: pause/resume round-trip restores an ingestable webhook provider', async () => {
    const state = createState('microsoft');
    const service = new EmailProviderLifecycleService();

    await service.pauseProvider('provider-microsoft', 'tenant-1', 'manual');
    expect(Boolean(state.provider.is_active && !state.provider.inbound_paused_at)).toBe(false);

    const result = await service.resumeProvider('provider-microsoft', 'tenant-1');
    expect(result).toMatchObject({ resumed: true, webhookRegistered: true });
    expect(Boolean(state.provider.is_active && !state.provider.inbound_paused_at)).toBe(true);
    expect(mocks.graphInitialize).toHaveBeenCalledTimes(1);
    expect(mocks.recordWebhookDeliveryMode).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'provider-microsoft', tenant: 'tenant-1' })
    );
  });

  it.each([
    ['T029', 'microsoft', 'external:graph-delete'],
    ['T030', 'google', 'external:gmail-stop'],
  ] as const)('%s: delete tears down %s before removing rows', async (
    _id,
    providerType,
    externalOperation
  ) => {
    createState(providerType);
    if (providerType === 'google') {
      mocks.gmailStop.mockImplementation(async () => {
        mocks.operations.push('external:gmail-stop');
        throw new Error('revoked');
      });
    }

    await new EmailProviderLifecycleService().deleteProvider(
      `provider-${providerType}`,
      'tenant-1'
    );

    expect(mocks.operations).toContain(externalOperation);
    expect(mocks.operations.indexOf(externalOperation)).toBeLessThan(
      mocks.operations.indexOf(`delete:${providerType}_email_provider_config`)
    );
    expect(mocks.operations).toContain('delete:email_providers');
  });
});
