/**
 * The pause between `check` and `pull`: what the source holds, what the
 * options select, and whether the pipeline can convert it (FR26).
 *
 * The comparison exists because a pull has no size limit of its own but
 * conversion does. Copying for half a day and then refusing to convert the
 * result is the failure this prevents: the counts are known before a record is
 * fetched, so a selection that cannot be converted is stopped at the review
 * step with the limit, the count and the way under it.
 */
import { AMP_LIMITS } from '@alga-psa/migration-spec';
import type { PullCheckResult, PullFeedDescriptor } from '@alga-psa/migration-sources';
import type {
  MigrationPullFeedStatus,
  MigrationPullLimitBreach,
  MigrationPullProgress,
} from './types';

/** The limits a pull is compared with; the package's, not the pull's own. */
export interface PullRowLimits {
  rowsPerEntity: number;
  rowsPerPackage: number;
}

export function pullRowLimits(): PullRowLimits {
  return { rowsPerEntity: AMP_LIMITS.rowsPerEntity, rowsPerPackage: AMP_LIMITS.rowsPerPackage };
}

/**
 * Which feeds are over the per-entity limit, and whether the selection as a
 * whole is over the per-package one.
 *
 * A feed whose selection is not knowable before the pull (a comment feed under
 * a `since` date follows the tickets) counts at what the source holds: the
 * honest upper bound, and the only number that cannot let an unconvertible
 * selection through.
 */
export function pullLimitBreaches(
  feeds: readonly MigrationPullFeedStatus[],
  limits: PullRowLimits = pullRowLimits(),
): MigrationPullLimitBreach[] {
  const breaches: MigrationPullLimitBreach[] = [];
  let total = 0;
  for (const feed of feeds) {
    const selected = feed.selected ?? feed.atSource;
    if (selected === null || selected === undefined) continue;
    total += selected;
    if (selected > limits.rowsPerEntity) {
      breaches.push({ scope: 'entity', feed: feed.feed, selected, limit: limits.rowsPerEntity });
    }
  }
  if (total > limits.rowsPerPackage) {
    breaches.push({ scope: 'package', selected: total, limit: limits.rowsPerPackage });
  }
  return breaches;
}

/** The feed rows of a check, in the puller's own feed order. */
export function pullFeedStatuses(
  feeds: readonly PullFeedDescriptor[],
  check: PullCheckResult,
  previous: readonly MigrationPullFeedStatus[] = [],
): MigrationPullFeedStatus[] {
  const checked = new Map(check.feeds.map((feed) => [feed.feed, feed]));
  const before = new Map(previous.map((feed) => [feed.feed, feed]));
  return feeds.map((feed) => {
    const found = checked.get(feed.feed);
    const earlier = before.get(feed.feed);
    return {
      feed: feed.feed,
      fileName: feed.fileName,
      atSource: found?.atSource ?? null,
      selected: found?.selected ?? null,
      // A recount never forgets what a pull already received.
      received: earlier?.received ?? 0,
      parts: earlier?.parts ?? 0,
      state: earlier?.state === 'stored' ? 'stored' : (found && !found.reachable ? 'failed' : 'pending'),
      ...(found?.message ? { message: found.message } : {}),
    };
  });
}

/** The `pull_review` progress a finished check writes to the job row. */
export function pullReviewProgress(
  feeds: readonly PullFeedDescriptor[],
  check: PullCheckResult,
  previous: MigrationPullProgress | null,
  limits: PullRowLimits = pullRowLimits(),
): MigrationPullProgress {
  const statuses = pullFeedStatuses(feeds, check, previous?.feeds ?? []);
  return {
    ...(previous ?? {}),
    phase: 'review',
    feeds: statuses,
    ...(check.boards ? { boards: check.boards } : {}),
    ...(check.unreadable && check.unreadable.length > 0 ? { unreadable: check.unreadable } : {}),
    ...(check.address ? { addresses: [check.address] } : {}),
    limits: { ...limits, breaches: pullLimitBreaches(statuses, limits) },
  };
}

/** True when the selection cannot be converted and the pull must not start. */
export function isPullOverLimit(progress: MigrationPullProgress | null): boolean {
  return (progress?.limits?.breaches.length ?? 0) > 0;
}
