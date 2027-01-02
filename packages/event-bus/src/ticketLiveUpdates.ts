export interface TicketLiveUpdateActor {
  userId: string;
  displayName: string;
}

export interface PublishTicketUpdateParams {
  tenantId: string;
  ticketId: string;
  updatedFields: string[];
  updatedBy: TicketLiveUpdateActor;
  updatedAt: string;
}

const TICKET_UPDATE_CHANNEL_PREFIX = 'ticket-updates:';

interface RedisPublisherClient {
  publish(channel: string, message: string): Promise<unknown>;
}

interface EventBusRedisModule {
  getSharedRedisClient(): Promise<RedisPublisherClient>;
}

let eventBusRedisModuleLoader = defaultEventBusRedisModuleLoader;

function defaultEventBusRedisModuleLoader(): Promise<EventBusRedisModule> {
  return import('@alga-psa/core/redis') as Promise<EventBusRedisModule>;
}

export function setTicketUpdateEventBusLoaderForTests(
  loader: (() => Promise<EventBusRedisModule>) | null
): void {
  eventBusRedisModuleLoader = loader ?? defaultEventBusRedisModuleLoader;
}

function getRedisPrefix(): string {
  return process.env.REDIS_PREFIX || 'alga-psa:';
}

export function getTicketUpdateChannel(tenantId: string, ticketId: string): string {
  return `${getRedisPrefix()}${TICKET_UPDATE_CHANNEL_PREFIX}${tenantId}:${ticketId}`;
}

async function getTicketUpdatePublisherClient(): Promise<RedisPublisherClient> {
  const { getSharedRedisClient } = await eventBusRedisModuleLoader();
  return getSharedRedisClient();
}

export async function publishTicketUpdate(params: PublishTicketUpdateParams): Promise<void> {
  if (process.env.LIVE_TICKET_UPDATES_DISABLED === '1') {
    return;
  }

  if (params.updatedFields.length === 0) {
    return;
  }

  try {
    const client = await getTicketUpdatePublisherClient();
    await client.publish(
      getTicketUpdateChannel(params.tenantId, params.ticketId),
      JSON.stringify({
        updatedFields: params.updatedFields,
        updatedBy: params.updatedBy,
        updatedAt: params.updatedAt,
      })
    );
  } catch (error) {
    console.warn('[publishTicketUpdate] Failed to publish live ticket update:', error);
  }
}
