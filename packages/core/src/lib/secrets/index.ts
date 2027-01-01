/**
 * @alga-psa/core - Secrets Module
 *
 * Provides a unified interface for managing application and tenant secrets
 * with support for multiple backend providers (env, filesystem, vault).
 */

// Types
import type { ISecretProvider } from './ISecretProvider';

export type { ISecretProvider } from './ISecretProvider';

// Providers
export { EnvSecretProvider } from './EnvSecretProvider';
export { CompositeSecretProvider } from './CompositeSecretProvider';
export { FileSystemSecretProvider } from './LazyFileSystemSecretProvider';

/**
 * Lazy compatibility wrapper for the Vault provider.
 *
 * `node-vault` is Node-only and should not be resolved just because a module
 * imports `@alga-psa/core/secrets` for `getSecret`.
 */
export class VaultSecretProvider implements ISecretProvider {
  private providerPromise: Promise<ISecretProvider> | null = null;

  private async getProvider(): Promise<ISecretProvider> {
    if (!this.providerPromise) {
      this.providerPromise = import('./VaultSecretProvider').then(
        ({ VaultSecretProvider: RealVaultSecretProvider }) => new RealVaultSecretProvider()
      );
    }

    return this.providerPromise;
  }

  async getAppSecret(name: string, options?: { strict?: boolean }): Promise<string | undefined> {
    return (await this.getProvider()).getAppSecret(name, options);
  }

  async getTenantSecret(tenantId: string, name: string, options?: { strict?: boolean }): Promise<string | undefined> {
    return (await this.getProvider()).getTenantSecret(tenantId, name, options);
  }

  async getTenantSecretGroup(tenantId: string, names: readonly string[]): Promise<Array<string | undefined>> {
    const provider = await this.getProvider();
    return provider.getTenantSecretGroup!(tenantId, names);
  }

  async getCommittedTenantSecret(tenantId: string, name: string): Promise<string | undefined> {
    const provider = await this.getProvider();
    return provider.getCommittedTenantSecret!(tenantId, name);
  }

  async setTenantSecret(tenantId: string, name: string, value: string | null): Promise<void> {
    return (await this.getProvider()).setTenantSecret(tenantId, name, value);
  }

  async deleteTenantSecret(tenantId: string, name: string): Promise<void> {
    return (await this.getProvider()).deleteTenantSecret(tenantId, name);
  }
}

// Factory
export { getSecretProviderInstance } from './secretProvider';

// Vault loader utility
export { loadVaultSecretProvider } from './vaultLoader';

// Re-export getSecret from the server-only module for convenience
import logger from '../logger';
import { getSecretProviderInstance } from './secretProvider';

/**
 * Gets a secret value using the configured secret provider, with fallbacks.
 *
 * 1. Attempts to retrieve the secret using the configured ISecretProvider (e.g., filesystem, vault).
 * 2. If the provider doesn't find the secret, it checks the specified environment variable.
 * 3. If neither source provides the secret, it returns the optional default value.
 *
 * @param secretName - Name of the secret (used as key for provider and filename for filesystem).
 * @param envVar - Name of the fallback environment variable.
 * @param defaultValue - Optional default value if neither source exists (defaults to '').
 * @returns The secret value as a string.
 */
export async function getSecret(secretName: string, envVar: string, defaultValue: string = ''): Promise<string> {
  // 1. Try the configured secret provider first
  const secrets = await getSecretProviderInstance();
  const providerSecret = await secrets.getAppSecret(secretName);

  if (providerSecret !== undefined && providerSecret !== '') {
    return providerSecret;
  }

  // 2. If provider didn't find it, try the environment variable
  const envSecret = process.env[envVar];
  if (envSecret !== undefined) {
    logger.warn(`Using environment variable fallback for secret ${envVar}.`);
    return envSecret;
  }

  // 3. If neither worked, use the default value
  logger.warn(`Secret not found via provider or environment fallback (${envVar}). Using default value.`);
  return defaultValue;
}
