import { describe, expect, it } from 'vitest';

import {
  createWebhookSchema,
  eventFilterSchema,
  updateWebhookSchema,
  webhookEventTypeSchema,
  webhookResponseSchema,
} from '../webhookSchemas';
import { WEBHOOK_EVENT_NAMES } from '../../../webhooks/eventRegistry';
import { WEBHOOK_PAYLOAD_ENTITIES } from '../../../webhooks/payloadFields';

describe('webhookEventTypeSchema', () => {
  it('accepts ticket.comment.added', () => {
    expect(webhookEventTypeSchema.safeParse('ticket.comment.added').success).toBe(true);
  });

  it('accepts all project webhook events and the deprecated project.completed alias', () => {
    for (const eventType of [
      'project.created',
      'project.updated',
      'project.status_changed',
      'project.assigned',
      'project.closed',
      'project.completed',
      'project.task.created',
      'project.task.updated',
      'project.task.status_changed',
      'project.task.assigned',
      'project.task.completed',
      'project.task.unassigned',
      'project.task.deleted',
      'project.task.checklist.updated',
      'project.task.comment.added',
      'project.task.comment.updated',
      'project.task.comment.deleted',
    ]) {
      expect(webhookEventTypeSchema.safeParse(eventType).success).toBe(true);
    }
  });
});

describe('webhookEventTypeSchema: client, contact and client_location events', () => {
  it('accepts all 12 new events', () => {
    for (const entity of ['client', 'contact', 'client_location']) {
      for (const action of ['created', 'updated', 'deactivated', 'deleted']) {
        expect(webhookEventTypeSchema.safeParse(`${entity}.${action}`).success, `${entity}.${action}`).toBe(true);
      }
    }
  });

  it('accepts all 5 registered asset events and 4 registered checkout custody events', () => {
    for (const name of [
      'asset.created', 'asset.updated', 'asset.deleted', 'asset.checked_out', 'asset.checked_in',
      'checkout.requested', 'checkout.approved', 'checkout.rejected', 'checkout.checkin_requested',
      'checkout.accepted', 'checkout.declined',
    ]) {
      expect(webhookEventTypeSchema.safeParse(name).success, name).toBe(true);
    }
  });

  it('accepts the registered checkout.overdue event', () => {
    expect(webhookEventTypeSchema.safeParse('checkout.overdue').success).toBe(true);
  });

  it('rejects *.archived aliases, unregistered asset.* names, unimplemented checkout.* events, and retired names', () => {
    for (const name of [
      'client.archived', 'contact.archived', 'time.entry.created', 'invoice.created',
      'asset.retired', 'asset.assigned',
      'system.backup.completed', 'workflow.execution.started', 'custom.event',
    ]) {
      expect(webhookEventTypeSchema.safeParse(name).success, name).toBe(false);
    }
  });

  it('enum options are exactly the registry', () => {
    expect([...webhookEventTypeSchema.options].sort()).toEqual([...WEBHOOK_EVENT_NAMES].sort());
  });
});

describe('legacy event types in webhook schemas', () => {
  const base = { name: 'n', url: 'https://example.test/h', security: { type: 'none' } };

  // Only the event_types issues matter here; other required fields are irrelevant to this contract.
  const eventTypeIssues = (event_types: string[]) => {
    const r = createWebhookSchema.safeParse({ ...base, event_types });
    return r.success ? [] : r.error.issues.filter((i) => i.path[0] === 'event_types');
  };

  it('create rejects an unknown/legacy event type and accepts registered asset events', () => {
    expect(eventTypeIssues(['invoice.created']).length).toBeGreaterThan(0);
    expect(eventTypeIssues(['asset.retired']).length).toBeGreaterThan(0);
    expect(eventTypeIssues(['checkout.overdue'])).toEqual([]);
    expect(eventTypeIssues(['ticket.created', 'custom.event']).length).toBeGreaterThan(0);
    expect(eventTypeIssues(['client.created', 'contact.deleted', 'client_location.updated', 'asset.created', 'asset.checked_out', 'checkout.requested', 'checkout.approved', 'checkout.rejected', 'checkout.checkin_requested', 'checkout.accepted', 'checkout.declined', 'checkout.overdue'])).toEqual([]);
  });

  it('update schema parses legacy names (the service decides which are allowed)', () => {
    expect(updateWebhookSchema.safeParse({ event_types: ['invoice.created', 'ticket.created'] }).success).toBe(true);
    expect(updateWebhookSchema.safeParse({ event_types: [] }).success).toBe(false);
  });

  it('response schema never fails on stored legacy names', () => {
    const shape = webhookResponseSchema.shape.event_types;
    expect(shape.safeParse(['time.entry.created', 'workflow.execution.started']).success).toBe(true);
  });
});

