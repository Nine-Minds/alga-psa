/**
 * The ConnectWise PSA puller (FR41–FR48).
 *
 * ConnectWise is pulled over SQL, not its REST API: that is the route proven
 * end to end by a real export, and the form asks for every login input up
 * front so nothing has to be worked out by trial.
 *
 * The puller is a thin thing. The statements are constants in
 * `./statements.ts`, the streaming and the keyset batching are in `../sql.ts`,
 * and what is here is the order feeds are read in, the counts the review step
 * shows, and the closure rule: notes follow the tickets the options selected,
 * never their own dates.
 */
import { connectWiseFiles } from '@alga-psa/migration-connectors/recordTypeSelection';
import { connectwisePsaCsvDescriptor } from '@alga-psa/migration-connectors';
import {
  PullError,
  type MigrationPuller,
  type PullCheckFeed,
  type PullCheckResult,
  type PullContext,
  type PullFeedDescriptor,
  type PullFeedStored,
  type PullOptions,
  type PullResult,
  type PullSink,
  type ValidatedPullConnection,
} from '../framework';
import type { LookupFn } from '@alga-psa/core/net/safeFetch';
import {
  openPullSqlSession,
  readKeysetBatches,
  translateSqlFailure,
  type PullSqlConnectionSettings,
  type PullSqlOpener,
  type PullSqlRow,
  type PullSqlSession,
} from '../sql';
import {
  CONNECTWISE_BATCH_SIZE,
  CONNECTWISE_COLUMNS,
  CONNECTWISE_FEEDS,
  CONNECTWISE_STATEMENTS,
  boardsStatement,
  countStatement,
  pricedProductsStatement,
  selectedNotesStatement,
  selectedTimeEntriesStatement,
  selectedAttachmentsStatement,
  selectedTicketsStatement,
  type ConnectWiseFeedName,
} from './statements';

const recordTypes = connectwisePsaCsvDescriptor.recordTypes!;
const SOURCE_TYPE = 'connectwise-psa-csv';

/**
 * Every input a SQL Server login needs (FR41). Nothing here is guessed at
 * connection time: a wrong port or a database that needs TDS 8.0 is a form
 * field, not a failed pull the operator has to interpret.
 */
export const CONNECTWISE_FIELDS = [
  {
    name: 'host',
    kind: 'host' as const,
    labelKey: 'importExport.migration.pull.fields.connectwise.host',
    helpKey: 'importExport.migration.pull.fields.connectwise.hostHelp',
    required: true,
    maxLength: 255,
  },
  {
    name: 'port',
    kind: 'port' as const,
    labelKey: 'importExport.migration.pull.fields.connectwise.port',
    required: false,
    defaultValue: 1433,
  },
  {
    name: 'database',
    kind: 'text' as const,
    labelKey: 'importExport.migration.pull.fields.connectwise.database',
    helpKey: 'importExport.migration.pull.fields.connectwise.databaseHelp',
    required: true,
    maxLength: 128,
  },
  {
    name: 'username',
    kind: 'text' as const,
    labelKey: 'importExport.migration.pull.fields.connectwise.username',
    required: true,
    maxLength: 128,
  },
  {
    name: 'password',
    kind: 'secret' as const,
    labelKey: 'importExport.migration.pull.fields.connectwise.password',
    required: true,
    maxLength: 400,
  },
  {
    name: 'encryption',
    kind: 'select' as const,
    labelKey: 'importExport.migration.pull.fields.connectwise.encryption',
    helpKey: 'importExport.migration.pull.fields.connectwise.encryptionHelp',
    required: true,
    defaultValue: 'strict',
    choices: [
      { value: 'strict', labelKey: 'importExport.migration.pull.fields.connectwise.encryptionStrict' },
      { value: 'mandatory', labelKey: 'importExport.migration.pull.fields.connectwise.encryptionMandatory' },
    ],
  },
  {
    name: 'trustServerCertificate',
    kind: 'toggle' as const,
    labelKey: 'importExport.migration.pull.fields.connectwise.trustServerCertificate',
    helpKey: 'importExport.migration.pull.fields.connectwise.trustServerCertificateHelp',
    required: false,
    defaultValue: false,
  },
] as const;

