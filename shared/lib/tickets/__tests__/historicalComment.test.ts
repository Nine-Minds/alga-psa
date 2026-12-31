import { describe, expect, it } from 'vitest';
import { historicalCommentViolation } from '../historicalComment';

/**
 * One opinion, two callers: the REST add-comment path turns a violation into a
 * 400 with a field path, and the AMP importer turns it into a per-record
 * warning and applies the comment un-backdated. These are the rules both read.
 */
describe('historicalCommentViolation', () => {
  const now = new Date('2026-06-01T12:00:00Z');

  it('accepts a stamp inside every bound', () => {
    expect(
      historicalCommentViolation('2026-05-20T09:00:00Z', {
        now,
        ticketEnteredAt: '2026-05-01T08:00:00Z',
        parentCreatedAt: '2026-05-10T08:00:00Z',
      })
    ).toBeNull();
  });

  it('accepts a stamp with no bounds to check', () => {
    expect(historicalCommentViolation('2026-05-20T09:00:00Z', { now })).toBeNull();
  });

  it('refuses a stamp that is not a datetime', () => {
    expect(historicalCommentViolation('last tuesday', { now })).toEqual({
      field: 'created_at',
      message: 'created_at must be a valid datetime',
    });
  });

  it('refuses a stamp in the future', () => {
    expect(historicalCommentViolation('2026-06-02T00:00:00Z', { now })).toEqual({
      field: 'created_at',
      message: 'created_at must not be in the future',
    });
  });

  it('refuses a comment written before its ticket was opened', () => {
    expect(
      historicalCommentViolation('2026-04-01T09:00:00Z', { now, ticketEnteredAt: '2026-05-01T08:00:00Z' })
    ).toEqual({
      field: 'created_at',
      message: 'created_at must not be before the ticket entered_at',
    });
  });

  it('refuses a reply written before the comment it replies to', () => {
    expect(
      historicalCommentViolation('2026-05-05T09:00:00Z', {
        now,
        ticketEnteredAt: '2026-05-01T08:00:00Z',
        parentCreatedAt: '2026-05-10T08:00:00Z',
      })
    ).toEqual({
      field: 'created_at',
      message: 'created_at must not be before the parent comment created_at',
    });
  });

  it('accepts a Date bound as readily as an ISO string, and ignores an unreadable one', () => {
    expect(
      historicalCommentViolation('2026-05-20T09:00:00Z', { now, ticketEnteredAt: new Date('2026-05-01T08:00:00Z') })
    ).toBeNull();
    expect(historicalCommentViolation('2026-05-20T09:00:00Z', { now, ticketEnteredAt: 'nonsense' })).toBeNull();
  });

  it('reports the earliest broken rule, future before the ticket bound', () => {
    expect(
      historicalCommentViolation('2027-01-01T00:00:00Z', { now, ticketEnteredAt: '2026-05-01T08:00:00Z' })
    ).toEqual({ field: 'created_at', message: 'created_at must not be in the future' });
  });

  it('defaults its clock to now, so an unbounded future stamp is still refused', () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(historicalCommentViolation(future)).toEqual({
      field: 'created_at',
      message: 'created_at must not be in the future',
    });
  });
});


it('enforces bounds between two instants in the same millisecond', () => {
  expect(historicalCommentViolation('2024-01-01T00:00:00.123100Z', {
    parentCreatedAt: '2024-01-01T00:00:00.123900Z',
  })?.message).toContain('before the parent');
  expect(historicalCommentViolation('2024-01-01T00:00:00.123100Z', {
    ticketEnteredAt: '2024-01-01T00:00:00.123900Z',
  })?.message).toContain('before the ticket');
});


it('compares PostgreSQL text bounds without discarding their fractional precision', () => {
  expect(historicalCommentViolation('2024-01-01T00:00:00.123100Z', {
    ticketEnteredAt: '2024-01-01 00:00:00.1239+00',
  })?.message).toContain('before the ticket');
});


/**
 * A source finer than the column (SQL Server datetime2(7)) is stored rounded
 * to the microsecond, so a comment written at its ticket's own instant must
 * not read as "before the ticket" — that would drop its date for no reason.
 */
it('accepts a stamp sharing the instant its bounds were stored at', () => {
  const bounds = { ticketEnteredAt: '2026-03-02 11:02:30.123457+00', parentCreatedAt: '2026-03-02 11:02:30.123457+00' };
  expect(historicalCommentViolation('2026-03-02T11:02:30.1234567Z', bounds)).toBeNull();
  expect(historicalCommentViolation('2026-03-02T11:02:30.1234564Z', bounds)?.message).toContain('before the ticket');
});
