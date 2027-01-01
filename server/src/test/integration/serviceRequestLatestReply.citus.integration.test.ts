import { randomUUID } from 'node:crypto';
import knex from 'knex';
import { describe, expect, it } from 'vitest';
import { latestPortalPublicCommentTimes } from '@alga-psa/client-portal/lib/clientTicketConversation.server';

const connection = process.env.SERVICE_REQUEST_CITUS_URL;

describe.skipIf(!connection)('latest portal reply times on distributed Citus', () => {
  it('aggregates served comments for a batch of tickets on worker shards', async () => {
    const schema = `sr_reply_${randomUUID().replaceAll('-', '')}`;
    const db = knex({ client: 'pg', connection, searchPath: [schema, 'public'], pool: { min: 0, max: 1 } });
    try {
      await db.schema.createSchema(schema);
      await db.raw(`CREATE TABLE comments (
        tenant uuid NOT NULL, comment_id uuid NOT NULL, ticket_id uuid NOT NULL, thread_id uuid,
        is_internal boolean NOT NULL, publish_state text NOT NULL, published_at timestamptz, created_at timestamptz,
        PRIMARY KEY (tenant, comment_id)
      )`);
      await db.raw(`CREATE TABLE comment_threads (
        tenant uuid NOT NULL, thread_id uuid NOT NULL, ticket_id uuid, root_comment_id uuid,
        is_internal boolean NOT NULL, collaboration_audience text, conversation_id uuid,
        PRIMARY KEY (tenant, thread_id)
      )`);
      for (const table of ['comments', 'comment_threads']) {
        await db.raw("SELECT create_distributed_table(?::regclass, 'tenant')", [table]);
        const { rows: [placement] } = await db.raw(`
          SELECT count(*)::int AS count
          FROM pg_dist_shard s JOIN pg_dist_placement p USING (shardid)
          JOIN pg_dist_node n USING (groupid)
          WHERE s.logicalrelid = ?::regclass AND n.groupid > 0
        `, [table]);
        expect(placement.count).toBeGreaterThan(1);
      }
      const tenant = randomUUID();
      const replied = randomUUID();
      const released = randomUUID();
      const silent = randomUUID();
      const add = async (ticketId: string, createdAt: string, comment: object = {}, thread: object = {}) => {
        const commentId = randomUUID();
        const threadId = randomUUID();
        await db('comment_threads').insert({
          tenant, thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId, is_internal: false, ...thread,
        });
        await db('comments').insert({
          tenant, comment_id: commentId, ticket_id: ticketId, thread_id: threadId,
          is_internal: false, publish_state: 'published', created_at: createdAt, ...comment,
        });
      };
      await add(replied, '2026-12-01T00:00:00Z');
      await add(replied, '2026-12-02T00:00:00Z');
      await add(replied, '2099-01-01T00:00:00Z', { is_internal: true }, { is_internal: true });
      await add(replied, '2099-01-01T00:00:00Z', {}, { is_internal: true, collaboration_audience: 'shared_it' });
      await add(replied, '2099-01-01T00:00:00Z', { publish_state: 'scheduled' });
      await add(released, '2026-12-01T00:00:00Z', { published_at: '2026-12-03T00:00:00Z' });
      await add(silent, '2099-01-01T00:00:00Z', { is_internal: true }, { is_internal: true });

      expect(await latestPortalPublicCommentTimes(db, tenant, [replied, released, silent])).toEqual(new Map([
        [replied, new Date('2026-12-02T00:00:00Z')],
        [released, new Date('2026-12-03T00:00:00Z')],
      ]));
    } finally {
      await db.schema.dropSchemaIfExists(schema, true);
      await db.destroy();
    }
  });
});
