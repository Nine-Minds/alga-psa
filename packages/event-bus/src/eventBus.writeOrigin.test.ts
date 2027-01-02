import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WRITE_ORIGIN_KINDS } from '@alga-psa/db/writeOrigin';
import { writeOriginSchema } from '@alga-psa/event-schemas';
import { trackReadiness } from './testing/fakeRedis';
import { useIsolatedEventBusModules } from './testing/isolatedEventBusModules';

vi.mock('@alga-psa/core/secrets', () => ({ getSecret: async () => '' }));

const ticketId = randomUUID();
const tenantId = randomUUID();
const ticketUpdated = { eventType: 'TICKET_UPDATED', payload: { tenantId, ticketId, userId: randomUUID(), changes: {} } };

describe('write origin on the event bus', () => {
  useIsolatedEventBusModules();
  afterEach(() => { vi.restoreAllMocks(); });

  async function setUp() {
    const sent: any[] = [];
    const redis = Object.assign(new EventEmitter(), {
      connect: async () => { redis.emit('connect'); redis.emit('ready'); }, quit: async () => undefined,
      // One entry for the workflow worker (raw payload) and one per channel (the whole event).
      xAdd: async (_stream: string, _id: string, message: { event?: string; payload_json?: string }) => {
        sent.push(message.event ? JSON.parse(message.event).payload : JSON.parse(message.payload_json!));
        return '1-0';
      },
      xAck: async () => 1, xGroupCreate: async () => undefined,
      sIsMember: async () => false, sAdd: async () => 1, expire: async () => 1,
    });
    vi.doMock('redis', () => ({ createClient: () => trackReadiness(redis) }));
    const { EventBus } = await import('./eventBus');
    const { runWithWriteOrigin, getWriteOrigin } = await import('@alga-psa/db/writeOrigin');
    return { bus: EventBus.getInstance(), redis, sent, runWithWriteOrigin, getWriteOrigin };
  }

  it('stamps the origin of the entry point that published', async () => {
    const { bus, sent, runWithWriteOrigin } = await setUp();
    const origin = { kind: 'inbound_webhook', id: 'hook-1' } as const;
    await runWithWriteOrigin(origin, () => bus.publish(ticketUpdated as any));
    expect(sent.map((payload) => payload.origin)).toEqual([origin, origin]);

    sent.length = 0;
    await bus.publish(ticketUpdated as any);
    expect(sent).toHaveLength(2);
    for (const payload of sent) expect(payload).not.toHaveProperty('origin');
    expect(ticketUpdated.payload).not.toHaveProperty('origin');
    await bus.close();
  });

  it('keeps an origin the payload was stored with', async () => {
    const { bus, sent, runWithWriteOrigin } = await setUp();
    const stored = { ...ticketUpdated, payload: { ...ticketUpdated.payload, origin: { kind: 'ui' } } };
    await runWithWriteOrigin({ kind: 'system' }, () => bus.publish(stored as any));
    expect(sent[0].origin).toEqual({ kind: 'ui' });
    await bus.close();
  });

  it('leaves other events as they are', async () => {
    const { bus, sent, runWithWriteOrigin } = await setUp();
    await runWithWriteOrigin({ kind: 'ui' }, () => bus.publish({
      eventType: 'PROJECT_UPDATED', payload: { tenantId, projectId: randomUUID(), userId: randomUUID(), changes: {} },
    } as any));
    expect(sent).not.toHaveLength(0);
    expect(sent[0]).not.toHaveProperty('origin');
    await bus.close();
  });

  it('runs subscribers as the system, whatever the event they react to came from', async () => {
    const { bus, redis, getWriteOrigin } = await setUp();
    let seen: unknown;
    const event = { id: randomUUID(), timestamp: new Date().toISOString(), ...ticketUpdated,
      payload: { ...ticketUpdated.payload, origin: { kind: 'api_key', id: 'key-1' } } };
    let received: any;
    const handler = async (delivered: any) => { received = delivered; seen = getWriteOrigin(); };
    await (bus as any).processStreamMessage(redis, { eventBus: { consumerGroup: 'test' } }, 'global',
      { channel: 'global', handlers: new Set([handler]) }, { id: '1-0', message: { event: JSON.stringify(event) } });
    expect(seen).toEqual({ kind: 'system' });
    expect(received.payload.origin).toEqual({ kind: 'api_key', id: 'key-1' });
    await bus.close();
  });

  it('accepts exactly the kinds the context can hold', () => {
    expect([...writeOriginSchema.shape.kind.options].sort()).toEqual([...WRITE_ORIGIN_KINDS].sort());
  });
});
