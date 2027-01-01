import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EventSchemas } from '@alga-psa/event-schemas';

// Captures every payload a publisher emits so one table can assert the actor contract.
const captured: Array<{ eventType: string; payload: any }> = [];

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishBuiltWorkflowPayload: async (e: any) => { captured.push({ eventType: e.eventType, payload: e.payload }); },
  publishEvent: async (e: any) => { captured.push({ eventType: e.eventType, payload: e.payload }); },
  // Mirror publishWorkflowEvent: the ctx envelope (tenantId, occurredAt, actor) is stamped onto the payload.
  publishWorkflowEvent: async (e: any) => {
    const { buildWorkflowPayload } = await import('@alga-psa/event-schemas');
    captured.push({ eventType: e.eventType, payload: buildWorkflowPayload(e.payload, e.ctx) });
  },
}));
vi.mock('@alga-psa/db', () => ({ registerAfterCommit: () => undefined }));
vi.mock('../../../services/email/inboundEmailDurableStore', () => ({
  insertOutboxRow: async (_trx: any, row: any) => { captured.push({ eventType: row.event_type, payload: row.payload }); },
}));

const tenantId = randomUUID();
const ticketId = randomUUID();
const commentId = randomUUID();
const contactId = randomUUID();
const userId = randomUUID();

async function publishers() {
  const { WorkflowEventPublisher } = await import('../workflowEventPublisher');
  const { InboundEmailOutboxEventPublisher } = await import('../inboundEmailOutboxEventPublisher');
  const { TicketModelEventPublisher } = await import('../../../services/tickets/ticketModelEventPublisher');
  return {
    WorkflowEventPublisher: new WorkflowEventPublisher(),
    InboundEmailOutboxEventPublisher: new InboundEmailOutboxEventPublisher({ trx: {} as any, tenantId, inboxId: randomUUID() } as any),
    TicketModelEventPublisher: new TicketModelEventPublisher(),
  };
}

const calls = (p: any, extra: Record<string, unknown>) => [
  () => p.publishTicketCreated({ tenantId, ticketId, ...extra }),
  () => p.publishTicketUpdated({ tenantId, ticketId, changes: { status_id: 'x' }, ...extra }),
  () => p.publishTicketClosed({ tenantId, ticketId, ...extra }),
  () => p.publishCommentCreated({ tenantId, ticketId, commentId, metadata: { content: 'c', author: 'a', isInternal: false }, ...extra }),
];

describe('inbound email outbox', () => {
  it('stores the origin of the mail with ticket events only', async () => {
    captured.length = 0;
    const { runWithWriteOrigin } = await import('@alga-psa/db/writeOrigin');
    const publisher = (await publishers()).InboundEmailOutboxEventPublisher;
    const origin = { kind: 'inbound_email', id: 'provider-1' } as const;
    await runWithWriteOrigin(origin, async () => {
      for (const call of calls(publisher, {})) await call();
      await publisher.publishContactCreated({ tenantId, contactId } as any);
    });
    expect(captured.map(({ eventType, payload }) => [eventType, payload.origin])).toEqual([
      ['TICKET_CREATED', origin], ['TICKET_UPDATED', origin], ['TICKET_CLOSED', origin], ['TICKET_COMMENT_ADDED', origin], ['CONTACT_CREATED', undefined],
    ]);
  });
});

describe('ticket event actor guardrail', () => {
  beforeEach(() => { captured.length = 0; });

  for (const name of ['WorkflowEventPublisher', 'InboundEmailOutboxEventPublisher', 'TicketModelEventPublisher'] as const) {
    it(`${name}: no actor -> SYSTEM, never the ticket/tenant id as userId`, async () => {
      const p = (await publishers())[name];
      for (const call of calls(p, {})) await call();
      expect(captured).toHaveLength(4);
      for (const { eventType, payload } of captured) {
        expect(payload, eventType).not.toHaveProperty('userId');
        expect(payload.actorType, eventType).toBe('SYSTEM');
        expect(Object.values(payload)).not.toContain(null);
        expect(() => (EventSchemas as any)[eventType].parse({ id: randomUUID(), eventType, timestamp: new Date().toISOString(), payload: { occurredAt: new Date().toISOString(), ...payload } }), eventType).not.toThrow();
      }
    });

    it(`${name}: contact actor -> CONTACT with no userId`, async () => {
      const p = (await publishers())[name];
      for (const call of calls(p, { actor: { actorType: 'CONTACT', actorContactId: contactId } })) await call();
      for (const { eventType, payload } of captured) {
        expect(payload, eventType).not.toHaveProperty('userId');
        expect(payload).toMatchObject({ actorType: 'CONTACT', actorContactId: contactId });
      }
    });

    it(`${name}: real user -> userId and actorUserId`, async () => {
      const p = (await publishers())[name];
      for (const call of calls(p, { userId })) await call();
      for (const { payload } of captured) {
        expect(payload).toMatchObject({ userId, actorType: 'USER', actorUserId: userId });
      }
    });
  }
});
