/**
 * `@alga-psa/migration-sources` — the pullers, and the registry the job and the
 * CLI look a source up in.
 *
 * Importing this module registers every shipped puller, which is the whole of
 * "adding a source is additive": a new source is a new directory under `src/`
 * and one line below. Nothing else in the product learns its name.
 *
 * See docs/reference/amp/adding-a-source.md for the checklist.
 */
export * from './framework';
export { PullHttpClient, translateHttpFailure, type PullHttpAuth, type PullHttpClientOptions } from './http';
export {
  openProxyTunnel,
  pullOutboundRequest,
  resolvePullAddress,
  resolvePullTarget,
  safeProxyHost,
  translateProxyFailure,
  type PullOutboundPolicy,
  type PullProxySettings,
  type PullRequestFn,
  type PullTarget,
} from './transport';
export { DirectoryPullSink } from './sinks/directorySink';
export { MemoryPullSink, type MemoryPullPart } from './sinks/memorySink';
export {
  MSPMANAGER_DEFAULT_BASE_URL,
  MSPMANAGER_PAGE_SIZE,
  MSPMANAGER_PULL_FEEDS,
} from './mspmanager/feeds';
export { createMspManagerPuller, mspManagerPuller, MSPMANAGER_FIELDS } from './mspmanager/index';

import { registerPuller } from './framework';
import { mspManagerPuller } from './mspmanager/index';

let registered = false;

/**
 * Register the shipped pullers. Idempotent, and called on import so a caller
 * only has to import this package to have every source available.
 */
export function registerBuiltInPullers(): void {
  if (registered) return;
  registered = true;
  registerPuller(mspManagerPuller);
}

registerBuiltInPullers();
