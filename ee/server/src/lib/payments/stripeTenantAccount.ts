import { createHash } from 'node:crypto';
import process from 'node:process';
import type Stripe from 'stripe';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import type { IPaymentProviderConfig } from 'server/src/interfaces/payment.interfaces';
import { createStripeClient } from './stripeClient';
import { stripeTenantSecretName } from './stripeTenantConfig';

export const STRIPE_ACCOUNT_MISMATCH_MESSAGE =
  'The saved Stripe credentials now point to a different account than the tenant’s verified binding. Restore the bound account credentials or contact support.';

/** A refusal whose message is written for the user; `code` is one of ours, never a Stripe SDK code. */
export class StripeAccountRefusalError extends Error {
  constructor(
    readonly code: 'stripe-payment/platform-identity-unavailable' | 'stripe-payment/platform-account-refused',
    message: string,
  ) { super(message); this.name = 'StripeAccountRefusalError'; }
}

export class StripeTenantAccountMismatchError extends Error {
  readonly code = 'stripe-import/account-mismatch';
  constructor() { super('stripe-import/account-mismatch'); this.name = 'StripeTenantAccountMismatchError'; }
}

export function stripeCredentialFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function platformStripeAccountId(): string | undefined {
  // Provisioned by the operator from independently verified account identity.
  // Restricted platform keys may lack permission to retrieve their own account.
  const accountId = process.env.STRIPE_PLATFORM_ACCOUNT_ID?.trim();
  return accountId && /^acct_[A-Za-z0-9_]+$/.test(accountId) ? accountId : undefined;
}

export async function verifyNonPlatformStripeAccount(stripe: Stripe): Promise<string> {
  const platformId = platformStripeAccountId();
  if (!platformId) {
    throw new StripeAccountRefusalError('stripe-payment/platform-identity-unavailable', 'Stripe platform account identity is unavailable. Contact your operator.');
  }
  const { id } = await stripe.accounts.retrieve();
  if (!id || !/^acct_[A-Za-z0-9_]+$/.test(id)) throw new Error('Stripe did not return a valid account identity');
  if (id === platformId) {
    throw new StripeAccountRefusalError('stripe-payment/platform-account-refused', 'The platform Stripe account cannot be used for tenant payments');
  }
  return id;
}

export async function verifyStripeTenantConfiguration(
  knex: Knex,
  tenant: string,
  config: IPaymentProviderConfig | undefined,
): Promise<{ stripe: Stripe; accountId: string }> {
  if (!config?.is_enabled || !config.credentials_vault_path || !config.configuration?.publishable_key) {
    throw new Error('stripe-import/no-tenant-stripe-account');
  }
  const vaultPath = config.credentials_vault_path;
  const secrets = await getSecretProviderInstance();
  const secretName = stripeTenantSecretName(config.configuration);
  const secretKey = await secrets.getTenantSecret(tenant, secretName);
  if (!secretKey) throw new Error('stripe-import/no-tenant-stripe-account');
  const fingerprint = stripeCredentialFingerprint(secretKey);
  if (config.configuration.stripe_credential_fingerprint &&
      config.configuration.stripe_credential_fingerprint !== fingerprint) {
    throw new Error('Stripe credentials changed during account verification');
  }

  const stripe = createStripeClient(secretKey);
  const accountId = await verifyNonPlatformStripeAccount(stripe);
  if (config.configuration.stripe_account_id && config.configuration.stripe_account_id !== accountId) {
    throw new StripeTenantAccountMismatchError();
  }

  if (!config.configuration.stripe_account_id || !config.configuration.stripe_credential_fingerprint) {
    await knex.transaction(async (trx) => {
      const table = () => tenantDb(trx, tenant).table<IPaymentProviderConfig>('payment_provider_configs');
      const row = await table()
        .where({ tenant, config_id: config.config_id, provider_type: 'stripe', is_enabled: true }).forUpdate().first();
      if (!row || row.credentials_vault_path !== vaultPath ||
          stripeTenantSecretName(row.configuration) !== secretName) {
        throw new Error('Stripe configuration changed during account verification');
      }
      const currentKey = await secrets.getTenantSecret(tenant, secretName);
      if (currentKey !== secretKey || (row.configuration?.stripe_credential_fingerprint &&
          row.configuration.stripe_credential_fingerprint !== fingerprint)) {
        throw new Error('Stripe credentials changed during account verification');
      }
      if (row.configuration?.stripe_account_id && row.configuration.stripe_account_id !== accountId) {
        throw new StripeTenantAccountMismatchError();
      }
      const updated = await table().where({ config_id: row.config_id }).update({
        configuration: { ...row.configuration, stripe_account_id: accountId, stripe_credential_fingerprint: fingerprint },
        updated_at: trx.fn.now(),
      });
      if (!updated) throw new Error('Could not persist verified Stripe account binding');
    });
  }
  return { stripe, accountId };
}
