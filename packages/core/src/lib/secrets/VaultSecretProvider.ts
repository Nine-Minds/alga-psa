// Neutralise Node 26's throwing fs.Stats Temporal *Instant getters BEFORE
// node-vault loads — it transitively runs bluebird's promisifyAll(require('fs'))
// (via postman-request -> stream-length), which crashes at module load on
// Node 26.2.x. This side-effect import MUST stay above the node-vault import;
// ESM evaluates imports in source order, so it runs first on every load path.
import './fixNode26FsStats';
import vault from 'node-vault';
import logger from '../logger';
import type { ISecretProvider } from './ISecretProvider';
import { resolveVaultToken, type VaultTokenReader } from '../vaultToken';

type VaultClient = ReturnType<typeof vault>;
type SecretDocument = Record<string, unknown>;

/** App secrets are edited by hand and rarely, so a change may take this long to reach a running process. */
const APP_SECRET_DOCUMENT_TTL_MS = 60_000;

/**
 * A secret provider that retrieves secrets from HashiCorp Vault.
 *
 * Configuration is driven by environment variables:
 * - VAULT_ADDR: The address of the Vault server (e.g., "http://127.0.0.1:8200"). Required.
 * - VAULT_TOKEN_FILE or VAULT_TOKEN: The Vault token for authentication. One is required (see vaultToken.ts).
 * - VAULT_APP_SECRET_PATH: The path for application secrets. Defaults to "kv/data/app/secrets".
 * - VAULT_TENANT_SECRET_PATH_TEMPLATE: The template path for tenant secrets.
 *   Defaults to "kv/data/tenants/{tenantId}/secrets". The "{tenantId}" placeholder will be replaced.
 */
export class VaultSecretProvider implements ISecretProvider {
  private client: VaultClient | undefined;
  private readonly readToken: VaultTokenReader;
  private readonly appSecretPath: string;
  private readonly tenantSecretPathTemplate: string;
  private isInitialized = false;
  private appSecretDocument: { read: Promise<SecretDocument | undefined>; expiresAt: number } | undefined;

  constructor() {
    const vaultAddr = process.env.VAULT_ADDR;
    const readToken = resolveVaultToken();
    const appSecretPath = process.env.VAULT_APP_SECRET_PATH;
    const tenantSecretPathTemplate = process.env.VAULT_TENANT_SECRET_PATH_TEMPLATE;

    if (!vaultAddr || !readToken) {
      logger.error('VaultSecretProvider: VAULT_ADDR and VAULT_TOKEN_FILE or VAULT_TOKEN environment variables are required.');
      throw new Error('VAULT_ADDR and VAULT_TOKEN_FILE or VAULT_TOKEN are required for VaultSecretProvider');
    }
    if (!appSecretPath) {
      logger.error('VaultSecretProvider: VAULT_APP_SECRET_PATH environment variable is required.');
      throw new Error('VAULT_APP_SECRET_PATH is required for VaultSecretProvider');
    }
    if (!tenantSecretPathTemplate) {
      logger.error('VaultSecretProvider: VAULT_TENANT_SECRET_PATH_TEMPLATE environment variable is required.');
      throw new Error('VAULT_TENANT_SECRET_PATH_TEMPLATE is required for VaultSecretProvider');
    }

    this.readToken = readToken;
    this.appSecretPath = appSecretPath;
    this.tenantSecretPathTemplate = tenantSecretPathTemplate;

    try {
      this.client = vault({
        apiVersion: 'v1',
        endpoint: vaultAddr,
      });
      this.isInitialized = true;
      logger.info(`VaultSecretProvider initialized. Address: ${vaultAddr}, App Path: ${this.appSecretPath}, Tenant Template: ${this.tenantSecretPathTemplate}`);
    } catch (error: unknown) {
      const err = error as Error;
      logger.error(`VaultSecretProvider: Failed to initialize Vault client: ${err.message}`);
      this.client = undefined;
    }
  }

  /** The client, carrying the token as it is now. Every Vault request goes through here. */
  private async authenticated(client: VaultClient): Promise<VaultClient> {
    client.token = await this.readToken();
    return client;
  }

  /**
   * Reads the secret document at a path. Assumes KV v2, where the keys are nested under `data.data`.
   * @returns The document (empty when the path has none), or undefined when the read failed.
   */
  private async readSecretDocument(secretPath: string, options?: { strict?: boolean }): Promise<SecretDocument | undefined> {
    if (!this.isInitialized || !this.client) {
      if (options?.strict) throw new Error('Vault secret provider is not initialized');
      logger.error('VaultSecretProvider: Attempted to read secret while provider is not initialized.');
      return undefined;
    }

    try {
      const response = await (await this.authenticated(this.client)).read(secretPath);
      return (response?.data?.data as SecretDocument | undefined) ?? {};
    } catch (error: unknown) {
      const vaultError = error as { response?: { statusCode?: number }; message?: string };
      const statusCode = vaultError.response?.statusCode;
      const errorMessage = vaultError.message || 'Unknown Vault error';

      if (statusCode === 404) {
        logger.debug(`VaultSecretProvider: Secret path not found (404): ${secretPath}`);
        return {};
      }
      if (options?.strict) throw new Error(`Unable to read tenant secrets from Vault (status ${statusCode ?? 'unknown'})`);
      logger.error(`VaultSecretProvider: Error reading secret from path ${secretPath}: ${errorMessage} (Status: ${statusCode || 'N/A'})`);
      return undefined;
    }
  }

