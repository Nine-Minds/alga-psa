import { createHmac } from 'node:crypto';
import {
  ALGAPAY_LIVE_BASE_URL,
  ALGAPAY_SANDBOX_BASE_URL,
  AlgaPayClient,
  AlgaPayConfigurationError,
  validateAlgaPayEnvironmentConfig,
  type AlgaPayClientConfig,
  type AlgaPayEnvironment,
} from '@alga-psa/shared/lib/algapay';

/** PostHog flag gating every AlgaPay server action. */
export const ALGAPAY_FEATURE_FLAG = 'alga-pay';

export interface AlgaPayServerConfig {
  environment: AlgaPayEnvironment;
  /** Validated against the environment; undefined means the client's default for that environment. */
  baseUrl?: string;
  /** Opaque, server-owned identity of this installation. Never client supplied. */
  installationId: string;
}

/**
 * Returns true when the required AlgaPay environment variables are present (dark-posture check).
 * Does not throw when unset so scheduled jobs remain a zero-work no-op on unconnected installs.
 */
export function isAlgaPayConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.ALGAPAY_ENVIRONMENT?.trim() && env.ALGAPAY_INSTALLATION_ID?.trim());
}

/**
 * Reads the AlgaPay client config from server env: ALGAPAY_ENVIRONMENT ('sandbox' | 'live', required),
 * ALGAPAY_BASE_URL (optional) and ALGAPAY_INSTALLATION_ID (required). The pair is validated with
 * validateAlgaPayEnvironmentConfig so live and sandbox identities are never mixed.
 */
export function loadAlgaPayServerConfig(
  env: Record<string, string | undefined> = process.env,
): AlgaPayServerConfig {
  const environment = env.ALGAPAY_ENVIRONMENT as AlgaPayEnvironment | undefined;
  if (!environment) {
    throw new AlgaPayConfigurationError('ALGAPAY_ENVIRONMENT must be set to "sandbox" or "live".');
  }
  const installationId = env.ALGAPAY_INSTALLATION_ID?.trim();
  if (!installationId) {
    throw new AlgaPayConfigurationError('ALGAPAY_INSTALLATION_ID must be set.');
  }
  const rawBaseUrl = env.ALGAPAY_BASE_URL?.trim() || undefined;
  validateAlgaPayEnvironmentConfig(
    environment,
    rawBaseUrl ?? (environment === 'live' ? ALGAPAY_LIVE_BASE_URL : ALGAPAY_SANDBOX_BASE_URL),
  );
  return { environment, baseUrl: rawBaseUrl, installationId };
}

/** Stable opaque installation reference sent to AlgaPay (derived, never client supplied). */
export function deriveInstallationRef(config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>): string {
  return `inst_${createHmac('sha256', config.installationId).update(`installation:${config.environment}`).digest('hex').slice(0, 40)}`;
}

/** Stable opaque tenant reference; an HMAC so the real tenant id is not disclosed. */
export function deriveTenantRef(
  config: Pick<AlgaPayServerConfig, 'installationId' | 'environment'>,
  tenant: string,
): string {
  return `ten_${createHmac('sha256', config.installationId).update(`tenant:${config.environment}:${tenant}`).digest('hex').slice(0, 40)}`;
}

export function createAlgaPayClient(
  config: AlgaPayServerConfig,
  overrides: Partial<AlgaPayClientConfig> = {},
): AlgaPayClient {
  return new AlgaPayClient({
    environment: config.environment,
    baseUrl: config.baseUrl,
    ...overrides,
  });
}
