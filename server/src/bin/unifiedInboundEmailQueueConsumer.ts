import { closeAllRedisClients } from '@alga-psa/core/redis';
import { UnifiedInboundEmailQueueConsumer } from '@alga-psa/shared/services/email/unifiedInboundEmailQueueConsumer';
import { UnifiedInboundEmailQueueConsumerV2 } from '@alga-psa/shared/services/email/unifiedInboundEmailQueueConsumerV2';
import {
  processUnifiedInboundEmailDurableJob,
  renewPostgresLeaseForV2Job,
} from '@alga-psa/shared/services/email/unifiedInboundEmailQueueJobProcessorV2';
import { getInboundDurableMode } from '@alga-psa/shared/services/email/inboundEmailDurableStore';
import { assertInboundAuthPauseNotifierRegistered } from '@alga-psa/shared/services/email/inboundAuthPauseNotifier';
import { assertInboundQuarantineNotifierRegistered } from '@alga-psa/shared/services/email/inboundQuarantine';
import { registerConversationInboundAtBoot } from './conversationInboundBoot';
import { registerInboundReplyAckAtBoot } from './inboundReplyAckBoot';
import { processUnifiedInboundEmailQueueJob } from '../services/email/unifiedInboundEmailQueueJobProcessor';
import { registerInboundAuthPauseNotifications } from '../services/email/inboundAuthPauseNotificationService';
import { registerInboundQuarantineNotifications } from '../services/email/inboundQuarantineNotificationService';

async function main(): Promise<void> {
  await registerConversationInboundAtBoot();
  await registerInboundReplyAckAtBoot();

  // CM L5: this process runs processInboundEmailInApp, so it needs the same delivery + inbound
  // writer seams as the server. Best-effort: without them a cm token is retried, never dropped.
  try {
    await import('@alga-psa/co-managed/deliveryRegistration');
  } catch (error) {
    console.error('[UnifiedInboundEmailQueueConsumer] Failed to register the co-managed delivery provider:', error);
  }

  // This process can perform the atomic auth-failure auto-pause; without a
  // registered notifier those pauses would be silent to tenant admins.
  registerInboundAuthPauseNotifications();
  assertInboundAuthPauseNotifierRegistered('server/bin/unifiedInboundEmailQueueConsumer');

  // This process runs processInboundEmailInApp, which can quarantine messages.
  registerInboundQuarantineNotifications();
  assertInboundQuarantineNotifierRegistered('server/bin/unifiedInboundEmailQueueConsumer');

  const consumer = new UnifiedInboundEmailQueueConsumer({
    pollDelayMs: 250,
    handleJob: async (job) => {
      const result = await processUnifiedInboundEmailQueueJob(job);
      console.log('[UnifiedInboundEmailQueueConsumer] Job processed', {
        jobId: job.jobId,
        provider: job.provider,
        tenantId: job.tenantId,
        processedCount: result.processedCount,
        dedupedCount: result.dedupedCount,
        skippedCount: result.skippedCount,
        outcome: result.outcome,
        reason: result.reason || null,
      });
      return result;
    },
  });

  let durableConsumer: UnifiedInboundEmailQueueConsumerV2 | null = null;
  if (getInboundDurableMode() !== 'off') {
    durableConsumer = new UnifiedInboundEmailQueueConsumerV2({
      pollDelayMs: 250,
      renewPostgresLease: renewPostgresLeaseForV2Job,
      handleJob: async (job, ctx) => processUnifiedInboundEmailDurableJob(job, ctx),
    });
  }

  const shutdown = () => {
    consumer.stop();
    durableConsumer?.stop();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await Promise.all([
    consumer.start(),
    durableConsumer ? durableConsumer.start() : Promise.resolve(),
  ]);
  // The shared client would otherwise keep the stopped process alive.
  await closeAllRedisClients();
}

main().catch((error) => {
  console.error('[UnifiedInboundEmailQueueConsumer] Fatal error', error);
  process.exitCode = 1;
});
