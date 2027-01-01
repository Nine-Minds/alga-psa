'use server';

/**
 * Payment Configuration Actions
 *
 * Server actions for managing payment provider configuration.
 * These actions allow tenants to connect payment providers,
 * configure settings, and manage payment integrations.
 */

import { createTenantKnex } from '@/lib/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { isMissingPaymentRelation } from '@alga-psa/shared/billingClients/billingProfilePayments';
import type Stripe from 'stripe';
import { createStripeClient } from '../payments/stripeClient';
import {
  STRIPE_PERMISSION_MANIFEST,
  STRIPE_CAPABILITIES,
  decideStripeActivation,
  describeStripePermissionFailure,
  getStripePermissionId,
  isValidStripeSecretKey,
  type StripeActivationDecision,
  type StripePermissionFinding,
} from '../payments/stripePermissionManifest';
import {
  STRIPE_WEBHOOK_EVENTS, StripeWebhookEndpointCreationError, bindLegacyStripeWebhookConfig,
  deleteStripeWebhookEndpoint, getStripeBaseUrl, listTenantStripeWebhookEndpointIds,
  reconcileStripeWebhookEvents, stageStripeWebhook, stripeConfigQuery, stripeWebhookUrls,
  verifyStripeWebhookConfig,
} from '../payments/stripeWebhookEvents';
import {
  STRIPE_ACCOUNT_MISMATCH_MESSAGE, StripeAccountRefusalError, StripeTenantAccountMismatchError,
  stripeCredentialFingerprint, verifyNonPlatformStripeAccount, verifyStripeTenantConfiguration,
} from '../payments/stripeTenantAccount';
import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { stripeTenantSecretName } from '../payments/stripeTenantConfig';
import {
  IPaymentProviderConfig,
  PaymentSettings,
  mergePaymentSettings,
  validatePaymentSettingsInput,
  stripeWebhookSecretName,
} from '@alga-psa/types';

/**
 * Result of a payment action.
 */
interface PaymentActionResult<T = void> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
}

/** Refusals about the key's own permissions are written for the user, so they carry a code the screens may show. */
const STRIPE_KEY_REFUSED = 'stripe-payment/key-permissions';

/** Payment setup needs billing rights; every refusal has the same shape and code. */
function paymentPermissionDenied(action: string) {
  return { success: false as const, error: `Permission denied: Cannot ${action}`, code: 'stripe-payment/permission-denied' };
}

/**
 * Stripe connection credentials from user input.
 */
interface StripeCredentials {
  secretKey: string;
  publishableKey: string;
  /**
   * The administrator accepted that write permissions listed as "not verified"
   * could not be checked. Only a literal `true` counts; the server enforces it.
   */
  confirmUnverifiedWrites?: boolean;
}

/** The activation decision as returned to the settings screens, which only render it. */
export interface StripeActivationReport extends StripeActivationDecision {
  replacing: boolean;
}

/** A refusal decided inside Connect's staging; the catch discards what was staged and returns it. */
class ConnectRefusal extends Error {
  constructor(readonly result: { success: false; error: string; code?: string; data?: { activation: StripeActivationReport } }) { super('connect refused'); }
}

async function checkStripePermissions(stripe: Stripe, secretKey: string) {
  const statuses = Object.fromEntries(STRIPE_PERMISSION_MANIFEST.map(({ id }) => [id, 'unchecked' as const])) as Record<string, 'granted' | 'denied' | 'unchecked'>;
  // Standard secret keys have unrestricted write access. Keep the harmless
  // read checks below so Test Connection still verifies Stripe health.
  if (secretKey.startsWith('sk_')) {
    for (const permission of STRIPE_PERMISSION_MANIFEST) {
      if (permission.access === 'write') statuses[permission.id] = 'granted';
    }
  }
  const probes = STRIPE_PERMISSION_MANIFEST.flatMap((permission) => (secretKey.startsWith('sk_') && permission.access === 'write') ? [] : permission.probe.kind === 'list' || permission.probe.kind === 'write-missing-resource'
    ? [{ permissionId: permission.id, operation: permission.probe.operation, kind: permission.probe.kind, resourceId: permission.probe.kind === 'write-missing-resource' ? permission.probe.resourceId : undefined }]
    : []);
  for (const probe of probes) {
    try {
      const path = probe.operation.split('.');
      const methodName = path.pop()!;
      const resource = path.reduce((value: any, key) => value[key], stripe as any);
      if (probe.kind === 'write-missing-resource') await resource[methodName](probe.resourceId);
      else await resource[methodName]({ limit: 1 });
      if (statuses[probe.permissionId] !== 'denied') statuses[probe.permissionId] = 'granted';
    } catch (error) {
      const deniedId = getStripePermissionId(error, probe.operation);
      if (deniedId) statuses[deniedId] = 'denied';
      else if (statuses[probe.permissionId] !== 'denied' && probe.kind === 'write-missing-resource' && isStripeMissingResourceError(error)) statuses[probe.permissionId] = 'granted';
      // Unknown failures are deliberately visible as unchecked; they must not
      // be mistaken for either permission denial or successful authorization.
    }
  }
  return statuses;
}

