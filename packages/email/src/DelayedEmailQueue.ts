import { randomUUID } from 'node:crypto';
import logger from '@alga-psa/core/logger';
import { BaseEmailParams, type EmailSendResult } from './BaseEmailService';
import { reviveQueuedAttachmentParams } from './queuedAttachments';

/**
 * Delayed email entry stored in Redis
 */
export interface DelayedEmailEntry {
  id: string;
  params: BaseEmailParams;
  tenantId: string;
  retryCount: number;
  originalTimestamp: number;
  queuedAt: number;
  leaseId?: string;
  preflightExhausted?: boolean;
  unconfirmed?: true;
  failureReason?: 'preflight' | 'refused';
  failureSettlementPending?: boolean;
  accepted?: PdfDeliveryReceipt;
  settlement?: PdfDeliveryIdentity;
  immediate?: boolean;
  deduplicate?: boolean;
}

/**
 * Configuration for the delayed email queue
 */
export interface DelayedEmailQueueConfig {
  /** Maximum number of retry attempts before giving up (default: 5) */
  maxRetries: number;
  /** Base delay in milliseconds for exponential backoff (default: 60000 = 1 minute) */
  baseDelayMs: number;
  /** Maximum delay in milliseconds (default: 900000 = 15 minutes) */
  maxDelayMs: number;
  /** Interval in milliseconds between processing checks (default: 10000 = 10 seconds) */
  checkIntervalMs: number;
  /** Maximum number of items to process per cycle (default: 100) */
  batchSize: number;
  /** Timeout for Redis operations in milliseconds (default: 5000 = 5 seconds) */
  redisTimeoutMs: number;
  /** Timeout for email send callback in milliseconds (default: 30000 = 30 seconds) */
  sendTimeoutMs: number;
}

const DEFAULT_CONFIG: DelayedEmailQueueConfig = {
  maxRetries: 5,
  baseDelayMs: 60_000,        // 1 minute
  maxDelayMs: 15 * 60_000,    // 15 minutes
  checkIntervalMs: 10_000,    // 10 seconds
  batchSize: 100,
  redisTimeoutMs: 5_000,      // 5 seconds
  sendTimeoutMs: 30_000,      // 30 seconds
};

/**
 * Wrap a promise with a timeout
 */
function withTimeout<T>(promise: Promise<T>, ms: number, operation: string): Promise<T> {
  let timeoutId: NodeJS.Timeout;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`[DelayedEmailQueue] ${operation} timed out after ${ms}ms`));
    }, ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timeoutId);
  });
}

/**
 * Type for Redis client - minimal interface needed
 */
export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { EX?: number }): Promise<unknown>;
  del(key: string | string[]): Promise<number>;
  zAdd(key: string, item: { score: number; value: string }): Promise<number>;
  zRem(key: string, member: string): Promise<number>;
  zRangeByScore(key: string, min: number, max: number, options?: { LIMIT?: { offset: number; count: number } }): Promise<string[]>;
  zCard(key: string): Promise<number>;
}

