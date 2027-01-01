/**
 * The one rule that makes a resumed pull safe: the job row's checkpoint and its
 * list of stored parts are two halves of one fact.
 *
 * A checkpoint says "feed X is complete" or "resume feed Y at part N". Both
 * statements are claims about objects in storage, and they are only true if the
 * row also *names* every one of those objects — a feed's parts are what
 * `migration_prepare` assembles, so a part the row does not name is a part the
 * import will not read. The handler writes both halves in one update; this
 * module is what reads them back and says whether they still agree.
 *
 * Two callers, one question:
 *
 *  - before completion, so an incomplete set is never handed to conversion;
 *  - before **Try again**, so a row whose parts were swept restarts from the
 *    check instead of resuming into objects that are gone.
 */
import type {
  MigrationPullProgress,
  MigrationPullStoredPart,
} from './types';

/** A feed whose stored parts are not all recorded, and which ones are missing. */
export interface PullPartGap {
  feed: string;
  fileName: string;
  /** Parts the row claims to hold for this feed. */
  expected: number;
  /** Part numbers it does not name, in order. */
  missing: number[];
}

/** One feed's claim: this many parts, under this file name. */
export interface PullFeedPartClaim {
  feed: string;
  fileName: string;
  parts: number;
}

/**
 * Which of `claims` the recorded `parts` do not cover. A feed claiming N parts
 * needs parts 1…N: the series is what assembly concatenates, so a hole in it is
 * a hole in the feed, and the last part alone is not enough.
 */
export function missingStoredParts(
  claims: readonly PullFeedPartClaim[],
  parts: readonly MigrationPullStoredPart[],
): PullPartGap[] {
  const gaps: PullPartGap[] = [];
  for (const claim of claims) {
    if (claim.parts <= 0) continue;
    const stored = new Set(
      parts
        .filter((part) => part.fileName === claim.fileName && typeof part.fileId === 'string' && part.fileId.length > 0)
        .map((part) => part.part),
    );
    const missing: number[] = [];
    for (let part = 1; part <= claim.parts; part += 1) {
      if (!stored.has(part)) missing.push(part);
    }
    if (missing.length > 0) {
      gaps.push({ feed: claim.feed, fileName: claim.fileName, expected: claim.parts, missing });
    }
  }
  return gaps;
}

/** A one-line summary of the gaps, for a failure the operator reads. */
export function describePullPartGaps(gaps: readonly PullPartGap[]): string {
  return gaps
    .map((gap) => `${gap.feed} (${gap.missing.length} of ${gap.expected} parts missing)`)
    .join(', ');
}

/**
 * What the row claims to hold: every feed it reports stored, plus the parts
 * already written for the feed the checkpoint is inside.
 *
 * The in-progress feed's claim is `nextPart - 1`, because only a flushed part
 * advances the checkpoint — so a checkpoint pointing at part 5 is a claim to
 * hold parts one to four.
 */
export function pullPartClaims(progress: MigrationPullProgress | null | undefined): PullFeedPartClaim[] {
  const feeds = progress?.feeds ?? [];
  const checkpoint = progress?.checkpoint ?? null;
  const claims: PullFeedPartClaim[] = [];
  const completed = new Set(checkpoint?.completedFeeds ?? []);
  for (const feed of feeds) {
    if (!completed.has(feed.feed)) continue;
    if (!feed.parts || feed.parts <= 0) continue;
    claims.push({ feed: feed.feed, fileName: feed.fileName, parts: feed.parts });
  }
  if (checkpoint?.feed && (checkpoint.nextPart ?? 1) > 1) {
    const status = feeds.find((feed) => feed.feed === checkpoint.feed);
    claims.push({
      feed: checkpoint.feed,
      // A checkpoint inside a feed the status list has lost is unresumable by
      // construction: without the file name there is no part series to look for.
      fileName: status?.fileName ?? '',
      parts: (checkpoint.nextPart ?? 1) - 1,
    });
  }
  return claims;
}

/**
 * Which feeds of a finished pull the row can no longer name every part of.
 *
 * Empty for a healthy copy. Not empty means the file list handed to conversion
 * is short of a feed's parts — because an older build recorded them late, or
 * because the retention sweep has since reclaimed the bytes — and the import
 * would read a feed with a hole in it. Such a job must be pulled again, never
 * converted again.
 */
export function storedFeedPartGaps(progress: MigrationPullProgress | null | undefined): PullPartGap[] {
  const claims = (progress?.feeds ?? [])
    .filter((feed) => feed.state === 'stored' && (feed.parts ?? 0) > 0)
    .map((feed) => ({ feed: feed.feed, fileName: feed.fileName, parts: feed.parts }));
  return missingStoredParts(claims, progress?.storedParts ?? []);
}

/**
 * May this pull be resumed rather than started again?
 *
 * Only when the checkpoint *and* the objects it depends on are both there. A
 * checkpoint on its own — what the retention sweep leaves when it reclaims a
 * failed pull's bytes — resumes into feeds whose parts no longer exist, and the
 * import that followed would be missing everything the earlier attempt stored.
 */
export function pullResumeIsIntact(progress: MigrationPullProgress | null | undefined): boolean {
  const checkpoint = progress?.checkpoint;
  if (!checkpoint) return false;
  const parts = progress?.storedParts ?? [];
  if (parts.length === 0) return false;
  const claims = pullPartClaims(progress);
  if (claims.length === 0) return false;
  return missingStoredParts(claims, parts).length === 0;
}
