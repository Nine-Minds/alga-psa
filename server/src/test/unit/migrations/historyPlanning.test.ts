import { describe, expect, it, vi } from 'vitest';
import { predictHistoryIssues } from '@/lib/migrations/historyPlanning';
import {
  MigrationReportService,
  RETAINED_HISTORY_BATCH,
  summarizeRetainedHistory,
} from '@/lib/migrations/MigrationReportService';
import { translateMigrationMessage } from '@/components/settings/migrations/migrationMessages';

const now = new Date('2026-01-01T00:00:00Z');
const config = { boardId: 'board', defaultRequesterClientId: 'client', statusMapping: { Open: 'open', Closed: 'closed' }, priorityMapping: {} };
const statuses = new Map([['open', false], ['closed', true]]);
const ticket = (payload: Record<string, unknown>, existingEnteredAt?: string) => ({ package_record_id: 'ticket', payload, existingEnteredAt });
const comment = (created_at: string) => ({ package_record_id: 'comment', payload: { ticket_package_record_id: 'ticket', created_at } });

describe('history preflight uses model invariants', () => {
  it.each([
    { created_at: '2024-01-01T00:00:00Z', status_name: 'Closed' },
    { created_at: '2024-01-01T00:00:00Z', closed_at: '2024-02-01T00:00:00Z', status_name: 'Open' },
    { created_at: '2027-01-01T00:00:00Z', status_name: 'Open' },
    { created_at: '2024-01-01T00:00:00Z', closed_at: '2023-01-01T00:00:00Z', status_name: 'Closed' },
    { created_at: 'invalid', status_name: 'Open' },
  ])('predicts ticket fallback and its effect on comment dates: %j', (source) => {
    const issues = predictHistoryIssues([ticket(source)], [comment('2025-01-01T00:00:00Z')], config, statuses, now);
    expect(issues.map((issue) => issue.code)).toEqual(['TICKET_SOURCE_DATES_UNUSABLE', 'COMMENT_SOURCE_DATE_UNUSABLE']);
    expect(issues.every((issue) => issue.recordCount === 1)).toBe(true);
  });

  it('predicts sub-millisecond comment bounds without rounding the ticket opening date', () => {
    expect(predictHistoryIssues([ticket({ created_at: '2024-01-01T00:00:00.123900Z', status_name: 'Open' })],
      [comment('2024-01-01T00:00:00.123100Z')], config, statuses, now)).toMatchObject([{ code: 'COMMENT_SOURCE_DATE_UNUSABLE' }]);
  });

  it('uses mapped defaults as well as explicit source status mappings', () => {
    expect(predictHistoryIssues([ticket({ created_at: '2024-01-01T00:00:00Z' })], [],
      { ...config, defaultStatusId: 'closed' }, statuses, now)[0].code).toBe('TICKET_SOURCE_DATES_UNUSABLE');
  });

  it('uses the implicit board default and warns about dependent comment date loss', () => {
    const dated = ticket({ created_at: '2024-01-01T00:00:00Z', closed_at: '2024-02-01T00:00:00Z' });
    expect(predictHistoryIssues([dated], [comment('2024-01-02T00:00:00Z')], config, statuses, now, 'open')
      .map(issue => issue.code)).toEqual(['TICKET_SOURCE_DATES_UNUSABLE', 'COMMENT_SOURCE_DATE_UNUSABLE']);
    expect(predictHistoryIssues([dated], [], config, statuses, now, 'closed')).toEqual([]);
    expect(predictHistoryIssues([dated], [], { ...config, defaultStatusId: 'closed' }, statuses, now, 'open')).toEqual([]);
    expect(predictHistoryIssues([ticket({ ...dated.payload, status_name: 'Closed' })], [], config, statuses, now, 'open')).toEqual([]);
  });

  it('accepts valid open/closed history and comments at the opening boundary', () => {
    for (const source of [
      { created_at: '2024-01-01T00:00:00Z', status_name: 'Open' },
      { created_at: '2024-01-01T00:00:00Z', status_name: 'Closed', closed_at: '2024-02-01T00:00:00Z' },
    ]) expect(predictHistoryIssues([ticket(source)], [comment(source.created_at)], config, statuses, now)).toEqual([]);
  });

  it.each(['2027-01-01T00:00:00Z', '2023-12-31T23:59:59Z'])('warns for invalid comment bounds: %s', (date) => {
    expect(predictHistoryIssues([ticket({ created_at: '2024-01-01T00:00:00Z', status_name: 'Open' })], [comment(date)], config, statuses, now))
      .toMatchObject([{ code: 'COMMENT_SOURCE_DATE_UNUSABLE', sampleRecordIds: ['comment'] }]);
  });

  it('uses the existing destination opening date on identity-mapped re-runs', () => {
    expect(predictHistoryIssues([ticket({ created_at: '2023-01-01T00:00:00Z' }, '2025-01-01T00:00:00Z')],
      [comment('2024-01-01T00:00:00Z')], config, statuses, now)).toMatchObject([{ code: 'COMMENT_SOURCE_DATE_UNUSABLE' }]);
  });
});

