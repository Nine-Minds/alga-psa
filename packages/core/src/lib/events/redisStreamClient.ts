import { getSharedRedisClient } from '../redis';


export interface WorkflowEventBase {
  event_id: string;
  tenant: string;
  execution_id: string;
  event_name: string;
  event_type: string;
  timestamp: string;
  user_id?: string;
  from_state?: string;
  to_state?: string;
  payload?: Record<string, any>;
}

export interface RedisStreamClientOptionsOverrides {
  streamName?: string;
}

export class RedisStreamClient {
  private readonly streamName: string;

  constructor(options: RedisStreamClientOptionsOverrides = {}) {
    this.streamName = options.streamName ?? 'workflow:events:global';
  }

  /** Connects the process-wide client early; publishing does not require it. */
  async initialize(): Promise<void> {
    await getSharedRedisClient();
  }

  async publishEvent(event: WorkflowEventBase): Promise<string> {
    const messageFields: Record<string, string> = {
      event_id: event.event_id,
      execution_id: event.execution_id || '',
      event_name: event.event_name,
      event_type: event.event_type,
      tenant: event.tenant,
      timestamp: event.timestamp,
      user_id: event.user_id || '',
      from_state: event.from_state || '',
      to_state: event.to_state || '',
      payload_json: JSON.stringify(event.payload || {}),
    };

    const client = await getSharedRedisClient();
    return await client.xAdd(this.streamName, '*', messageFields);
  }
}
