import type { ISecretProvider } from '@alga-psa/core/secrets';

export const stripeEmulatorCredentials = {
  secretKey: 'sk_test_algasim',
  publishableKey: 'pk_test_algasim',
  webhookSecret: 'whsec_algasim',
} as const;

export async function storeStripeEmulatorCredentials(
  secrets: Pick<ISecretProvider, 'setTenantSecret'>,
  tenantId: string,
): Promise<void> {
  await secrets.setTenantSecret(tenantId, 'stripe_payment_secret_key', stripeEmulatorCredentials.secretKey);
  await secrets.setTenantSecret(tenantId, 'stripe_payment_webhook_secret', stripeEmulatorCredentials.webhookSecret);
}

export async function resetStripeEmulator(
  control: (path: string, body: object) => Promise<unknown>,
  webhookTarget: string,
): Promise<void> {
  await control('reset', {});
  await control('seed/config', { ...stripeEmulatorCredentials, webhookTarget });
}
