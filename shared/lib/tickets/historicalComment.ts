import { compareHistoricalTimestamps } from './historicalTimestamp';

/**
 * The one opinion about when a backdated comment stamp is acceptable.
 *
 * Two callers write historical comments: the REST add-comment path
 * (`TicketService.addComment`, which turns a failure into a 400 with a field
 * path) and `TicketModel.createComment` (used by the AMP importer, which turns
 * a failure into a per-record warning and applies the comment un-backdated).
 * Both source their rules here so the two can never disagree.
 */

export type HistoricalCommentField = 'created_at';

export interface HistoricalCommentViolation {
  field: HistoricalCommentField;
  message: string;
}

export interface HistoricalCommentBounds {
  /** `tickets.entered_at` of the owning ticket. */
  ticketEnteredAt?: Date | string | null;
  /** `comments.created_at` of the parent comment, for a reply. */
  parentCreatedAt?: Date | string | null;
  /** Clock to compare against; defaults to now. */
  now?: Date;
}

/**
 * A historical comment stamp must be a real instant, not in the future, not
 * before the ticket was opened, and not before the comment it replies to.
 * Returns the first violation, or null when the stamp is acceptable.
 */
export function historicalCommentViolation(
  createdAt: string,
  bounds: HistoricalCommentBounds = {},
): HistoricalCommentViolation | null {
  const stamp = Date.parse(createdAt);
  if (!Number.isFinite(stamp)) {
    return { field: 'created_at', message: 'created_at must be a valid datetime' };
  }
  const now = bounds.now ?? new Date();
  if (compareHistoricalTimestamps(createdAt, now) > 0) {
    return { field: 'created_at', message: 'created_at must not be in the future' };
  }
  const enteredAt = toTime(bounds.ticketEnteredAt);
  if (enteredAt !== null && compareHistoricalTimestamps(createdAt, bounds.ticketEnteredAt!) < 0) {
    return { field: 'created_at', message: 'created_at must not be before the ticket entered_at' };
  }
  const parentCreatedAt = toTime(bounds.parentCreatedAt);
  if (parentCreatedAt !== null && compareHistoricalTimestamps(createdAt, bounds.parentCreatedAt!) < 0) {
    return { field: 'created_at', message: 'created_at must not be before the parent comment created_at' };
  }
  return null;
}

function toTime(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
