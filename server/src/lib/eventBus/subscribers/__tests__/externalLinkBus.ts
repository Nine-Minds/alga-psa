import { convertToWorkflowEvent, EventSchemas } from '@alga-psa/event-schemas';
import { enforceWorkflowEventContract } from '../../../../../../packages/event-bus/src/workflow/workflowEventContract';

/**
 * Stands in for the Redis bus on the real publish path: checks the emit-time contract in `enforce` mode, keeps
 * what a workflow trigger reads, and hands a subscriber the event as the consumer side parses it.
 */
export function createExternalLinkBus() {
  const handlers = new Map<string, (event: unknown) => Promise<void>>();
  const workflowEvents: Array<{ event_type: string; payload: Record<string, unknown> }> = [];
  const bus = {
    subscribe: async (eventType: string, handler: (event: unknown) => Promise<void>) => { handlers.set(eventType, handler); },
    unsubscribe: async (eventType: string) => { handlers.delete(eventType); },
    publish: async (event: { eventType: string; payload: Record<string, unknown> }, options?: { channel?: string }) => {
      // Copies for the email and notification channels never reach a webhook subscriber or a trigger.
      if (options?.channel) return;
      const full = { ...event, id: '44444444-4444-4444-8444-444444444444', timestamp: '2026-12-31T09:00:00.000Z' };
      const wire = convertToWorkflowEvent(full as never);
      enforceWorkflowEventContract(wire.event_type, wire.payload, 'enforce');
      workflowEvents.push(wire);
      await handlers.get(event.eventType)?.((EventSchemas as any)[event.eventType].parse(full));
    },
  };
  return { bus, workflowEvents };
}

/** A link row as the database returns it, and the `external_link` a webhook subscriber must receive for it. */
export function externalLinkFixture(owner: Record<string, unknown>) {
  const row = {
    tenant: '11111111-1111-4111-8111-111111111111',
    link_id: '55555555-5555-4555-8555-555555555555',
    system: 'jira',
    external_id: 'OPS-42',
    external_parent_id: 'OPS-1',
    realm: 'acme.atlassian.net',
    url: 'https://acme.atlassian.net/browse/OPS-42',
    title: 'Rack the new switch',
    relationship: 'mirror',
    external_status: 'In Progress',
    external_updated_at: new Date('2026-12-31T08:00:00.000Z'),
    ...owner,
  };
  return {
    row: row as never,
    delivered: {
      link_id: row.link_id,
      entity_type: owner.entity_type,
      entity_id: owner.entity_id,
      system: 'jira',
      external_id: 'OPS-42',
      external_parent_id: 'OPS-1',
      realm: 'acme.atlassian.net',
      url: 'https://acme.atlassian.net/browse/OPS-42',
      title: 'Rack the new switch',
      relationship: 'mirror',
      external_status: 'In Progress',
      external_updated_at: '2026-12-31T08:00:00.000Z',
    },
  };
}
