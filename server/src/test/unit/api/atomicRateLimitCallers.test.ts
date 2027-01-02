import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import { interleavingRateLimitRedis } from './interleavingRateLimitRedis';
import { checkInboundWebhookRateLimit } from '@/lib/inboundWebhooks/rateLimitConfig';
import { WebhookService } from '@/lib/api/services/WebhookService';
import { processWebhookDeliveryJob } from '@/lib/webhooks/processWebhookDeliveryJob';
import { handleScimGet } from '@ee/lib/scim/handler';
import { verifyCallback } from '@ee/lib/mcp/events/verification';
import { DIALECTS } from '@ee/lib/mcp/events/dialects';
import { TenantEmailService } from '@alga-psa/email';
import { handleMicrosoftWebhookGet } from '../../../../../packages/integrations/src/webhooks/email/handlers/microsoftWebhookHandler';

const mocks = vi.hoisted(() => ({
  connection: vi.fn(),
  signingSecret: vi.fn(async () => null),
  verifyScimToken: vi.fn(() => true),
}));

vi.mock('@/lib/db/db', () => ({ getConnection: async () => ({}) }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({ fn: { now: Date.now } }) }));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  isTenantSuspended: async () => false,
  tenantDb: () => ({
    unscoped: () => ({ where: () => ({ first: mocks.connection }) }),
    table: () => ({ where: () => ({ update: async () => 1 }) }),
  }),
}));
vi.mock('@/lib/webhooks/deliveryReceipt', () => ({
  withWebhookDeliveryReceipt: (_knex: unknown, _job: unknown, callback: () => unknown) => callback(),
}));
vi.mock('@/lib/webhooks/webhookModel', () => ({
  webhookModel: { getById: async () => ({ isActive: true }), getSigningSecret: mocks.signingSecret },
}));
vi.mock('@/lib/webhooks/delivery', () => ({
  performWebhookDeliveryRequest: async ({ body }: { body: string }) => ({ success: true, response_body: body }),
}));
vi.mock('@ee/lib/scim/credentials', () => ({ verifyScimToken: mocks.verifyScimToken }));
vi.mock('@ee/lib/scim/service', () => ({
  ScimProvisioningService: class {},
  SCIM_SERVICE_PROVIDER_CONFIG: {},
}));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTenantTierAccess: async () => undefined }));

const tenant = randomUUID();
const hook = randomUUID();
const user = randomUUID();

function scimRequest() {
  return new Request('https://example.test/api/scim/v2/connection/ServiceProviderConfig', {
    headers: { authorization: 'Bearer fixture', 'x-forwarded-for': '192.0.2.1' },
  });
}

const cases: Array<{
  name: string;
  namespace: string;
  policy: 'open' | 'closed';
  capacity?: number;
  invoke: () => Promise<boolean>;
}> = [
  {
    name: 'inbound webhook', namespace: 'webhook-in', policy: 'closed',
    invoke: async () => (await checkInboundWebhookRateLimit(tenant, hook)).allowed,
  },
  {
    name: 'WebhookService', namespace: 'webhook-out', policy: 'open',
    invoke: async () => new WebhookService(undefined!, undefined!, undefined!)['checkRateLimit'](tenant, hook),
  },
  {
    name: 'delivery job', namespace: 'webhook-out', policy: 'open',
    invoke: async () => {
      const result = await processWebhookDeliveryJob({
        tenantId: tenant, webhookId: hook, eventId: randomUUID(), eventType: 'ticket.updated',
        occurredAt: new Date().toISOString(), payload: {}, attempt: 1, deliverAt: Date.now(),
      });
      // The fixture omits a signing secret so no delivery leaves this process.
      if (result.outcome === 'abandoned') expect(result.errorMessage).toContain('Signing secret not found');
      else expect(result).toMatchObject({ outcome: 'wait', reason: 'rate_limited' });
      return result.outcome === 'abandoned';
    },
  },
  {
    name: 'SCIM source', namespace: 'scim-auth', policy: 'closed',
    invoke: async () => {
      const response = await handleScimGet(scimRequest(), { connectionId: 'unknown', scimPath: ['ServiceProviderConfig'] });
      expect(response.status).toBe(401);
      return false; // Caller success is measured by the connection lookups below.
    },
  },
  {
    name: 'SCIM connection', namespace: 'scim', policy: 'closed',
    invoke: async () => {
      const response = await handleScimGet(scimRequest(), { connectionId: 'connection', scimPath: ['ServiceProviderConfig'] });
      expect([200, 429]).toContain(response.status);
      return response.status === 200;
    },
  },
  {
    name: 'Microsoft email webhook', namespace: 'email-webhook-inbound', policy: 'closed',
    invoke: async () => {
      const response = await handleMicrosoftWebhookGet(new NextRequest('https://example.test/webhook?validationToken=fixture'));
      expect([200, 429]).toContain(response.status);
      return response.status === 200;
    },
  },
  {
    name: 'TenantEmailService', namespace: 'email', policy: 'open',
    invoke: async () => (await TenantEmailService.checkEmailRateLimit(tenant, user)).allowed,
  },
  {
    name: 'MCP event verification', namespace: 'mcp-events-verify', policy: 'closed', capacity: 10,
    invoke: async () => {
      try {
        await verifyCallback({ tenant, ownerUserId: user, ownerKind: 'mcp_user', ownerConnectionId: hook }, {
          url: 'https://fixture.test/', subscriptionId: hook, secret: 'whsec_' + Buffer.alloc(32).toString('base64'),
        }, DIALECTS.spec);
        return true;
      } catch (error) {
        expect(error).toMatchObject({ code: -32025 });
        return false;
      }
    },
  },
];

describe('T015: enforced application callers use atomic budgets', () => {
  afterEach(() => {
    TokenBucketRateLimiter.resetInstance();
    vi.restoreAllMocks();
    mocks.connection.mockReset();
  });

  it.each(cases)('$name allows exactly the configured burst', async ({ name, namespace, policy, capacity = 4, invoke }) => {
    const limiter = TokenBucketRateLimiter.getInstance();
    const config = async () => ({ maxTokens: capacity, refillRate: 0.001 });
    await limiter.initialize(async () => interleavingRateLimitRedis(), { [namespace]: config });
    if (name === 'SCIM connection') {
      mocks.connection.mockResolvedValue({ tenant, connection_id: 'connection', enabled: true, current_token_hash: 'fixture' });
    }
    const legacy = vi.spyOn(limiter, 'tryConsume');
    const atomic = vi.spyOn(limiter, 'tryConsumeAtomic');
    const results = await Promise.all(Array.from({ length: capacity + 16 }, invoke));
    const passed = name === 'SCIM source' ? mocks.connection.mock.calls.length : results.filter(Boolean).length;
    expect(passed).toBe(capacity);
    expect(legacy).not.toHaveBeenCalled();
    const calls = atomic.mock.calls.filter((args) => args[0] === namespace);
    expect(calls).toHaveLength(capacity + 16);
    expect(calls.every((args) => args[4]?.failurePolicy === policy)).toBe(true);
  });

  it('has no production caller on the non-atomic implementation', async () => {
    const { execFileSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const root = fileURLToPath(new URL('../../../../../', import.meta.url));
    const matches = execFileSync('git', ['grep', '-nE', '\\.tryConsume\\(', '--', '*.ts', '*.tsx'], { cwd: root, encoding: 'utf8' });
    const runtime = matches.split('\n').filter((line) => line && !/\.(?:test|spec)\.tsx?:|\/__tests__\//.test(line));
    expect(runtime).toEqual([]);
  });
});
