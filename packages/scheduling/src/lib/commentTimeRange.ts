const MINUTE_MS = 60_000;

/** What the author changed, as instants and minutes; null follows the default. */
export interface CommentTimeEdits {
  start: number | null;
  end: number | null;
  minutes: number | null;
}

export const NO_COMMENT_TIME_EDITS: CommentTimeEdits = { start: null, end: null, minutes: null };

export interface CommentTimeDefaults {
  /** The current minute, or the end of the stopwatch session's entry. */
  end: number;
  /** Set for a stopwatch session, whose entry starts where the session did. */
  start: number | null;
  /** Suggested duration ending at `end`. */
  minutes: number;
  /** Local midnight of the work day: a suggestion never reaches behind it. */
  dayStart: number;
}

export interface CommentTimeRange {
  start: number;
  end: number;
  /** Not positive when the end is not after the start. */
  minutes: number;
}

export function resolveCommentTimeRange(edits: CommentTimeEdits, defaults: CommentTimeDefaults): CommentTimeRange {
  let end = edits.end ?? defaults.end;
  const anchor = edits.start ?? defaults.start;
  if (anchor !== null) return { start: anchor, end, minutes: Math.round((end - anchor) / MINUTE_MS) };
  if (edits.minutes !== null) return { start: end - edits.minutes * MINUTE_MS, end, minutes: edits.minutes };
  if (defaults.minutes < 1) return { start: end, end, minutes: 0 };
  // In the first minute of the day there is nothing to look back on yet.
  if (edits.end === null) end = Math.max(end, defaults.dayStart + MINUTE_MS);
  const minutes = Math.max(1, Math.min(defaults.minutes, Math.floor((end - defaults.dayStart) / MINUTE_MS)));
  return { start: end - minutes * MINUTE_MS, end, minutes };
}

/**
 * Apply one edit. A start the author chose (or the stopwatch recorded) stays put, so the duration moves
 * the end; without one the entry ends now, so the duration moves the start.
 */
export function editCommentTime(
  edits: CommentTimeEdits,
  defaults: CommentTimeDefaults,
  change: Partial<Record<keyof CommentTimeEdits, number>>,
): CommentTimeEdits {
  const range = resolveCommentTimeRange(edits, defaults);
  const anchored = edits.start !== null || defaults.start !== null;
  if (change.start !== undefined) return { start: change.start, end: edits.end, minutes: null };
  if (change.end !== undefined) {
    if (anchored) return { ...edits, end: change.end };
    const available = Math.max(1, Math.floor((change.end - defaults.dayStart) / MINUTE_MS));
    return { start: null, end: change.end, minutes: edits.minutes ?? Math.min(range.minutes, available) };
  }
  const minutes = change.minutes ?? 0;
  return anchored
    ? { ...edits, end: range.start + minutes * MINUTE_MS, minutes: null }
    : { ...edits, minutes };
}
