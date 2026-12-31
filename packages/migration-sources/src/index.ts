/**
 * `@alga-psa/migration-sources` — the pullers, and the registry the job and the
 * CLI look a source up in.
 *
 * Importing this module registers every shipped puller: a new source is a new
 * directory under `src/` and one line below, and nothing else *in this package*
 * learns its name.
 *
 * It is not the only line a new source needs — the source-type list, the
 * dialog's source menu and conversion's file validator each take one too. See
 * docs/reference/amp/adding-a-source.md for the whole checklist.
 */
export * from './framework';
export { PullHttpClient, translateHttpFailure, type PullHttpAuth, type PullHttpClientOptions } from './http';
export {
  firstAddressIn,
  lookupOutboundAddress,
  openProxyTunnel,
  pullOutboundRequest,
  resolvePullAddress,
  resolvePullTarget,
  safeProxyHost,
  translateProxyFailure,
  type PullRequestFn,
  type PullTarget,
} from './transport';
export {
  openPullSqlSession,
  pullSqlDriverConfig,
  readKeysetBatches,
  translateSqlFailure,
  type KeysetReadOptions,
  type PullSqlConnectionSettings,
  type PullSqlEncryption,
  type PullSqlOpener,
  type PullSqlParameter,
  type PullSqlRow,
  type PullSqlSession,
  type PullSqlSessionOptions,
  type PullSqlStatement,
} from './sql';
export { DirectoryPullSink } from './sinks/directorySink';
export { MemoryPullSink, type MemoryPullPart } from './sinks/memorySink';
export {
  MSPMANAGER_DEFAULT_BASE_URL,
  MSPMANAGER_PAGE_SIZE,
  MSPMANAGER_PULL_FEEDS,
} from './mspmanager/feeds';
export { createMspManagerPuller, mspManagerPuller, MSPMANAGER_FIELDS } from './mspmanager/index';
export {
  CONNECTWISE_BATCH_SIZE,
  CONNECTWISE_COLUMNS,
  CONNECTWISE_FEEDS,
  CONNECTWISE_STATEMENTS,
  boardsStatement,
  countStatement,
  selectedNotesStatement,
  selectedTicketsStatement,
  type ConnectWiseFeedName,
  type ConnectWiseStatementOptions,
} from './connectwise/statements';
export {
  createConnectWisePuller,
  connectWisePuller,
  CONNECTWISE_FIELDS,
  CONNECTWISE_PULL_FEEDS,
} from './connectwise/index';
export { createHaloPsaPuller, haloPsaPuller, haloPsaTokenUrl, HALOPSA_FIELDS } from './halopsa/index';
export { HALOPSA_PULL_FEEDS } from './halopsa/feeds';

import { registerPuller } from './framework';
import { mspManagerPuller } from './mspmanager/index';
import { connectWisePuller } from './connectwise/index';
import { haloPsaPuller } from './halopsa/index';

let registered = false;

/**
 * Register the shipped pullers. Idempotent, and called on import so a caller
 * only has to import this package to have every source available.
 */
export function registerBuiltInPullers(): void {
  if (registered) return;
  registered = true;
  registerPuller(mspManagerPuller);
  registerPuller(connectWisePuller);
  registerPuller(haloPsaPuller);
}

registerBuiltInPullers();