  private secretFromDocument(
    document: SecretDocument | undefined,
    secretPath: string,
    secretName: string,
    options?: { strict?: boolean },
  ): string | undefined {
    const secretValue = document?.[secretName];
    if (secretValue == null || (!options?.strict && !secretValue)) {
      return undefined;
    }
    if (typeof secretValue !== 'string') {
      if (options?.strict) throw new Error('Vault secret value must be a string');
      logger.warn(`VaultSecretProvider: Secret value for key '${secretName}' at path '${secretPath}' is not a string.`);
      return undefined;
    }
    return secretValue;
  }

  /**
   * The app secret document, shared by concurrent lookups and reused for a minute: every lookup of
   * a name used to read the whole document again, several times per request. Tenant secrets are
   * not cached. They rotate (OAuth tokens), and another process may have just written one.
   */
  private readAppSecretDocument(): Promise<SecretDocument | undefined> {
    const now = Date.now();
    if (this.appSecretDocument && this.appSecretDocument.expiresAt > now) {
      return this.appSecretDocument.read;
    }

    const entry = {
      read: this.readSecretDocument(this.appSecretPath),
      expiresAt: now + APP_SECRET_DOCUMENT_TTL_MS,
    };
    this.appSecretDocument = entry;
    // A failed read is not kept: the next lookup asks Vault again.
    void entry.read.then((document) => {
      if (document === undefined && this.appSecretDocument === entry) {
        this.appSecretDocument = undefined;
      }
    });
    return entry.read;
  }

  /**
   * Retrieves an application-level secret from Vault.
   *
   * @param name - The name (key) of the secret within the application secret path.
   * @returns A promise resolving to the secret string or undefined.
   */
  async getAppSecret(name: string): Promise<string | undefined> {
    return this.secretFromDocument(await this.readAppSecretDocument(), this.appSecretPath, name);
  }

  /**
   * Retrieves a tenant-specific secret from Vault.
   *
   * @param tenantId - The ID of the tenant.
   * @param name - The name (key) of the secret within the tenant's secret path.
   * @returns A promise resolving to the secret string or undefined.
   */
  async getTenantSecret(tenantId: string, name: string, options?: { strict?: boolean }): Promise<string | undefined> {
    if (!tenantId) {
      logger.warn('VaultSecretProvider: tenantId is required for getTenantSecret.');
      return undefined;
    }
    // Replace placeholder in the template
    const tenantPath = this.tenantSecretPathTemplate.replace('{tenantId}', tenantId);
    return this.secretFromDocument(await this.readSecretDocument(tenantPath, options), tenantPath, name, options);
  }

  private async readTenantVersion(tenantPath: string): Promise<{ data: SecretDocument; version: number }> {
    if (!this.client) throw new Error('Vault provider not initialized.');
    try {
      const response = await (await this.authenticated(this.client)).read(tenantPath);
      const version = response?.data?.metadata?.version;
      if (!Number.isInteger(version) || !response?.data?.data) throw new Error('Missing Vault secret version.');
      return { data: response.data.data, version };
    } catch (error) {
      if ((error as { response?: { statusCode?: number } }).response?.statusCode === 404) {
        return { data: {}, version: 0 };
      }
      throw new Error('Unable to read the Vault tenant secret document.');
    }
  }

  async getCommittedTenantSecret(tenantId: string, name: string): Promise<string | undefined> {
    return (await this.getTenantSecretGroup(tenantId, [name]))[0];
  }

  async getTenantSecretGroup(tenantId: string, names: readonly string[]): Promise<Array<string | undefined>> {
    if (!tenantId) throw new Error('Tenant ID is required.');
    const path = this.tenantSecretPathTemplate.replace('{tenantId}', tenantId);
    const { data } = await this.readTenantVersion(path);
    return names.map((name) => {
      const value = data[name];
      if (typeof value === 'string') return value;
      if (value === undefined) return undefined;
      throw new Error('Invalid Vault tenant secret value.');
    });
  }

  /**
   * Vault stores all names for the tenant in one KV v2 document. CAS prevents
   * a concurrent write or cleanup of another name from restoring stale data.
   */
  async setTenantSecret(tenantId: string, name: string, value: string | null): Promise<void> {
    if (!this.isInitialized || !this.client) throw new Error('Vault provider not initialized.');
    if (!tenantId || !name) throw new Error('Tenant ID and secret name are required.');

    const path = this.tenantSecretPathTemplate.replace('{tenantId}', tenantId);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { data, version } = await this.readTenantVersion(path);
      if (value === null && !Object.hasOwn(data, name)) return;
      const next = { ...data };
      if (value === null) delete next[name];
      else Object.defineProperty(next, name, { value, enumerable: true, configurable: true });

      try {
        await (await this.authenticated(this.client)).write(path, { data: next, options: { cas: version } });
        return;
      } catch (error) {
        const response = (error as { response?: { statusCode?: number; body?: { errors?: string[] } } }).response;
        const conflict = response?.statusCode === 400 && response.body?.errors?.some(
          (message) => message.includes('check-and-set parameter did not match')
        );
        if (!conflict) throw new Error('Unable to write the Vault tenant secret document.');
      }
    }
    throw new Error('Vault tenant secret changed concurrently. Retry the operation.');
  }

  async deleteTenantSecret(tenantId: string, name: string): Promise<void> {
    return this.setTenantSecret(tenantId, name, null);
  }
}
