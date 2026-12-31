/**
 * Telling the product which address this process's pulls leave from (FR34).
 *
 * Both hosts call this: the Temporal worker in Enterprise, the server in
 * Community. It is deliberately the *pull runner* that reports, not whoever
 * renders the dialog — in Enterprise those are different machines, and an
 * operator who allowlisted the web pod's address would have allowed the wrong
 * one.
 *
 * Everything here is optional and silent. An installation with no echo
 * endpoint configured still registers a runner, with no address, and the
 * Connect tab says plainly that it does not know rather than showing a guess.
 */
import { getAdminConnection } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { lookupOutboundAddress } from '@alga-psa/migration-sources';
import { addressEchoUrl, loadPullOutboundPolicy, manualOutboundAddresses } from './pullDeployment';
import { startPullRunnerHeartbeat, type PullRunnerRegistration } from './pullRunners';

export interface StartPullRunnerAddressOptions {
  runnerKind: PullRunnerRegistration['runnerKind'];
  runnerId?: string;
  intervalMs?: number;
}

/**
 * Begin publishing this process's outbound address. Returns a stop function;
 * a clean shutdown takes the address out of the dialog at once.
 */
export function startPullRunnerAddressReporting(
  options: StartPullRunnerAddressOptions,
): { stop: () => Promise<void> } {
  return startPullRunnerHeartbeat({
    connection: getAdminConnection,
    runnerKind: options.runnerKind,
    ...(options.runnerId ? { runnerId: options.runnerId } : {}),
    ...(options.intervalMs ? { intervalMs: options.intervalMs } : {}),
    lookupAddress: async () => {
      // An administrator's own list replaces the lookup entirely (FR34d), for
      // an install with a fixed egress or no route to an echo endpoint.
      const manual = manualOutboundAddresses();
      if (manual.length > 0) return manual[0];
      const echo = addressEchoUrl();
      if (!echo) return null;
      // Measured the way a pull travels, proxy included: the address that
      // matters is the one the source will see.
      return lookupOutboundAddress(echo, await loadPullOutboundPolicy());
    },
    onError: (error) => {
      logger.warn('[migration_pull] could not publish this runner\'s outbound address', {
        runnerKind: options.runnerKind,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
}
