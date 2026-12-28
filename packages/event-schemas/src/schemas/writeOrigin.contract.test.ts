import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { WORKFLOW_EVENT_CATALOG } from '../workflowEventCatalog';
import { EventPayloadSchemas } from './eventBusSchema';
import { isWriteOriginEventType } from './domain/commonEventPayloadSchemas';
import { workflowEventPayloadSchemas } from './domain/workflowEventPayloadSchemas';

/** Every object shape a payload can be parsed as, through unions and refinements. */
function branches(schema: any): any[] {
  if (schema?.shape) return [schema];
  if (schema?.options) return schema.options.flatMap(branches);
  const inner = schema?._zod?.def?.innerType ?? schema?._zod?.def?.in;
  if (inner) return branches(inner);
  throw new Error(`Unexpected payload schema: ${schema?._zod?.def?.type}`);
}

const inScope = Object.keys(EventPayloadSchemas).filter(isWriteOriginEventType) as Array<keyof typeof EventPayloadSchemas>;
const origin = { kind: 'api_key', id: 'key-1' };
const id = randomUUID();

describe('origin on ticket and project task events', () => {
  it('covers tickets, ticket comments, project tasks, task comments and checklists, and nothing else', () => {
    expect(inScope).toEqual(expect.arrayContaining([
      'TICKET_CREATED', 'TICKET_COMMENT_ADDED', 'PROJECT_TASK_UPDATED', 'PROJECT_TASK_CHECKLIST_UPDATED',
      'TASK_COMMENT_ADDED', 'PROJECT_TASK_COMMENT_CREATED',
    ]));
    for (const type of ['PROJECT_CREATED', 'PROJECT_UPDATED', 'CONTACT_CREATED', 'INVOICE_CREATED', 'INBOUND_EMAIL_REPLY_RECEIVED']) {
      expect(isWriteOriginEventType(type), type).toBe(false);
    }
  });

  // An undeclared key is stripped, so one branch without it loses the origin for some producers only.
  it.each(inScope)('%s declares it in every branch of the bus schema', (type) => {
    for (const branch of branches(EventPayloadSchemas[type])) {
      expect(Object.keys(branch.shape)).toContain('origin');
    }
  });

  const catalogued = Object.entries(WORKFLOW_EVENT_CATALOG).filter(([type]) => isWriteOriginEventType(type));

  it.each(catalogued)('%s declares it in the workflow catalog schema', (_type, { schemaRef }) => {
    for (const branch of branches((workflowEventPayloadSchemas as Record<string, unknown>)[schemaRef])) {
      expect(Object.keys(branch.shape)).toContain('origin');
    }
  });

  const occurredAt = '2026-12-26T10:00:00.000Z';
  it.each([
    ['TICKET_UPDATED', 'producer shape', { tenantId: id, ticketId: id, userId: id, changes: {} }],
    ['TICKET_UPDATED', 'domain shape', { tenantId: id, occurredAt, ticketId: id, updatedFields: ['title'] }],
    ['TICKET_COMMENT_ADDED', 'producer shape', { tenantId: id, ticketId: id, userId: id, comment: { id, content: 'x', author: 'A', isInternal: false } }],
    ['PROJECT_TASK_UPDATED', 'producer shape', { tenantId: id, occurredAt, projectId: id, taskId: id, changes: {} }],
  ] as const)('%s (%s) is valid without an origin and keeps one it has', (type, _shape, payload) => {
    const schema = EventPayloadSchemas[type];
    const without = schema.safeParse(payload);
    expect(without.error?.issues).toBeUndefined();
    expect(without.data).not.toHaveProperty('origin');
    expect(schema.parse({ ...payload, origin })).toMatchObject({ origin });
  });

  it('refuses a kind nobody defined', () => {
    expect(EventPayloadSchemas.TICKET_UPDATED.safeParse({
      tenantId: id, ticketId: id, userId: id, changes: {}, origin: { kind: 'carrier_pigeon' },
    }).success).toBe(false);
  });
});
