/**
 * The deployment's own settings for outbound pull traffic.
 *
 * Read from this process's environment, like the storage provider and the
 * edition: these are an installation's choices, not a tenant's, and the pull
 * runner is the process that has to honour them. Read per attempt rather than
 * at import, so an administrator's change reaches the next pull without a
 * redeployment.
 *
 * Off by default, every one of them: an installation that sets nothing gets
 * HTTPS to public addresses, connected directly.
 */
import type { PullOutboundPolicy } from '@alga-psa/migration-sources';

/** Permit a private, loopback or link-local destination (FR33). */
export const ALLOW_PRIVATE_ADDRESSES_ENV = 'MIGRATION_PULL_ALLOW_PRIVATE_ADDRESSES';

/**
 * Addresses to show the operator instead of looking them up (FR34d), for an
 * install with a fixed egress or no route to an echo endpoint.
 */
export const MANUAL_OUTBOUND_ADDRESSES_ENV = 'MIGRATION_PULL_OUTBOUND_ADDRESSES';

function isOn(value: string | undefined): boolean {
  return value === 'true' || value === '1' || value === 'yes';
}

export async function loadPullOutboundPolicy(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PullOutboundPolicy> {
  return {
    // Intended for a self-hosted install whose source system is on the same
    // network, and never enabled on hosted production.
    allowPrivateAddresses: isOn(env[ALLOW_PRIVATE_ADDRESSES_ENV]),
  };
}

/** The administrator's own list, when they have set one. */
export function manualOutboundAddresses(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env[MANUAL_OUTBOUND_ADDRESSES_ENV] ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter((address) => address.length > 0);
}
