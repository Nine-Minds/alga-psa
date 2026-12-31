// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import { recordingKnex, type CapturedKnexQuery } from '../../../db/src/testing/recordingKnex';
import { sortTimelineNodes } from '../components/ticket/bento/timelineHelpers';

vi.mock('@shared/lib/ticketCommentAttachments', () => ({
  reconcileCommentAttachments: vi.fn(),
  withdrawCommentAttachments: vi.fn(),
}));

import Comment from './comment';

describe('conversation reader to Grid timeline', () => {
  it.each(['asc', 'desc'] as const)('retains microseconds and chronological order (%s)', async (order) => {
    const queries: CapturedKnexQuery[] = [];
    // Opposing IDs expose accidental ties caused by the pg Date parser.
    const source = [
      { comment_id: 'z-earlier', created_at: new Date('2026-06-01T10:00:00.123Z'), created_at_iso: '2026-06-01T10:00:00.123100Z' },
      { comment_id: 'a-later', created_at: new Date('2026-06-01T10:00:00.123Z'), created_at_iso: '2026-06-01T10:00:00.123900Z' },
    ];
    const db = recordingKnex(queries, () => ({ command: 'SELECT', rows: source.map(row => ({ ...row })) }));
    try {
      const comments = await Comment.getAllbyTicketId(db, 'tenant-1', 'ticket-1');
      expect(comments.map(comment => comment.created_at)).toEqual(source.map(row => row.created_at_iso));
      expect(comments.every(comment => !('created_at_iso' in comment))).toBe(true);
      // The text projection prevents pg from converting the value to a Date
      // before it reaches either the initial conversation load or a refresh,
      // using a distinct alias so Citus does not see duplicate `created_at` columns.
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain(`to_char("comments"."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "created_at_iso"`);
      expect(queries[0].sql).not.toContain('AS "created_at"');
      expect(queries[0].sql).toContain('"comments"."tenant" =');
      expect(queries[0].bindings).toEqual(['tenant-1', 'ticket-1']);
      expect(queries[0].sql).toContain('order by "comments"."created_at" asc');

      const nodes = comments.map(comment => ({
        lane: 'reply' as const,
        occurredAt: comment.created_at!,
        sortId: comment.comment_id!,
      }));
      const ascending = ['z-earlier', 'a-later'];
      expect(sortTimelineNodes(nodes, order).map(row => row.sortId)).toEqual(
        order === 'asc' ? ascending : [...ascending].reverse(),
      );
    } finally {
      await db.destroy();
    }
  });
});
