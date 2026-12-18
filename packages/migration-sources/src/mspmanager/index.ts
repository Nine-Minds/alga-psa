/**
 * The N-able MSP Manager puller (FR36–FR40).
 *
 * Moved here from `packages/migration-cli/src/mspmanagerPull.ts`, which could
 * only be run from a developer's terminal. The rules it was written to keep are
 * the same ones the framework now keeps for every source: `GET` only, paging
 * followed to the end, credentials only ever a request header, paging links
 * held inside the service root.
 *
 * What is new: `since`, counts without downloading, parts instead of one buffer
 * per feed, and a checkpoint after each stored part so a four-hour pull of a
 * large account survives a worker restart.
 */
import { mspManagerODataDescriptor } from '@alga-psa/migration-connectors';
import {
  PullError,
  type MigrationPuller,
  type PullCheckFeed,
  type PullCheckResult,
  type PullContext,
  type PullFeedDescriptor,
  type PullFeedProgress,
  type PullFeedStored,
  type PullOptions,
  type PullResult,
  type PullSink,
  type ValidatedPullConnection,
} from '../framework';
import { PullHttpClient, type PullHttpAuth } from '../http';
import type { PullOutboundPolicy, PullRequestFn } from '../transport';
import type { LookupFn } from '@alga-psa/core/net/safeFetch';
import {
  MSPMANAGER_DEFAULT_BASE_URL,
  MSPMANAGER_MAX_PAGES_PER_FEED,
  MSPMANAGER_PAGE_SIZE,
  MSPMANAGER_PULL_FEEDS,
  MSPMANAGER_TICKET_DATE_COLUMNS,
  MSPMANAGER_TICKET_REFERENCE,
} from './feeds';

const recordTypes = mspManagerODataDescriptor.recordTypes!;
const SOURCE_TYPE = 'mspmanager-odata';

/** What the dialog asks for. An API key, or a user name and password. */
export const MSPMANAGER_FIELDS = [
  {
    name: 'baseUrl',
    kind: 'text' as const,
    labelKey: 'importExport.migration.pull.fields.mspmanager.baseUrl',
    helpKey: 'importExport.migration.pull.fields.mspmanager.baseUrlHelp',
    required: false,
    defaultValue: MSPMANAGER_DEFAULT_BASE_URL,
    maxLength: 200,
  },
  {
    name: 'apiKey',
    kind: 'secret' as const,
    labelKey: 'importExport.migration.pull.fields.mspmanager.apiKey',
    helpKey: 'importExport.migration.pull.fields.mspmanager.apiKeyHelp',
    required: true,
    requiredUnless: ['username', 'password'],
    maxLength: 400,
  },
  {
    name: 'username',
    kind: 'text' as const,
    labelKey: 'importExport.migration.pull.fields.mspmanager.username',
    required: false,
    maxLength: 200,
  },
  {
    name: 'password',
    kind: 'secret' as const,
    labelKey: 'importExport.migration.pull.fields.mspmanager.password',
    required: false,
    maxLength: 400,
  },
] as const;

export interface MspManagerPullerDeps {
  request?: PullRequestFn;
  lookup?: LookupFn;
  outbound?: PullOutboundPolicy;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
}

interface ODataPage {
  value?: unknown;
  '@odata.nextLink'?: unknown;
  '@odata.count'?: unknown;
}

