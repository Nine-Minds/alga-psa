import { createClient } from 'redis';
import { v4 as uuidv4 } from 'uuid';
import { ZodError } from 'zod';
import logger from '@alga-psa/core/logger';
import { getRedisConfig, getEventStream, getConsumerName, DEFAULT_EVENT_CHANNEL } from './config/redisConfig';
import { getSecret } from '@alga-psa/core/secrets';
import { runWithWriteOrigin, withCurrentWriteOrigin } from '@alga-psa/db/writeOrigin';
import { isWriteOriginEventType } from '@alga-psa/event-schemas';
import {
  BaseEvent,
  Event,
  EventType,
  EventSchemas,
  BaseEventSchema,
  convertToWorkflowEvent,
  type WorkflowPublishHooks
} from './schemas/eventBusSchema';
import { WorkflowEventBaseSchema } from './schemas/workflowEventSchema';
import { EVENT_BUS_REGISTRY_KEY } from './eventBusRegistry';
import { enforceWorkflowEventContract } from './workflow/workflowEventContract';

type EventHandler = (event: Event) => Promise<void>;
export type EventRequestResult = { success: true } | { success: false; error: string };

// Connection state tracking
let isConnected = false;
let isReconnecting = false;

// Redis client configuration
const createRedisClient = async () => {
  const config = getRedisConfig();
  const password = await getSecret('redis_password', 'REDIS_PASSWORD');
  if (!password) {
    logger.warn('[EventBus] No Redis password configured - this is not recommended for production');
  }

  const clientOptions: Parameters<typeof createClient>[0] = {
    url: config.url,
    socket: {
      reconnectStrategy: (retries) => {
        if (retries > config.eventBus.reconnectStrategy.retries) {
          logger.error('[EventBus] Max reconnection attempts reached, giving up');
          return new Error('Max reconnection attempts reached');
        }
        // Use exponential backoff with jitter
        const delay = Math.min(
          config.eventBus.reconnectStrategy.initialDelay * Math.pow(2, retries),
          config.eventBus.reconnectStrategy.maxDelay
        );
        logger.info(`[EventBus] Reconnecting in ${delay}ms (attempt ${retries + 1}/${config.eventBus.reconnectStrategy.retries})`);
        return delay;
      }
    }
  };

  // node-redis treats the presence of the password option as a request to
  // authenticate, even when its value is undefined or empty.
  if (password) {
    clientOptions.password = password;
  }

  const client = createClient(clientOptions);

  client.on('error', (err) => {
    logger.error('[EventBus] Redis Client Error:', err);
    isConnected = false;
  });

  client.on('connect', () => {
    logger.info('[EventBus] Redis Client Connected');
    isConnected = true;
    isReconnecting = false;
  });

  client.on('reconnecting', () => {
    logger.info('[EventBus] Redis Client Reconnecting...');
    isConnected = false;
    isReconnecting = true;
  });

  client.on('end', () => {
    logger.warn('[EventBus] Redis Client Connection Ended');
    isConnected = false;
    isReconnecting = false;
  });

  client.on('ready', () => {
    logger.info('[EventBus] Redis Client Ready');
    isConnected = true;
    isReconnecting = false;
  });

  return client;
};

// Singleton Redis client
let client: Awaited<ReturnType<typeof createRedisClient>> | null = null;
let clientPromise: Promise<Awaited<ReturnType<typeof createRedisClient>>> | null = null;
let eventBusDisabled = false;
let eventBusDisabledReason: string | null = null;

/**
 * Cool-down after a failed connect attempt. A failed attempt no longer poisons every later call,
 * but without a window every caller during an outage starts its own full connect cycle and waits
 * it out: requests that publish hang, and each subscriber registration retries on its own. Inside
 * the window a caller fails at once with the last error; the first caller after it tries again.
 */
const CONNECT_COOLDOWN_MS = 2_000;
let lastConnectFailure: { at: number; error: unknown } | null = null;

async function resetClient(reason: string, details?: Record<string, unknown>) {
  const currentClient = client;
  client = null;
  clientPromise = null;
  isConnected = false;
  isReconnecting = false;

  try {
    if (currentClient) {
      // Prefer a forceful disconnect to avoid hanging on network issues.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (currentClient as any).disconnect?.();
    }
  } catch (error) {
    logger.debug('[EventBus] Error while disconnecting Redis client during reset', {
      error: error instanceof Error ? error.message : String(error)
    });
  }

  logger.warn('[EventBus] Redis client reset', { reason, ...details });
}

