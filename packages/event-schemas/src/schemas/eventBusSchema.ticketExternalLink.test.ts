import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EventSchemas } from './eventBusSchema';

const EVENT_TYPES = ['TICKET_EXTERNAL_LINK_ADDED', 'TICKET_EXTERNAL_LINK_UPDATED', 'TICKET_EXTERNAL_LINK_REMOVED'] as const;

const parse = (eventType: (typeof EVENT_TYPES)[number], extra: Record<string, unknown>) => {
  const ticketId = randomUUID();
  return EventSchemas[eventType].safeParse({
    id: randomUUID(), eventType, timestamp: new Date().toISOString(),
    payload: {
      tenantId: randomUUID(), occurredAt: new Date().toISOString(), ticketId, linkId: randomUUID(),
      entityType: 'ticket', entityId: ticketId, system: 'github', externalId: '42', relationship: 'reference', ...extra,
    },
  });
};

describe.each(EVENT_TYPES)('%s realm', (eventType) => {
  it('keeps the site of the external record', () => {
    expect(parse(eventType, { realm: 'acme/one' })).toMatchObject({ success: true, data: { payload: { realm: 'acme/one' } } });
  });

  it('accepts a link without a site and events published before the field existed', () => {
    expect(parse(eventType, { realm: null }).success).toBe(true);
    expect(parse(eventType, {}).success).toBe(true);
  });
});
