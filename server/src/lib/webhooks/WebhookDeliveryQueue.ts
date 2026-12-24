import logger from '@alga-psa/core/logger';
import type { RedisClientGetter, RedisClientLike } from '@alga-psa/email';
import { computeBackoff } from './backoff';
import { emitWebhookMetric } from './metrics';
import { createWebhookMessageId } from './sign';

export type WebhookDeliveryPayload = Record<string, unknown>;

export type WebhookDeliveryJob = {
  webhookId: string;
  eventId: string;
  eventType: string;
  occurredAt: string;
  tenantId: string;
  payload: WebhookDeliveryPayload;
  attempt: number;
  deliverAt: number;
  /** Stable across retries of one delivery; stamped by enqueue() when absent. */
  messageId?: string;
  /** First time this delivery was queued; stamped by enqueue() and kept across requeues. */
  queuedAt?: number;
  /** Start of the current uninterrupted wait; a real attempt clears it. */
  waitingSince?: number;
};

type StoredWebhookDeliveryJob = WebhookDeliveryJob & {
  queuedAt: number;
};

type WebhookDeliveryQueueConfig = {
  checkIntervalMs: number;
  batchSize: number;
  maxConcurrentDeliveries: number;
  entryTtlSeconds: number;
  maxAttempts: number;
  shutdownDrainMs: number;
};

const DEFAULT_CONFIG: WebhookDeliveryQueueConfig = {
  checkIntervalMs: 2_000,
  batchSize: 100,
  maxConcurrentDeliveries: 50,
  entryTtlSeconds: 24 * 60 * 60,
  maxAttempts: 5,
  shutdownDrainMs: 30_000,
};

export type WebhookWaitReason = 'rate_limited' | 'lease_held';

export type WebhookDeliveryProcessResult =
  | { outcome: 'delivered' }
  /** Nothing was sent yet: requeue without using up an attempt. */
  | { outcome: 'wait'; reason: WebhookWaitReason; retryDelayMs: number }
  /** Tried and failed: requeue as the next attempt. */
  | { outcome: 'retry'; retryDelayMs?: number; errorMessage?: string | null }
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'abandoned'; errorMessage?: string | null };

export type WebhookDeliveryProcessor = (
  job: WebhookDeliveryJob,
) => Promise<WebhookDeliveryProcessResult>;

// Pin the singleton on globalThis so Next.js dev (Turbopack) cannot end up
// with two parallel instances when the module is loaded through different
// runtime contexts (instrumentation hook vs. route handler).
const WEBHOOK_QUEUE_GLOBAL_KEY = '__alga_webhook_delivery_queue__';

type WebhookQueueGlobal = typeof globalThis & {
  [WEBHOOK_QUEUE_GLOBAL_KEY]?: WebhookDeliveryQueue;
};

export class WebhookDeliveryQueue {
  private redis: RedisClientLike | null = null;
  private redisGetter: RedisClientGetter | null = null;
  private processingInterval: NodeJS.Timeout | null = null;
  private processor: WebhookDeliveryProcessor | null = null;
  private isInitialized = false;
  private isProcessing = false;
  private isShuttingDown = false;
  private readonly config: WebhookDeliveryQueueConfig;
  private readonly prefix = 'alga-psa:webhook-out:';
  private readonly inFlightJobs = new Set<Promise<void>>();
  private readonly sigtermHandler = () => {
    void this.shutdown();
  };

