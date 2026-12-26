/**
 * The publisher under test is this package's; the event bus it writes through is one of its
 * dependencies. The test therefore lives beside the publisher: a test in `@alga-psa/event-bus`
 * that imports `shared` would reverse that direction and close an Nx dependency cycle.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useIsolatedEventBusModules } from '@alga-psa/event-bus/testing/isolatedEventBusModules';

const mocks = vi.hoisted(() => ({ createClient: vi.fn(), getSecret: vi.fn() }));
vi.mock('redis', () => ({ createClient: mocks.createClient }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecret: mocks.getSecret }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

describe('SLA stage delivery through the real publisher and event bus', () => {
  useIsolatedEventBusModules();
  afterEach(() => vi.clearAllMocks());

  it.each(['entered', 'met', 'breached'] as const)(
    'propagates a failed Redis XADD for %s and retries with the same idempotency key',
    async (stage) => {
      const client = new EventEmitter() as EventEmitter & Record<string, any>;
      client.isOpen = true;
      client.isReady = true;
      client.disconnect = vi.fn(async () => { client.emit('end'); });
      client.connect = vi.fn(async () => { client.emit('connect'); client.emit('ready'); });
      client.quit = vi.fn(async () => { client.emit('end'); });
      client.xGroupCreate = vi.fn(async () => 'OK');
      client.xAdd = vi.fn().mockRejectedValueOnce(new Error('stream write failed')).mockResolvedValue('1-0');
      mocks.getSecret.mockResolvedValue('');
      mocks.createClient.mockReturnValue(client);
      const {
        buildTicketResolutionSlaStageEnteredEvent,
        buildTicketResolutionSlaStageCompletionEvent,
        publishWorkflowTicketSlaStageEvent,
      } = await import('./ticketSlaStageEvents');
      const fields = {
        tenantId: '00000000-0000-4000-8000-000000000001',
        ticketId: '00000000-0000-4000-8000-000000000002',
        slaPolicyId: '00000000-0000-4000-8000-000000000003',
        slaStartedAt: '2026-01-01T10:00:00.000Z',
        slaResolutionDueAt: '2026-01-01T12:00:00.000Z',
      };
      const provenance = {
        workflowRunId: '00000000-0000-4000-8000-000000000004',
        workflowLineage: ['00000000-0000-4000-8000-000000000005'],
      };
      const event = stage === 'entered'
        ? buildTicketResolutionSlaStageEnteredEvent({ ...fields, payloadExtras: provenance })!
        : buildTicketResolutionSlaStageCompletionEvent({
            ...fields,
            closedAt: stage === 'met' ? '2026-01-01T11:00:00.000Z' : '2026-01-01T13:00:00.000Z',
          })!;
      const ctx = { tenantId: fields.tenantId, actor: { actorType: 'SYSTEM' as const } };
      await expect(publishWorkflowTicketSlaStageEvent(event, ctx)).rejects.toThrow('stream write failed');
      expect(client.xAdd).toHaveBeenCalledTimes(1);
      expect(client.xAdd.mock.calls[0][0]).toBe('workflow:events:global');

      await expect(publishWorkflowTicketSlaStageEvent(event, ctx)).resolves.toBeUndefined();
      // xAdd(stream, id, message); the client is an untyped double, so name the tuple here.
      const xAddCalls = client.xAdd.mock.calls as [string, string, Record<string, string>][];
      const attempts = xAddCalls.filter(([stream]) => stream === 'workflow:events:global');
      expect(attempts).toHaveLength(2);
      for (const [, , message] of attempts) {
        expect(message.event_type).toBe(event.eventType);
        expect(JSON.parse(message.payload_json)).toMatchObject({
          ticketId: fields.ticketId,
          idempotencyKey: event.idempotencyKey,
          ...(stage === 'entered' ? provenance : {}),
        });
      }
      const { getEventBus } = await import('@alga-psa/event-bus/eventBus');
      await getEventBus().close();
    },
  );
});