function isStripeMissingResourceError(error: any) {
  return error?.code === 'resource_missing' || error?.raw?.code === 'resource_missing';
}

function unavailableStripeCapabilities(statuses: Record<string, 'granted' | 'denied' | 'unchecked'>) {
  return STRIPE_PERMISSION_MANIFEST.flatMap(({ id, capabilities }) => {
    const status = statuses[id];
    if (status === 'granted') return [];
    return capabilities
      .map((capability) => ({ capability, permissionId: id, status }));
  });
}

const autoPayNotice = (status: string) => status === 'unchecked'
  ? ' Off-session auto-pay is unverified because payment_intent_write is checked on first use.' : '';

function describeBlockingPermissions(blocking: StripePermissionFinding[]) {
  return blocking.map(({ permissionId, capabilities, outcome }) => outcome === 'refused'
    ? describeStripePermissionFailure(permissionId)
    : `Could not verify required Stripe read permission ${permissionId} (${capabilities.join(', ')}); the result was inconclusive.`).join(' ');
}

function describeUnverifiedPermissions(permissions: StripePermissionFinding[]) {
  return permissions.map(({ permissionId, capabilities }) => `${capabilities.join(', ')}: ${permissionId}`).join('; ');
}

function activationReport(decision: StripeActivationDecision, replacing: boolean): StripeActivationReport {
  return { ...decision, replacing };
}

function stripeCapabilityStatuses(statuses: Record<string, 'granted' | 'denied' | 'unchecked'>) {
  return STRIPE_CAPABILITIES.map((capability) => {
    const permissions = STRIPE_PERMISSION_MANIFEST.filter((permission) => permission.capabilities.includes(capability));
    const missingPermissions = permissions.filter(({ id }) => statuses[id] === 'denied').map(({ id }) => id);
    const uncheckedPermissions = permissions.filter(({ id }) => statuses[id] === 'unchecked').map(({ id }) => id);
    return {
      capability,
      status: missingPermissions.length ? 'denied' : uncheckedPermissions.length ? 'unchecked' : 'granted',
      missingPermissions,
      uncheckedPermissions,
    };
  });
}

function stripeFailureMessage(error: any, defaultMessage: string) {
  if (error?.type === 'StripeAuthenticationError') return 'Invalid Stripe secret key';
  if (error?.type === 'StripeConnectionError') return 'Could not reach Stripe. Check the connection and try again.';
  if (error?.type === 'StripeRateLimitError') return 'Stripe is rate limiting requests. Try again shortly.';
  if (error?.type === 'StripeAPIError') return 'Stripe is temporarily unavailable. Try again shortly.';
  const missingPermission = getStripePermissionId(error);
  return missingPermission ? describeStripePermissionFailure(missingPermission) : defaultMessage;
}

/**
 * Payment provider configuration for display.
 */
interface PaymentProviderDisplay {
  provider_type: string;
  is_enabled: boolean;
  is_default: boolean;
  settings: PaymentSettings;
  created_at: string;
  updated_at: string;
  publishable_key?: string; // Safe to display
  has_webhook_secret: boolean;
  webhook_url?: string;
  webhook_events?: string[];
  webhook_events_out_of_date?: boolean;
  webhook_status?: 'enabled' | 'disabled' | 'not_configured';
}

/**
 * Gets the current payment provider configuration for the tenant.
 */
