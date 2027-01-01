import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as packageExports from '@alga-psa/event-schemas';
import { workflowEventPayloadSchemas } from '@alga-psa/event-schemas/schemas/domain/workflowEventPayloadSchemas';
import { buildTicketConversationMessageAddedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { evaluateExpressionSource } from '../expressionEngine';
import { getSchemaRegistry } from '../registries/schemaRegistry';
import { initializeWorkflowRuntimeV2 } from '../init';

const repoRoot = path.resolve(__dirname, '../../../..');
const legacySchemaDirs = [
  'shared/workflow/runtime/schemas',
  'ee/packages/workflows/src/runtime/schemas',
];

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

describe('single workflow event schema tree', () => {
  it('leaves no zod schema definitions under the legacy schema directories', () => {
    const offenders: string[] = [];
    for (const rel of legacySchemaDirs) {
      for (const file of listFiles(path.join(repoRoot, rel))) {
        if (!/\.(ts|tsx)$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
        const source = readFileSync(file, 'utf8');
        if (/EventSchemas?\.ts$/.test(file) || /\bz\.(object|string|enum|union|literal|number|array)\b/.test(source)) {
          offenders.push(path.relative(repoRoot, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('exposes workflowEventPayloadSchemas from the package entry point as the same module instance', () => {
    expect(packageExports.workflowEventPayloadSchemas).toBe(workflowEventPayloadSchemas);
  });

  it('registers every payload ref in the runtime schema registry with the package schema instance', () => {
    initializeWorkflowRuntimeV2();
    const registry = getSchemaRegistry();
    const refs = Object.keys(workflowEventPayloadSchemas);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(registry.get(ref), ref).toBe(workflowEventPayloadSchemas[ref]);
    }
  });

  it('exposes the named message classifications to ordinary workflow expressions', async () => {
    initializeWorkflowRuntimeV2();
    const registry = getSchemaRegistry();
    const ref = packageExports.getWorkflowEventSchemaRef('TICKET_CONVERSATION_MESSAGE_ADDED');
    const schema = registry.get(ref);
    const id = '11111111-1111-4111-8111-111111111111';
    const fields = {
      ticketId: id, conversationId: id, messageId: id, threadId: id,
      subject: 'PRIVATE-SUBJECT', body: 'PRIVATE-BODY', name: 'PRIVATE-NAME', recipients: ['PRIVATE-ADDRESS'],
    };
    const fixture = (classifications: Pick<packageExports.TicketConversationMessageAddedEventPayload,
      'kind' | 'audience' | 'direction' | 'authorType'
    >) => schema.parse(packageExports.buildWorkflowPayload(
      buildTicketConversationMessageAddedPayload({ ...fields, ...classifications }),
      { tenantId: id, occurredAt: '2026-12-27T12:00:00.000Z' },
    ));

    const inbound = fixture({ kind: 'email', audience: 'shared_it', direction: 'inbound', authorType: 'contact' });
    const outbound = fixture({ kind: 'email', audience: 'shared_it', direction: 'outbound', authorType: 'internal' });
    const internal = fixture({ kind: 'internal', audience: 'organization_private', direction: 'internal', authorType: 'internal' });
    const ai = fixture({ kind: 'internal', audience: 'shared_it', direction: 'internal', authorType: 'ai' });

    const json = registry.toJsonSchema(ref) as { definitions?: Record<string, { properties: object }> };
    expect(json.definitions?.[ref]?.properties).toMatchObject({
      kind: { enum: ['internal', 'email'] },
      audience: { enum: ['organization_private', 'shared_it'] },
      direction: { enum: ['internal', 'inbound', 'outbound'] },
      authorType: { enum: ['internal', 'client', 'contact', 'system', 'unknown', 'ai'] },
    });
    expect(JSON.stringify([inbound, outbound, internal, ai])).not.toContain('PRIVATE-');
    expect(schema.safeParse(Object.assign({}, inbound, { subject: fields.subject })).success).toBe(false);
    expect(schema.safeParse(Object.assign({}, ai, { body: fields.body })).success).toBe(false);

    const vendorReply = 'payload.kind = "email" and payload.direction = "inbound"';
    const sharedIt = 'payload.audience = "shared_it"';
    const contactAuthor = 'payload.authorType = "contact"';
    const aiInternalMessage = 'payload.kind = "internal" and payload.direction = "internal" and payload.authorType = "ai"';
    for (const [payload, expected] of [
      [inbound, [true, true, true, false]],
      [outbound, [false, true, false, false]],
      [internal, [false, false, false, false]],
      [ai, [false, true, false, true]],
    ] as const) {
      for (const [index, condition] of [vendorReply, sharedIt, contactAuthor, aiInternalMessage].entries()) {
        await expect(evaluateExpressionSource(condition, { payload })).resolves.toBe(expected[index]);
      }
    }
  });
});