interface DelayedEmailRedisClient extends RedisClientLike {
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

/**
 * Function type for getting the Redis client
 */
export type RedisClientGetter = () => Promise<RedisClientLike>;

/**
 * Function type for sending an email (used in retry callback)
 */
export type PdfDeliveryIdentity = NonNullable<BaseEmailParams['invoicePdfReservation']> |
  (Omit<import('@alga-psa/db').InvoiceDeliveryAttachmentIdentity, 'invoiceId'> & {
    salesOrderId: string;
    variant: 'sales-order';
    attemptId: string;
  });

export type PdfDeliveryReceipt = {
  providerMessageId?: string;
  audit?: PdfDeliveryAudit;
};

export interface PdfDeliveryAudit {
  provider_id: string;
  provider_type: string;
  message_id: string | null;
  provider_message_id: string | null;
  rfc_message_id: string | null;
  from_address: string;
  to_addresses: string;
  cc_addresses: string | null;
  bcc_addresses: string | null;
  subject: string;
  sent_at: string;
}

export type PdfProviderResult = (result: EmailSendResult, audit?: PdfDeliveryAudit) => Promise<void>;

export interface DelayedEmailDispatch {
  preflightExhausted: boolean;
  unconfirmed?: true;
  failureReason?: 'preflight' | 'refused';
  failureSettlementPending: boolean;
  accepted?: PdfDeliveryReceipt;
  settlement?: PdfDeliveryIdentity;
  immediate?: boolean;
  /** Claim Redis dispatch coordination. Reclaiming requires a locked queued journal row. */
  beginDispatch(reclaimQueued?: boolean): Promise<boolean>;
  /** Retain cleanup work after a definitive refusal, even if the provider was called. */
  beginFailureSettlement(exhausted?: boolean): Promise<boolean>;
  beginAcceptedSettlement(receipt: PdfDeliveryReceipt): Promise<boolean>;
}

export type EmailSendCallback = (tenantId: string, params: BaseEmailParams, dispatch?: DelayedEmailDispatch) => Promise<void | 'accepted' | 'manual'>;

export interface PdfDeliveryRecovery {
  recordQueued(entry: DelayedEmailEntry, readyAt: number): Promise<boolean>;
  adoptQueued?(entry: DelayedEmailEntry): Promise<void>;
  reconcile(queue: DelayedEmailQueue): Promise<void>;
}

const ENQUEUE_RESERVED_EMAIL = `
  if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
  if KEYS[3] and redis.call('SCARD', KEYS[3]) > 0 then return -1 end
  if KEYS[4] and redis.call('EXISTS', KEYS[4]) == 1 then return -2 end
  redis.call('SET', KEYS[2], ARGV[3])
  if KEYS[4] then redis.call('SET', KEYS[4], ARGV[1] .. '|' .. ARGV[4]) end
  if ARGV[2] ~= '' then redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1]) end
  return 1
`;

// Compare the serialized entry, including its lease, on every transition.
const UPDATE_RESERVED_EMAIL = `
  local current = redis.call('GET', KEYS[2])
  if current ~= ARGV[2] then
    -- A worker can exhaust preflight before the immediate caller records 'queued'.
    if (not ARGV[8] and not ARGV[9]) or not current or string.sub(current, 1, 1) ~= '{' then return 0 end
    local entry = cjson.decode(current)
    local reservation = entry.settlement
    local sameDispatch = ARGV[9] and entry.unconfirmed and reservation and reservation.attemptId == ARGV[9]
    local sameImmediate = ARGV[8] and ARGV[8] ~= '' and entry.immediate and entry.leaseId == ARGV[8]
    if (not sameDispatch and not sameImmediate) or entry.accepted or entry.failureSettlementPending then return 0 end
  end
  local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
  if ARGV[3] ~= '' and (not score or tonumber(score) > tonumber(ARGV[3])) then return 0 end
  if KEYS[4] and ARGV[7] == 'claim' then
    local owner = redis.call('GET', KEYS[4])
    local suffix = '|' .. ARGV[10]
    if owner and not (ARGV[11] == 'queued' and string.sub(owner, -#suffix) == suffix) then return -2 end
    redis.call('SET', KEYS[4], ARGV[1] .. suffix)
  end
  if ARGV[4] == '' then
    redis.call('ZREM', KEYS[1], ARGV[1])
    if ARGV[5] == '' then
      redis.call('DEL', KEYS[2])
    else
      redis.call('SET', KEYS[2], ARGV[5])
    end
  else
    redis.call('SET', KEYS[2], ARGV[5])
    redis.call('ZADD', KEYS[1], ARGV[4], ARGV[1])
  end
  if KEYS[3] and ARGV[6] == 'refused' then redis.call('SADD', KEYS[3], ARGV[1]) end
  if KEYS[3] and ARGV[6] == 'released' then redis.call('SREM', KEYS[3], ARGV[1]) end
  if KEYS[4] and ARGV[7] == 'release' then
    local owner = redis.call('GET', KEYS[4])
    if owner == ARGV[1] or (ARGV[10] and owner == ARGV[1] .. '|' .. ARGV[10]) then
      redis.call('DEL', KEYS[4])
    end
  end
  return 1
`;

// Next.js can compile instrumentation and server actions into separate module
// graphs in the same Node process. Both graphs must use the initialized queue.
const queueInstanceKey = Symbol.for('@alga-psa/email/DelayedEmailQueue');
const queueRuntime = globalThis as typeof globalThis & { [queueInstanceKey]?: DelayedEmailQueue };

/**
 * DelayedEmailQueue - Redis-based delayed email queue for rate-limited emails
 *
 * This service manages emails that were rate-limited and need to be retried later.
 * It uses Redis sorted sets for efficient scheduling and implements:
 * - Exponential backoff with jitter
 * - Maximum retry attempts
 * - Fair processing across tenants (round-robin)
 * - Atomic operations for multi-instance safety
 *
 * Redis storage structure:
 * - Sorted Set: `{prefix}queue` - score = ready timestamp, value = entry ID
 * - String: `{prefix}data:{id}` - JSON serialized DelayedEmailEntry
 */
export class DelayedEmailQueue {
  private redis: DelayedEmailRedisClient | null = null;
  private pdfRecovery?: PdfDeliveryRecovery;
  private redisGetter: RedisClientGetter | null = null;
  private config: DelayedEmailQueueConfig;
  private processingInterval: NodeJS.Timeout | null = null;
  private sendCallback: EmailSendCallback | null = null;
  private isProcessing = false;
  private isInitialized = false;
  private lastRedisResetAt = 0;
  private consecutiveZRangeTimeouts = 0;

  /** Key prefix for all queue-related Redis keys */
  private readonly prefix = 'alga-psa:email-ratelimit:';

