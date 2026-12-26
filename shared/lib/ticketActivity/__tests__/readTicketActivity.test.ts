import { describe, expect, it } from 'vitest';
import { recordingKnex, type CapturedKnexQuery } from '../../../../packages/db/src/testing/recordingKnex';

import {
  mergeTimelineEntries,
  buildUnifiedTicketTimeline,
  readTicketActivity,
  type TicketTimelineEntry,
} from '../readTicketActivity';

describe('mergeTimelineEntries', () => {
  const entries: TicketTimelineEntry[] = [
    {
      type: 'alert',
      occurredAt: '2026-07-03T10:00:00.000Z',
      sortId: 'c-alert',
      alert: {
        alert_id: 'c-alert',
        severity: 'critical',
        message: 'CPU high',
        device_name: 'server-1',
        occurrence_count: 2,
        triggered_at: '2026-07-03T10:00:00.000Z',
        resolved_at: null,
        alert_class: 'condition',
        source_type: 'rmm',
      },
    },
    {
      type: 'comment',
      occurredAt: '2026-07-03T11:00:00.000Z',
      sortId: 'b-comment',
      comment: { comment_id: 'b-comment' },
    },
    {
      type: 'activity',
      occurredAt: '2026-07-03T10:00:00.000Z',
      sortId: 'a-activity',
      activity: {
        tenant: 'tenant-1',
        audit_id: 'a-activity',
        ticket_id: 'ticket-1',
        event_type: 'TICKET_UPDATED',
        entity_type: 'ticket',
        entity_id: 'ticket-1',
        actor_type: 'user',
        actor_user_id: 'user-1',
        actor_contact_id: null,
        actor_display_name: 'Ada Lovelace',
        source: 'ui',
        occurred_at: '2026-07-03T10:00:00.000Z',
        changes: {},
        details: {},
        created_at: '2026-07-03T10:00:00.000Z',
      },
    },
    {
      type: 'time_entry',
      occurredAt: '2026-07-03T09:00:00.000Z',
      sortId: 'd-time',
      timeEntry: {
        entry_id: 'd-time',
        user_id: 'user-1',
        user_display_name: 'Ada Lovelace',
        start_time: '2026-07-03T09:00:00.000Z',
        end_time: '2026-07-03T09:30:00.000Z',
        billable_duration: 30,
        notes: 'Worked the ticket',
        work_date: '2026-07-03',
      },
    },
  ];

  it('sorts chronologically ascending and breaks timestamp ties by sortId ascending', () => {
    expect(mergeTimelineEntries(entries, 'asc').map((entry) => `${entry.type}:${entry.sortId}`)).toEqual([
      'time_entry:d-time',
      'activity:a-activity',
      'alert:c-alert',
      'comment:b-comment',
    ]);
  });

  it('sorts chronologically descending and breaks timestamp ties by sortId descending', () => {
    expect(mergeTimelineEntries(entries, 'desc').map((entry) => `${entry.type}:${entry.sortId}`)).toEqual([
      'comment:b-comment',
      'alert:c-alert',
      'activity:a-activity',
      'time_entry:d-time',
    ]);
  });

  it('does not mutate the provided entry array', () => {
    const originalOrder = entries.map((entry) => entry.sortId);
    mergeTimelineEntries(entries, 'asc');
    expect(entries.map((entry) => entry.sortId)).toEqual(originalOrder);
  });
});


