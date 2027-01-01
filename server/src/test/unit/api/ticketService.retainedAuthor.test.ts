import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import knexFactory from 'knex';
import { buildCommentThreadGroups } from '@alga-psa/ui/components/CommentThreadList';
import { TicketService } from '@/lib/api/services/TicketService';
import { projectRecordByRedactions } from '@alga-psa/authorization/recordProjection';
import { TICKET_COMMENT_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';

let db: ReturnType<typeof knexFactory>;
beforeEach(() => { db = knexFactory({ client: 'pg' }); });
afterEach(async () => db.destroy());

const cases = (['full', 'markdown'] as const).flatMap(contentFormat => [
  { contentFormat, kind: 'imported plain text', note: 'Historical reply', markdown: null, expected: 'Historical reply' },
  { contentFormat, kind: 'legacy rich text', note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Historical reply', styles: {} }] }]), markdown: null, expected: 'Historical reply' },
  { contentFormat, kind: 'stored markdown', note: 'Older note representation', markdown: '**Historical reply**', expected: '**Historical reply**' },
]);
it.each(cases)('retains body and attribution for $kind in $contentFormat responses', async ({ contentFormat, note, markdown, expected }) => {
  const comment = { comment_id: 'c', ticket_id: 't', note, markdown_content: markdown,
    author_type: 'internal', user_id: null, contact_id: null, actor_reference_id: 'r',
    actor_display_name: 'Avery Example', actor_organization_name: 'Previous Service',
    created_at: '2024-01-02T00:00:00Z', is_internal: false };
  db.client.acquireConnection = async () => ({} as any);
  db.client.releaseConnection = async () => {};
  (db.client as any)._query = async (_: unknown, query: any) => {
    query.response = { command: 'SELECT', rows: query.sql.includes('"comments" as "tc"') ? [comment] : [] };
    return query;
  };
  const service = new TicketService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
  vi.spyOn(service as any, 'resolveClientTicketVisibility').mockResolvedValue(null);
  const [result] = await service.getTicketComments('t', { tenant: 'tenant' } as any, { contentFormat });
  expect(result).toMatchObject({ markdown_content: expected, created_by: null, created_by_name: 'Avery Example (Previous Service)',
    actor_display_name: 'Avery Example', actor_organization_name: 'Previous Service', created_at: comment.created_at });
  for (const hidden of ['actor_display_name', 'comments.actor_organization_name']) {
    const projected = projectRecordByRedactions([hidden], result, TICKET_COMMENT_SOURCE);
    expect(projected?.created_by_name).toBeNull();
  }
});

it.each(['full', 'markdown'] as const)('retains microseconds in %s responses for client-side reordering', async contentFormat => {
  const comments = [
    { comment_id: 'earlier', created_at: '2024-01-02T00:00:00.123Z', created_at_iso: '2024-01-02T00:00:00.123100Z' },
    { comment_id: 'later', created_at: '2024-01-02T00:00:00.123Z', created_at_iso: '2024-01-02T00:00:00.123900Z' },
  ];
  const queries: string[] = [];
  db.client.acquireConnection = async () => ({} as any);
  db.client.releaseConnection = async () => {};
  (db.client as any)._query = async (_: unknown, query: any) => {
    queries.push(query.sql);
    query.response = { command: 'SELECT', rows: query.sql.includes('"comments" as "tc"') ? comments : [] };
    return query;
  };
  const service = new TicketService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
  vi.spyOn(service as any, 'resolveClientTicketVisibility').mockResolvedValue(null);
  const result = await service.getTicketComments('t', { tenant: 'tenant' } as any, { contentFormat });
  expect(queries[0]).toContain(`to_char("tc"."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "created_at_iso"`);
  expect(queries[0]).not.toContain('AS "created_at"');
  expect(result.map(comment => comment.created_at)).toEqual(comments.map(comment => comment.created_at_iso));
  expect(result.every(comment => !('created_at_iso' in comment))).toBe(true);
  for (const newestFirst of [false, true]) {
    const groups = buildCommentThreadGroups<any>({
      comments: result, newestFirst,
      getCommentId: comment => comment.comment_id,
      getThreadId: () => null,
      getParentCommentId: () => null,
      getCreatedAt: comment => comment.created_at,
    });
    expect(groups.map(group => group.root.comment_id)).toEqual(newestFirst ? ['later', 'earlier'] : ['earlier', 'later']);
  }
});

it.each([
  ['a client user', { contactId: 'contact-1' }, false],
  ['MSP staff', null, true],
])('serves inbound-email recipients in comment metadata to %s: %#', async (_reader, clientVisibility, visible) => {
  const comment = {
    comment_id: 'c', ticket_id: 't', note: 'The printer is back.', author_type: 'internal', user_id: null, contact_id: null,
    created_at: '2024-01-02T00:00:00Z', is_internal: false,
    metadata: {
      closes_ticket: false,
      email: { fromName: 'Support Desk', fromAddress: 'support@example.com', to: [{ email: 'client@example.com' }] },
      mailboxOwnerReply: { alreadyDelivered: ['support@example.com', 'vendor@example.net'], sameContactAddresses: ['other@example.org'] },
      email_recipients: { cc: [{ email: 'copied@example.com' }], bcc: [{ email: 'blind@example.com' }] },
    },
  };
  db.client.acquireConnection = async () => ({} as any);
  db.client.releaseConnection = async () => {};
  (db.client as any)._query = async (_: unknown, query: any) => {
    query.response = { command: 'SELECT', rows: query.sql.includes('"comments" as "tc"') ? [comment] : [] };
    return query;
  };
  const service = new TicketService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
  vi.spyOn(service as any, 'resolveClientTicketVisibility').mockResolvedValue(clientVisibility);

  const [result] = await service.getTicketComments('t', { tenant: 'tenant' } as any, { contentFormat: 'full' });

  // The mailbox still names the comment; only its address lists are withheld.
  expect(result.created_by_name).toBe('Support Desk');
  if (visible) {
    expect(result.metadata).toEqual(comment.metadata);
  } else {
    expect(result.metadata).toEqual({ closes_ticket: false, email_recipients: { cc: [{ email: 'copied@example.com' }], bcc: [] } });
    expect(JSON.stringify(result)).not.toMatch(/vendor@|other@|blind@|support@/);
  }
});