describe('retained history counts and translated warnings', () => {
  it('excludes failures and discarded values, including a conflicting number', () => {
    const payload = { created_at: '2024-01-01T00:00:00Z', closed_at: '2024-02-01T00:00:00Z', source_ticket_number: 'OLD-123' };
    const kept = { action: 'created', entity_type: 'tickets', payload, entered_at: payload.created_at, closed_at: payload.closed_at, external_id: 'OLD-123' };
    const summary = summarizeRetainedHistory([
      kept, { ...kept, action: 'failed' },
      { ...kept, entered_at: now, closed_at: null, external_id: null },
      { action: 'created', entity_type: 'ticket_comments', payload: { created_at: payload.created_at, author_name: 'Writer' }, comment_created_at: payload.created_at, actor_display_name: 'Writer' },
      { action: 'created', entity_type: 'ticket_comments', payload: { created_at: payload.created_at, author_name: 'Writer' }, comment_created_at: now, actor_display_name: null },
    ]);
    expect(summary).toEqual({ ticketsWithCreatedAt: 1, ticketsWithClosedAt: 1, ticketsWithSourceNumber: 1, commentsWithCreatedAt: 1, commentsWithResolvableAuthor: 1 });
    expect(summarizeRetainedHistory([{ ...kept, action: 'skipped', entered_at: '2023-12-31T19:00:00-05:00' }]).ticketsWithCreatedAt).toBe(1);
  });

  it('does not report rounded or reordered timestamps as retained', () => {
    const row = { action: 'created', entity_type: 'ticket_comments', payload: { created_at: '2024-01-01T00:00:00.123100Z' } };
    expect(summarizeRetainedHistory([{ ...row, comment_created_at: '2024-01-01 00:00:00.1231+00' }]).commentsWithCreatedAt).toBe(1);
    expect(summarizeRetainedHistory([{ ...row, comment_created_at: '2024-01-01 00:00:00.1239+00' }]).commentsWithCreatedAt).toBe(0);
  });

  /**
   * A source finer than a PostgreSQL timestamptz (MSP Manager returns SQL
   * Server datetime2(7)) is stored as the microsecond the column keeps. The
   * report counts that as the date it is, not as a date the import lost.
   */
  it('counts a sub-microsecond source stamp against the microsecond stored', () => {
    const payload = {
      created_at: '2026-03-02T11:02:30.1234567Z', closed_at: '2026-03-03T11:02:30.9999996Z',
    };
    expect(summarizeRetainedHistory([{
      action: 'created', entity_type: 'tickets', payload,
      entered_at: '2026-03-02 11:02:30.123457+00', closed_at: '2026-03-03 11:02:31+00',
    }])).toMatchObject({ ticketsWithCreatedAt: 1, ticketsWithClosedAt: 1 });
    expect(summarizeRetainedHistory([{
      action: 'created', entity_type: 'ticket_comments', payload: { created_at: payload.created_at },
      comment_created_at: '2026-03-02 11:02:30.123457+00',
    }]).commentsWithCreatedAt).toBe(1);
    // Still a real difference, not a rounding one: the stored microsecond differs.
    expect(summarizeRetainedHistory([{
      action: 'created', entity_type: 'ticket_comments', payload: { created_at: payload.created_at },
      comment_created_at: '2026-03-02 11:02:30.123458+00',
    }]).commentsWithCreatedAt).toBe(0);
  });

  /**
   * A migration is as large as the history it carries, so the Results tab must
   * not pull every staged record into the app server to count it.
   */
  it('sums the counts over keyset batches instead of one unbounded read', async () => {
    const service = new MigrationReportService({} as never, 'tenant-a');
    const row = (index: number) => ({
      migration_staged_record_id: `staged-${String(index).padStart(6, '0')}`,
      entity_type: 'tickets', action: 'created',
      payload: { created_at: '2024-01-01T00:00:00Z' }, entered_at: '2024-01-01T00:00:00Z',
    });
    const batch = vi.spyOn(service as never as { retainedHistoryBatch: () => unknown }, 'retainedHistoryBatch')
      .mockResolvedValueOnce(Array.from({ length: RETAINED_HISTORY_BATCH }, (_, index) => row(index)))
      .mockResolvedValueOnce([row(RETAINED_HISTORY_BATCH)]);

    expect(await service.getRetainedHistory('job-a')).toMatchObject({ ticketsWithCreatedAt: RETAINED_HISTORY_BATCH + 1 });
    // The second read resumes after the last row of the first, and a short
    // batch ends the scan.
    expect(batch.mock.calls).toEqual([
      ['job-a', null],
      ['job-a', `staged-${String(RETAINED_HISTORY_BATCH - 1).padStart(6, '0')}`],
    ]);
  });

  it('translates machine codes at the UI boundary, including multiple board errors', () => {
    const t = (key: string) => `translated:${key}`;
    expect(translateMigrationMessage('BOARD_STATUS_INVALID BOARD_PRIORITY_INVALID', t)).toBe(
      'translated:importExport.migration.messages.BOARD_STATUS_INVALID translated:importExport.migration.messages.BOARD_PRIORITY_INVALID');
    expect(translateMigrationMessage('COMMENT_SOURCE_DATE_UNUSABLE', t)).toBe('translated:importExport.migration.messages.COMMENT_SOURCE_DATE_UNUSABLE');
    expect(translateMigrationMessage('Existing unrelated diagnostic', t)).toBe('Existing unrelated diagnostic');
  });
});
