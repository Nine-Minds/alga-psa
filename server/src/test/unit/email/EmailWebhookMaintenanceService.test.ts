import { beforeEach, describe, expect, it, vi } from 'vitest';
import { format } from 'node:util';
import logger from '@alga-psa/core/logger';

const mocks = vi.hoisted(() => ({
  adapter: {
    ensureTokenHealthy: vi.fn(),
    cleanupOrphanedSubscriptions: vi.fn(),
    listMessagesReceivedSince: vi.fn(),
    renewWebhookSubscription: vi.fn(),
    initializeWebhook: vi.fn(),
    deleteWebhookSubscription: vi.fn(),
    getConfig: vi.fn(),
    connect: vi.fn(),
    isSharedOrDelegatedMailbox: vi.fn(),
    registerWebhookSubscription: vi.fn(),
  },
  enqueue: vi.fn(),
  getAdminConnection: vi.fn(),
}));

vi.mock('@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter', () => ({
  MicrosoftGraphAdapter: vi.fn(function () { return mocks.adapter; }),
}));
vi.mock('@alga-psa/shared/services/email/microsoftEmailProviderConfig', () => ({
  buildMicrosoftEmailProviderConfig: vi.fn(async (config) => config),
}));
vi.mock('@alga-psa/shared/services/email/unifiedInboundEmailQueue', () => ({
  enqueueUnifiedInboundEmailQueueJob: mocks.enqueue,
}));
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: mocks.getAdminConnection,
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { EmailWebhookMaintenanceService } from '@alga-psa/shared/services/email/EmailWebhookMaintenanceService';