export const getPaymentConfigAction = withAuth(async (user, { tenant }): Promise<PaymentActionResult<PaymentProviderDisplay | null>> => {
  try {
    const { knex } = await createTenantKnex();
    const config = await tenantDb(knex, tenant).table<IPaymentProviderConfig>('payment_provider_configs')
      .where({
        provider_type: 'stripe',
      })
      .first();

    if (!config) {
      return { success: true, data: null };
    }

    // Get webhook URL for display
    const baseUrl = getStripeBaseUrl();
    const { tenantUrl: webhookUrl } = stripeWebhookUrls(baseUrl, tenant);

    // Determine webhook status - verify the secret actually exists, not just the path
    const configuration = config.configuration as any;
    const configuredWebhookEvents = Array.isArray(configuration?.webhook_events) ? [...configuration.webhook_events].sort() : [];
    const requiredWebhookEvents = [...STRIPE_WEBHOOK_EVENTS].sort();
    let webhookStatus: 'enabled' | 'disabled' | 'not_configured' = 'not_configured';
    let hasWebhookSecret = false;

    const signingSecretName = stripeWebhookSecretName(config);
    if (signingSecretName) {
      // Verify the secret actually exists (path in DB doesn't mean secret exists)
      try {
        const secretProvider = await getSecretProviderInstance();
        const actualSecret = await secretProvider.getTenantSecret(
          tenant,
          signingSecretName
        );
        if (actualSecret) {
          webhookStatus = 'enabled';
          hasWebhookSecret = true;
        } else {
          // Path exists in DB but secret is missing (likely lost during deployment)
          logger.warn('[PaymentActions] Webhook secret path exists but secret is missing', {
            tenantId: tenant,
            vaultPath: config.webhook_secret_vault_path,
          });
        }
      } catch (error) {
        logger.warn('[PaymentActions] Failed to verify webhook secret exists', {
          tenantId: tenant,
          error,
        });
      }
    }

    // Build display config (hide sensitive data)
    const displayConfig: PaymentProviderDisplay = {
      provider_type: config.provider_type,
      is_enabled: config.is_enabled,
      is_default: config.is_default,
      settings: mergePaymentSettings(config.settings),
      created_at: config.created_at,
      updated_at: config.updated_at,
      publishable_key: configuration?.publishable_key,
      has_webhook_secret: hasWebhookSecret,
      webhook_url: webhookUrl,
      webhook_events: ((configuration?.webhook_events as string[] | undefined) ?? STRIPE_WEBHOOK_EVENTS) as string[],
      webhook_events_out_of_date: JSON.stringify(configuredWebhookEvents) !== JSON.stringify(requiredWebhookEvents),
      webhook_status: webhookStatus,
    };

    return { success: true, data: displayConfig };
  } catch (error) {
    if (isMissingPaymentRelation(error, 'payment_provider_configs')) return { success: true, data: null };
    logger.error('[PaymentActions] Failed to get payment config', { error });
    return { success: false, error: 'Failed to get payment configuration' };
  }
});

function stripeConnectionVersion(config: IPaymentProviderConfig | undefined): string {
  return JSON.stringify([
    config?.config_id, config?.is_enabled, config?.credentials_vault_path, config?.webhook_secret_vault_path,
    config?.configuration?.stripe_account_id, config?.configuration?.stripe_credential_fingerprint,
    stripeTenantSecretName(config?.configuration), config?.configuration?.webhook_endpoint_id,
  ]);
}

// A commit may succeed even if the connection drops before acknowledgement.
async function isStageUnpublished(
  knex: Knex, tenant: string, path: string, column: 'credentials_vault_path' | 'webhook_secret_vault_path',
): Promise<boolean> {
  try {
    const current = await stripeConfigQuery(knex, tenant).first();
    return current?.[column] !== path;
  } catch {
    return false;
  }
}