/** The feeds, as the framework describes them: CSV, with the connector's names. */
export const CONNECTWISE_PULL_FEEDS: readonly PullFeedDescriptor[] = CONNECTWISE_FEEDS.map((feed) => ({
  feed: feed.feed,
  recordType: connectWiseFiles[feed.fileName],
  ...(feed.feed === 'Doc_Attach' ? { ampEntities: [] } : {}),
  ...(feed.feed === 'IV_Item' ? { ampEntities: ['products', 'catalog_prices'] } : {}),
  excludable: recordTypes.some(item => item.type === connectWiseFiles[feed.fileName] && !item.always),
  fileName: feed.fileName,
  format: 'csv' as const,
  columns: CONNECTWISE_COLUMNS[feed.feed],
  ...(feed.feed === 'SR_Service' ? { filteredBySince: true, filteredByBoards: true } : {}),
  ...(['SR_Detail', 'Time_Entry', 'Doc_Attach'].includes(feed.feed) ? { filteredBySince: true, filteredByBoards: true } : {}),
}));

export interface ConnectWisePullerDeps {
  /** Injected by tests; the default opens a real TDS session. */
  openSession?: PullSqlOpener;
  lookup?: LookupFn;
  batchSize?: number;
}

/** The connection, as the SQL client wants it. */
function settingsOf(connection: ValidatedPullConnection): PullSqlConnectionSettings {
  const values = connection.values;
  return {
    host: String(values.host),
    port: Number(values.port ?? 1433),
    database: String(values.database),
    username: String(values.username),
    password: String(values.password ?? ''),
    encryption: values.encryption === 'mandatory' ? 'mandatory' : 'strict',
    trustServerCertificate: values.trustServerCertificate === true,
  };
}

/** Board ids are integers in this schema; anything else is not a board. */
function boardIds(options: PullOptions): number[] {
  return [...(options.excludeBoards ?? [])]
    .map((board) => Number(board))
    .filter((board) => Number.isSafeInteger(board));
}

