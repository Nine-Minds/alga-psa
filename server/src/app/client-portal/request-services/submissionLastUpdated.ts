export interface RequestLastUpdatedCandidates {
  ticket_updated_at?: Date | string | null;
  updated_at?: Date | string | null;
  submitted_at?: Date | string | null;
}

/**
 * Picks the most recent visible activity timestamp across a request's linked
 * ticket, submission status changes, and initial submission time.
 *
 * Returns the candidate with the largest valid epoch time, or the first non-null
 * candidate if none parse as valid dates (so date formatters still surface the
 * unknown-date label), or null when all candidates are absent/redacted.
 */
export function resolveRequestLastUpdated(
  row: RequestLastUpdatedCandidates
): Date | string | null {
  const candidates = [row.ticket_updated_at, row.updated_at, row.submitted_at].filter(
    (value): value is Date | string => value !== undefined && value !== null
  );
  if (candidates.length === 0) return null;

  let latest: Date | string | null = null;
  let latestTime = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const time = new Date(candidate).getTime();
    if (!Number.isNaN(time) && time > latestTime) {
      latest = candidate;
      latestTime = time;
    }
  }

  return latest ?? candidates[0];
}

/**
 * Returns true when `updatedAt` is strictly later than `submittedAt` (or when
 * `submittedAt` is absent/redacted so a visible update timestamp is still shown).
 */
export function isRequestUpdatedAfterSubmission(
  updatedAt: Date | string | null | undefined,
  submittedAt: Date | string | null | undefined
): boolean {
  if (updatedAt === undefined || updatedAt === null) return false;
  if (submittedAt === undefined || submittedAt === null) return true;
  const updatedMs = new Date(updatedAt).getTime();
  const submittedMs = new Date(submittedAt).getTime();
  if (Number.isNaN(updatedMs) || Number.isNaN(submittedMs)) {
    return updatedAt !== submittedAt;
  }
  return updatedMs > submittedMs;
}