/** An OData literal date-time, which is what `$filter ge` needs. */
function odataTimestamp(since: string): string {
  const parsed = new Date(since);
  if (Number.isNaN(parsed.getTime())) throw new PullError('source_pull_failed', `"${since}" is not a date`);
  return parsed.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** `CreatedDate ge … or UpdatedDate ge …`, the filter `since` means (FR38). */
function ticketSinceFilter(since: string): string {
  const stamp = odataTimestamp(since);
  return MSPMANAGER_TICKET_DATE_COLUMNS.map((column) => `${column} ge ${stamp}`).join(' or ');
}

const optionalFeeds = new Set(['ServiceItems', 'ServiceItemRates', 'TicketTimeEntriesView', 'TicketsAttachments']);

// ServiceItemRates is a collection navigation property in the public OData
// schema. Page the parents and store the expanded records as a separate feed.
function firstPageUrl(client: PullHttpClient, feed: PullFeedDescriptor, pageSize: number, skip: number, filter: string | null): string {
  const query = [`$top=${pageSize}`, `$skip=${skip}`];
  if (filter) query.push(`$filter=${encodeURIComponent(filter)}`);
  if (feed.feed === 'ServiceItemRates') return `${client.baseUrl}/ServiceItems?${query.join('&')}&$expand=ServiceItemRates`;
  return `${client.baseUrl}/${feed.feed}?${query.join('&')}`;
}

function records(page: ODataPage, feed: string): Record<string, unknown>[] {
  if (!Array.isArray(page?.value)) {
    throw new PullError('source_feed_missing', `MSP Manager feed ${feed} did not return an OData "value" array`);
  }
  return page.value as Record<string, unknown>[];
}

export function createMspManagerPuller(deps: MspManagerPullerDeps = {}): MigrationPuller {
  const pageSize = deps.pageSize ?? MSPMANAGER_PAGE_SIZE;

  const client = (connection: ValidatedPullConnection, context: PullContext): PullHttpClient => new PullHttpClient({
    baseUrl: String(connection.values.baseUrl ?? MSPMANAGER_DEFAULT_BASE_URL),
    auth: authOf(connection),
    request: deps.request,
    lookup: deps.lookup,
    // The installation's policy arrives with the attempt (FR33/FR34e); the
    // dependency is the test's and the CLI's way in.
    outbound: context.outbound ?? deps.outbound,
    sleep: deps.sleep,
  });

  /**
   * `$count` per feed, with the option filter applied, so the review step can
   * show what the source holds and what the options select without downloading
   * a record (FR3/FR37).
   */
  const countFeed = async (
    http: PullHttpClient,
    feed: PullFeedDescriptor,
    filter: string | null,
    signal: AbortSignal,
  ): Promise<number | null> => {
    if (feed.feed === 'ServiceItemRates') {
      const page = await http.getJson<ODataPage>(firstPageUrl(http, feed, 1, 0, null), signal);
      const [item] = records(page, feed.feed);
      if (item && !Array.isArray(item.ServiceItemRates)) throw new PullError('source_feed_missing', 'ServiceItemRates expansion unavailable');
      return item ? null : 0;
    }
    const query = [`$top=1`, '$count=true'];
    if (filter) query.push(`$filter=${encodeURIComponent(filter)}`);
    const page = await http.getJson<ODataPage>(`${http.baseUrl}/${feed.feed}?${query.join('&')}`, signal);
    const inline = Number(page['@odata.count']);
    if (Number.isFinite(inline)) return inline;
    // A service that ignores `$count=true` may still answer the dedicated
    // endpoint, which returns a bare number as text.
    try {
      const text = await http.getText(
        `${http.baseUrl}/${feed.feed}/$count${filter ? `?$filter=${encodeURIComponent(filter)}` : ''}`,
        signal,
      );
      const parsed = Number(text.trim());
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      // Counting is a courtesy; a feed that cannot be counted still pulls.
      return null;
    }
  };

  /**
   * The ids `since` selects, without storing anything. Only used when a resumed
   * pull has to rebuild the ticket set the comment feeds filter on: the ticket
   * feed itself is already stored, and the sink cannot be read back.
   */
  const selectedTicketIds = async (
    http: PullHttpClient,
    since: string | null,
    context: PullContext,
  ): Promise<Set<string>> => {
    const ids = new Set<string>();
    const filter = since ? `&$filter=${encodeURIComponent(ticketSinceFilter(since))}` : '';
    const page = (skip: number): string =>
      `${http.baseUrl}/TicketsView?$top=${pageSize}&$skip=${skip}&$select=TicketId${filter}`;
    let url: string | null = page(0);
    let seen = 0;
    while (url) {
      const body = await http.getJson<ODataPage>(url, context.signal);
      const batch = records(body, 'TicketsView');
      for (const record of batch) {
        const id = record.TicketId;
        if (typeof id === 'string' || typeof id === 'number') ids.add(String(id));
      }
      seen += batch.length;
      const nextLink = typeof body['@odata.nextLink'] === 'string' ? body['@odata.nextLink'] : null;
      if (nextLink) url = http.resolve(nextLink);
      else if (batch.length === pageSize) url = page(seen);
      else url = null;
    }
    context.logger.info('[pull:mspmanager] rebuilt the selected ticket set after a resume', { tickets: ids.size });
    return ids;
  };

  const puller: MigrationPuller = {
    sourceType: SOURCE_TYPE,
    fields: MSPMANAGER_FIELDS,
    feeds: MSPMANAGER_PULL_FEEDS,
    // The API has no board concept, so there is nothing to exclude.
    recordTypes,
    options: { since: true, excludeBoards: false, excludeRecordTypes: true, recordTypes },

    async check(connection, options, context): Promise<PullCheckResult> {
      const http = client(connection, context);
      const feeds: PullCheckFeed[] = [];
      const unreadable: string[] = [];
      for (const feed of MSPMANAGER_PULL_FEEDS) {
        if (feed.recordType && options.excludeRecordTypes?.includes(feed.recordType)) {
          // No count endpoint exists for expanded rates. Never fetch a sample row for an exclusion.
          const total = feed.feed === 'ServiceItemRates' ? null : await http
            .getText(`${http.baseUrl}/${feed.feed}/$count`, context.signal)
            .then(text => /^\d+$/.test(text.trim()) ? Number(text) : null).catch(() => null);
          feeds.push({ feed: feed.feed, fileName: feed.fileName, reachable: total !== null, atSource: total,
            selected: null, excluded: true });
          continue;
        }
        const filter = options.since && feed.feed === 'TicketsView' ? ticketSinceFilter(options.since) : null;
        try {
          const total = await countFeed(http, feed, null, context.signal);
          const selected = filter === null ? total : await countFeed(http, feed, filter, context.signal);
          feeds.push({
            feed: feed.feed,
            fileName: feed.fileName,
            reachable: true,
            atSource: total,
            // Time and attachments always follow the exported tickets. Notes
            // and responses only do so when the ticket date filter is active.
            selected: feed.filteredBySince && feed.feed !== 'TicketsView' && (options.since || optionalFeeds.has(feed.feed))
              ? null : selected,
          });
        } catch (error) {
          // Keep review reachable for saved connections. A denied feed can
          // be excluded there, but still fails the pull if left selected.
          if (error instanceof PullError && (error.code === 'source_auth_failed' ||
            (error.code === 'source_permission_missing' && !feed.excludable))) {
            throw error;
          }
          const message = error instanceof Error ? error.message : String(error);
          context.logger.warn('[pull:mspmanager] feed could not be counted', { feed: feed.feed, message });
          unreadable.push(feed.feed);
          feeds.push({ feed: feed.feed, fileName: feed.fileName, reachable: false, atSource: null, selected: null, message });
        }
      }
      if (!feeds.some(feed => !feed.excluded && feed.reachable && !optionalFeeds.has(feed.feed))) {
        throw new PullError('source_unreachable', 'None of the required MSP Manager feeds could be read with this connection');
      }
      return { feeds, unreadable };
    },

    async pull(connection, options, sink, context): Promise<PullResult> {
      const http = client(connection, context);
      const checkpoint = (await context.checkpoints.load()) ?? { completedFeeds: [] };
      const completed = new Set(checkpoint.completedFeeds);
      const stored: PullFeedStored[] = [];
      /**
       * The tickets `since` selected. The comment feeds are filtered against
       * this set rather than their own dates (FR11). Ids only — a GUID per
       * selected ticket — so memory stays flat in the size of the comments,
       * which is the feed that is actually large.
       */
      let selectedTickets: Set<string> | null = null;
      /**
       * Whether that set holds *every* selected ticket. A pass over
       * `TicketsView` that started at part one collects them all; one that
       * resumed mid-feed collects only the tickets after the checkpoint, and
       * filtering comments against that would silently drop the comments of
       * every ticket stored before the interruption while keeping the tickets
       * themselves. Incomplete means rebuild before a comment feed is filtered.
       */
      let selectedTicketsComplete = false;

      for (const feed of MSPMANAGER_PULL_FEEDS) {
        if (context.signal.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
        if (completed.has(feed.feed) || (feed.recordType && options.excludeRecordTypes?.includes(feed.recordType))) continue;

        const filter = options.since && feed.feed === 'TicketsView' ? ticketSinceFilter(options.since) : null;
        const resuming = checkpoint.feed === feed.feed;
        const firstPart = resuming ? (checkpoint.nextPart ?? 1) : 1;
        const receivedBefore = resuming ? (checkpoint.records ?? 0) : 0;
        let skip = resuming ? Number(checkpoint.position ?? 0) : 0;
        let first: ODataPage | undefined;
        if (!resuming && optionalFeeds.has(feed.feed)) {
          try {
            first = await http.getJson<ODataPage>(firstPageUrl(http, feed, pageSize, skip, filter), context.signal);
            if (feed.feed === 'ServiceItemRates' && records(first, feed.feed).some(row => !Array.isArray(row.ServiceItemRates))) {
              throw new PullError('source_feed_missing', 'ServiceItemRates expansion unavailable');
            }
          } catch (error) {
            if (!(error instanceof PullError)) throw error;
            // Some OData installations expose the parent but disallow $expand.
            const unsupportedExpansion = feed.feed === 'ServiceItemRates' && error.httpStatus === 400;
            if (!unsupportedExpansion && error.code !== 'source_feed_missing' && error.code !== 'source_permission_missing') throw error;
            context.logger.warn('[pull:mspmanager] optional feed unavailable', { feed: feed.feed });
            continue;
          }
        }
        // Full comment exports need no extra ticket-id pass on resume. Time
        // entries and file exclusions always follow the exported tickets.
        const followsTickets = feed.filteredBySince && feed.feed !== 'TicketsView'
          && (options.since || optionalFeeds.has(feed.feed));
        if (followsTickets && !selectedTicketsComplete) {
          // Either the ticket feed was already stored by an earlier attempt, or
          // this attempt resumed inside it and saw only its tail. Both leave an
          // incomplete set, so it is rebuilt from the source; ids alone are a
          // fraction of the ticket rows.
          selectedTickets = await selectedTicketIds(http, options.since ?? null, context);
          selectedTicketsComplete = true;
        }

        const writer = await sink.openFeed(feed, firstPart);
        let pages = 0;
        let received = receivedBefore;
        let parts = firstPart - 1;
        let url: string | null = firstPageUrl(http, feed, pageSize, skip, filter);
        let pendingSkip = skip;

        context.logger.info('[pull:mspmanager] feed started', { feed: feed.feed, resumeFrom: skip, part: firstPart });
        while (url) {
          if (context.signal.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
          if (++pages > MSPMANAGER_MAX_PAGES_PER_FEED) {
            throw new PullError('source_pull_failed', `Feed ${feed.feed} did not finish paging after ${MSPMANAGER_MAX_PAGES_PER_FEED} pages`);
          }
          const page: ODataPage = first ?? await http.getJson<ODataPage>(url, context.signal);
          first = undefined;
          const batch = records(page, feed.feed);
          pendingSkip += batch.length;
          if (feed.feed === 'TicketsView') {
            selectedTickets ??= new Set<string>();
            for (const record of batch) {
              const id = record.TicketId;
              if (typeof id === 'string' || typeof id === 'number') selectedTickets.add(String(id));
            }
          }
          const keep = followsTickets && selectedTickets
            ? batch.filter((record) => {
              const id = record[MSPMANAGER_TICKET_REFERENCE];
              return (typeof id === 'string' || typeof id === 'number') && selectedTickets!.has(String(id));
            })
            : batch;
          // Finish every expanded collection before advancing the parent checkpoint.
          const output = feed.feed === 'ServiceItemRates' ? [] : keep;
          if (feed.feed === 'ServiceItemRates') {
            for (const item of keep) {
              output.push(...records({ value: item.ServiceItemRates }, feed.feed));
              let next = item['ServiceItemRates@odata.nextLink'];
              while (typeof next === 'string' && next) {
                if (++pages > MSPMANAGER_MAX_PAGES_PER_FEED) {
                  throw new PullError('source_pull_failed', 'ServiceItemRates did not finish paging');
                }
                const rates = await http.getJson<ODataPage>(http.resolve(next), context.signal);
                output.push(...records(rates, feed.feed));
                next = rates['@odata.nextLink'];
              }
            }
          }
          const result = await writer.write(output);
          const storedRecords = receivedBefore + result.storedRecords;
          // Received is what the source has handed over, stored or still in the
          // open part; the checkpoint below counts only what is stored.
          received = storedRecords + result.bufferedRecords;
          if (result.flushedPart !== null) {
            parts = result.flushedPart;
            // Only a flushed part may move the checkpoint: a position past
            // buffered records would lose them to a restart (FR24).
            skip = pendingSkip;
            await context.checkpoints.save({
              completedFeeds: [...completed],
              feed: feed.feed,
              nextPart: parts + 1,
              position: String(skip),
              records: storedRecords,
            });
          }
          await context.onProgress(progressOf(feed, received, parts, 'pulling'));

          const nextLink = typeof page['@odata.nextLink'] === 'string' ? page['@odata.nextLink'] : null;
          if (nextLink) url = http.resolve(nextLink);
          else if (batch.length === pageSize) url = firstPageUrl(http, feed, pageSize, pendingSkip, filter);
          else url = null;
        }

        const feedStored = await writer.close();
        // The writer's own count is the authority: the last part is flushed by
        // `close`, so records only buffered a moment ago are stored by now.
        const total = receivedBefore + feedStored.records;
        const storedParts = Math.max(feedStored.parts + (firstPart - 1), parts);
        stored.push({ ...feedStored, records: total, parts: storedParts });
        // A ticket pass that began at the first page saw every selected ticket,
        // so the comment feeds can be filtered against what it collected. A
        // resumed one did not, and says so.
        if (feed.feed === 'TicketsView' && !resuming) selectedTicketsComplete = true;
        completed.add(feed.feed);
        await context.checkpoints.save({ completedFeeds: [...completed] });
        await context.onProgress(progressOf(feed, total, storedParts, 'stored'));
        context.logger.info('[pull:mspmanager] feed stored', {
          feed: feed.feed, records: total, parts: storedParts, pages,
        });
      }

      return { feeds: stored };
    },
  };
  return puller;
}

function progressOf(
  feed: PullFeedDescriptor,
  received: number,
  parts: number,
  state: PullFeedProgress['state'],
): PullFeedProgress {
  return { feed: feed.feed, fileName: feed.fileName, atSource: null, selected: null, received, parts, state };
}

/** The credential, as the API accepts it. API key first, Basic as N-able documents. */
function authOf(connection: ValidatedPullConnection): PullHttpAuth {
  const apiKey = connection.values.apiKey;
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    return { kind: 'apiKey', header: 'X-API-Key', apiKey };
  }
  const username = connection.values.username;
  const password = connection.values.password;
  if (typeof username === 'string' && typeof password === 'string' && username && password) {
    return { kind: 'basic', username, password };
  }
  throw new PullError('source_auth_failed', 'This connection has neither an API key nor a user name and password');
}

export const mspManagerPuller = createMspManagerPuller();
