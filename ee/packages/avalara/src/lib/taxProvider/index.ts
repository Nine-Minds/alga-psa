/**
 * Avalara as a tax provider. Credentials are read from the tenant secret store
 * each time a tenant's provider is obtained, so a change or removal takes effect
 * in every process without a restart. Obtain a provider per operation.
 */
import { TaxProviderError } from '@alga-psa/billing/lib/tax-provider/errors';
import type { TaxProviderDefinition } from '@alga-psa/billing/lib/tax-provider/types';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { getAppVersion } from '@alga-psa/core/version';
import { AvataxClient, type AvataxClientOptions } from '../client';
import {
  AVALARA_CREDENTIALS_SECRET,
  avalaraCredentialsSchema,
  serializeAvalaraCredentials,
  type AvalaraCredentials,
} from '../contracts';
import { createAvataxTaxProvider } from './provider';

export const AVALARA_TAX_PROVIDER_ID = 'avalara';
export { AVALARA_NO_CERTIFICATE } from './mapping';

async function readStoredCredentials(tenant: string): Promise<string | undefined> {
  try {
    const secrets = await getSecretProviderInstance();
    // Strict, so a store that cannot be read does not look like an empty one.
    return await secrets.getTenantSecret(tenant, AVALARA_CREDENTIALS_SECRET, { strict: true });
  } catch (error) {
    throw new TaxProviderError('The Avalara credentials could not be read. Try again shortly.', {
      reason: 'unavailable',
      retryable: true,
      cause: error,
    });
  }
}

/** No cause on failure: a parser's message can quote the stored value. */
function parseCredentials(stored: string): AvalaraCredentials {
  try {
    return avalaraCredentialsSchema.parse(JSON.parse(stored));
  } catch {
    throw new TaxProviderError('The stored Avalara credentials are incomplete. Enter them again.', {
      reason: 'bad_credentials',
    });
  }
}

function isComplete(stored: string): boolean {
  try {
    parseCredentials(stored);
    return true;
  } catch {
    return false;
  }
}

/** The options are for tests and tools; the product uses `avalaraTaxProvider`. */
export function createAvalaraTaxProviderDefinition(
  options: Pick<AvataxClientOptions, 'baseUrl' | 'fetch' | 'timeoutMs'> = {},
): TaxProviderDefinition {
  const clients = new Map<string, { stored: string; client: AvataxClient; companyCode: string }>();

  async function writeCredentials(tenant: string, value: string | null): Promise<void> {
    try {
      const secrets = await getSecretProviderInstance();
      await secrets.setTenantSecret(tenant, AVALARA_CREDENTIALS_SECRET, value);
    } catch {
      // No cause: a store's message is not ours to vouch for.
      throw new TaxProviderError('The Avalara credentials could not be saved. Try again shortly.', {
        reason: 'unavailable',
        retryable: true,
      });
    }
    clients.delete(tenant);
  }

  const endpointOverridden = () => Boolean(options.baseUrl || process.env.AVATAX_API_BASE_URL?.trim());

  return {
    id: AVALARA_TAX_PROVIDER_ID,
    connection: {
      endpointOverridden,
      async status(tenant) {
        const stored = await readStoredCredentials(tenant);
        return {
          connected: Boolean(stored) && isComplete(stored as string),
          endpointOverridden: endpointOverridden(),
        };
      },
      async save(tenant, credentials) {
        const parsed = avalaraCredentialsSchema.safeParse(credentials);
        if (!parsed.success) {
          return { invalidFields: [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || 'credentials'))] };
        }
        await writeCredentials(tenant, serializeAvalaraCredentials(parsed.data));
        return { invalidFields: [] };
      },
      clear: (tenant) => writeCredentials(tenant, null),
    },
    async forTenant(tenant) {
      const stored = await readStoredCredentials(tenant);
      if (!stored) {
        clients.delete(tenant);
        throw new TaxProviderError('Avalara is not connected. Enter your Avalara credentials.', {
          reason: 'bad_credentials',
        });
      }
      let entry = clients.get(tenant);
      if (entry?.stored !== stored) {
        clients.delete(tenant);
        const { companyCode, ...account } = parseCredentials(stored);
        const client = new AvataxClient({ ...options, ...account, appVersion: getAppVersion() });
        entry = { stored, client, companyCode };
        clients.set(tenant, entry);
      }
      return createAvataxTaxProvider(entry.client, entry.companyCode);
    },
  };
}

export const avalaraTaxProvider: TaxProviderDefinition = createAvalaraTaxProviderDefinition();