  private constructor(config: Partial<DelayedEmailQueueConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Get singleton instance of the delayed email queue
   */
  static getInstance(config?: Partial<DelayedEmailQueueConfig>): DelayedEmailQueue {
    return queueRuntime[queueInstanceKey] ??= new DelayedEmailQueue(config);
  }

  /**
   * Get the maximum number of retries (exposed for use by TenantEmailService)
   */
  static get MAX_RETRIES(): number {
    return DEFAULT_CONFIG.maxRetries;
  }

  /**
   * Calculate delay for a given retry count (exposed for logging purposes)
   */
  static calculateDelay(retryCount: number): number {
    const config = DEFAULT_CONFIG;
    // Exponential backoff: 1min, 2min, 4min, 8min, 15min (capped)
    const delay = Math.min(
      config.baseDelayMs * Math.pow(2, retryCount),
      config.maxDelayMs
    );
    // Add jitter (±10%) to prevent thundering herd
    const jitter = delay * 0.1 * (Math.random() * 2 - 1);
    return Math.floor(delay + jitter);
  }

  /**
   * Initialize the queue with a Redis client getter and send callback
   *
   * @param redisGetter - Function that returns a Redis client
   * @param sendCallback - Function to call when retrying an email
   */
  async initialize(redisGetter: RedisClientGetter, sendCallback: EmailSendCallback, pdfRecovery?: PdfDeliveryRecovery): Promise<void> {
    if (this.isInitialized) {
      logger.warn('[DelayedEmailQueue] Already initialized');
      return;
    }

    this.redisGetter = redisGetter;
    this.sendCallback = sendCallback;
    this.pdfRecovery = pdfRecovery;
    try {
      this.redis = await redisGetter();
      this.startProcessingLoop();
      this.isInitialized = true;

      logger.info('[DelayedEmailQueue] Initialized successfully', {
        maxRetries: this.config.maxRetries,
        baseDelayMs: this.config.baseDelayMs,
        maxDelayMs: this.config.maxDelayMs,
        checkIntervalMs: this.config.checkIntervalMs
      });
    } catch (error) {
      logger.error('[DelayedEmailQueue] Failed to initialize Redis:', error);
      if (!pdfRecovery) throw error;
      this.startProcessingLoop();
      this.isInitialized = true;
    }
  }

  /**
   * Check if the queue is initialized and ready
   */
  isReady(): boolean {
    return this.isInitialized && this.redis !== null;
  }

  /**
   * Get the queue sorted set key
   */
  private getQueueKey(): string {
    return `${this.prefix}queue`;
  }

  /**
   * Get the data key for a specific entry
   */
  private getDataKey(id: string): string {
    return `${this.prefix}data:${id}`;
  }

  /**
   * Generate a unique ID for a queue entry
   */
  private generateId(): string {
    return `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  /**
   * Calculate delay using exponential backoff with jitter
   */
  private calculateDelayInternal(retryCount: number): number {
    // Exponential backoff: 1min, 2min, 4min, 8min, 15min (capped)
    const delay = Math.min(
      this.config.baseDelayMs * Math.pow(2, retryCount),
      this.config.maxDelayMs
    );
    // Add jitter (±10%) to prevent thundering herd
    const jitter = delay * 0.1 * (Math.random() * 2 - 1);
    return Math.floor(delay + jitter);
  }

  /**
   * Enqueue an email for delayed retry
   *
   * @param tenantId - The tenant ID for the email
   * @param params - The email parameters
   * @param retryCount - Current retry count (0 for first queue)
   */
  async enqueue(tenantId: string, params: BaseEmailParams, retryCount: number = 0): Promise<void> {
    if (!this.redis) {
      logger.warn('[DelayedEmailQueue] Queue not initialized, dropping email', {
        tenantId,
        to: params.to
      });
      if (params.invoicePdfReservation) throw new Error('Delayed email queue unavailable');
      return;
    }

    const reservation = params.invoicePdfReservation;
    const id = reservation ? `${tenantId}:${reservation.attemptId}:${retryCount}` : this.generateId();
    const now = Date.now();
    const delay = this.calculateDelayInternal(retryCount);
    const readyAt = now + delay;

    // Render by the processor interface. The action and worker can load
    // different copies of the same class, and Redis stores content as JSON.
    const { templateProcessor, templateData, ...message } = params;
    const content = templateProcessor
      ? await templateProcessor.process({ templateData, tenantId, locale: params.locale })
      : message;
    const { subject, html, text } = content;
    const queuedParams = { ...message, subject, html, text };
    const entry: DelayedEmailEntry = {
      id,
      params: queuedParams,
      tenantId,
      retryCount,
      originalTimestamp: params._originalTimestamp ?? now,
      queuedAt: now
    };

    let durable = false;
    try {
      if (reservation) {
        durable = await this.pdfRecovery?.recordQueued(entry, readyAt) ?? false;
        // Keep the payload while its PDF remains reserved, including during a database outage.
        await this.evalReservedEmail(ENQUEUE_RESERVED_EMAIL, id, [String(readyAt), JSON.stringify(entry)]);
      } else {
        await this.redis.set(this.getDataKey(id), JSON.stringify(entry), { EX: 3600 });
        await this.redis.zAdd(this.getQueueKey(), { score: readyAt, value: id });
      }

      logger.info('[DelayedEmailQueue] Email enqueued for retry', {
        id,
        tenantId,
        to: params.to,
        retryCount,
        readyAt: new Date(readyAt).toISOString(),
        delayMs: delay
      });
    } catch (error) {
      logger.error('[DelayedEmailQueue] Failed to enqueue email:', {
        error: error instanceof Error ? error.message : 'Unknown error',
        tenantId,
        to: params.to
      });
      if (!durable) throw error;
    }
  }

  /**
   * Start the processing loop
   */
  private startProcessingLoop(): void {
    if (this.processingInterval) {
      clearInterval(this.processingInterval);
    }

    this.processingInterval = setInterval(async () => {
      if (this.isProcessing) {
        logger.debug('[DelayedEmailQueue] Previous processing cycle still running, skipping');
        return;
      }

      try {
        this.isProcessing = true;
        await this.processReady();
      } catch (error) {
        logger.error('[DelayedEmailQueue] Error in processing loop:', error);
      } finally {
        this.isProcessing = false;
      }
    }, this.config.checkIntervalMs);

    logger.info('[DelayedEmailQueue] Processing loop started', {
      intervalMs: this.config.checkIntervalMs
    });
  }

  private getRedisClientState(): { isOpen?: boolean; isReady?: boolean } {
    const redis = this.redis as any;
    if (!redis) {
      return {};
    }

    return {
      isOpen: typeof redis.isOpen === 'boolean' ? redis.isOpen : undefined,
      isReady: typeof redis.isReady === 'boolean' ? redis.isReady : undefined,
    };
  }

  private async closeRedisClientIfPossible(redis: RedisClientLike): Promise<void> {
    const maybeQuit = (redis as any)?.quit;
    if (typeof maybeQuit === 'function') {
      await Promise.race([
        Promise.resolve(maybeQuit.call(redis)),
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ]);
      return;
    }

    const maybeDisconnect = (redis as any)?.disconnect;
    if (typeof maybeDisconnect === 'function') {
      try {
        maybeDisconnect.call(redis);
      } catch {
        // ignore
      }
    }
  }

  private async resetRedisClient(reason: string, error?: unknown): Promise<void> {
    const resetBackoffMs = 30_000;
    const now = Date.now();
    if (now - this.lastRedisResetAt < resetBackoffMs) {
      return;
    }

    this.lastRedisResetAt = now;

    const previous = this.redis;
    this.redis = null;

    if (previous) {
      try {
        await this.closeRedisClientIfPossible(previous);
      } catch {
        // ignore
      }
    }

    if (!this.redisGetter) {
      return;
    }

    try {
      this.redis = await this.redisGetter();
      this.consecutiveZRangeTimeouts = 0;
      logger.warn('[DelayedEmailQueue] Redis client reset', {
        reason,
        error: error instanceof Error ? error.message : undefined,
      });
    } catch (connectError) {
      logger.warn('[DelayedEmailQueue] Failed to reset Redis client', {
        reason,
        error: connectError instanceof Error ? connectError.message : 'Unknown error',
      });
    }
  }

  private isOperationTimeout(error: unknown, operation: string): boolean {
    return (
      error instanceof Error &&
      error.message.includes(`[DelayedEmailQueue] ${operation} timed out after`)
    );
  }

  private async zRangeByScoreWithRecovery(
    key: string,
    min: number,
    max: number,
    options: { LIMIT?: { offset: number; count: number } } | undefined
  ): Promise<string[]> {
    if (!this.redis) {
      throw new Error('[DelayedEmailQueue] Redis client not available');
    }

    try {
      return await withTimeout(
        this.redis.zRangeByScore(key, min, max, options),
        this.config.redisTimeoutMs,
        'zRangeByScore'
      );
    } catch (error) {
      if (!this.isOperationTimeout(error, 'zRangeByScore')) {
        throw error;
      }

      this.consecutiveZRangeTimeouts++;

      logger.warn('[DelayedEmailQueue] zRangeByScore timed out; resetting Redis client', {
        consecutiveTimeouts: this.consecutiveZRangeTimeouts,
        redis: this.getRedisClientState(),
      });

      await this.resetRedisClient('zRangeByScore timeout', error);

      if (!this.redis) {
        throw error;
      }

      // Retry once after resetting the client. This operation is read-only and safe to retry.
      return await withTimeout(
        this.redis.zRangeByScore(key, min, max, options),
        this.config.redisTimeoutMs,
        'zRangeByScore'
      );
    }
  }

  private immediateOperationKey(tenant: string, operationId: string) {
    return `${tenant}:pdf-delivery:${operationId}`;
  }

  private refusalKey(generationKey: string) {
    return `${this.prefix}refused:${generationKey}`;
  }

  async hasPendingPdfRefusal(generationKey: string): Promise<boolean> {
    if (!this.redis?.eval) throw new Error('Redis scripting is unavailable for reserved emails');
    const count = await withTimeout(this.redis.eval("return redis.call('SCARD', KEYS[1])", {
      keys: [this.refusalKey(generationKey)], arguments: [],
    }), this.config.redisTimeoutMs, 'read PDF refusal status');
    return Number(count) > 0;
  }

  async readPdfOperation(tenant: string, operationId: string) {
    if (!this.redis) throw new Error('PDF delivery queue is unavailable');
    const value = await withTimeout(this.redis.get(this.getDataKey(this.immediateOperationKey(tenant, operationId))),
      this.config.redisTimeoutMs, 'read PDF delivery operation');
    return this.pdfOperationState(value);
  }

  private pdfOperationState(value: string | null) {
    if (!value) return undefined;
    if (value === 'accepted') return { status: 'accepted', attemptId: undefined } as const;
    if (value.startsWith('accepted:')) return { status: 'accepted', attemptId: value.slice(9) } as const;
    if (value.startsWith('queued:')) return { status: 'queued', attemptId: value.slice(7) } as const;
    if (value.startsWith('manual:')) return { status: 'manual', attemptId: value.slice(7) } as const;
    if (value.startsWith('unconfirmed:')) return { status: 'unconfirmed', attemptId: value.slice(12) } as const;

    const entry = JSON.parse(value) as DelayedEmailEntry;
    return {
      status: entry.accepted ? 'finalizing' : entry.failureSettlementPending ? 'failed' : 'unconfirmed',
      attemptId: entry.settlement?.attemptId,
    } as const;
  }

  async hasUnsettledPdfOperation(tenant: string, operationId: string): Promise<boolean> {
    const existing = await this.readPdfOperation(tenant, operationId);
    return !!existing && existing.status !== 'accepted';
  }

  private evalReservedEmail(script: string, id: string, args: string[], generationKey?: string, guardDispatch = false) {
    if (!this.redis?.eval) throw new Error('Redis scripting is unavailable for reserved emails');
    return withTimeout(this.redis.eval(script, {
      keys: [this.getQueueKey(), this.getDataKey(id), ...(generationKey ? [this.refusalKey(generationKey)] : []),
        ...(generationKey && guardDispatch ? [`${this.prefix}dispatch:${generationKey}`] : [])],
      arguments: [id, ...args],
    }), this.config.redisTimeoutMs, 'reserved email transition');
  }

  /**
   * Journal an immediate attempt before handing it to transport. A lost process
   * leaves a non-dispatchable claim. After a definitive outcome, the same queue
   * replays settlement, with no message body or attachment bytes in the journal.
   */
  async beginImmediatePdfDelivery(identity: PdfDeliveryIdentity, operationId?: string, cleanupOnly = false) {
    const id = operationId
      ? this.immediateOperationKey(identity.tenant, operationId)
      : `${identity.tenant}:pdf-attempt:${identity.attemptId}`;
    const now = Date.now();
    const entry: DelayedEmailEntry = {
      id, tenantId: identity.tenant, settlement: identity, immediate: true,
      deduplicate: Boolean(operationId), retryCount: 0, originalTimestamp: now, queuedAt: now,
      params: { mailClass: 'billing', to: [] },
    };
    let value = JSON.stringify({ ...entry, leaseId: identity.attemptId });
    const created = await this.evalReservedEmail(
      ENQUEUE_RESERVED_EMAIL, id, ['', value, identity.attemptId], cleanupOnly ? undefined : identity.generationKey, !cleanupOnly,
    );
    if (created === -1) return { existing: 'refusal-cleanup', existingAttemptId: undefined } as const;
    if (created === -2) return { existing: 'unconfirmed', existingAttemptId: undefined } as const;
    if (created !== 1) {
      const previous = await withTimeout(this.redis!.get(this.getDataKey(id)), this.config.redisTimeoutMs, 'read PDF dispatch claim');
      const state = this.pdfOperationState(previous);
      return {
        existing: state?.status ?? 'unconfirmed', existingAttemptId: state?.attemptId,
        matchesOperation: Boolean(operationId && state),
      } as const;
    }
    const retain = async (result: 'failed' | PdfDeliveryReceipt) => {
      const pending = JSON.stringify(result === 'failed'
        ? { ...entry, failureSettlementPending: true }
        : { ...entry, accepted: result });
      if (await this.evalReservedEmail(UPDATE_RESERVED_EMAIL, id, [
        value, '', String(Date.now() + 2 * this.config.sendTimeoutMs), pending, result === 'failed' ? 'refused' : '',
      ], identity.generationKey) !== 1) throw new Error('PDF delivery settlement claim lost');
      value = pending;
    };
    const finish = async (result: 'accepted' | 'queued' | 'failed' | 'manual') => {
      await this.evalReservedEmail(UPDATE_RESERVED_EMAIL, id, [
        value, '', '', (operationId || result === 'manual') && result !== 'failed'
          ? `${result}:${identity.attemptId}`
          : '',
        result === 'failed' ? 'released' : '',
        result === 'manual' ? '' : 'release', '', '', identity.attemptId,
      ], identity.generationKey, !cleanupOnly);
    };
    const retry = async () => {
      await this.evalReservedEmail(UPDATE_RESERVED_EMAIL, id, [
        value, '', String(Date.now() + this.calculateDelayInternal(0)), value,
      ]);
    };
    return { retain, finish, retry };
  }

  advanceReservedPreflight(entry: DelayedEmailEntry) {
    const retryCount = Math.min(entry.retryCount + 1, this.config.maxRetries);
    return {
      retryCount,
      preflightExhausted: retryCount >= this.config.maxRetries,
    };
  }

  /** Repair a queued entry while its PostgreSQL attempt is locked in queued state. */
  async restoreQueuedPdf(entry: DelayedEmailEntry) {
    const reservation = entry.params.invoicePdfReservation;
    if (!reservation) throw new Error('A queued PDF reservation is required');

    await this.evalReservedEmail(`
      local owner = redis.call('GET', KEYS[4])
      local suffix = '|' .. ARGV[4]
      local ownsDispatch = owner and string.sub(owner, -#suffix) == suffix
      local current = redis.call('GET', KEYS[2])
      if current then
        local entry = cjson.decode(current)
        local identity = entry.settlement or entry.params.invoicePdfReservation
        if not identity or identity.attemptId ~= ARGV[4] then return 0 end
        if entry.accepted or entry.failureSettlementPending then return 0 end
        if not ownsDispatch and not entry.unconfirmed and redis.call('ZSCORE', KEYS[1], ARGV[1]) then return 0 end
      end
      if ownsDispatch then redis.call('DEL', KEYS[4]) end
      redis.call('SET', KEYS[2], ARGV[3])
      redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
      return 1
    `, entry.id, [String(Date.now()), JSON.stringify(entry), reservation.attemptId], reservation.generationKey, true);
  }

  /** Remove only Redis state owned by a PostgreSQL terminal attempt. */
  async clearSettledPdf(identity: PdfDeliveryIdentity, operationId?: string) {
    if (!this.redis?.eval) throw new Error('Redis scripting is unavailable for reserved emails');
    const attemptKey = `${identity.tenant}:pdf-attempt:${identity.attemptId}`;
    const operationKey = operationId && this.immediateOperationKey(identity.tenant, operationId);
    await withTimeout(this.redis.eval(`
      local function owned(id)
        if not id then return false end
        local value = redis.call('GET', ARGV[1] .. id)
        if not value then
          return id == ARGV[3] or string.sub(id, 1, #ARGV[4]) == ARGV[4]
        end
        if string.sub(value, 1, 1) ~= '{' then
          return string.sub(value, -#ARGV[2] - 1) == ':' .. ARGV[2]
        end
        local entry = cjson.decode(value)
        local reservation = entry.settlement or (entry.params and entry.params.invoicePdfReservation)
        return reservation and reservation.attemptId == ARGV[2]
      end
      local function remove(id)
        if not owned(id) then return end
        redis.call('ZREM', KEYS[1], id)
        redis.call('DEL', ARGV[1] .. id)
        redis.call('SREM', KEYS[2], id)
      end
      local dispatch = redis.call('GET', KEYS[3])
      local suffix = '|' .. ARGV[2]
      if dispatch and string.sub(dispatch, -#suffix) == suffix then
        redis.call('DEL', KEYS[3])
        local id = string.sub(dispatch, 1, -#suffix - 1)
        redis.call('SREM', KEYS[2], id)
        remove(id)
      elseif owned(dispatch) then
        redis.call('DEL', KEYS[3])
        remove(dispatch)
      end
      -- Preflight refusal can be retained without acquiring a dispatch key.
      for _, id in ipairs(redis.call('SMEMBERS', KEYS[2])) do
        if string.sub(id, 1, #ARGV[4]) == ARGV[4] then remove(id) end
      end
      remove(ARGV[3])
      if ARGV[5] ~= '' then remove(ARGV[5]) end
      return 1
    `, {
      keys: [this.getQueueKey(), this.refusalKey(identity.generationKey), `${this.prefix}dispatch:${identity.generationKey}`],
      arguments: [this.getDataKey(''), identity.attemptId, attemptKey,
        `${identity.tenant}:${identity.attemptId}:`, operationKey || ''],
    }), this.config.redisTimeoutMs, 'clear settled PDF delivery');
  }

  private async processReservedEmail(entry: DelayedEmailEntry, serialized: string): Promise<boolean> {
    if (!this.sendCallback) return false;
    // Failed adoption leaves the original payload, ready score and retry budget intact.
    if (entry.params.invoicePdfReservation && !entry.settlement && !entry.unconfirmed) {
      await this.pdfRecovery?.adoptQueued?.(entry);
    }
    const now = Date.now();
    const leased = { ...entry, leaseId: randomUUID() };
    const lease = JSON.stringify(leased);
    const claimed = await this.evalReservedEmail(UPDATE_RESERVED_EMAIL, entry.id, [
      serialized, String(now), String(now + 2 * this.config.sendTimeoutMs), lease,
    ]);
    if (claimed !== 1) return false;

    const reservation = entry.settlement ?? entry.params.invoicePdfReservation;
    const tracksProgress = reservation && 'invoiceId' in reservation && !!reservation.job;
    // If the dispatcher disappears, the lease can only resume reconciliation.
    const dispatchEntry: DelayedEmailEntry = {
      ...leased, params: { mailClass: 'billing', to: [] }, settlement: reservation, unconfirmed: true,
    };
    const dispatchClaim = JSON.stringify(dispatchEntry);
    let currentValue = lease;
    let recoveryEntry: DelayedEmailEntry = leased;
    let failureSettlementPending = entry.failureSettlementPending === true;
    let dispatchStarted = false;
    let accepted = entry.accepted;
    const finish = (value: string, releaseRefusal = false, releaseDispatch = false) =>
      this.evalReservedEmail(UPDATE_RESERVED_EMAIL, entry.id, [
        currentValue, '', '', value, releaseRefusal ? 'released' : '', releaseDispatch ? 'release' : '',
        '', '', reservation?.attemptId ?? '',
      ], reservation?.generationKey, releaseDispatch);
    try {
      const retain = async (state: Pick<DelayedEmailEntry, 'accepted' | 'failureSettlementPending' | 'failureReason'>) => {
        const entry = {
          ...leased, ...state, unconfirmed: undefined,
          settlement: leased.settlement ?? leased.params.invoicePdfReservation,
          params: { mailClass: 'billing', to: [] } satisfies BaseEmailParams,
        };
        const pending = JSON.stringify(entry);
        const retained = await this.evalReservedEmail(UPDATE_RESERVED_EMAIL, entry.id, [
          currentValue, '', String(Date.now() + 2 * this.config.sendTimeoutMs), pending,
          state.failureSettlementPending ? 'refused' : '', '', '', entry.settlement?.attemptId ?? '',
        ], entry.settlement?.generationKey);
        if (retained !== 1) return false;
        currentValue = pending;
        recoveryEntry = entry;
        return true;
      };
      const outcome = await withTimeout(this.sendCallback(entry.tenantId, {
        ...entry.params,
        _retryCount: entry.retryCount + 1,
        _originalTimestamp: entry.originalTimestamp,
      }, {
        preflightExhausted: entry.preflightExhausted === true,
        unconfirmed: entry.unconfirmed,
        failureReason: entry.failureReason,
        failureSettlementPending,
        accepted,
        settlement: entry.settlement,
        immediate: entry.immediate,
        beginDispatch: async (reclaimQueued) => {
          if (dispatchStarted || failureSettlementPending || accepted || entry.immediate || entry.unconfirmed) return false;
          const claimed = await this.evalReservedEmail(UPDATE_RESERVED_EMAIL, entry.id, [
            currentValue, '', tracksProgress ? String(Date.now() + 2 * this.config.sendTimeoutMs) : '', dispatchClaim, '', 'claim', '', '', reservation?.attemptId ?? '', reclaimQueued ? 'queued' : '',
          ], reservation?.generationKey, true);
          if (claimed === -2) throw new Error('Another delivery is awaiting reconciliation');
          dispatchStarted = claimed === 1;
          if (dispatchStarted) {
            currentValue = dispatchClaim;
            recoveryEntry = dispatchEntry;
          }
          return dispatchStarted;
        },
        beginFailureSettlement: async (exhausted) => {
          if (failureSettlementPending) return true;
          if (accepted || !await retain({ failureSettlementPending: true, failureReason: exhausted ? 'preflight' : 'refused' })) return false;
          failureSettlementPending = true;
          return true;
        },
        beginAcceptedSettlement: async (receipt) => {
          if (accepted) return true;
          if (failureSettlementPending || !await retain({ accepted: receipt })) return false;
          accepted = receipt;
          return true;
        },
      }), this.config.sendTimeoutMs, 'reserved email callback');
      const confirmed = Boolean(accepted) || outcome === 'accepted';
      const manual = outcome === 'manual';
      const unconfirmed = (dispatchStarted || entry.unconfirmed) && !failureSettlementPending && !confirmed;
      if (!entry.immediate && reservation && 'invoiceId' in reservation &&
          (confirmed || failureSettlementPending || unconfirmed)) {
        const operationKey = reservation.operationId
          ? this.immediateOperationKey(entry.tenantId, reservation.operationId)
          : `${entry.tenantId}:pdf-attempt:${reservation.attemptId}`;
        const state = confirmed && reservation.operationId ? `accepted:${reservation.attemptId}`
          : manual ? `manual:${reservation.attemptId}` : unconfirmed ? `unconfirmed:${reservation.attemptId}` : '';
        await this.evalReservedEmail(UPDATE_RESERVED_EMAIL, operationKey, [
          `queued:${reservation.attemptId}`, '', '', state, '', 'release', reservation.attemptId, '', reservation.attemptId,
        ], reservation.generationKey, true);
      }
      return await finish(unconfirmed ? dispatchClaim : entry.deduplicate && accepted ? `accepted:${reservation?.attemptId}` : '',
        failureSettlementPending, !unconfirmed) === 1;
    } catch (error) {
      if (dispatchStarted && !failureSettlementPending && !accepted && !tracksProgress) throw error;

      // A preflight or reconciliation lease can be rescheduled only while
      // this worker still owns it. A dispatch claim resumes without a payload.
      const next = {
        ...recoveryEntry, ...this.advanceReservedPreflight(entry), failureSettlementPending, accepted,
      };
      await this.evalReservedEmail(UPDATE_RESERVED_EMAIL, entry.id, [
        currentValue, '', String(Date.now() + this.calculateDelayInternal(next.retryCount)), JSON.stringify(next),
      ]);
      logger.warn('[DelayedEmailQueue] Reserved email preflight or settlement will retry', {
        id: entry.id, tenantId: entry.tenantId, retryCount: next.retryCount,
        preflightExhausted: next.preflightExhausted, error,
      });
      return false;
    }
  }

  /**
   * Process all ready emails with fair processing across tenants
   *
   * Uses atomic operations to prevent duplicate processing across instances
   */
  async processReady(): Promise<number> {
    if (!this.sendCallback) return 0;
    await this.pdfRecovery?.reconcile(this).catch((error: unknown) => {
      logger.warn('[DelayedEmailQueue] Database delivery recovery will retry', { error });
    });
    if (!this.redis && this.isInitialized) await this.resetRedisClient('Redis unavailable during queue processing');
    if (!this.redis) return 0;
    const startTime = Date.now();
    const queueKey = this.getQueueKey();
    const now = Date.now();
    let processedCount = 0;

    try {
      // Get all ready items (score <= now)
      const readyIds = await this.zRangeByScoreWithRecovery(queueKey, 0, now, {
        LIMIT: { offset: 0, count: this.config.batchSize }
      });

      if (readyIds.length === 0) {
        return 0;
      }

      logger.debug('[DelayedEmailQueue] Found ready emails', { count: readyIds.length });

      // Fetch all entries and group by tenant for fair processing
      const byTenant = new Map<string, Array<{ entry: DelayedEmailEntry; serialized: string }>>();

      for (const id of readyIds) {
        const data = await withTimeout(
          this.redis.get(this.getDataKey(id)),
          this.config.redisTimeoutMs,
          `get(${id})`
        );
        if (data) {
          try {
            const parsed = JSON.parse(data) as DelayedEmailEntry;
            // JSON.parse leaves attachment Buffers as `{type:'Buffer',data}`; restore them
            // before any provider sees them.
            const entry = { ...parsed, params: reviveQueuedAttachmentParams(parsed.params) };
            if (!byTenant.has(entry.tenantId)) {
              byTenant.set(entry.tenantId, []);
            }
            byTenant.get(entry.tenantId)!.push({ entry, serialized: data });
          } catch (parseError) {
            logger.error('[DelayedEmailQueue] Failed to parse entry:', { id, error: parseError });
          }
        }
      }

      // Process one email per tenant (round-robin style)
      // This ensures no single tenant can starve others
      for (const [tenantId, entries] of byTenant) {
        const { entry, serialized } = entries[0];
        if (entry.params.invoicePdfReservation || entry.settlement) {
          try {
            if (await this.processReservedEmail(entry, serialized)) processedCount++;
          } catch (error) {
            logger.error('[DelayedEmailQueue] Reserved email processing failed', { id: entry.id, tenantId, error });
          }
          continue;
        }

        // Atomic claim: try to remove from sorted set
        const removed = await withTimeout(
          this.redis.zRem(queueKey, entry.id),
          this.config.redisTimeoutMs,
          `zRem(${entry.id})`
        );
        if (removed === 0) {
          // Another instance already claimed this item
          logger.debug('[DelayedEmailQueue] Entry already claimed by another instance', {
            id: entry.id,
            tenantId
          });
          continue;
        }

        try {
          // We successfully claimed this item, now process it
          logger.info('[DelayedEmailQueue] Processing queued email', {
            id: entry.id,
            tenantId,
            to: entry.params.to,
            retryCount: entry.retryCount + 1
          });

          // Update params with retry metadata
          const updatedParams = {
            ...entry.params,
            _retryCount: entry.retryCount + 1,
            _originalTimestamp: entry.originalTimestamp
          };

          // Attempt to send via callback with timeout protection
          await withTimeout(
            this.sendCallback(tenantId, updatedParams),
            this.config.sendTimeoutMs,
            'sendCallback'
          );

          // Clean up the data entry
          await withTimeout(
            this.redis.del(this.getDataKey(entry.id)),
            this.config.redisTimeoutMs,
            `del(${entry.id})`
          );
          processedCount++;

        } catch (error) {
          logger.error('[DelayedEmailQueue] Failed to process email:', {
            error: error instanceof Error ? error.message : 'Unknown error',
            id: entry.id,
            tenantId
          });

          // Clean up the data entry even on failure
          // (the sendCallback should handle re-queueing if needed)
          try {
            await withTimeout(
              this.redis.del(this.getDataKey(entry.id)),
              this.config.redisTimeoutMs,
              `del(${entry.id})`
            );
          } catch (cleanupError) {
            logger.warn('[DelayedEmailQueue] Failed to cleanup entry after error:', {
              id: entry.id,
              error: cleanupError instanceof Error ? cleanupError.message : 'Unknown error'
            });
          }
        }
      }

      const durationMs = Date.now() - startTime;
      if (processedCount > 0 || durationMs > 1000) {
        logger.info('[DelayedEmailQueue] Processing cycle complete', {
          processedCount,
          durationMs
        });
      }

      return processedCount;

    } catch (error) {
      const durationMs = Date.now() - startTime;
      const isZRangeTimeout = this.isOperationTimeout(error, 'zRangeByScore');
      const logFn = isZRangeTimeout ? logger.warn : logger.error;

      logFn('[DelayedEmailQueue] Error processing ready emails:', {
        error: error instanceof Error ? error.message : 'Unknown error',
        durationMs,
        ...(isZRangeTimeout
          ? {
              consecutiveZRangeTimeouts: this.consecutiveZRangeTimeouts,
              redis: this.getRedisClientState(),
            }
          : {}),
      });
      return 0;
    }
  }

  /**
   * Get statistics about the queue
   */
  async getStats(): Promise<{ pendingCount: number; oldestEntryAge?: number }> {
    if (!this.redis) {
      return { pendingCount: 0 };
    }

    try {
      const queueKey = this.getQueueKey();
      const count = await this.redis.zCard(queueKey);

      // Could extend to get oldest entry if needed
      return { pendingCount: count };

    } catch (error) {
      logger.error('[DelayedEmailQueue] Error getting stats:', error);
      return { pendingCount: 0 };
    }
  }

  /**
   * Shutdown the queue, stopping the processing loop
   */
  async shutdown(): Promise<void> {
    logger.info('[DelayedEmailQueue] Shutting down...');

    if (this.processingInterval) {
      clearInterval(this.processingInterval);
      this.processingInterval = null;
    }

    this.isInitialized = false;
    this.redis = null;
    this.redisGetter = null;
    if (queueRuntime[queueInstanceKey] === this) delete queueRuntime[queueInstanceKey];

    logger.info('[DelayedEmailQueue] Shutdown complete');
  }

  /**
   * Reset the singleton instance (for testing purposes)
   */
  static resetInstance(): void {
    const queue = queueRuntime[queueInstanceKey];
    if (queue?.processingInterval) clearInterval(queue.processingInterval);
    delete queueRuntime[queueInstanceKey];
  }
}