  private constructor(config: Partial<WebhookDeliveryQueueConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  static getInstance(config?: Partial<WebhookDeliveryQueueConfig>): WebhookDeliveryQueue {
    const g = globalThis as WebhookQueueGlobal;
    if (!g[WEBHOOK_QUEUE_GLOBAL_KEY]) {
      g[WEBHOOK_QUEUE_GLOBAL_KEY] = new WebhookDeliveryQueue(config);
    }

    return g[WEBHOOK_QUEUE_GLOBAL_KEY]!;
  }

  async initialize(redisGetter: RedisClientGetter, processor: WebhookDeliveryProcessor): Promise<void> {
    if (this.isInitialized) {
      logger.warn('[WebhookDeliveryQueue] Already initialized');
      return;
    }

    this.redisGetter = redisGetter;
    this.redis = await redisGetter();
    this.processor = processor;
    this.startProcessingLoop();
    process.on('SIGTERM', this.sigtermHandler);
    this.isInitialized = true;
    this.isShuttingDown = false;

    logger.info('[WebhookDeliveryQueue] Initialized queue processing', {
      checkIntervalMs: this.config.checkIntervalMs,
      batchSize: this.config.batchSize,
      maxConcurrentDeliveries: this.config.maxConcurrentDeliveries,
      maxAttempts: this.config.maxAttempts,
    });
  }

  isReady(): boolean {
    return this.isInitialized && this.redis !== null;
  }

  async enqueue(job: WebhookDeliveryJob): Promise<void> {
    const redis = await this.requireRedis();
    const storedJob: StoredWebhookDeliveryJob = {
      ...job,
      messageId: job.messageId ?? createWebhookMessageId(),
      queuedAt: job.queuedAt ?? Date.now(),
    };

    await redis.set(this.getDataKey(job.eventId, job.webhookId, job.attempt), JSON.stringify(storedJob), {
      EX: this.config.entryTtlSeconds,
    });
    await redis.zAdd(this.getQueueKey(), {
      score: job.deliverAt,
      value: this.getMemberValue(job.eventId, job.webhookId, job.attempt),
    });
    const queueDepth = await redis.zCard(this.getQueueKey());

    logger.info('[WebhookDeliveryQueue] Enqueued webhook delivery job', {
      webhookId: job.webhookId,
      eventId: job.eventId,
      eventType: job.eventType,
      tenantId: job.tenantId,
      attempt: job.attempt,
      deliverAt: new Date(job.deliverAt).toISOString(),
    });
    emitWebhookMetric('webhook_queue_depth', {
      queue_depth: queueDepth,
    });
  }

  async shutdown(): Promise<void> {
    if (this.processingInterval) {
      clearInterval(this.processingInterval);
      this.processingInterval = null;
    }

    process.off('SIGTERM', this.sigtermHandler);
    this.isShuttingDown = true;

    if (this.inFlightJobs.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlightJobs]),
        new Promise((resolve) => setTimeout(resolve, this.config.shutdownDrainMs)),
      ]);
    }

    this.redis = null;
    this.redisGetter = null;
    this.processor = null;
    this.isInitialized = false;
    this.isProcessing = false;
    this.inFlightJobs.clear();
    this.isShuttingDown = false;
    delete (globalThis as WebhookQueueGlobal)[WEBHOOK_QUEUE_GLOBAL_KEY];
  }

  /** For tests: drop the singleton so the next getInstance() returns a fresh one. */
  static resetInstance(): void {
    delete (globalThis as WebhookQueueGlobal)[WEBHOOK_QUEUE_GLOBAL_KEY];
  }

  async process(): Promise<void> {
    if (this.isProcessing || this.isShuttingDown || !this.processor) {
      return;
    }

    this.isProcessing = true;
    try {
      await this.processReady();
    } finally {
      this.isProcessing = false;
    }
  }

  private async requireRedis(): Promise<RedisClientLike> {
    if (this.redis) {
      return this.redis;
    }

    if (!this.redisGetter) {
      throw new Error('Webhook delivery queue is not initialized');
    }

    this.redis = await this.redisGetter();
    return this.redis;
  }

  private startProcessingLoop(): void {
    if (this.processingInterval) {
      clearInterval(this.processingInterval);
    }

    this.processingInterval = setInterval(() => {
      void this.process().catch((error) => {
        logger.error('[WebhookDeliveryQueue] Error processing queue', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      });
    }, this.config.checkIntervalMs);
  }

  private async processReady(): Promise<void> {
    const redis = await this.requireRedis();
    const processor = this.processor;

    if (!processor) {
      return;
    }

    const availableSlots = this.config.maxConcurrentDeliveries - this.inFlightJobs.size;
    if (availableSlots <= 0) {
      return;
    }

    const readyMembers = await redis.zRangeByScore(this.getQueueKey(), 0, Date.now(), {
      LIMIT: {
        offset: 0,
        count: Math.min(this.config.batchSize, availableSlots),
      },
    });

    for (const member of readyMembers) {
      const claimed = await redis.zRem(this.getQueueKey(), member);
      if (claimed === 0) {
        continue;
      }

      const raw = await redis.get(this.getDataKeyForMember(member));
      if (!raw) {
        continue;
      }

      await redis.del(this.getDataKeyForMember(member));

      let job: StoredWebhookDeliveryJob;
      try {
        job = JSON.parse(raw) as StoredWebhookDeliveryJob;
      } catch (error) {
        logger.warn('[WebhookDeliveryQueue] Skipping malformed queued job', {
          member,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
        continue;
      }

      // A waiting job keeps its member name, so another worker may have requeued it after our ready list was read.
      if (job.waitingSince !== undefined && job.deliverAt > Date.now()) {
        await this.enqueue(job);
        continue;
      }

      const execution = this.processClaimedJob(job, processor).finally(() => {
        this.inFlightJobs.delete(execution);
      });
      this.inFlightJobs.add(execution);
    }

    if (readyMembers.length > 0) {
      const queueDepth = await redis.zCard(this.getQueueKey());
      emitWebhookMetric('webhook_queue_depth', {
        queue_depth: queueDepth,
      });
    }
  }

  private async processClaimedJob(
    job: StoredWebhookDeliveryJob,
    processor: WebhookDeliveryProcessor
  ): Promise<void> {
    const result = await processor(job);

    if (result.outcome === 'delivered') {
      logger.info('[WebhookDeliveryQueue] Delivered queued webhook job', {
        webhookId: job.webhookId,
        eventId: job.eventId,
        tenantId: job.tenantId,
        attempt: job.attempt,
      });
      return;
    }

    if (result.outcome === 'skipped') {
      logger.info('[WebhookDeliveryQueue] Skipped queued webhook job', {
        webhookId: job.webhookId,
        eventId: job.eventId,
        tenantId: job.tenantId,
        attempt: job.attempt,
        reason: result.reason,
      });
      return;
    }

    if (result.outcome === 'wait') {
      await this.enqueue({
        ...job,
        deliverAt: Date.now() + result.retryDelayMs,
        waitingSince: job.waitingSince ?? Date.now(),
      });

      logger.info('[WebhookDeliveryQueue] Requeued waiting webhook job', {
        webhookId: job.webhookId,
        eventId: job.eventId,
        tenantId: job.tenantId,
        attempt: job.attempt,
        retryDelayMs: result.retryDelayMs,
        reason: result.reason,
      });
      return;
    }

    if (result.outcome === 'retry') {
      const nextAttempt = job.attempt + 1;
      if (nextAttempt <= this.config.maxAttempts) {
        const retryDelayMs = result.retryDelayMs ?? computeBackoff(job.attempt);
        await this.enqueue({
          ...job,
          attempt: nextAttempt,
          deliverAt: Date.now() + retryDelayMs,
          waitingSince: undefined,
        });

        logger.warn('[WebhookDeliveryQueue] Requeued failed webhook job', {
          webhookId: job.webhookId,
          eventId: job.eventId,
          tenantId: job.tenantId,
          attempt: nextAttempt,
          retryDelayMs,
          error: result.errorMessage ?? 'Unknown error',
        });
        return;
      }

      logger.error('[WebhookDeliveryQueue] Webhook job exhausted retries', {
        webhookId: job.webhookId,
        eventId: job.eventId,
        tenantId: job.tenantId,
        attempt: job.attempt,
        error: result.errorMessage ?? 'Unknown error',
      });
      return;
    }

    logger.error('[WebhookDeliveryQueue] Webhook job abandoned', {
      webhookId: job.webhookId,
      eventId: job.eventId,
      tenantId: job.tenantId,
      attempt: job.attempt,
      error: result.errorMessage ?? 'Unknown error',
    });
  }

  private getQueueKey(): string {
    return `${this.prefix}queue`;
  }

  private getDataKey(eventId: string, webhookId: string, attempt: number): string {
    return `${this.prefix}data:${this.getMemberValue(eventId, webhookId, attempt)}`;
  }

  private getDataKeyForMember(member: string): string {
    return `${this.prefix}data:${member}`;
  }

  private getMemberValue(eventId: string, webhookId: string, attempt: number): string {
    return `${eventId}:${webhookId}:${attempt}`;
  }
}