describe('EmailWebhookMaintenanceService Microsoft recovery sweep', () => {
  let provider: any;

  beforeEach(() => {
    vi.clearAllMocks();
    // getEmailWebhookBaseUrl reads these; a leaked localhost NEXTAUTH_URL from
    // another file makes probeSubscription's public-HTTPS guard silently
    // enter polling mode ('skipped' instead of 'recreated'). setup.ts guards
    // them per test now, but pin here too — this file's assertions depend on
    // the resolved URL being public HTTPS.
    process.env.PUBLIC_WEBHOOK_BASE_URL = 'https://psa.example.com';
    delete process.env.APPLICATION_URL;
    delete process.env.NEXTAUTH_URL;
    delete process.env.NEXT_PUBLIC_BASE_URL;
    provider = {
      id: '11111111-1111-4111-8111-111111111111',
      tenant: '22222222-2222-4222-8222-222222222222',
      provider_name: 'Support',
      provider_type: 'microsoft',
      mailbox: 'support@example.test',
      is_active: true,
      status: 'error',
      last_sync_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      last_reconciliation_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      webhook_subscription_id: 'current-subscription',
      webhook_verification_token: 'a'.repeat(64),
      webhook_expires_at: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      client_id: 'premise-app',
      client_secret: 'premise-secret',
      tenant_id: 'common',
      access_token: 'expired-access',
      refresh_token: 'refresh-token',
      token_expires_at: new Date(Date.now() - 1000).toISOString(),
      folder_filters: ['Inbox'],
      max_emails_per_sync: 50,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    let providerListServed = false;
    const query = {
      join: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      andWhere: vi.fn().mockReturnThis(),
      andWhereRaw: vi.fn().mockReturnThis(),
      whereNull: vi.fn().mockReturnThis(),
      orWhere: vi.fn().mockReturnThis(),
      whereIn: vi.fn().mockReturnThis(),
      forUpdate: vi.fn().mockReturnThis(),
      first: vi.fn().mockImplementation((...columns: string[]) => {
        if (columns.includes('webhook_silent_runs')) {
          return Promise.resolve({
            last_webhook_delivery_at: provider.last_webhook_delivery_at || null,
            webhook_silent_runs: provider.webhook_silent_runs || 0,
          });
        }
        return Promise.resolve({
          last_reconciliation_at: provider.last_reconciliation_at,
          last_reconciliation_cursor: provider.last_reconciliation_at,
        });
      }),
      // Keyed on call shape, not call order: provider discovery is the only
      // select rooted at email_providers ('ep.id' first). The old once-queue
      // ([provider] then []) misaligned whenever fork pairing injected an
      // extra query, silently emptying the provider list.
      select: vi.fn().mockImplementation(async (...columns: string[]) => {
        if (columns[0] === 'ep.id' && !providerListServed) {
          providerListServed = true;
          return [provider];
        }
        return [];
      }),
      update: vi.fn().mockImplementation(async (values: Record<string, unknown>) => {
        if (values.webhook_silent_runs === 'webhook_silent_runs + 1') {
          provider.webhook_silent_runs = Number(provider.webhook_silent_runs || 0) + 1;
        }
        if (typeof values.last_reconciliation_at === 'string') {
          provider.last_reconciliation_at = values.last_reconciliation_at;
        }
        return 1;
      }),
      insert: vi.fn().mockResolvedValue([1]),
    };
    const knex: any = vi.fn(() => query);
    knex.fn = { now: vi.fn(() => new Date()) };
    knex.raw = vi.fn((sql: string) => sql);
    knex.transaction = vi.fn(async (callback: (trx: any) => Promise<unknown>) => callback(knex));
    mocks.getAdminConnection.mockResolvedValue(knex);
    mocks.adapter.ensureTokenHealthy.mockResolvedValue(undefined);
    mocks.adapter.connect.mockResolvedValue(undefined);
    mocks.adapter.isSharedOrDelegatedMailbox.mockReturnValue(false);
    mocks.adapter.cleanupOrphanedSubscriptions.mockResolvedValue(1);
    mocks.adapter.listMessagesReceivedSince.mockResolvedValue([{
      id: 'missed-message',
      receivedDateTime: new Date().toISOString(),
    }]);
    mocks.enqueue.mockResolvedValue({ queueDepth: 1 });
  });

  it('refreshes health, removes orphans, and enqueues missed messages even when renewal is not due', async () => {
    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: '22222222-2222-4222-8222-222222222222',
      lookAheadMinutes: 60,
    });

    expect(mocks.adapter.ensureTokenHealthy).toHaveBeenCalledWith(30);
    expect(mocks.adapter.cleanupOrphanedSubscriptions).toHaveBeenCalled();
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'microsoft',
      pointer: expect.objectContaining({ messageId: 'missed-message' }),
    }));
    expect(results[0]).toMatchObject({ success: true, action: 'skipped' });
  });

  it('reports refresh failures instead of continuing with a connected status', async () => {
    mocks.adapter.ensureTokenHealthy.mockRejectedValueOnce(new Error('invalid_grant'));

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: '22222222-2222-4222-8222-222222222222',
    });

    expect(mocks.adapter.cleanupOrphanedSubscriptions).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({
      success: false,
      action: 'failed',
      error: 'invalid_grant',
    });
  });

  // The next two scenarios were ported from the retired shared/ duplicate
  // suite (5956b3faff-era), which uniquely covered the renew and 404-recreate
  // paths.
  it('renews a webhook whose expiry falls inside the look-ahead window', async () => {
    provider.webhook_expires_at = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const renewedExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    mocks.adapter.getConfig.mockReturnValueOnce({ webhook_expires_at: renewedExpiry });

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    expect(mocks.adapter.renewWebhookSubscription).toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: true, action: 'renewed', newExpiration: renewedExpiry });

    // The harness's default first() returns a row, so the health write takes
    // the existing-row update path.
    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      subscription_status: 'healthy',
      last_renewal_result: 'success',
    }));
  });

  it('recreates the subscription when renewal fails with a Graph 404', async () => {
    vi.stubEnv('PUBLIC_WEBHOOK_BASE_URL', 'https://synthetic-webhook-host.example.com');
    provider.webhook_expires_at = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    mocks.adapter.renewWebhookSubscription.mockRejectedValueOnce({
      response: { status: 404 },
      message: 'ResourceNotFound',
    });
    mocks.adapter.initializeWebhook.mockResolvedValueOnce({ success: true });
    mocks.adapter.getConfig.mockReturnValueOnce({
      webhook_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    const webhookUrl = 'https://synthetic-webhook-host.example.com/api/email/webhooks/microsoft';
    expect(mocks.adapter.initializeWebhook).toHaveBeenCalledWith(webhookUrl);
    expect(vi.mocked(logger.info).mock.calls.map(args => format(...args)).join('\n')).not.toContain(webhookUrl);
    expect(results[0]).toMatchObject({ success: true, action: 'recreated' });
  });

  it('logs safe Graph diagnostics while preserving the renewal failure result', async () => {
    provider.webhook_expires_at = new Date().toISOString();
    const detail = 'synthetic-sensitive-renewal-message';
    const body = 'synthetic-sensitive-renewal-body';
    const requestId = 'af5437e9-0a6f-4fb1-b447-de0044ba48db';
    mocks.adapter.renewWebhookSubscription.mockRejectedValueOnce(Object.assign(new Error(detail), {
      status: 403,
      code: 'ErrorAccessDenied',
      requestId,
      responseBody: { error: { message: body } },
    }));

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({ tenantId: provider.tenant });

    expect(results[0]).toMatchObject({ success: false, action: 'failed', error: detail });
    expect(mocks.adapter.initializeWebhook).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      `Failed to renew/recreate subscription for ${provider.id}`,
      { status: 403, code: 'ErrorAccessDenied', requestId },
    );
    const logs = [logger.info, logger.warn, logger.error]
      .flatMap(method => vi.mocked(method).mock.calls.map(args => format(...args))).join('\n');
    expect(logs).not.toContain(detail);
    expect(logs).not.toContain(body);
  });

  it('recreates the subscription when Graph rejects renewal with an invalid parameter', async () => {
    process.env.APPLICATION_URL = 'http://alga-core.msp.svc.cluster.local:3000';
    process.env.PUBLIC_WEBHOOK_BASE_URL = 'https://psa.customer.example';
    provider.webhook_expires_at = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    mocks.adapter.renewWebhookSubscription.mockRejectedValueOnce({
      status: 400,
      code: 'ErrorInvalidParameter',
      message: 'Expiration exceeds the maximum subscription lifetime',
    });
    mocks.adapter.initializeWebhook.mockResolvedValueOnce({ success: true });
    mocks.adapter.getConfig.mockReturnValueOnce({
      webhook_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    expect(mocks.adapter.initializeWebhook).toHaveBeenCalledWith(
      'https://psa.customer.example/api/email/webhooks/microsoft',
    );
    expect(results[0]).toMatchObject({ success: true, action: 'recreated' });
  });

  it('does not recreate the subscription for an unrelated Graph 400', async () => {
    provider.webhook_expires_at = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    mocks.adapter.renewWebhookSubscription.mockRejectedValueOnce({
      status: 400,
      code: 'BadRequest',
      message: 'Unrelated bad request',
    });

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    expect(mocks.adapter.initializeWebhook).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({
      success: false,
      action: 'failed',
      error: 'Unrelated bad request',
    });

    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      subscription_status: 'error',
      last_renewal_result: 'failure',
      is_healthy: false,
    }));
  });

  it('does not renew, recreate, or reconcile polling providers before their probe is due', async () => {
    provider.delivery_mode = 'polling';
    provider.next_subscription_probe_at = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: '22222222-2222-4222-8222-222222222222',
      lookAheadMinutes: 60,
    });

    expect(mocks.adapter.cleanupOrphanedSubscriptions).not.toHaveBeenCalled();
    expect(mocks.adapter.listMessagesReceivedSince).not.toHaveBeenCalled();
    expect(mocks.adapter.renewWebhookSubscription).not.toHaveBeenCalled();
    expect(mocks.adapter.initializeWebhook).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: true, action: 'skipped' });
  });

  it('backfills a missing clientState before recreating the Graph subscription', async () => {
    provider.webhook_verification_token = null;

    await new EmailWebhookMaintenanceService().backfillMicrosoftWebhookVerificationTokens({
      tenantId: provider.tenant,
      providerId: provider.id,
    });

    const knex = await mocks.getAdminConnection();
    expect(knex().update).toHaveBeenCalledWith(expect.objectContaining({
      webhook_verification_token: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    expect(mocks.adapter.connect).toHaveBeenCalledOnce();
    expect(mocks.adapter.registerWebhookSubscription).toHaveBeenCalledOnce();
  });

  it('falls back to healthy polling mode on endpoint validation failure', async () => {
    provider.delivery_mode = 'webhook';
    provider.webhook_subscription_id = null;
    provider.webhook_expires_at = null;
    mocks.adapter.initializeWebhook.mockResolvedValueOnce({
      success: false,
      errorKind: 'validation',
      error: 'Notification URL validation failed',
    });

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      delivery_mode: 'polling',
      webhook_subscription_id: null,
      webhook_silent_runs: 0,
    }));
    expect(results[0]).toMatchObject({ success: true, action: 'skipped' });
  });

  it('restores webhook mode when a due polling recovery probe succeeds', async () => {
    provider.delivery_mode = 'polling';
    provider.next_subscription_probe_at = new Date(Date.now() - 1_000).toISOString();
    mocks.adapter.initializeWebhook.mockResolvedValueOnce({ success: true });
    mocks.adapter.getConfig.mockReturnValueOnce({
      webhook_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
    });

    // Root cause of the historic flake in this test: a leaked localhost
    // NEXTAUTH_URL flipped probeSubscription's public-HTTPS guard into
    // enterPollingMode ('skipped'). Result asserted first so a regression
    // prints the action taken.
    expect(results[0]).toMatchObject({ success: true, action: 'recreated' });

    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      delivery_mode: 'webhook',
      webhook_silent_runs: 0,
      next_subscription_probe_at: null,
    }));
  });

  it('polling reconciliation imports missed messages without silence detection', async () => {
    provider.delivery_mode = 'polling';

    const results = await new EmailWebhookMaintenanceService().reconcilePollingProviders({
      tenantId: provider.tenant,
    });

    expect(mocks.enqueue).toHaveBeenCalledOnce();
    expect(mocks.adapter.deleteWebhookSubscription).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: true, action: 'skipped' });
  });

  it('culls a webhook after the third reconciliation run that imports missed mail', async () => {
    provider.delivery_mode = 'webhook';
    provider.webhook_silent_runs = 2;
    provider.last_webhook_delivery_at = null;

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: '22222222-2222-4222-8222-222222222222',
      lookAheadMinutes: 60,
    });

    expect(mocks.adapter.deleteWebhookSubscription).toHaveBeenCalledOnce();
    expect(results[0]).toMatchObject({ success: true, action: 'skipped' });
  });

  it('does not enqueue or count a reconciliation window locked and committed by an overlapping run', async () => {
    provider.delivery_mode = 'webhook';
    provider.webhook_silent_runs = 2;
    const knex = await mocks.getAdminConnection();
    const query = knex();
    query.first
      .mockResolvedValueOnce({
        last_reconciliation_at: provider.last_reconciliation_at,
        last_reconciliation_cursor: provider.last_reconciliation_at,
      })
      .mockResolvedValueOnce({
        last_reconciliation_cursor: new Date().toISOString(),
      });

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.adapter.deleteWebhookSubscription).not.toHaveBeenCalled();
    expect(provider.webhook_silent_runs).toBe(2);
    expect(query.forUpdate).toHaveBeenCalledOnce();
    expect(results[0]).toMatchObject({ success: true, action: 'skipped' });
  });

  it('does not treat a queue consumer last_sync_at update as a claimed polling window', async () => {
    provider.delivery_mode = 'polling';
    provider.last_reconciliation_at = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const expectedWindowStart = new Date(
      new Date(provider.last_reconciliation_at).getTime() - 15 * 60 * 1000
    );
    const consumerSyncAt = new Date().toISOString();
    mocks.adapter.listMessagesReceivedSince.mockImplementationOnce(async () => {
      // A unified queue consumer finishes webhook ingestion while Graph
      // reconciliation is deciding whether to enqueue and commit its window.
      provider.last_sync_at = consumerSyncAt;
      return [{ id: 'polling-window-message', receivedDateTime: new Date().toISOString() }];
    });
    const knex = await mocks.getAdminConnection();
    const query = knex();

    const results = await new EmailWebhookMaintenanceService().reconcilePollingProviders({
      tenantId: provider.tenant,
    });

    expect(mocks.adapter.listMessagesReceivedSince).toHaveBeenCalledWith(expectedWindowStart, 50);
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      pointer: expect.objectContaining({ messageId: 'polling-window-message' }),
    }));
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      last_reconciliation_at: expect.any(String),
    }));
    expect(query.update).not.toHaveBeenCalledWith(expect.objectContaining({
      last_sync_at: expect.any(String),
    }));
    expect(results[0]).toMatchObject({ success: true, action: 'skipped' });
  });

  it('does not commit the polling cursor when enqueue fails', async () => {
    provider.delivery_mode = 'polling';
    mocks.enqueue.mockRejectedValueOnce(new Error('Redis unavailable'));
    const knex = await mocks.getAdminConnection();
    const query = knex();

    const results = await new EmailWebhookMaintenanceService().reconcilePollingProviders({
      tenantId: provider.tenant,
    });

    expect(query.forUpdate).toHaveBeenCalledOnce();
    expect(query.update).not.toHaveBeenCalledWith(expect.objectContaining({
      last_reconciliation_at: expect.any(String),
    }));
    expect(results[0]).toMatchObject({
      success: false,
      action: 'failed',
      error: 'Redis unavailable',
    });
  });

  it('keeps capped oldest-first overflow older than the safety margin retryable', async () => {
    provider.delivery_mode = 'polling';
    provider.max_emails_per_sync = 2;
    const originalCursorMs = Date.now() - 3 * 60 * 60 * 1000;
    provider.last_reconciliation_at = new Date(originalCursorMs).toISOString();
    const firstMessage = {
      id: 'oldest-message',
      receivedDateTime: new Date(originalCursorMs + 20 * 60 * 1000).toISOString(),
    };
    const boundaryMessage = {
      id: 'boundary-message',
      receivedDateTime: new Date(originalCursorMs + 30 * 60 * 1000).toISOString(),
    };
    const overflowMessage = {
      id: 'overflow-older-than-margin',
      // Graph only promises oldest-first ordering by receivedDateTime, so an
      // overflow message may share the boundary message's timestamp.
      receivedDateTime: boundaryMessage.receivedDateTime,
    };
    mocks.adapter.listMessagesReceivedSince
      .mockResolvedValueOnce([firstMessage, boundaryMessage])
      .mockResolvedValueOnce([firstMessage, boundaryMessage])
      .mockResolvedValueOnce([firstMessage, boundaryMessage, overflowMessage]);
    const knex = await mocks.getAdminConnection();
    const query = knex();

    await new EmailWebhookMaintenanceService().reconcilePollingProviders({
      tenantId: provider.tenant,
    });

    expect(provider.last_reconciliation_at).toBe(boundaryMessage.receivedDateTime);
    query.select
      .mockResolvedValueOnce([provider])
      .mockResolvedValueOnce([
        { message_id: firstMessage.id },
        { message_id: boundaryMessage.id },
      ])
      .mockResolvedValueOnce([]);

    await new EmailWebhookMaintenanceService().reconcilePollingProviders({
      tenantId: provider.tenant,
    });

    expect(mocks.adapter.listMessagesReceivedSince).toHaveBeenNthCalledWith(
      2,
      new Date(new Date(boundaryMessage.receivedDateTime).getTime() - 15 * 60 * 1000),
      2
    );
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      pointer: expect.objectContaining({ messageId: overflowMessage.id }),
    }));
    expect(Date.now() - new Date(overflowMessage.receivedDateTime).getTime())
      .toBeGreaterThan(15 * 60 * 1000);
  });

  it('does not count safety-margin retries as a second silent run', async () => {
    provider.delivery_mode = 'webhook';
    provider.webhook_silent_runs = 2;
    mocks.adapter.listMessagesReceivedSince.mockResolvedValueOnce([{
      id: 'retried-message',
      receivedDateTime: new Date(new Date(provider.last_reconciliation_at).getTime() - 1_000).toISOString(),
    }]);

    await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    expect(mocks.enqueue).toHaveBeenCalledOnce();
    expect(provider.webhook_silent_runs).toBe(2);
    expect(mocks.adapter.deleteWebhookSubscription).not.toHaveBeenCalled();
  });

  it('does not delete a webhook when its reset wins the polling-transition compare-and-set', async () => {
    provider.delivery_mode = 'webhook';
    provider.webhook_silent_runs = 2;
    const knex = await mocks.getAdminConnection();
    const query = knex();
    const defaultUpdate = query.update.getMockImplementation();
    query.update.mockImplementation(async (values: Record<string, unknown>) => {
      if (values.delivery_mode === 'polling') {
        provider.webhook_silent_runs = 0;
        provider.last_webhook_delivery_at = new Date().toISOString();
        return 0;
      }
      return defaultUpdate?.(values);
    });

    await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    expect(provider.webhook_silent_runs).toBe(0);
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      delivery_mode: 'polling',
      webhook_subscription_id: null,
    }));
    expect(mocks.adapter.deleteWebhookSubscription).not.toHaveBeenCalled();
  });

  it('T004: recreateSubscription enters polling mode without calling Graph for non-public webhook URLs', async () => {
    process.env.PUBLIC_WEBHOOK_BASE_URL = 'https://192.168.1.50:3000';
    provider.delivery_mode = 'webhook';
    provider.webhook_subscription_id = null;
    provider.webhook_expires_at = null;

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      lookAheadMinutes: 60,
    });

    expect(mocks.adapter.initializeWebhook).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ success: true, action: 'skipped' });
    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      delivery_mode: 'polling',
      webhook_subscription_id: null,
    }));
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'connected',
      error_message: null,
    }));
  });

  it('T004: probeSubscription (Test Connection forced probe) stays healthy in polling mode for non-public URLs', async () => {
    process.env.PUBLIC_WEBHOOK_BASE_URL = 'https://alga-appliance.local';
    provider.delivery_mode = 'polling';
    provider.next_subscription_probe_at = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const nonPublicResults = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      providerId: provider.id,
      lookAheadMinutes: 0,
    });

    expect(mocks.adapter.initializeWebhook).not.toHaveBeenCalled();
    expect(nonPublicResults[0]).toMatchObject({ success: true, action: 'skipped' });
    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      delivery_mode: 'polling',
      webhook_subscription_id: null,
    }));
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'connected',
      error_message: null,
    }));
  });

  it('T004: probeSubscription (Test Connection forced probe) stays healthy in polling mode on Graph 400 InvalidRequest', async () => {
    provider.delivery_mode = 'polling';
    provider.next_subscription_probe_at = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const detail = 'synthetic-sensitive-Graph-validation-detail';
    mocks.adapter.initializeWebhook.mockResolvedValueOnce({
      success: false,
      errorKind: 'validation',
      error: `Request failed with status code 400 (InvalidRequest): ${detail}`,
    });

    const validationResults = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      providerId: provider.id,
      lookAheadMinutes: 0,
    });

    expect(mocks.adapter.connect).toHaveBeenCalledOnce();
    expect(mocks.adapter.initializeWebhook).toHaveBeenCalledOnce();
    expect(validationResults[0]).toMatchObject({ success: true, action: 'skipped' });
    const logs = vi.mocked(logger.info).mock.calls.map(args => format(...args)).join('\n');
    expect(logs).not.toContain(detail);
    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      delivery_mode: 'polling',
      webhook_subscription_id: null,
    }));
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'connected',
      error_message: null,
    }));
  });

  it('T004: probeSubscription keeps verified shared/delegated mailboxes in polling mode without calling initializeWebhook', async () => {
    provider.delivery_mode = 'polling';
    provider.next_subscription_probe_at = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    mocks.adapter.isSharedOrDelegatedMailbox.mockReturnValue(true);

    const probeResults = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      providerId: provider.id,
      lookAheadMinutes: 0,
    });

    expect(mocks.adapter.connect).toHaveBeenCalledOnce();
    expect(mocks.adapter.initializeWebhook).not.toHaveBeenCalled();
    expect(probeResults[0]).toMatchObject({ success: true, action: 'skipped' });
    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      subscription_status: 'polling',
      last_renewal_result: 'polling_enabled',
      failure_reason: 'Shared or delegated mailbox uses polling delivery',
      is_healthy: true,
    }));
  });

  it('T004: recreateSubscription keeps verified shared/delegated mailboxes in polling mode without calling initializeWebhook', async () => {
    provider.delivery_mode = 'webhook';
    provider.webhook_subscription_id = null;
    provider.webhook_expires_at = null;
    mocks.adapter.isSharedOrDelegatedMailbox.mockReturnValue(true);

    const recreateResults = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      providerId: provider.id,
      lookAheadMinutes: 60,
    });

    expect(mocks.adapter.connect).toHaveBeenCalledOnce();
    expect(mocks.adapter.initializeWebhook).not.toHaveBeenCalled();
    expect(recreateResults[0]).toMatchObject({ success: true, action: 'skipped' });
    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      delivery_mode: 'polling',
      webhook_subscription_id: null,
    }));
  });

  it('T004: probeSubscription fails instead of falling back to polling on genuine auth errors during connect()', async () => {
    provider.delivery_mode = 'polling';
    provider.next_subscription_probe_at = new Date(Date.now() - 1_000).toISOString();
    const authError = Object.assign(new Error('Request failed with status code 403'), {
      status: 403,
      code: 'ErrorAccessDenied',
    });
    mocks.adapter.connect.mockRejectedValueOnce(authError);

    const results = await new EmailWebhookMaintenanceService().renewMicrosoftWebhooks({
      tenantId: provider.tenant,
      providerId: provider.id,
      lookAheadMinutes: 0,
    });

    expect(mocks.adapter.initializeWebhook).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({
      success: false,
      action: 'failed',
      error: 'Request failed with status code 403',
    });
    const knex = await mocks.getAdminConnection();
    const query = knex();
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'error',
      error_message: 'Request failed with status code 403',
    }));
  });
});
