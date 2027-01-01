import { beforeAll, describe, expect, it, vi } from 'vitest';
import { provisionGmailPubSub } from './gmailPubSubProvisioning';

const mocks = vi.hoisted(() => ({ requests: [] as any[] }));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: async () => JSON.stringify({ client_email: 'sa@project.iam.gserviceaccount.com' }),
    getAppSecret: async () => undefined,
  }),
}));

vi.mock('googleapis/build/src/apis/pubsub/index.js', () => {
  let pushConfig: unknown;
  const call = async (request: any) => {
    mocks.requests.push(request);
    pushConfig = request?.requestBody?.pushConfig ?? pushConfig;
    return { data: { pushConfig } };
  };
  return {
    auth: { GoogleAuth: class { async getClient() { return {}; } } },
    pubsub: () => ({
      projects: {
        topics: { get: call, create: call, getIamPolicy: call, setIamPolicy: call },
        subscriptions: { get: call, create: call, modifyPushConfig: call },
      },
    }),
  };
});

const WEBHOOK_URL = 'https://psa.example.com/api/email/webhooks/google';

describe('provisionGmailPubSub', () => {
  beforeAll(() => {
    delete process.env.NGROK_URL;
    process.env.NEXT_PUBLIC_BASE_URL = 'https://psa.example.com';
  });

  it('derives the names and push target itself, ignoring any a caller adds', async () => {
    const result = await provisionGmailPubSub({
      tenant: 'tenant-1',
      projectId: 'project',
      topicName: 'attacker-topic',
      subscriptionName: 'attacker-subscription',
      webhookUrl: 'https://attacker.example.net/collect',
    } as any);

    expect(result).toMatchObject({
      topicName: 'gmail-notifications-tenant-1',
      subscriptionName: 'gmail-webhook-tenant-1',
      subscriptionPath: 'projects/project/subscriptions/gmail-webhook-tenant-1',
      webhookUrl: WEBHOOK_URL,
      pushEndpoint: WEBHOOK_URL,
      audience: WEBHOOK_URL,
    });
    expect(JSON.stringify(mocks.requests)).not.toContain('attacker');
  });
});