async function getClient() {
  if (eventBusDisabled) {
    throw new Error(eventBusDisabledReason ?? 'Event bus is disabled');
  }

  // If client doesn't exist, create it
  if (!client) {
    // If another call is already creating the client, wait for it
    if (!clientPromise) {
      if (lastConnectFailure && Date.now() - lastConnectFailure.at < CONNECT_COOLDOWN_MS) {
        // Inside the cool-down: answer with the last error immediately rather than spend another
        // connect cycle per caller. The window is short, so recovery is still prompt.
        throw lastConnectFailure.error;
      }
      logger.info('[EventBus] Creating new Redis client');
      const attempt = (async () => {
        const newClient = await createRedisClient();
        await newClient.connect();
        client = newClient;
        isConnected = true;
        lastConnectFailure = null;
        return newClient;
      })().catch((error) => {
        // A rejected attempt must not poison every later publish or consumer
        // retry. Keep sharing the in-flight attempt, but let the next caller
        // reconnect after setup or Redis's bounded reconnect cycle fails —
        // once the cool-down above has passed.
        if (clientPromise === attempt) {
          clientPromise = null;
          isConnected = false;
          isReconnecting = false;
        }
        lastConnectFailure = { at: Date.now(), error };
        throw error;
      });
      clientPromise = attempt;
    }
    return await clientPromise;
  }

  // If the client exists but is not connected (and not actively reconnecting), force a fresh connection.
  // This can happen after an `end` event, or when the underlying socket dies without emitting a reconnect cycle.
  if (!isConnected && !isReconnecting) {
    logger.warn('[EventBus] Redis client is not connected, attempting fresh connection');
    await resetClient('not_connected_no_reconnect_cycle');
    return getClient();
  }

  // If client exists but is disconnected/reconnecting, wait for reconnection
  if (!isConnected && isReconnecting) {
    logger.debug('[EventBus] Waiting for Redis reconnection...');
    // Wait up to 5 seconds for reconnection
    const maxWait = 5000;
    const checkInterval = 100;
    let waited = 0;
    while (!isConnected && waited < maxWait) {
      await new Promise(resolve => setTimeout(resolve, checkInterval));
      waited += checkInterval;
    }
    if (!isConnected) {
      logger.warn('[EventBus] Reconnection timeout, attempting fresh connection');
      // Reset and create new client
      client = null;
      clientPromise = null;
      return getClient();
    }
  }

  return client;
}

// Helper to check connection status (for external monitoring)
export function isEventBusConnected(): boolean {
  return eventBusRegistry[EVENT_BUS_REGISTRY_KEY]?.isConnected() ?? false;
}

// Next's main and EE graphs can bundle this module independently. All
// subscribers in the process must share one consumer: separate consumers in
// the same Redis group compete for messages and ACK each other's work.
const eventBusRegistry = globalThis as typeof globalThis & {
  [EVENT_BUS_REGISTRY_KEY]?: EventBus;
};

// LEVERAGE: pattern redis-consumer-group-ensure — same NOGROUP detection and group-cache invalidation lives in shared/workflow/streams/redisStreamClient.ts
function isNoGroupError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('NOGROUP');
}

// Redis reports "No such key '<key>' or consumer group ..."; used for logging only.
function extractNoGroupKey(message: string): string | undefined {
  return /No such key '([^']+)'/.exec(message)?.[1];
}

export class EventBus {
  private static createdConsumerGroups: Set<string> = new Set<string>();
  // Streams whose group we dropped from the cache after a NOGROUP, so the recreate can be logged as a recovery.
  private static recoveringConsumerGroups: Set<string> = new Set<string>();
  private consecutiveNoGroup = 0;
  // Map<EventType, Map<Channel, Handlers>> so channel-specific consumers do not step on each other.
  private handlers: Map<EventType, Map<string, Set<EventHandler>>>;
  // Stable per-handler ids for per-(event, handler) processed tracking.
  // Subscribers sharing a stream with same-named handlers must pass an
  // explicit subscriberId to disambiguate.
  private handlerIds: WeakMap<EventHandler, string> = new WeakMap();
  private initialized: boolean = false;
  private consumerName: string;
  private processingEvents: boolean = false;
  private defaultChannel: string;
  private closed = false;
  private blockingReader: Awaited<ReturnType<typeof createRedisClient>> | null = null;

  private async stopBlockingRead(): Promise<void> {
    const reader = this.blockingReader;
    this.blockingReader = null;
    if (reader?.isOpen) await reader.disconnect();
  }

  private constructor() {
    this.handlers = new Map();
    this.consumerName = getConsumerName();
    this.defaultChannel = DEFAULT_EVENT_CHANNEL;
  }

  public static getInstance(): EventBus {
    if (!eventBusRegistry[EVENT_BUS_REGISTRY_KEY]) {
      eventBusRegistry[EVENT_BUS_REGISTRY_KEY] = new EventBus();
    }
    return eventBusRegistry[EVENT_BUS_REGISTRY_KEY];
  }

  public isConnected(): boolean {
    return !this.closed && isConnected && !eventBusDisabled;
  }

  private getStreamKey(eventType: EventType, channel: string): string {
    return getEventStream(eventType, channel);
  }