export function createConnectWisePuller(deps: ConnectWisePullerDeps = {}): MigrationPuller {
  const openSession = deps.openSession ?? openPullSqlSession;
  const batchSize = deps.batchSize ?? CONNECTWISE_BATCH_SIZE;

  const open = async (
    connection: ValidatedPullConnection,
    context: PullContext,
  ): Promise<PullSqlSession> => openSession({
    settings: settingsOf(connection),
    policy: context.outbound,
    lookup: deps.lookup,
  });

  return {
    sourceType: SOURCE_TYPE,
    fields: CONNECTWISE_FIELDS,
    feeds: CONNECTWISE_PULL_FEEDS,
    recordTypes,
    options: { since: true, excludeBoards: true, excludeRecordTypes: true, recordTypes },
    // A customer's database sits behind a firewall, so the operator has to
    // allow the address this pull leaves from (FR34a).
    needsOutboundAddresses: true,

    async check(connection, options, context): Promise<PullCheckResult> {
      const settings = settingsOf(connection);
      const session = await open(connection, context);
      const feeds: PullCheckFeed[] = [];
      /** The feed tables alone: `SR_Board` is not one of them (see below). */
      const unreadable: string[] = [];
      /** Reported with them, but never counted as one. */
      const unreadableExtras: string[] = [];
      try {
        const excluded = options.excludeRecordTypes ?? [];
        const boardChoices = excluded.includes('tickets') ? [] : await readBoards(session, options, unreadableExtras);
        const selection = { since: options.since, excludeBoards: boardIds(options) };
        const selected: Partial<Record<ConnectWiseFeedName, number | null>> = {
          SR_Service: excluded.includes('tickets') ? null : await session.count(selectedTicketsStatement(selection)).catch(() => null),
          SR_Detail: excluded.includes('ticket_comments') ? null : await session.count(selectedNotesStatement(selection)).catch(() => null),
          Time_Entry: excluded.includes('time_entries') ? null : await session.count(selectedTimeEntriesStatement(selection)).catch(() => null),
          Doc_Attach: excluded.includes('attachments') ? null : await session.count(selectedAttachmentsStatement(selection)).catch(() => null),
        };

        for (const feed of CONNECTWISE_FEEDS) {
          const total = await session.count(countStatement(feed.table)).catch((error: unknown) => {
            context.logger.warn('[pull:connectwise] table could not be counted', {
              table: feed.table, message: error instanceof Error ? error.message : String(error),
            });
            return null;
          });
          if (excluded.includes(connectWiseFiles[feed.fileName])) {
            feeds.push({ feed: feed.feed, fileName: feed.fileName, reachable: total !== null, atSource: total,
              selected: null, excluded: true });
            continue;
          }
          // A table that counts but whose columns this schema spells
          // differently would otherwise fail half way through the copy, so the
          // statement itself is run once, for one row (FR48).
          const readable = total === null
            ? false
            : await session
              .stream(CONNECTWISE_STATEMENTS[feed.feed]({
                lastKey: 0, batchSize: 1, excludeComments: excluded.includes('ticket_comments'),
              }), () => undefined)
              .then(() => true)
              .catch((error: unknown) => {
                context.logger.warn('[pull:connectwise] table could not be read', {
                  table: feed.table, message: error instanceof Error ? error.message : String(error),
                });
                return false;
              });
          if (!readable) unreadable.push(feed.table);
          feeds.push({
            feed: feed.feed,
            fileName: feed.fileName,
            reachable: readable,
            ...(feed.feed === 'IV_Item' && readable ? {
              projectedRows: { catalog_prices: await session.count(pricedProductsStatement).catch(() => null) },
            } : {}),
            atSource: total,
            // A count can succeed even when the export join (e.g. Member) fails.
            // A skipped feed contributes zero, whereas null falls back to atSource.
            selected: !readable && 'optional' in feed
              ? 0
              : feed.feed in selected ? selected[feed.feed] ?? null : total,
          });
        }
        // Neither optional tables nor the board picker establish core access.
        if (!CONNECTWISE_FEEDS.some(feed => !('optional' in feed) && !excluded.includes(connectWiseFiles[feed.fileName]) && !unreadable.includes(feed.table))) {
          throw new PullError('source_permission_missing',
            `This login can read none of the tables the import needs in ${settings.database}`,
            { address: session.address });
        }
        const reported = [...unreadable, ...unreadableExtras];
        return {
          feeds,
          ...(boardChoices.length > 0 ? { boards: boardChoices } : {}),
          ...(reported.length > 0 ? { unreadable: reported } : {}),
          address: session.address,
        };
      } catch (error) {
        throw translateSqlFailure(error, settings, session.address);
      } finally {
        await session.close().catch(() => undefined);
      }
    },

    async pull(connection, options, sink, context): Promise<PullResult> {
      const settings = settingsOf(connection);
      const checkpoint = (await context.checkpoints.load()) ?? { completedFeeds: [] };
      const completed = new Set(checkpoint.completedFeeds);
      const stored: PullFeedStored[] = [];
      const session = await open(connection, context);
      try {
        for (const feed of CONNECTWISE_PULL_FEEDS) {
          if (context.signal.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
          if (completed.has(feed.feed) || (feed.recordType && options.excludeRecordTypes?.includes(feed.recordType))) continue;
          const descriptor = CONNECTWISE_FEEDS.find((candidate) => candidate.feed === feed.feed)!;
          const resuming = checkpoint.feed === feed.feed;
          const firstPart = resuming ? (checkpoint.nextPart ?? 1) : 1;
          const receivedBefore = resuming ? (checkpoint.records ?? 0) : 0;
          if ('optional' in descriptor && !resuming) {
            try {
              await session.stream(CONNECTWISE_STATEMENTS[descriptor.feed]({ lastKey: 0, batchSize: 1 }), () => undefined);
            } catch (error) {
              const failure = translateSqlFailure(error, settings, session.address);
              if (failure.code !== 'source_feed_missing' && failure.code !== 'source_permission_missing') throw failure;
              context.logger.warn('[pull:connectwise] optional table unavailable', { table: descriptor.table });
              continue;
            }
          }
          const writer = await sink.openFeed(feed, firstPart);
          let parts = firstPart - 1;
          let received = receivedBefore;

          context.logger.info('[pull:connectwise] feed started', {
            feed: feed.feed, table: descriptor.table, resumeFrom: checkpoint.position ?? '0', part: firstPart,
          });
          const read = await readKeysetBatches({
            session,
            keyColumn: descriptor.key,
            batchSize,
            lastKey: resuming ? Number(checkpoint.position ?? 0) : 0,
            signal: context.signal,
            statement: ({ lastKey, batchSize: size }) => CONNECTWISE_STATEMENTS[feed.feed as ConnectWiseFeedName]({
              lastKey,
              batchSize: size,
              since: options.since,
              excludeBoards: boardIds(options),
              excludeComments: options.excludeRecordTypes?.includes('ticket_comments'),
            }),
            onBatch: async (rows, lastKey) => {
              const result = await writer.write(rows as PullSqlRow[] as Record<string, unknown>[]);
              const storedRecords = receivedBefore + result.storedRecords;
              // Received is every row the query has handed over, stored or
              // still in the open part; the checkpoint counts only the stored.
              received = storedRecords + result.bufferedRecords;
              if (result.flushedPart !== null) {
                parts = result.flushedPart;
                // Only a flushed part moves the position: the last key of a
                // batch that is still buffered would lose it to a restart.
                await context.checkpoints.save({
                  completedFeeds: [...completed],
                  feed: feed.feed,
                  nextPart: parts + 1,
                  position: String(lastKey),
                  records: storedRecords,
                  address: session.address,
                });
              }
              await context.onProgress({
                feed: feed.feed, fileName: feed.fileName, atSource: null, selected: null,
                received, parts, state: 'pulling',
              });
            },
          });

          const feedStored = await writer.close();
          const total = receivedBefore + feedStored.records;
          const storedParts = Math.max(feedStored.parts + (firstPart - 1), parts);
          stored.push({ ...feedStored, records: total, parts: storedParts });
          completed.add(feed.feed);
          await context.checkpoints.save({ completedFeeds: [...completed], address: session.address });
          await context.onProgress({
            feed: feed.feed, fileName: feed.fileName, atSource: null, selected: null,
            received: total, parts: storedParts, state: 'stored',
          });
          context.logger.info('[pull:connectwise] feed stored', {
            feed: feed.feed, records: total, parts: storedParts, lastKey: read.lastKey,
          });
        }
        return { feeds: stored, address: session.address };
      } catch (error) {
        throw translateSqlFailure(error, settings, session.address);
      } finally {
        await session.close().catch(() => undefined);
      }
    },
  };
}

/** The boards and their ticket counts, or nothing when they cannot be read. */
async function readBoards(
  session: PullSqlSession,
  options: PullOptions,
  unreadable: string[],
): Promise<Array<{ id: string; name: string; tickets: number }>> {
  const boards: Array<{ id: string; name: string; tickets: number }> = [];
  try {
    await session.stream(boardsStatement({ since: options.since }), (row) => {
      boards.push({
        id: String(row.id ?? ''),
        name: String(row.name ?? ''),
        tickets: Number(row.tickets ?? 0),
      });
    });
  } catch {
    // Without the board list the operator simply cannot exclude one; the rest
    // of the check still stands.
    unreadable.push('SR_Board');
    return [];
  }
  return boards.filter((board) => board.id.length > 0);
}

export const connectWisePuller = createConnectWisePuller();
