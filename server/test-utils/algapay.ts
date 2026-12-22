import { algaPayPollHandleSecretName, type AlgaPaySecretStore } from '@alga-psa/billing/services/algapay';

export async function readAlgaPayPollHandle(secrets: AlgaPaySecretStore, tenant: string, connectionId: string) {
  const saved = await secrets.get(tenant, algaPayPollHandleSecretName(connectionId));
  if (!saved) throw new Error('Expected a pending approval in the test secret store.');
  return saved.startsWith('{') ? (JSON.parse(saved) as { handle: string }).handle : saved;
}
