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
 *
 * **Both deployments need the same values.** The policy that *applies* is the
 * pull runner's — the Temporal worker in Enterprise — because that is the
 * process that opens the connection. The web server reads the same variables to
 * tell the operator what this installation allows (the Connect tab's private
 * address rule and its address list). If the two environments disagree, the
 * dialog states a rule the pull does not follow, so the worker's deployment and
 * the server's must carry the same `MIGRATION_PULL_*` settings; in Community
 * they are one process and the question does not arise.
 */
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import type { PullOutboundPolicy } from '@alga-psa/migration-sources';

/** Permit a private, loopback or link-local destination (FR33). */
export const ALLOW_PRIVATE_ADDRESSES_ENV = 'MIGRATION_PULL_ALLOW_PRIVATE_ADDRESSES';

/**
 * Addresses to show the operator instead of looking them up (FR34d), for an
 * install with a fixed egress or no route to an echo endpoint.
 */
export const MANUAL_OUTBOUND_ADDRESSES_ENV = 'MIGRATION_PULL_OUTBOUND_ADDRESSES';

/**
 * An endpoint outside the deployment that answers with the caller's address
 * (FR34). A pod cannot see its own NAT address from the inside, and asking our
 * own hosted site would hairpin inside the cluster and report the wrong thing.
 */
export const ADDRESS_ECHO_URL_ENV = 'MIGRATION_PULL_ADDRESS_ECHO_URL';

/** An HTTP `CONNECT` proxy every pull connection is opened through (FR34e). */
export const PROXY_URL_ENV = 'MIGRATION_PULL_PROXY_URL';
export const PROXY_USERNAME_ENV = 'MIGRATION_PULL_PROXY_USERNAME';

/**
 * The proxy password comes from the deployment's own secrets, never from the
 * operator and never from a tenant: the proxy belongs to the installation.
 */
export const PROXY_PASSWORD_SECRET = 'migration_pull_proxy_password';

/**
 * The settings lookup these readers take. Deliberately not `NodeJS.ProcessEnv`:
 * this repo augments that type to require `NODE_ENV`, which has nothing to do
 * with a pull's egress, and would make every caller — the tests above all —
 * name it. `process.env` satisfies this.
 */
export type PullDeploymentSettings = Readonly<Record<string, string | undefined>>;

function isOn(value: string | undefined): boolean {
  return value === 'true' || value === '1' || value === 'yes';
}

export async function loadPullOutboundPolicy(
  env: PullDeploymentSettings = process.env,
): Promise<PullOutboundPolicy> {
  const proxyUrl = (env[PROXY_URL_ENV] ?? '').trim();
  const policy: PullOutboundPolicy = {
    // Intended for a self-hosted install whose source system is on the same
    // network, and never enabled on hosted production.
    allowPrivateAddresses: isOn(env[ALLOW_PRIVATE_ADDRESSES_ENV]),
  };
  if (proxyUrl.length === 0) return policy;
  const username = (env[PROXY_USERNAME_ENV] ?? '').trim() || null;
  const password = username
    ? (await getSecretProviderInstance()
      .then((provider) => provider.getAppSecret(PROXY_PASSWORD_SECRET))
      .catch(() => undefined)) ?? null
    : null;
  return { ...policy, proxy: { url: proxyUrl, username, password } };
}

/** The echo endpoint, when the deployment named one. */
export function addressEchoUrl(env: PullDeploymentSettings = process.env): string | null {
  const url = (env[ADDRESS_ECHO_URL_ENV] ?? '').trim();
  return url.length > 0 ? url : null;
}

/** The administrator's own list, when they have set one. */
export function manualOutboundAddresses(env: PullDeploymentSettings = process.env): string[] {
  return (env[MANUAL_OUTBOUND_ADDRESSES_ENV] ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter((address) => address.length > 0);
}