describe('eventFilterSchema', () => {
  const parse = (filter: unknown) => eventFilterSchema.safeParse(filter);
  const condition = (operator: string, value?: unknown) =>
    parse({ conditions: [{ field: 'status_name', operator, ...(value === undefined ? {} : { value }) }] });

  it('accepts a well-formed filter', () => {
    expect(
      parse({
        entity_types: ['ticket'],
        entity_ids: ['11111111-1111-4111-8111-111111111111'],
        conditions: [
          { field: 'is_closed', operator: 'equals', value: false },
          { field: 'changes.status_id.new', operator: 'in', value: ['s-1', 's-2'] },
          { field: 'title', operator: 'contains', value: 'vpn' },
          { field: 'entered_at', operator: 'greater_than', value: '2026-01-01T00:00:00.000Z' },
        ],
        tags: ['vip'],
      }).success,
    ).toBe(true);
  });

  it('requires a value for every operator', () => {
    for (const operator of ['equals', 'not_equals', 'contains', 'not_contains', 'greater_than', 'less_than', 'in', 'not_in']) {
      expect(condition(operator).success, operator).toBe(false);
    }
  });

  it('requires a non-empty field and non-empty tags', () => {
    expect(parse({ conditions: [{ field: '', operator: 'equals', value: 'x' }] }).success).toBe(false);
    expect(parse({ tags: [''] }).success).toBe(false);
    expect(parse({ tags: [] }).success).toBe(true);
  });

  it('rejects an unknown operator', () => {
    expect(condition('regex', 'x').success).toBe(false);
  });

  it('requires a non-empty scalar array for in / not_in', () => {
    for (const operator of ['in', 'not_in']) {
      expect(condition(operator, ['a', 1, true, null]).success, operator).toBe(true);
      expect(condition(operator, []).success, `${operator} empty`).toBe(false);
      expect(condition(operator, 'a').success, `${operator} scalar`).toBe(false);
      expect(condition(operator, [{ a: 1 }]).success, `${operator} objects`).toBe(false);
    }
  });

  it('requires an ordered scalar for greater_than / less_than', () => {
    for (const operator of ['greater_than', 'less_than']) {
      expect(condition(operator, 5).success, operator).toBe(true);
      expect(condition(operator, '2026-01-01').success, `${operator} string`).toBe(true);
      expect(condition(operator, true).success, `${operator} boolean`).toBe(false);
      expect(condition(operator, null).success, `${operator} null`).toBe(false);
      expect(condition(operator, ['a']).success, `${operator} array`).toBe(false);
    }
  });

  it('requires a string or number needle for contains / not_contains', () => {
    for (const operator of ['contains', 'not_contains']) {
      expect(condition(operator, 'vpn').success, operator).toBe(true);
      expect(condition(operator, 4).success, `${operator} number`).toBe(true);
      expect(condition(operator, true).success, `${operator} boolean`).toBe(false);
      expect(condition(operator, null).success, `${operator} null`).toBe(false);
      expect(condition(operator, ['vpn']).success, `${operator} array`).toBe(false);
    }
  });

  it('requires a scalar for equals / not_equals', () => {
    for (const operator of ['equals', 'not_equals']) {
      expect(condition(operator, null).success, `${operator} null`).toBe(true);
      expect(condition(operator, false).success, `${operator} boolean`).toBe(true);
      expect(condition(operator, ['a']).success, `${operator} array`).toBe(false);
      expect(condition(operator, { a: 1 }).success, `${operator} object`).toBe(false);
    }
  });

  it('surfaces the mismatch on the value path so the 400 points at it', () => {
    const result = condition('in', 'not-an-array');
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path.join('.'))).toContain('conditions.0.value');
  });

  it('accepts only known payload entities in entity_types', () => {
    expect(parse({ entity_types: [...WEBHOOK_PAYLOAD_ENTITIES] }).success).toBe(true);
    // Delivery compares these against the event's entity, so a near-miss would
    // mute the webhook: reject it instead of accepting it.
    for (const bogus of ['tickets', 'Ticket', 'ticket.created', 'time', '']) {
      expect(parse({ entity_types: [bogus] }).success, bogus).toBe(false);
    }
  });

  it('is enforced through createWebhookSchema and updateWebhookSchema', () => {
    const base = {
      name: 'n',
      url: 'https://example.test/h',
      event_types: ['ticket.updated'],
      event_filter: { conditions: [{ field: 'status_name', operator: 'in', value: 'Open' }] },
    };
    expect(createWebhookSchema.safeParse(base).success).toBe(false);
    expect(updateWebhookSchema.safeParse({ event_filter: base.event_filter }).success).toBe(false);
  });
});