/** Connects and publishes a tenant credential and its webhook as one configuration. */
export const connectStripeAction = withAuth(async (
  user,
  { tenant },
  credentials: StripeCredentials
): Promise<PaymentActionResult<{ activation: StripeActivationReport; publishableKey?: string; webhookConfigured?: boolean; unavailableCapabilities?: Array<{ capability: string; permissionId: string; status: 'denied' | 'unchecked' }> }>> => {
  try {
    const { knex } = await createTenantKnex();
    if (!(await hasPermission(user, 'billing', 'update', knex))) return paymentPermissionDenied('connect Stripe');
    if (!isValidStripeSecretKey(credentials?.secretKey)) {
      return { success: false, error: 'Secret key should be a valid sk_live_, sk_test_, rk_live_, or rk_test_ key.' };
    }
    if (typeof credentials?.publishableKey !== 'string' || !/^pk_(live|test)_[A-Za-z0-9]+$/.test(credentials.publishableKey)) {
      return { success: false, error: 'Invalid publishable key format (should start with pk_)' };
    }
    const stripe = createStripeClient(credentials.secretKey);
    const permissionStatuses = await checkStripePermissions(stripe, credentials.secretKey);
    // webhook_write is proven by the real endpoint operation below, so this
    // decision treats it as exercised. Everything else is decided once, here.
    const decision = decideStripeActivation(permissionStatuses, { exercised: ['webhook_write'] });
    if (decision.blocking.length) {
      return { success: false, code: STRIPE_KEY_REFUSED, error: `${describeBlockingPermissions(decision.blocking)} The connection was not changed.${autoPayNotice(permissionStatuses.payment_intent_write)}`, data: { activation: activationReport(decision, false) } };
    }
    let accountId: string;
    try {
      accountId = await verifyNonPlatformStripeAccount(stripe);
    } catch (error) {
      // A missing installation setting is not the key's fault: say what to set.
      if (error instanceof StripeAccountRefusalError && error.code === 'stripe-payment/platform-identity-unavailable') {
        return { success: false, error: error.message, code: error.code };
      }
      return {
        success: false,
        error: 'Unable to verify a non-platform Stripe account. Check the API key and contact your operator if the problem persists.',
        code: 'stripe-payment/credential-verification-failed',
      };
    }

    const existing = await stripeConfigQuery(knex, tenant).first();
    const existingAccountId = existing?.configuration?.stripe_account_id;
    if (existingAccountId && existingAccountId !== accountId) {
      return { success: false, error: 'Stripe credentials belong to a different account than the tenant’s existing binding', code: 'stripe-payment/account-binding-mismatch' };
    }

    // Server-side gate: unverified writes activate only with an explicit
    // confirmation. It runs before any webhook or vault mutation, and again
    // under the configuration row lock that publishes the connection.
    const replacing = existing?.is_enabled === true;
    const unconfirmed = () => decision.requiresConfirmation.length && credentials.confirmUnverifiedWrites !== true
      ? {
        success: false as const,
        code: STRIPE_KEY_REFUSED,
        error: `These write permissions could not be verified (${describeUnverifiedPermissions(decision.requiresConfirmation)}). Confirm that you want to ${replacing ? 'replace the current key' : 'activate this key'} without them verified; the connection was not changed.${autoPayNotice(permissionStatuses.payment_intent_write)}`,
        data: { activation: activationReport(decision, replacing) },
      }
      : null;
    const refusedEarly = unconfirmed();
    if (refusedEarly) return refusedEarly;

    const secrets = await getSecretProviderInstance();
    const keyName = `stripe_payment_secret_key_${randomUUID()}`;
    const keyPath = `tenant/${tenant}/${keyName}`;
    let webhook: Awaited<ReturnType<typeof stageStripeWebhook>> | undefined;
    let commitAttempted = false;
    let superseded: string[] = [];
    let keptEndpointId: string | undefined;
    try {
      await secrets.setTenantSecret(tenant, keyName, credentials.secretKey);
      const baseUrl = getStripeBaseUrl();
      const tenantWebhookUrl = stripeWebhookUrls(baseUrl, tenant).tenantUrl;
      superseded = await listTenantStripeWebhookEndpointIds(tenant, stripe, baseUrl);
      // Replacing a key on the same account keeps the published endpoint and its signing secret, so events
      // already sent to it keep their retries. webhook_write is proven by updating that endpoint, not by creating one.
      const storedEndpointId = existingAccountId === accountId && replacing
        ? existing?.configuration?.webhook_endpoint_id as string | undefined : undefined;
      const signingSecretName = existing && stripeWebhookSecretName(existing);
      if (storedEndpointId && signingSecretName && existing?.webhook_secret_vault_path
        && await secrets.getTenantSecret(tenant, signingSecretName)) {
        try {
          const endpoint = await stripe.webhookEndpoints.retrieve(storedEndpointId);
          if (endpoint.url === tenantWebhookUrl) {
            // Stripe may have disabled the endpoint; keeping it means it must deliver again.
            await stripe.webhookEndpoints.update(storedEndpointId, { enabled_events: STRIPE_WEBHOOK_EVENTS, disabled: false });
            keptEndpointId = storedEndpointId;
          }
        } catch (error) {
          const missingPermission = getStripePermissionId(error, 'webhookEndpoints.update');
          if (missingPermission) throw new ConnectRefusal({ success: false, code: STRIPE_KEY_REFUSED, error: describeStripePermissionFailure(missingPermission) });
          const missing = (error as { code?: string; raw?: { code?: string } })?.code === 'resource_missing'
            || (error as { raw?: { code?: string } })?.raw?.code === 'resource_missing';
          if (!missing) throw error;
          // A stale or deleted endpoint is replaced below.
        }
      }
      if (!keptEndpointId) try {
        webhook = await stageStripeWebhook(tenant, stripe, stripeWebhookUrls(baseUrl, tenant).tenantUrl);
      } catch (error) {
        // A first connection may fall back to manual setup when Stripe will not create the
        // endpoint. A published webhook stays intact, and a secret write failure always fails.
        if (error instanceof StripeWebhookEndpointCreationError) {
          const missingPermission = getStripePermissionId(error.cause, 'webhookEndpoints.create');
          if (missingPermission) throw new ConnectRefusal({ success: false, code: STRIPE_KEY_REFUSED, error: describeStripePermissionFailure(missingPermission) });
        }
        if (existing?.webhook_secret_vault_path || !(error instanceof StripeWebhookEndpointCreationError)) throw error;
        if (credentials.secretKey.startsWith('rk_')) {
          throw new ConnectRefusal({ success: false, code: STRIPE_KEY_REFUSED, error: 'Stripe webhook configuration failed. The connection was not saved; verify webhook permissions and retry.' });
        }
        logger.warn('[PaymentActions] Stripe webhook endpoint creation failed; manual setup required', {
          tenantId: tenant, code: (error.cause as { code?: string } | undefined)?.code,
        });
      }

      await knex.transaction(async (trx) => {
        const current = await stripeConfigQuery(trx, tenant).forUpdate().first();
        if (stripeConnectionVersion(current) !== stripeConnectionVersion(existing)) {
          throw new Error('Stripe configuration changed during connection. Try again.');
        }
        const refused = unconfirmed();
        if (refused) throw new ConnectRefusal(refused);
        const data = {
          is_enabled: true,
          is_default: true,
          credentials_vault_path: keyPath,
          webhook_secret_vault_path: keptEndpointId ? current?.webhook_secret_vault_path ?? null : webhook?.path ?? null,
          configuration: {
            ...current?.configuration,
            publishable_key: credentials.publishableKey,
            stripe_account_id: accountId,
            stripe_credential_fingerprint: stripeCredentialFingerprint(credentials.secretKey),
            stripe_secret_key_name: keyName,
            webhook_endpoint_id: keptEndpointId ? current?.configuration?.webhook_endpoint_id : null,
            webhook_events: keptEndpointId ? STRIPE_WEBHOOK_EVENTS : [],
            ...webhook?.configuration,
          },
          settings: mergePaymentSettings(current?.settings),
          updated_at: trx.fn.now(),
        };
        if (current) {
          const updated = await stripeConfigQuery(trx, tenant).where({ config_id: current.config_id }).update(data);
          if (!updated) throw new Error('Could not publish Stripe connection');
        } else {
          await tenantDb(trx, tenant).table('payment_provider_configs').insert({ tenant, provider_type: 'stripe', ...data });
        }
        commitAttempted = true;
      });
    } catch (error) {
      if (!commitAttempted || await isStageUnpublished(knex, tenant, keyPath, 'credentials_vault_path')) {
        await webhook?.discard();
        await secrets.deleteTenantSecret(tenant, keyName).catch(() => undefined);
      }
      throw error;
    }
    // The commit is known to have succeeded here: the superseded key is no longer referenced.
    const supersededKeyName = existing?.configuration?.stripe_secret_key_name as string | undefined;
    if (typeof supersededKeyName === 'string' && supersededKeyName && supersededKeyName !== keyName) {
      try {
        await secrets.deleteTenantSecret(tenant, supersededKeyName);
      } catch {
        logger.warn('[PaymentActions] Superseded Stripe API key could not be removed from the vault', { tenantId: tenant });
      }
    }
    const previousId = existingAccountId === accountId && !keptEndpointId ? existing?.configuration?.webhook_endpoint_id : undefined;
    for (const endpointId of new Set([previousId, ...(webhook ? superseded : [])])) {
      if (endpointId === keptEndpointId) continue;
      await deleteStripeWebhookEndpoint(stripe, endpointId);
    }
    logger.info('[PaymentActions] Stripe connected successfully', { tenantId: tenant, userId: user.user_id });
    if (webhook || keptEndpointId) permissionStatuses.webhook_write = 'granted';
    return {
      success: true,
      data: { activation: activationReport(decision, replacing), publishableKey: credentials.publishableKey, webhookConfigured: !!webhook || !!keptEndpointId, unavailableCapabilities: unavailableStripeCapabilities(permissionStatuses) },
    };
  } catch (error) {
    if (error instanceof ConnectRefusal) return error.result;
    logger.error('[PaymentActions] Failed to connect Stripe');
    return { success: false, error: stripeFailureMessage(error, 'Failed to connect Stripe account') };
  }
});

