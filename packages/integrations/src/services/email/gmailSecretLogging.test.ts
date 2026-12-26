import { format } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gmailUsers = vi.hoisted(() => ({ watch: vi.fn(), stop: vi.fn() }));

vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(),
  withTransaction: vi.fn(),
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

import { EmailProviderService } from './EmailProviderService';
import { GmailWebhookService } from './GmailWebhookService';
import { GmailAdapter } from './providers/GmailAdapter';

const ACCESS_TOKEN = 'dummy-service-access-token-1d77e2';
const REFRESH_TOKEN = 'dummy-service-refresh-token-6a0b93';
const CLIENT_SECRET = 'dummy-service-client-secret-f41c58';
const EXPIRATION_ISO = '2030-01-01T00:00:00.000Z';

const provider = () =>
  ({
    id: 'provider-service-logging',
    tenant: 'tenant-service-logging',
    name: 'Service logging',
    provider_type: 'google',
    mailbox: 'inbox@example.com',
    active: true,
    provider_config: {
      client_id: 'dummy-client-id',
      client_secret: CLIENT_SECRET,
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      project_id: 'log-project',
      pubsub_topic_name: 'log-topic',
      pubsub_subscription_name: 'log-subscription',
    },
  }) as any;

const options = {
  projectId: 'log-project',
  topicName: 'log-topic',
  subscriptionName: 'log-subscription',
  webhookUrl: 'https://example.test/webhook',
};

let lines: string[] = [];
const output = () => lines.join('\n');

function expectNoSecrets() {
  for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, CLIENT_SECRET]) expect(output()).not.toContain(secret);
}

function clientError() {
  return Object.assign(new Error('Request failed with status code 403'), {
    code: 'ERR_BAD_REQUEST',
    config: { headers: { Authorization: `Bearer ${ACCESS_TOKEN}` }, data: `refresh_token=${REFRESH_TOKEN}` },
    response: { status: 403, headers: {}, data: {} },
  });
}

beforeEach(() => {
  lines = [];
  for (const method of Object.keys(console) as (keyof Console)[]) {
    if (typeof console[method] !== 'function') continue;
    vi.spyOn(console, method as 'log').mockImplementation((...args: unknown[]) => {
      lines.push(format(...args));
    });
  }
  gmailUsers.watch.mockReset().mockResolvedValue({
    data: { historyId: '2222', expiration: String(Date.parse(EXPIRATION_ISO)) },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Gmail service secret logging', () => {
  it('T5: initializing a Google webhook logs a config summary, not the config', async () => {
    const service = new EmailProviderService();
    vi.spyOn(service, 'getProvider').mockResolvedValue(provider());
    vi.spyOn(service, 'updateProvider').mockResolvedValue({} as any);
    vi.spyOn(service, 'updateProviderStatus').mockResolvedValue(undefined);
    const registerWatch = vi
      .spyOn(GmailWebhookService.getInstance(), 'registerWatch')
      .mockResolvedValue({ success: true, historyId: '2222', expiration: EXPIRATION_ISO });

    await service.initializeProviderWebhook('provider-service-logging', 'tenant-service-logging');

    expect(registerWatch).toHaveBeenCalled();
    expectNoSecrets();
    expect(output()).toContain('log-project');
    expect(output()).toContain('log-topic');
    expect(output()).toMatch(/hasRefreshToken: true/);
  });

  it('T6: registerWatch success logs no credentials', async () => {
    const result = await new GmailWebhookService().registerWatch(provider(), options);

    expect(result).toEqual({ success: true, historyId: '2222', expiration: EXPIRATION_ISO });
    expectNoSecrets();
    expect(output()).toContain('log-project');
    expect(output()).toContain('2222');
    expect(output()).toContain(EXPIRATION_ISO);
  });

  it('T6: a rejected watch call logs status and message without the request', async () => {
    gmailUsers.watch.mockRejectedValue(clientError());

    const result = await new GmailWebhookService().registerWatch(provider(), options);

    expect(result.success).toBe(false);
    expectNoSecrets();
    expect(output()).toContain('Request failed with status code 403');
    expect(output()).toMatch(/status: 403/);
    expect(output()).toContain('ERR_BAD_REQUEST');
  });

  it('T6: the service projects a raw client error that reaches its own catch', async () => {
    vi.spyOn(GmailAdapter.prototype, 'registerWebhookSubscription').mockRejectedValue(clientError());

    const result = await new GmailWebhookService().registerWatch(provider(), options);

    expect(result.error).toContain('Request failed with status code 403');
    expectNoSecrets();
    expect(output()).toContain('Failed to register Gmail watch');
    expect(output()).toMatch(/status: 403/);
  });
});
