import { describe, expect, it } from 'vitest';
import { chatApiRegistry as ceMcpRegistry } from '../../../lib/mcp/registry.generated';
import { chatApiRegistry as eeMcpRegistry } from '../../../../../ee/server/src/chat/registry/apiRegistry.generated';

import {
  addTicketAgentSchema,
  assignTicketTeamSchema,
  createTicketCommentSchema,
  createTicketFromAssetSchema,
  createTicketSchema,
  updateTicketAssignmentSchema,
  updateTicketSchema,
  updateTicketStatusSchema,
} from '../../../lib/api/schemas/ticket';

const id = '00000000-0000-4000-8000-000000000001';

const cases = [
  [
    'ticket create',
    createTicketSchema,
    { title: 'Silent alert', board_id: id, client_id: id, status_id: id, priority_id: id },
  ],
  [
    'ticket create from asset',
    createTicketFromAssetSchema,
    { title: 'Silent alert', board_id: id, client_id: id, status_id: id, priority_id: id, asset_id: id },
  ],
  ['ticket update', updateTicketSchema, { title: 'Silent title' }],
  ['status update', updateTicketStatusSchema, { status_id: id }],
  ['assignment update', updateTicketAssignmentSchema, { assigned_to: id }],
  ['comment create', createTicketCommentSchema, { comment_text: 'Silent comment' }],
  ['additional agent assignment', addTicketAgentSchema, { user_id: id }],
  ['team assignment', assignTicketTeamSchema, { team_id: id }],
] as const;

describe('ticket REST notification suppression schemas', () => {
  it.each(cases)('accepts both silent-update flags for %s', (_name, schema, payload) => {
    const result = schema.parse({
      ...payload,
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
    });

    expect(result).toEqual(expect.objectContaining({
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
    }));
  });

  it.each(cases)('rejects internal-only suppression for %s', (_name, schema, payload) => {
    const result = schema.safeParse({
      ...payload,
      suppressInternalNotifications: true,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          path: ['suppressInternalNotifications'],
          message: 'suppressInternalNotifications requires suppressContactNotifications',
        }),
      ]));
    }
  });
});

// The composer uses the same two suppression choices exposed to integrations.
// Neither the REST schema nor MCP discovery may restrict them to closed statuses.
describe('comment and status notification choices through MCP', () => {
  it.each([['ce', ceMcpRegistry], ['ee', eeMcpRegistry]] as const)(
    'exposes both flags for comment and status writes in %s', (_edition, registry) => {
      for (const [method, path] of [
        ['post', '/api/v1/tickets/{id}/comments'],
        ['put', '/api/v1/tickets/{id}/status'],
      ]) {
        const entry = registry.find((entry) => entry.method === method && entry.path === path);
        expect(entry, `${method} ${path}`).toBeDefined();
        expect(entry!.requestBodySchema?.properties).toMatchObject({
          suppressContactNotifications: { type: 'boolean' },
          suppressInternalNotifications: { type: 'boolean' },
        });
      }
    },
  );
});