/** Disconnect locally even if the remote account or credentials no longer verify. */
export const disconnectStripeAction = withAuth(async (user, { tenant }): Promise<PaymentActionResult> => {
  try {
    const { knex } = await createTenantKnex();
    if (!(await hasPermission(user, 'billing', 'update', knex))) return paymentPermissionDenied('disconnect Stripe');
    await bindLegacyStripeWebhookConfig(knex, tenant).catch(() => undefined);
    const cleanup = await knex.transaction(async (trx) => {
      const config = await stripeConfigQuery(trx, tenant).forUpdate().first();
      if (!config) return;
      const endpointId = config.configuration?.webhook_endpoint_id;
      let verified: Awaited<ReturnType<typeof verifyStripeWebhookConfig>> | undefined;
      if (endpointId) {
        try {
          verified = await verifyStripeWebhookConfig(trx, tenant, config);
        } catch {
          logger.warn('[PaymentActions] Stripe webhook cleanup skipped because the connection could not be verified');
        }
      }
      await stripeConfigQuery(trx, tenant).where({ config_id: config.config_id }).update({
        is_enabled: false,
        configuration: trx.raw("configuration - 'webhook_endpoint_id' - 'webhook_events'"),
        webhook_secret_vault_path: null,
        updated_at: trx.fn.now(),
      });
      return verified && { stripe: verified.stripe, endpointId };
    });
    if (cleanup) await deleteStripeWebhookEndpoint(cleanup.stripe, cleanup.endpointId);
    return { success: true };
  } catch {
    logger.error('[PaymentActions] Failed to disconnect Stripe');
    return { success: false, error: 'Failed to disconnect Stripe account' };
  }
});

