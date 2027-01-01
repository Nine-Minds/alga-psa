/** Build an API client for a stored connection. */
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { SalesbuildrClient, overrideTransport, pinnedTransport, type SalesbuildrClientOptions } from './client';
import { SALESBUILDR_API_KEY_SECRET, SalesbuildrError, salesbuildrApiBase } from './contracts';

export async function getSalesbuildrApiKey(tenant: string): Promise<string | null> {
  const secrets = await getSecretProviderInstance();
  return (await secrets.getTenantSecret(tenant, SALESBUILDR_API_KEY_SECRET)) || null;
}

export async function buildSalesbuildrClient(
  tenant: string,
  host: string,
  options: Partial<Pick<SalesbuildrClientOptions, 'deadline' | 'signal' | 'reserve' | 'timeoutMs'>> = {},
): Promise<SalesbuildrClient> {
  const apiKey = await getSalesbuildrApiKey(tenant);
  if (!apiKey) throw new SalesbuildrError('missing_api_key', 'No Salesbuildr API key is stored.');
  const { base, override } = salesbuildrApiBase(host);
  return new SalesbuildrClient({ base, apiKey, transport: override ? overrideTransport : pinnedTransport, ...options });
}