  private getChannelHandlers(
    eventType: EventType,
    channel: string,
    createIfMissing: boolean = false
  ): Set<EventHandler> | undefined {
    let channelMap = this.handlers.get(eventType);
    if (!channelMap) {
      if (!createIfMissing) {
        return undefined;
      }
      channelMap = new Map<string, Set<EventHandler>>();
      this.handlers.set(eventType, channelMap);
    }

    let handlers = channelMap.get(channel);
    if (!handlers && createIfMissing) {
      handlers = new Set<EventHandler>();
      channelMap.set(channel, handlers);
    }
    return handlers;
  }

  /** Create a Redis-backed completion slot before publishing a correlated request. */
  public async beginRequest(requestId: string, ttlSeconds: number): Promise<void> {
    if (!requestId || !Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
      throw new Error('Event request requires an id and a positive integer TTL');
    }
    const client = await getClient();
    const created = await client.set(`eventbus:request:${requestId}`, 'pending', {
      EX: ttlSeconds,
      NX: true,
    });
    if (created !== 'OK') {
      throw new Error(`Event request already exists: ${requestId}`);
    }
  }

  /** Wait until a correlated server request completes, rejecting failures and timeouts. */
  public async waitForRequest(requestId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const key = `eventbus:request:${requestId}`;
    const client = await getClient();
    try {
      while (Date.now() < deadline) {
        const result = await client.get(key);
        if (result && result !== 'pending') {
          const completion = JSON.parse(result) as EventRequestResult;
          if (completion.success === true) return;
          throw new Error(completion.error || 'Server execution failed');
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
      }
      throw new Error(`Timed out waiting for server execution request ${requestId}`);
    } finally {
      await client.del(key);
    }
  }

  /** Resolve a correlated request after the server-side handler has completed. */
  public async completeRequest(requestId: string, result: EventRequestResult): Promise<void> {
    const client = await getClient();
    const key = `eventbus:request:${requestId}`;
    if (await client.exists(key)) {
      await client.set(key, JSON.stringify(result), { EX: 720 });
    }
  }

  public async clearRequest(requestId: string): Promise<void> {
    const client = await getClient();
    await client.del(`eventbus:request:${requestId}`);
  }

  private getActiveSubscriptions(): Array<{
    eventType: EventType;
    channel: string;
    stream: string;
    handlers: Set<EventHandler>;
  }> {
    // Redis consumes a flat list of streams, so collapse the nested handler structure here.
    const subscriptions: Array<{
      eventType: EventType;
      channel: string;
      stream: string;
      handlers: Set<EventHandler>;
    }> = [];

    for (const [eventType, channelMap] of this.handlers.entries()) {
      for (const [channel, handlers] of channelMap.entries()) {
        if (handlers.size === 0) {
          continue;
        }
        const stream = this.getStreamKey(eventType, channel);
        subscriptions.push({ eventType, channel, stream, handlers });
      }
    }

    return subscriptions;
  }

  // A multi-stream XREADGROUP reports only the first missing group, but a Redis
  // wipe removes all of them. Invalidate every active stream so one pass heals all.
  private invalidateConsumerGroups(streams: string[]): void {
    for (const stream of streams) {
      EventBus.createdConsumerGroups.delete(stream);
      EventBus.recoveringConsumerGroups.add(stream);
    }
  }

  private async ensureStreamAndGroup(stream: string): Promise<void> {
    // Check if we've already created this consumer group
    if (EventBus.createdConsumerGroups.has(stream)) {
      // logger.debug(`[EventBus] Consumer group already ensured for stream: ${stream}`);
      return;
    }

    const client = await getClient();
    try {
      const config = getRedisConfig();
      // Lazily create the consumer group; MKSTREAM creates the stream if it does not exist yet.
      await client.xGroupCreate(stream, config.eventBus.consumerGroup, '0', {
        MKSTREAM: true
      });
      if (EventBus.recoveringConsumerGroups.delete(stream)) {
        logger.warn('[EventBus] consumer group missing, recreating', {
          stream,
          group: config.eventBus.consumerGroup
        });
      } else {
        logger.info(`[EventBus] Created consumer group for stream: ${stream}`);
      }
      // Add to the set of created consumer groups
      EventBus.createdConsumerGroups.add(stream);
    } catch (err: any) {
      if (err.message.includes('BUSYGROUP')) {
        if (EventBus.recoveringConsumerGroups.delete(stream)) {
          logger.debug(`[EventBus] Consumer group already recreated for stream: ${stream}`);
        } else {
          logger.info(`[EventBus] Consumer group already exists for stream: ${stream}`);
        }
        // Add to the set of created consumer groups even if it already existed
        EventBus.createdConsumerGroups.add(stream);
      } else {
        throw err;
      }
    }
  }

  public async initialize() {
    if (this.closed) throw new Error('Event bus is closed; obtain a new instance with getEventBus()');
    if (!this.initialized) {
      console.log('[EventBus] Initializing event bus');
      await getClient();

      for (const eventType of Object.keys(EventSchemas) as EventType[]) {
        const stream = this.getStreamKey(eventType, this.defaultChannel);
        await this.ensureStreamAndGroup(stream);
      }

      this.initialized = true;
      this.startEventProcessing();
    }
  }

  private getProcessedSetKey(tenantId: string, channel: string): string {
    const channelSuffix = channel === this.defaultChannel ? '' : `:${channel}`;
    return `${getRedisConfig().prefix}processed_events:${tenantId}${channelSuffix}`;
  }

  private getEventTenantId(event: Event): string {
    const payload = event.payload as Record<string, unknown>;
    const tenantId = payload.tenantId ?? payload.tenant;
    return typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : 'unknown';
  }

  private async isEventProcessed(event: Event, channel: string): Promise<boolean> {
    const client = await getClient();
    const setKey = this.getProcessedSetKey(this.getEventTenantId(event), channel);
    return await client.sIsMember(setKey, event.id);
  }

  private async markEventProcessed(event: Event, channel: string): Promise<void> {
    const client = await getClient();
    const setKey = this.getProcessedSetKey(this.getEventTenantId(event), channel);
    await client.sAdd(setKey, event.id);
    // Set expiration to prevent unbounded growth (3 days)
    await client.expire(setKey, 60 * 60 * 24 * 3);
  }

  private getHandlerKey(handler: EventHandler): string {
    return this.handlerIds.get(handler) || handler.name || 'anonymous';
  }

  private getProcessedHandlersSetKey(tenantId: string, channel: string): string {
    const channelSuffix = channel === this.defaultChannel ? '' : `:${channel}`;
    return `${getRedisConfig().prefix}processed_event_handlers:${tenantId}${channelSuffix}`;
  }

  private async isHandlerProcessed(event: Event, handlerKey: string, channel: string): Promise<boolean> {
    const client = await getClient();
    const setKey = this.getProcessedHandlersSetKey(this.getEventTenantId(event), channel);
    return await client.sIsMember(setKey, `${event.id}:${handlerKey}`);
  }

  private async markHandlerProcessed(event: Event, handlerKey: string, channel: string): Promise<void> {
    const client = await getClient();
    const setKey = this.getProcessedHandlersSetKey(this.getEventTenantId(event), channel);
    await client.sAdd(setKey, `${event.id}:${handlerKey}`);
    // Set expiration to prevent unbounded growth (3 days)
    await client.expire(setKey, 60 * 60 * 24 * 3);
  }

  private async startEventProcessing() {
    if (this.processingEvents) return;
    this.processingEvents = true;

    const processEvents = async () => {
      if (!this.processingEvents) return;

      try {
        const client = await getClient();
        const config = getRedisConfig();
        const subscriptions = this.getActiveSubscriptions();

        if (subscriptions.length === 0) {
          setTimeout(processEvents, 1000);
          return;
        }

        // Ensure all subscribed streams exist before attempting to read
        for (const { stream } of subscriptions) {
          await this.ensureStreamAndGroup(stream);
        }

        // xReadGroup expects flat stream descriptors; reuse the subscriptions list we built above.
        const readStartedAt = Date.now();
        // A blocking command on the publishing socket queues every write behind
        // the read timeout. Lease a separate connection and retain it so a stuck
        // read can be interrupted before resetting or draining the parent pool.
        const readPromise = client.executeIsolated(async (reader) => {
          if (!this.processingEvents) return null;
          this.blockingReader = reader;
          try {
            return await reader.xReadGroup(
                config.eventBus.consumerGroup,
                this.consumerName,
                subscriptions.map(({ stream }) => ({ key: stream, id: '>' })),
                {
                  COUNT: config.eventBus.batchSize,
                  BLOCK: config.eventBus.blockingTimeout
                }
            );
          } finally {
            if (this.blockingReader === reader) this.blockingReader = null;
          }
        });

        // In practice, a Redis socket drop while a blocking XREADGROUP is in-flight can leave the
        // promise pending indefinitely even after the client reports "ready" again. That stalls
        // the whole event loop and causes email notifications to back up in the stream until a process restart.
        //
        // Add a "hard" timeout as a safety net and force a client reset if we exceed it.
        const hardTimeoutMs = Math.max(config.eventBus.blockingTimeout + 10000, 15000);
        let didHardTimeout = false;
        const hardTimeoutPromise = new Promise<null>((resolve) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const timeoutHandle: any = setTimeout(() => {
            didHardTimeout = true;
            resolve(null);
          }, hardTimeoutMs);

          if (typeof timeoutHandle?.unref === 'function') {
            timeoutHandle.unref();
          }
        });

        const streamEntries = await Promise.race([readPromise, hardTimeoutPromise]);

        // A read may settle after close. It must not reset the replacement
        // instance's connection or deliver through the old subscriptions.
        if (!this.processingEvents) return;

        if (didHardTimeout) {
          // Prevent an eventual rejection from becoming unhandled if we timed out first.
          void readPromise.catch(() => undefined);

          logger.warn('[EventBus] xReadGroup exceeded hard timeout; resetting Redis client', {
            hardTimeoutMs,
            blockingTimeoutMs: config.eventBus.blockingTimeout,
            readAgeMs: Date.now() - readStartedAt,
            isConnected,
            isReconnecting
          });

          await this.stopBlockingRead();
          await resetClient('xreadgroup_hard_timeout', {
            hardTimeoutMs,
            blockingTimeoutMs: config.eventBus.blockingTimeout
          });

          setTimeout(processEvents, 0);
          return;
        }

        const subscriptionLookup = new Map(subscriptions.map((sub) => [sub.stream, sub]));

        if (streamEntries) {
          logger.info('[EventBus] Received stream entries:', {
            streamsWithMessages: streamEntries.length,
            totalMessages: streamEntries.reduce((sum, s) => sum + s.messages.length, 0)
          });

          for (const { name: stream, messages } of streamEntries) {
            const subscription = subscriptionLookup.get(stream);
            if (!subscription) {
              logger.warn('[EventBus] No subscription found for stream', { stream });
              continue;
            }

            for (const message of messages) {
              await this.processStreamMessage(client, config, stream, subscription, message);
            }
          }
        }

        this.consecutiveNoGroup = 0;
        await this.claimPendingMessages(subscriptionLookup);
        setImmediate(processEvents);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);

        // NOGROUP must be handled before the connection-error branch: it means Redis
        // lost the stream/group (restart without persistence, DEL, FLUSHALL).
        if (isNoGroupError(error)) {
          const streams = this.getActiveSubscriptions().map((s) => s.stream);
          this.invalidateConsumerGroups(streams);
          this.consecutiveNoGroup += 1;
          if (this.consecutiveNoGroup === 1) {
            logger.warn('[EventBus] NOGROUP in event processing loop, recreating consumer groups', {
              stream: extractNoGroupKey(errorMessage),
              group: getRedisConfig().eventBus.consumerGroup,
              streams: streams.length
            });
            setImmediate(processEvents);
          } else {
            if (this.consecutiveNoGroup % 60 === 0) {
              logger.warn('[EventBus] NOGROUP persists in event processing loop', {
                stream: extractNoGroupKey(errorMessage),
                occurrences: this.consecutiveNoGroup
              });
            }
            setTimeout(processEvents, 1000);
          }
          return;
        }
        const isConnectionError = errorMessage.includes('ECONNREFUSED') ||
                                  errorMessage.includes('ENOTCONN') ||
                                  errorMessage.includes('Socket closed') ||
                                  errorMessage.includes('Connection is closed') ||
                                  !isConnected;

        if (isConnectionError) {
          logger.warn('[EventBus] Connection error in event processing loop, waiting for reconnection...', {
            error: errorMessage,
            isConnected,
            isReconnecting
          });
          // Wait longer for connection errors to allow reconnection
          setTimeout(processEvents, 2000);
        } else {
          logger.error('[EventBus] Error in event processing loop:', error);
          setTimeout(processEvents, 1000);
        }
      }
    };