/**
 * Updates payment settings for the tenant.
 */
export const updatePaymentSettingsAction = withAuth(async (
  user,
  { tenant },
  settings: Partial<PaymentSettings>
): Promise<PaymentActionResult<PaymentSettings>> => {
  try {
    const { knex } = await createTenantKnex();
    if (!(await hasPermission(user, 'billing', 'update', knex))) return paymentPermissionDenied('change payment settings');
    const expirationError = validatePaymentSettingsInput(settings);
    if (expirationError) {
      return { success: false, error: expirationError };
    }

    // Get current config
    const config = await tenantDb(knex, tenant).table<IPaymentProviderConfig>('payment_provider_configs')
      .where({
        provider_type: 'stripe',
      })
      .first();

    if (!config) {
      return { success: false, error: 'No payment provider configured' };
    }

    // Merge settings
    const currentSettings = config.settings as Partial<PaymentSettings> || {};
    const newSettings: PaymentSettings = mergePaymentSettings(config.settings, {
      ...settings,
      ...(settings.autopayConsentText !== undefined && settings.autopayConsentText !== currentSettings.autopayConsentText
        ? { autopayConsentTextVersion: String(Number(currentSettings.autopayConsentTextVersion ?? '0') + 1) }
        : {}),
    });

    // Update config
    await tenantDb(knex, tenant).table('payment_provider_configs')
      .where({ config_id: config.config_id })
      .update({
        settings: newSettings,
        updated_at: knex.fn.now(),
      });
    if (newSettings.autopayEnabled && !currentSettings.autopayEnabled) await reconcileStripeWebhookEvents(tenant);

    logger.info('[PaymentActions] Payment settings updated', {
      tenantId: tenant,
      userId: user.user_id,
      settings: newSettings,
    });

    return { success: true, data: newSettings };
  } catch (error) {
    logger.error('[PaymentActions] Failed to update payment settings', { error });
    return { success: false, error: 'Failed to update payment settings' };
  }
});

/**
 * Tests the Stripe connection by making a simple API call.
 */
