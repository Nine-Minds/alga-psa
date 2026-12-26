import { format } from 'node:util';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailProviderConfig } from '@alga-psa/shared/interfaces/inbound-email.interfaces';

const tokenEndpoint = vi.hoisted(() => ({ url: '' }));
const gmailUsers = vi.hoisted(() => ({ watch: vi.fn(), stop: vi.fn() }));

vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn(() => ({
    table: () => {
      const query: any = {
        select: () => query,
        where: () => query,
        first: async () => undefined,
        update: async () => 1,
      };
      return query;
    },
  })),
}));
vi.mock('googleapis/build/src/apis/gmail/index.js', () => ({
  gmail: vi.fn(() => ({ users: gmailUsers })),
}));
// The real client, pointed at a local token endpoint so refresh failures are genuine client errors.
vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('google-auth-library')>();
  class LocalOAuth2Client extends actual.OAuth2Client {
    constructor(clientId?: string, clientSecret?: string) {
      super(clientId ? { clientId, clientSecret, endpoints: { oauth2TokenUrl: tokenEndpoint.url } } : {});
    }
  }
  return { ...actual, OAuth2Client: LocalOAuth2Client };
});

import { GmailAdapter as PackagesGmailAdapter } from '@alga-psa/integrations/services/email/providers/GmailAdapter';
import { GmailAdapter as ServerGmailAdapter } from '@/services/email/providers/GmailAdapter';
import { GmailAdapter as SharedGmailAdapter } from '@alga-psa/shared/services/email/providers/GmailAdapter';

const ACCESS_TOKEN = 'dummy-access-token-7f3a91';
const REFRESH_TOKEN = 'dummy-refresh-token-c4d218';
const CLIENT_SECRET = 'dummy-client-secret-9be055';
const SECRETS = [ACCESS_TOKEN, REFRESH_TOKEN, CLIENT_SECRET];
const EXPIRATION_ISO = '2030-01-01T00:00:00.000Z';

function providerConfig(tokenExpiresAt: Date): EmailProviderConfig {
  return {
    id: 'provider-secret-logging',
    tenant: 'tenant-secret-logging',
    name: 'Secret logging',
    provider_type: 'google',
    mailbox: 'inbox@example.com',
    folder_to_monitor: 'Inbox',
    active: true,
    webhook_notification_url: '',
    connection_status: 'connected',
    provider_config: {
      client_id: 'dummy-client-id',
      client_secret: CLIENT_SECRET,
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      token_expires_at: tokenExpiresAt.toISOString(),
      project_id: 'log-project',
      pubsub_topic_name: 'log-topic',
      history_id: '1111',
    },
  } as EmailProviderConfig;
}

let lines: string[] = [];
const output = () => lines.join('\n');

beforeEach(() => {
  lines = [];
  for (const method of Object.keys(console) as (keyof Console)[]) {
    if (typeof console[method] !== 'function') continue;
    vi.spyOn(console, method as 'log').mockImplementation((...args: unknown[]) => {
      lines.push(format(...args));
    });
  }
  gmailUsers.stop.mockResolvedValue({ status: 204 });
  gmailUsers.watch.mockResolvedValue({
    data: { historyId: '2222', expiration: String(Date.parse(EXPIRATION_ISO)) },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function expectNoSecrets() {
  for (const secret of SECRETS) expect(output()).not.toContain(secret);
}

let server: Server;
let tokenRequests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      tokenRequests.push(body);
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_client', error_description: 'The OAuth client was not found.' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  tokenEndpoint.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const copies = [
  // The shared copy logs no registration summary, only the watch result.
  { copy: 'packages', Adapter: PackagesGmailAdapter, logsConfigSummary: true },
  { copy: 'server', Adapter: ServerGmailAdapter, logsConfigSummary: true },
  { copy: 'shared', Adapter: SharedGmailAdapter, logsConfigSummary: false },
];

describe.each(copies)('Gmail adapter secret logging ($copy)', ({ Adapter, logsConfigSummary }) => {
  function expectWatchDiagnostics() {
    expect(output()).toContain('2222');
    expect(output()).toContain(EXPIRATION_ISO);
    if (!logsConfigSummary) return;
    expect(output()).toContain('log-project');
    expect(output()).toContain('log-topic');
    expect(output()).toMatch(/hasAccessToken: true/);
    expect(output()).toMatch(/hasRefreshToken: true/);
    expect(output()).toMatch(/hasClientSecret: true/);
  }

  it('T1: sets up a watch without logging credentials', async () => {
    const adapter = new Adapter(providerConfig(new Date(Date.now() + 3_600_000)));

    await adapter.registerWebhookSubscription();

    expect(gmailUsers.watch).toHaveBeenCalled();
    expectNoSecrets();
    expectWatchDiagnostics();
  });

  it('T2: renews a watch without logging credentials', async () => {
    const adapter = new Adapter(providerConfig(new Date(Date.now() + 3_600_000)));

    await adapter.renewWebhookSubscription();

    expect(gmailUsers.stop).toHaveBeenCalled();
    expectNoSecrets();
    expectWatchDiagnostics();
  });

  it('T3: a rejected token refresh keeps diagnostics and drops the request', async () => {
    tokenRequests = [];
    const adapter = new Adapter(providerConfig(new Date(Date.now() - 60_000)));

    const failure: any = await adapter.registerWebhookSubscription().then(
      () => undefined,
      (error) => error,
    );

    expect(tokenRequests.join('')).toContain(REFRESH_TOKEN);
    expect(failure.status).toBe(401);
    expect(failure.responseBody).toMatchObject({ error: 'invalid_client' });
    expectNoSecrets();
    expect(output()).toContain('refreshAccessToken');
    expect(output()).toContain('invalid_client');
    expect(output()).toMatch(/status: 401/);
    expect(output()).toContain('(code: 401)');
  });
});