    processEvents();
  }

  private async processStreamMessage(
    client: Awaited<ReturnType<typeof createRedisClient>>,
    config: ReturnType<typeof getRedisConfig>,
    stream: string,
    subscription: { channel: string; handlers: Set<EventHandler> },
    message: { id: string; message: Record<string, string> }
  ): Promise<void> {
    try {
      const rawEventPayload = message.message.event;
      if (!rawEventPayload) {
        logger.warn('[EventBus] Missing event payload in message', {
          stream,
          messageId: message.id
        });
        await client.xAck(stream, config.eventBus.consumerGroup, message.id);
        return;
      }

      const rawEvent = JSON.parse(rawEventPayload);
      const baseEvent = BaseEventSchema.parse(rawEvent);
      const eventSchema = EventSchemas[baseEvent.eventType];

      if (!eventSchema) {
        logger.error('[EventBus] Unknown event type:', {
          eventType: baseEvent.eventType,
          availableTypes: Object.keys(EventSchemas)
        });
        await client.xAck(stream, config.eventBus.consumerGroup, message.id);
        return;
      }

      const event = eventSchema.parse(rawEvent) as Event;
      const handlers = Array.from(subscription.handlers);

      // Recovery re-publish (`force`): a durable consumer delivery ledger is
      // the real idempotency authority, so the short-TTL Redis processed sets
      // are bypassed to let incomplete consumer deliveries re-run. Consumers
      // that already completed are skipped by their own ledger.
      const forceRedelivery = message.message.force === '1';

      if (handlers.length > 0) {
        const isProcessed = forceRedelivery ? false : await this.isEventProcessed(event, subscription.channel);
        if (!isProcessed) {
          // Invoke every registered handler for (eventType, channel) — not
          // just the first — and track success per (event, handler) so a
          // failing handler's redelivery never re-runs co-subscribers that
          // already succeeded.
          let anyFailure = false;
          for (const handler of handlers) {
            const handlerKey = this.getHandlerKey(handler);
            try {
              if (!forceRedelivery && await this.isHandlerProcessed(event, handlerKey, subscription.channel)) {
                continue;
              }
              // What a handler writes is a reaction, not a continuation of whatever started this loop.
              await runWithWriteOrigin({ kind: 'system' }, () => handler(event));
              await this.markHandlerProcessed(event, handlerKey, subscription.channel);
            } catch (error) {
              anyFailure = true;
              logger.error('[EventBus] Error in event handler:', {
                error,
                eventType: baseEvent.eventType,
                handler: handler.name,
                channel: subscription.channel
              });
            }
          }

          if (anyFailure) {
            // Don't acknowledge message on any failure to allow retry.
            return;
          }
          if (!forceRedelivery) {
            await this.markEventProcessed(event, subscription.channel);
          }
        } else {
          logger.info('[EventBus] Skipping already processed event:', {
            eventId: event.id,
            eventType: event.eventType,
            channel: subscription.channel
          });
        }
      } else {
        logger.warn('[EventBus] No handlers registered when processing message', {
          eventType: baseEvent.eventType,
          channel: subscription.channel
        });
      }

      await client.xAck(stream, config.eventBus.consumerGroup, message.id);
    } catch (error) {
      if (error instanceof ZodError) {
        // Schema validation failures are permanent — the message can never be processed
        // successfully, so ACK it to prevent infinite retries (poison pill).
        logger.error('[EventBus] Permanently unprocessable message (schema validation failed), acknowledging to prevent infinite retries:', {
          error,
          stream,
          messageId: message.id,
          rawEvent: message.message.event?.substring(0, 1000),
        });
        await client.xAck(stream, config.eventBus.consumerGroup, message.id);
      } else {
        logger.error('[EventBus] Error processing message:', {
          error,
          stream,
          messageId: message.id
        });
      }
    }
  }

  private async claimPendingMessages(
    subscriptionLookup: Map<
      string,
      { eventType: EventType; channel: string; stream: string; handlers: Set<EventHandler> }
    >
  ) {
    try {
      const client = await getClient();
      const config = getRedisConfig();
      const subscriptions = Array.from(subscriptionLookup.values());

      for (const { stream } of subscriptions) {
        const pendingInfo = await client.xPending(
          stream,
          config.eventBus.consumerGroup
        );

        if (pendingInfo.pending > 0) {
          const pendingMessages = await client.xPendingRange(
            stream,
            config.eventBus.consumerGroup,
            '-',
            '+',
            config.eventBus.batchSize
          );

          if (pendingMessages && pendingMessages.length > 0) {
            const stalePending = pendingMessages.filter(
              msg => msg.millisecondsSinceLastDelivery > config.eventBus.claimTimeout
            );
            // Fresh xReadGroup deliveries carry no delivery counter, but
            // xPendingRange does — enforce the dead-letter cap here so no
            // message can redeliver forever.
            const deliveriesById = new Map(
              stalePending.map(msg => [msg.id, msg.deliveriesCounter])
            );
            const claimIds = stalePending.map(msg => msg.id);

            if (claimIds.length > 0) {
              const claimed = await client.xClaim(
                stream,
                config.eventBus.consumerGroup,
                this.consumerName,
                config.eventBus.claimTimeout,
                claimIds
              );

              const subscription = subscriptionLookup.get(stream);
              if (subscription && Array.isArray(claimed) && claimed.length > 0) {
                for (const message of claimed as Array<{ id: string; message: Record<string, string> }>) {
                  const deliveries = deliveriesById.get(message.id) ?? 0;
                  if (deliveries > config.eventBus.maxDeliveries) {
                    await this.deadLetterMessage(client, config, stream, message, deliveries);
                    continue;
                  }
                  await this.processStreamMessage(client, config, stream, subscription, message);
                }
              }
            }
          }
        }
      }
    } catch (error) {
      if (isNoGroupError(error)) {
        // The next loop iteration re-runs ensureStreamAndGroup for these streams.
        this.invalidateConsumerGroups(Array.from(subscriptionLookup.keys()));
        logger.warn('[EventBus] NOGROUP while claiming pending messages; consumer groups will be recreated', {
          stream: extractNoGroupKey(error instanceof Error ? error.message : String(error))
        });
        return;
      }
      logger.error('[EventBus] Error claiming pending messages:', error);
    }
  }

  /**
   * Move a message that exceeded the delivery cap onto the stream's
   * dead-letter sibling and ack it so it stops storming the consumer group.
   * Dead-letter volume should be monitored; entries carry the original
   * payload for manual inspection/replay.
   */
  private async deadLetterMessage(
    client: Awaited<ReturnType<typeof createRedisClient>>,
    config: ReturnType<typeof getRedisConfig>,
    stream: string,
    message: { id: string; message: Record<string, string> },
    deliveries: number
  ): Promise<void> {
    const deadLetterStream = `${stream}:dead-letter`;
    // Marker set makes the xAdd idempotent: if a previous attempt wrote the
    // dead-letter entry but failed to ack, the retry only re-acks instead of
    // writing a duplicate entry.
    const markerKey = `dead_lettered_messages:${stream}`;
    try {
      if (!(await client.sIsMember(markerKey, message.id))) {
        await client.xAdd(
          deadLetterStream,
          '*',
          {
            ...message.message,
            sourceStream: stream,
            sourceMessageId: message.id,
            deliveries: String(deliveries),
            deadLetteredAt: new Date().toISOString()
          },
          {
            TRIM: {
              strategy: 'MAXLEN',
              threshold: config.eventBus.maxStreamLength,
              strategyModifier: '~'
            }
          }
        );
        await client.sAdd(markerKey, message.id);
        await client.expire(markerKey, 60 * 60 * 24 * 3);
      }
      await client.xAck(stream, config.eventBus.consumerGroup, message.id);
      logger.error('[EventBus] Dead-lettered message after exceeding max deliveries', {
        stream,
        deadLetterStream,
        messageId: message.id,
        deliveries,
        maxDeliveries: config.eventBus.maxDeliveries
      });
    } catch (error) {
      logger.error('[EventBus] Failed to dead-letter message', {
        stream,
        messageId: message.id,
        error
      });
    }
  }

  public async subscribe(
    eventType: EventType,
    handler: EventHandler,
    options?: { channel?: string; subscriberId?: string }
  ): Promise<void> {
    if (this.closed) throw new Error('Event bus is closed; obtain a new instance with getEventBus()');

    const channel = options?.channel || this.defaultChannel;
    // The handler goes into this process's own map first: a Redis that is down must not decide
    // which handlers this process has. Registering at boot during an outage would otherwise leave
    // the subscribers before the recovery registered and the ones after it not, or the reverse.
    const handlers = this.getChannelHandlers(eventType, channel, true)!;
    handlers.add(handler);
    if (options?.subscriberId) {
      this.handlerIds.set(handler, options.subscriberId);
    }

    const stream = this.getStreamKey(eventType, channel);
    try {
      await this.initialize();
      await this.ensureStreamAndGroup(stream);
    } catch (error) {
      // Redis is unavailable. The handler stays registered and the processing loop ensures the
      // stream and group of every active subscription on each cycle, so the registration of this
      // process completes whenever Redis comes back — whatever moment that is.
      void this.startEventProcessing();
      logger.warn('[EventBus] Subscribed while Redis was unavailable; the stream and group are ensured on reconnect', {
        eventType,
        channel,
        handlerName: handler.name,
        error: error instanceof Error ? error.message : String(error)
      });
      return;
    }

    logger.info('[EventBus] Added handler:', {
      eventType,
      channel,
      handlerName: handler.name,
      handlersCount: handlers.size
    });
  }

  public async unsubscribe(
    eventType: EventType,
    handler: EventHandler,
    options?: { channel?: string }
  ): Promise<void> {
    const channel = options?.channel || this.defaultChannel;
    const channelMap = this.handlers.get(eventType);
    if (!channelMap) {
      return;
    }

    const handlers = channelMap.get(channel);
    if (!handlers) {
      return;
    }

    handlers.delete(handler);
    if (handlers.size === 0) {
      channelMap.delete(channel);
      if (channelMap.size === 0) {
        this.handlers.delete(eventType);
      }
    }
  }

  public async publish(
    event: Omit<Event, 'id' | 'timestamp'>,
    options?: {
      channel?: string;
      workflow?: WorkflowPublishHooks;
      /** Caller-supplied stable event id (used by the inbound outbox dispatcher). */
      eventId?: string;
      /** Strict mode propagates an unsuccessful stream write instead of swallowing it. */
      strict?: boolean;
      /**
       * Recovery re-publish: bypasses the per-event and per-handler processed
       * Redis sets so a re-published event actually re-runs handlers. Consumers
       * that already completed are skipped by their own idempotency ledger, so
       * this only re-drives incomplete consumer deliveries. Intended for the
       * inbound-email outbox recovery sweeper.
       */
      force?: boolean;
    }
  ): Promise<void> {
    if (eventBusDisabled) {
      logger.debug('[EventBus] Skipping publish because the event bus is disabled');
      if (options?.strict) {
        throw new Error(eventBusDisabledReason ?? 'Event bus is disabled');
      }
      return;
    }

    // The one place that says where a change came from, read from the entry point's context.
    if (event.payload && isWriteOriginEventType(event.eventType)) {
      event = { ...event, payload: withCurrentWriteOrigin(event.payload as object) } as typeof event;
    }

    // Plan step F: validate catalogued payloads against the schema the workflow worker uses.
    // Deliberately OUTSIDE the try/catch below, which swallows publish errors: a contract
    // violation must reach the emitter (throws in test, warns in development, no-op in production).
    if ((options?.channel || this.defaultChannel) === this.defaultChannel) {
      const wire = convertToWorkflowEvent(
        { ...event, id: options?.eventId ?? 'contract-check', timestamp: new Date().toISOString() } as Event,
        options?.workflow
      );
      enforceWorkflowEventContract(wire.event_type, wire.payload);
    }

    try {
      // Unless a caller specifies otherwise, publish onto the default channel for this service.
      const channel = options?.channel || this.defaultChannel;
      const config = getRedisConfig();

      logger.info('[EventBus] Starting to publish event:', {
        eventType: event.eventType,
        channel
      });

      const fullEvent: Event = {
        ...event,
        id: options?.eventId ?? uuidv4(),
        timestamp: new Date().toISOString(),
      } as Event;

      const eventSchema = EventSchemas[fullEvent.eventType as keyof typeof EventSchemas];
      if (!eventSchema) {
        logger.error('[EventBus] Unknown event type:', {
          eventType: fullEvent.eventType,
          availableTypes: Object.keys(EventSchemas)
        });
        throw new Error(`Unknown event type: ${fullEvent.eventType}`);
      }

      eventSchema.parse(fullEvent);

      const client = await getClient();

      // Publish to the workflow stream only when using the default channel; channel-specific events stay isolated.
      if (channel === this.defaultChannel) {
        const globalStream = 'workflow:events:global';
        await this.ensureStreamAndGroup(globalStream);

        const workflowEvent = WorkflowEventBaseSchema.parse(
          convertToWorkflowEvent(fullEvent, options?.workflow)
        );

        logger.debug('[EventBus] Publishing event in workflow format:', {
          eventType: workflowEvent.event_type,
          eventId: workflowEvent.event_id
        });

        // Construct the message fields for XADD in the flat format
        const messageFields: { [key: string]: string } = {
          event_id: workflowEvent.event_id,
          execution_id: workflowEvent.execution_id || '',
          workflow_correlation_key: workflowEvent.workflow_correlation_key || '',
          event_name: workflowEvent.event_name,
          event_type: workflowEvent.event_type,
          tenant: workflowEvent.tenant,
          timestamp: workflowEvent.timestamp, // Already a string from Zod schema
          user_id: workflowEvent.user_id || '',
          from_state: workflowEvent.from_state || '',
          to_state: workflowEvent.to_state || '',
          payload_json: JSON.stringify(workflowEvent.payload || {})
        };

        await client.xAdd(
          globalStream,
          '*',
          messageFields, // Use the flat messageFields object
          {
            TRIM: {
              strategy: 'MAXLEN',
              threshold: config.eventBus.maxStreamLength,
              strategyModifier: '~'
            }
          }
        );

        logger.debug('[EventBus] Event published to workflow stream:', {
          stream: globalStream,
          eventType: fullEvent.eventType,
          eventId: fullEvent.id
        });
      }

      // 2. ALSO publish to individual event stream (channel-scoped legacy consumers such as email notifications).
      const individualStream = this.getStreamKey(fullEvent.eventType, channel);
      await this.ensureStreamAndGroup(individualStream);

      // Publish the original event format for legacy consumers
      await client.xAdd(
        individualStream,
        '*',
        {
          event: JSON.stringify(fullEvent),
          channel,
          ...(options?.force ? { force: '1' } : {}),
        },
        {
          TRIM: {
            strategy: 'MAXLEN',
            threshold: config.eventBus.maxStreamLength,
            strategyModifier: '~'
          }
        }
      );

      logger.info('[EventBus] Event published:', {
        eventType: fullEvent.eventType,
        eventId: fullEvent.id,
        tenant: this.getEventTenantId(fullEvent),
        channel
      });
    } catch (error) {
      logger.error('Error publishing event:', error);
      const message = error instanceof Error ? error.message : String(error);
      if (!eventBusDisabled && (message.includes('NOAUTH') || message.includes('WRONGPASS'))) {
        eventBusDisabled = true;
        eventBusDisabledReason = message;
        logger.warn('[EventBus] Disabling event publishing due to Redis authentication failure. Events will be skipped until the service is restarted.');
      }
      // Strict dispatcher mode (inbound outbox) must propagate an unsuccessful
      // stream write so the outbox row is not falsely marked `published`.
      if (options?.strict) {
        throw error;
      }
      // throw error;
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.processingEvents = false;
    const currentClient = client;
    try {
      await this.stopBlockingRead();
      if (currentClient) await currentClient.quit();
    } finally {
      client = null;
      clientPromise = null;
      isConnected = false;
      isReconnecting = false;
      this.initialized = false;
      this.handlers.clear();
      EventBus.createdConsumerGroups.clear();
      EventBus.recoveringConsumerGroups.clear();
      if (eventBusRegistry[EVENT_BUS_REGISTRY_KEY] === this) delete eventBusRegistry[EVENT_BUS_REGISTRY_KEY];
    }
  }
}

// Defer instance creation until explicitly requested
export function getEventBus(): EventBus {
  return EventBus.getInstance();
}