export const testStripeConnectionAction = withAuth(async (user, { tenant }): Promise<PaymentActionResult<{ status: string; permissions: Record<string, string>; activation: StripeActivationReport; capabilities: ReturnType<typeof stripeCapabilityStatuses>; unavailableCapabilities: Array<{ capability: string; permissionId: string; status: 'denied' | 'unchecked' }> }>> => {
  try {
    const { knex } = await createTenantKnex();
    // Verification can write the tenant's first account binding, so it needs the same permission as import.
    if (!(await hasPermission(user, 'billing', 'update', knex))) {
      return paymentPermissionDenied('test the Stripe connection');
    }
    const config = await stripeConfigQuery(knex, tenant).where({ is_enabled: true }).first();
    const { stripe, accountId } = await verifyStripeTenantConfiguration(knex, tenant, config);
    const secretKey = await (await getSecretProviderInstance()).getTenantSecret(tenant, stripeTenantSecretName(config?.configuration));
    if (!secretKey) return { success: false, error: 'Stripe not configured' };

    const permissions = await checkStripePermissions(stripe, secretKey);
    // Same decision as Connect. Test Connection changes nothing, so write
    // permissions that are not verified are reported rather than failed; the
    // refused and missing-read cases still fail and name the permission.
    const decision = decideStripeActivation(permissions);
    const details = { permissions, activation: activationReport(decision, false), capabilities: stripeCapabilityStatuses(permissions), unavailableCapabilities: unavailableStripeCapabilities(permissions) };
    if (decision.blocking.length) {
      return {
        success: false,
        code: STRIPE_KEY_REFUSED,
        error: describeBlockingPermissions(decision.blocking) + autoPayNotice(permissions.payment_intent_write),
        data: { status: decision.blocking.some(({ outcome }) => outcome === 'refused') ? 'Permission check failed' : 'Permission check inconclusive', ...details },
      };
    }
    return {
      success: true,
      data: {
        status: decision.requiresConfirmation.length
          ? `Connected to Stripe account: ${accountId}. Not verified: ${describeUnverifiedPermissions(decision.requiresConfirmation)}.${autoPayNotice(permissions.payment_intent_write)}`
          : `Connected to Stripe account: ${accountId}`,
        ...details,
      },
    };
  } catch (error: any) {
    logger.error('[PaymentActions] Stripe connection test failed', { error });

    // Only our own refusals are explained. Stripe SDK errors carry a `code` too, and stay generic.
    if (error instanceof StripeAccountRefusalError) {
      return { success: false, error: error.message, code: error.code };
    }
    if (error instanceof StripeTenantAccountMismatchError) {
      return { success: false, error: STRIPE_ACCOUNT_MISMATCH_MESSAGE, code: error.code };
    }
    if (error.type === 'StripeAuthenticationError') {
      return { success: false, error: 'Invalid API key - please reconnect', code: 'stripe-payment/invalid-api-key' };
    }

    const message = stripeFailureMessage(error, 'Connection test failed');
    return { success: false, error: message === 'Invalid Stripe secret key' ? 'Invalid API key - please reconnect' : message };
  }
});

/**
 * Gets the webhook URL for Stripe configuration.
 * Uses ngrok URL in development mode if available, with explicit override support.
 */
export const getStripeWebhookUrlAction = withAuth(async (user, { tenant }): Promise<PaymentActionResult<{ webhookUrl: string }>> => {
  try {
    const baseUrl = getStripeBaseUrl();
    const { tenantUrl: webhookUrl } = stripeWebhookUrls(baseUrl, tenant);

    console.log('[PaymentActions] Generated Stripe webhook URL:', webhookUrl);

    return { success: true, data: { webhookUrl } };
  } catch (error) {
    logger.error('[PaymentActions] Failed to get webhook URL', { error });
    return { success: false, error: 'Failed to get webhook URL' };
  }
});

/**
 * Saves a manually configured webhook secret for Stripe.
 * Used when automatic webhook configuration fails and user sets up webhook manually in Stripe Dashboard.
 */
export const saveStripeWebhookSecretAction = withAuth(async (
  user,
  { tenant },
  webhookSecret: string
): Promise<PaymentActionResult> => {
  try {
    const { knex } = await createTenantKnex();
    if (!(await hasPermission(user, 'billing', 'update', knex))) return paymentPermissionDenied('save the Stripe webhook secret');
    // Validate webhook secret format
    if (!webhookSecret.startsWith('whsec_')) {
      return { success: false, error: 'Invalid webhook secret format (should start with whsec_)' };
    }

    const secretProvider = await getSecretProviderInstance();

    const name = `stripe_payment_webhook_secret_${randomUUID()}`;
    const path = `tenant/${tenant}/${name}`;
    await bindLegacyStripeWebhookConfig(knex, tenant);
    let commitAttempted = false;
    try {
      await knex.transaction(async (trx) => {
        const config = await stripeConfigQuery(trx, tenant).forUpdate().first();
        await verifyStripeWebhookConfig(trx, tenant, config);
        if (!config || config.configuration?.webhook_endpoint_id) {
          throw new Error('Manual setup requires a connection without an automatic endpoint');
        }
        await secretProvider.setTenantSecret(tenant, name, webhookSecret);
        const updated = await stripeConfigQuery(trx, tenant).where({ config_id: config.config_id })
          .update({ webhook_secret_vault_path: path, updated_at: trx.fn.now() });
        if (!updated) throw new Error('Could not publish Stripe webhook secret');
        commitAttempted = true;
      });
    } catch (error) {
      if (!commitAttempted || await isStageUnpublished(knex, tenant, path, 'webhook_secret_vault_path')) {
        await secretProvider.deleteTenantSecret(tenant, name).catch(() => undefined);
      }
      throw error;
    }

    return { success: true };
  } catch (error) {
    logger.error('[PaymentActions] Failed to save webhook secret', { error });
    return { success: false, error: 'Failed to save webhook secret' };
  }
});