describe('timeline reader history', () => {
  it.each(['asc', 'desc'] as const)('keeps sub-millisecond comment order through the reader (%s)', async (order) => {
    const queries: CapturedKnexQuery[] = [];
    // IDs deliberately sort opposite to the two source instants; truncated Date
    // values in `created_at` verify `created_at_iso` wins and is not leaked.
    const comments = [
      { comment_id: 'a-later', created_at: new Date('2026-07-03T10:00:00.123Z'), created_at_iso: '2026-07-03T10:00:00.123900Z' },
      { comment_id: 'z-earlier', created_at: new Date('2026-07-03T10:00:00.123Z'), created_at_iso: '2026-07-03T10:00:00.123100Z' },
    ];
    const db = recordingKnex(queries, ({ sql }) => ({
      command: 'SELECT',
      rows: sql.includes('from "comments"') ? comments : [],
    }));
    try {
      const timeline = await buildUnifiedTicketTimeline(db, 'tenant-1', 'ticket-1', { order });
      expect(timeline.map(row => row.sortId)).toEqual(order === 'asc'
        ? ['z-earlier', 'a-later'] : ['a-later', 'z-earlier']);
      expect(timeline.map(row => row.occurredAt)).toEqual(timeline.map(row => row.comment!.created_at));
      expect(timeline.every(row => !('created_at_iso' in row.comment!))).toBe(true);
      const query = queries.find(q => q.sql.includes('from "comments"'))!;
      // Distinct alias avoids duplicate `created_at` columns alongside `comments.*`
      // that Citus rejects on single-table queries (`ORDER BY "created_at" is ambiguous`).
      expect(query.sql).toContain(`to_char("comments"."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "created_at_iso"`);
      expect(query.sql).not.toContain('AS "created_at"');
      expect(query.bindings).toEqual(['tenant-1', 'ticket-1']);
    } finally {
      await db.destroy();
    }
  });

  it('compares mixed precision and offsets as instants, including real ties', () => {
    const entries: TicketTimelineEntry[] = [
      { type: 'comment', sortId: 'a-later', occurredAt: '2026-07-03T10:00:00.123900Z' },
      { type: 'activity', sortId: 'z-earlier', occurredAt: '2026-07-03T10:00:00.123Z' },
      { type: 'comment', sortId: 'b-tie', occurredAt: '2026-07-03T12:00:00.123000+02:00' },
      { type: 'comment', sortId: 'c-middle', occurredAt: '2026-07-03T10:00:00.123100Z' },
    ];
    const ascending = ['b-tie', 'z-earlier', 'c-middle', 'a-later'];
    expect(mergeTimelineEntries(entries, 'asc').map(row => row.sortId)).toEqual(ascending);
    expect(mergeTimelineEntries(entries, 'desc').map(row => row.sortId)).toEqual([...ascending].reverse());
  });

  it.each(['activity', 'timeline'])('filters legacy link events before returning or limiting %s rows', async (reader) => {
    const queries: CapturedKnexQuery[] = [];
    const db = recordingKnex(queries, () => ({ command: 'SELECT', rows: [] }));
    try {
      if (reader === 'activity') {
        await readTicketActivity(db, 'tenant-1', 'ticket-1', { includeExternalLinkActivity: false, limit: 5 });
      } else {
        await buildUnifiedTicketTimeline(db, 'tenant-1', 'ticket-1', { includeExternalLinkActivity: false });
      }
      const query = queries.find(q => q.sql.includes('from "ticket_audit_logs"'))!;
      expect(query.sql).toContain('conversation_id IS NULL');
      expect(query.sql).toContain('not "source" =');
      expect(query.sql).toContain('not "event_type" like');
      expect(query.bindings).toEqual([
        // The second tenant and the UUID guard belong to the main-stream predicate.
        'tenant-1', 'ticket-1', 'tenant-1', expect.any(String), 'external_link', 'TICKET_EXTERNAL_LINK_%',
        ...(reader === 'activity' ? [5] : []),
      ]);
      // No lookup of the current link: removal and pre-policy audit rows are protected too.
      expect(queries.some(q => q.sql.includes('external_entity_links'))).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('retains link activity and its identity for an authorized reader', async () => {
    const queries: CapturedKnexQuery[] = [];
    const db = recordingKnex(queries, () => ({ command: 'SELECT', rows: [{
      event_type: 'TICKET_EXTERNAL_LINK_REMOVED', source: 'external_link',
      occurred_at: new Date('2026-07-03T10:00:00.123Z'),
      occurred_at_iso: '2026-07-03T10:00:00.123900Z',
      details: JSON.stringify({ external_id: 'OLD-42' }),
    }] }));
    try {
      const rows = await readTicketActivity(db, 'tenant-1', 'ticket-1', { includeExternalLinkActivity: true });
      expect(rows[0].details).toEqual({ external_id: 'OLD-42' });
      expect(rows[0].occurred_at).toBe('2026-07-03T10:00:00.123900Z');
      expect('occurred_at_iso' in rows[0]).toBe(false);
      expect(queries[0].bindings).toEqual(['tenant-1', 'ticket-1', 'tenant-1', expect.any(String)]);
      expect(queries[0].sql).toContain(`to_char("ticket_audit_logs"."occurred_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurred_at_iso"`);
      expect(queries[0].sql).not.toContain('AS "occurred_at"');
    } finally {
      await db.destroy();
    }
  });
});
