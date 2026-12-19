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
  MigrationPullNarrowing,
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

/** The options a feed's descriptor says can make its selection smaller. */
function narrowingFor(descriptor: PullFeedDescriptor | undefined): MigrationPullNarrowing[] {
  if (!descriptor) return [];
  return [
    ...(descriptor.excludable ? ['excludeRecordTypes' as const] : []),
    ...(descriptor.filteredBySince ? ['since' as const] : []),
    ...(descriptor.filteredByBoards ? ['excludeBoards' as const] : []),
  ];
}

/** A deployment may have added feeds since the operator reviewed this job. */
export function matchesReviewedFeeds(progress: MigrationPullProgress | null, descriptors: readonly PullFeedDescriptor[]) {
  if (!Array.isArray(progress?.feeds) || progress.feeds.length !== descriptors.length) return false;
  const reviewed = new Map(progress.feeds.map(feed => [feed.feed, feed.fileName]));
  return descriptors.every(feed => reviewed.get(feed.feed) === feed.fileName);
}

// Older reviews stored [] or only date/board options. Refresh the advice
// from current capabilities while preserving the counts and limits reviewed.
export function withReviewGuidance(progress: MigrationPullProgress | null, descriptors: readonly PullFeedDescriptor[]) {
  const limits = progress?.limits;
  if (!progress || !limits?.breaches.length || !descriptors.length) return progress;
  // Use the same contributing rows as the check. Empty and estimated
  // feeds cannot reduce a breach based on confirmed selections.
  const current = pullLimitBreaches(progress.feeds, limits, descriptors);
  const breaches = limits.breaches.map(breach => {
    const match = current.find(item => item.scope === breach.scope && item.feed === breach.feed
      && item.basis === (breach.basis ?? 'selected'));
    return match ? { ...breach, narrowedBy: match.narrowedBy } : breach;
  });
  return { ...progress, limits: { ...limits, breaches } };
}

/** Count AMP entity rows, which can combine feeds or split one feed across tables. */
export function pullLimitBreaches(
  feeds: readonly MigrationPullFeedStatus[],
  limits: PullRowLimits = pullRowLimits(),
  descriptors: readonly PullFeedDescriptor[] = [],
): MigrationPullLimitBreach[] {
  const described = new Map(descriptors.map(descriptor => [descriptor.feed, descriptor]));
  type Contribution = { feed: string; exact: number; possible: number };
  const contributions = new Map<string, Contribution[]>();
  for (const feed of feeds) {
    if (feed.state === 'excluded') continue;
    const descriptor = described.get(feed.feed);
    const entities = descriptor?.ampEntities ?? [descriptor?.recordType ?? feed.recordType ?? feed.feed];
    for (const [index, entity] of entities.entries()) {
      const count = index === 0 ? feed.selected : feed.projectedRows?.[entity];
      const possible = count ?? feed.selected ?? feed.atSource;
      if (possible == null || possible === 0) continue;
      const rows = contributions.get(entity) ?? [];
      rows.push({ feed: feed.feed, exact: count ?? 0, possible });
      contributions.set(entity, rows);
    }
  }

  const breaches: MigrationPullLimitBreach[] = [];
  const tables = [...contributions.values()];
  // A known subtotal above the limit is already conclusive, even if a
  // different feed is only an estimate. Otherwise warn on the upper bound.
  function compare(scope: 'entity' | 'package', rows: Contribution[]) {
    const limit = scope === 'entity' ? limits.rowsPerEntity : limits.rowsPerPackage;
    const exact = rows.reduce((sum, row) => sum + row.exact, 0);
    const basis = exact > limit ? 'selected' : 'atSource';
    const selected = basis === 'selected' ? exact : rows.reduce((sum, row) => sum + row.possible, 0);
    if (selected <= limit) return;
    const sources = rows.filter(row => basis === 'atSource' || row.exact > 0).map(row => row.feed);
    breaches.push({
      scope, selected, limit, basis,
      ...(scope === 'entity' ? { feed: sources.join(' + ') } : {}),
      narrowedBy: [...new Set(sources.flatMap(feed => narrowingFor(described.get(feed))))],
    });
  }
  for (const rows of tables) compare('entity', rows);
  compare('package', tables.flat());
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
      recordType: feed.recordType,
      ...(found?.projectedRows ? { projectedRows: found.projectedRows } : {}),
      fileName: feed.fileName,
      // An excluded feed may only support inline counts, which would fetch a
      // row. Keep the last known total without reusing it for a live selection.
      atSource: found?.atSource ?? (found?.excluded ? earlier?.atSource : null) ?? null,
      selected: found?.selected ?? null,
      // A recount never forgets what a pull already received.
      received: earlier?.received ?? 0,
      parts: earlier?.parts ?? 0,
      state: found?.excluded ? 'excluded' : earlier?.state === 'stored' ? 'stored' : (found && !found.reachable ? 'failed' : 'pending'),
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
    boards: check.boards,
    unreadable: check.unreadable,
    ...(check.address ? { addresses: [check.address] } : {}),
    limits: { ...limits, breaches: pullLimitBreaches(statuses, limits, feeds) },
  };
}

/**
 * The breaches that refuse a start: the ones on a number the source counted.
 * An upper-bound breach is a warning, because nothing the operator can choose
 * here would ever clear it (see `pullLimitBreaches`).
 */
export function pullBlockingBreaches(
  progress: MigrationPullProgress | null,
): MigrationPullLimitBreach[] {
  return (progress?.limits?.breaches ?? []).filter((breach) => (breach.basis ?? 'selected') === 'selected');
}

/** True when the selection cannot be converted and the pull must not start. */
export function isPullOverLimit(progress: MigrationPullProgress | null): boolean {
  return pullBlockingBreaches(progress).length > 0;
}

// Keep exclusions outside the outcome totals. There are no staged rows to
// count or resolve. MSP Manager rates are children of the counted agreements.
export function operatorExclusions(types: readonly string[], progress: MigrationPullProgress | null) {
  return types.map(type => {
    const feeds = progress?.feeds?.filter(feed => feed.recordType === type && feed.feed !== 'ServiceItemRates') ?? [];
    const atSource = feeds.length && feeds.every(feed => feed.atSource != null)
      ? feeds.reduce((sum, feed) => sum + feed.atSource!, 0) : null;
    return { type, atSource };
  });
}