/**
 * Retries automatic webhook configuration for Stripe.
 * Used when initial webhook configuration failed and user wants to retry.
 */
export const retryStripeWebhookConfigurationAction = withAuth(async (user, { tenant }): Promise<PaymentActionResult<{ webhookConfigured: boolean }>> => {
  try {
    const { knex } = await createTenantKnex();
    if (!(await hasPermission(user, 'billing', 'update', knex))) return paymentPermissionDenied('configure the Stripe webhook');
    await bindLegacyStripeWebhookConfig(knex, tenant);
    let webhook: Awaited<ReturnType<typeof stageStripeWebhook>> | undefined;
    let commitAttempted = false;
    try {
      const previous = await knex.transaction(async (trx) => {
        const config = await stripeConfigQuery(trx, tenant).forUpdate().first();
        const { stripe } = await verifyStripeWebhookConfig(trx, tenant, config);
        if (!config) throw new Error('Stripe is not configured');
        const baseUrl = getStripeBaseUrl();
        const superseded = await listTenantStripeWebhookEndpointIds(tenant, stripe, baseUrl);
        webhook = await stageStripeWebhook(tenant, stripe, stripeWebhookUrls(baseUrl, tenant).tenantUrl);
        const updated = await stripeConfigQuery(trx, tenant).where({ config_id: config.config_id }).update({
          configuration: { ...config.configuration, ...webhook.configuration },
          webhook_secret_vault_path: webhook.path,
          updated_at: trx.fn.now(),
        });
        if (!updated) throw new Error('Could not publish Stripe webhook');
        commitAttempted = true;
        return { stripe, endpointIds: new Set([config.configuration.webhook_endpoint_id, ...superseded]) };
      });
      for (const endpointId of previous.endpointIds) {
        await deleteStripeWebhookEndpoint(previous.stripe, endpointId);
      }
    } catch (error) {
      if (webhook && (!commitAttempted || await isStageUnpublished(knex, tenant, webhook.path, 'webhook_secret_vault_path'))) {
        await webhook.discard();
      }
      throw error;
    }
    return { success: true, data: { webhookConfigured: true } };
  } catch (error) {
    logger.error('[PaymentActions] Failed to retry webhook configuration');
    const missingPermission = getStripePermissionId(error instanceof StripeWebhookEndpointCreationError ? error.cause : error, 'webhookEndpoints.create');
    if (missingPermission) return { success: false, code: STRIPE_KEY_REFUSED, error: describeStripePermissionFailure(missingPermission) };
    return {
      success: false,
      error: 'Unable to configure the Stripe webhook. Verify the Stripe account permissions and try again.',
    };
  }
});

/**
 * Gets the Stripe publishable key for client-side initialization.
 */
export const getStripePublishableKeyAction = withAuth(async (user, { tenant }): Promise<PaymentActionResult<{ publishableKey: string }>> => {
  try {
    const { knex } = await createTenantKnex();
    const config = await tenantDb(knex, tenant).table<IPaymentProviderConfig>('payment_provider_configs')
      .where({
        provider_type: 'stripe',
        is_enabled: true,
      })
      .first();

    if (!config) {
      return { success: false, error: 'Stripe not configured' };
    }

    const publishableKey = (config.configuration as any)?.publishable_key;
    if (!publishableKey) {
      return { success: false, error: 'Publishable key not found' };
    }

    return { success: true, data: { publishableKey } };
  } catch (error) {
    logger.error('[PaymentActions] Failed to get publishable key', { error });
    return { success: false, error: 'Failed to get publishable key' };
  }
});
