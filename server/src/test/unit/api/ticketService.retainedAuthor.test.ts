import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import knexFactory from 'knex';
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
