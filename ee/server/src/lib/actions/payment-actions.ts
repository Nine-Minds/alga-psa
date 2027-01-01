'use server';

/**
 * Payment Configuration Actions
 *
 * Server actions for managing payment provider configuration.
 * These actions allow tenants to connect payment providers,
 * configure settings, and manage payment integrations.
 */

import { createTenantKnex } from '@/lib/db';
import { withAuth } from '@alga-psa/auth';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { isMissingPaymentRelation } from '@alga-psa/shared/billingClients/billingProfilePayments';
import Stripe from 'stripe';
import { stripeApiOverride } from '../stripe/stripeApiOverride';
import { inactiveStripeKey, readStripeCredentials, withLockedStripeConfig } from '../payments/stripeTenantCredentials';
import {
  STRIPE_PERMISSION_MANIFEST,
  STRIPE_CAPABILITIES,
  STRIPE_REQUIRED_CAPABILITIES,
  describeStripePermissionFailure,
  getStripePermissionId,
  isValidStripeSecretKey,
} from '../payments/stripePermissionManifest';
import { STRIPE_WEBHOOK_EVENTS, reconcileStripeWebhookEvents, stripeWebhookUrls, getStripeBaseUrl } from '../payments/stripeWebhookEvents';
import {
  IPaymentProviderConfig,
  PaymentSettings,
  mergePaymentSettings,
  validatePaymentSettingsInput,
} from '@alga-psa/types';

/**
 * Result of a payment action.
 */
interface PaymentActionResult<T = void> {
  success: boolean;
  data?: T;
  error?: string;
}

/**
 * Stripe connection credentials from user input.
 */
interface StripeCredentials {
  secretKey: string;
  publishableKey: string;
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

function requiredStripePermissionDenials(statuses: Record<string, 'granted' | 'denied' | 'unchecked'>) {
  return STRIPE_PERMISSION_MANIFEST.filter(({ id, capabilities }) => statuses[id] === 'denied'
    && capabilities.some((capability) => STRIPE_REQUIRED_CAPABILITIES.includes(capability)));
}

const autoPayNotice = (status: string) => status === 'unchecked'
  ? ' Off-session auto-pay is unverified because payment_intent_write is checked on first use.' : '';

function requiredStripePermissionUnknowns(statuses: Record<string, 'granted' | 'denied' | 'unchecked'>) {
  // Core write access must be established before a restricted credential can
  // replace an active connection. A first-use denial would otherwise strand it.
  return STRIPE_PERMISSION_MANIFEST.filter(({ id, capabilities }) =>
    statuses[id] === 'unchecked'
      && capabilities.some((capability) => STRIPE_REQUIRED_CAPABILITIES.includes(capability)));
}

function describeUnverifiedPermissions(permissions: Array<{ id: string; capabilities: string[] }>) {
  return permissions.map(({ id, capabilities }) => `${capabilities.join(', ')}: ${id}`).join('; ');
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

    if (configuration?.webhook_endpoint_id && config.webhook_secret_vault_path) {
      // Verify the secret actually exists (path in DB doesn't mean secret exists)
      try {
        const secretProvider = await getSecretProviderInstance();
        const actualSecret = await secretProvider.getTenantSecret(
          tenant,
          'stripe_payment_webhook_secret'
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

/**
 * Connects a Stripe account to the tenant.
 * Validates the credentials, creates webhook endpoint automatically, and stores configuration.
 */
export const connectStripeAction = withAuth(async (
  user,
  { tenant },
  credentials: StripeCredentials
): Promise<PaymentActionResult<{ publishableKey: string; webhookConfigured: boolean; unavailableCapabilities: Array<{ capability: string; permissionId: string; status: 'denied' | 'unchecked' }> }>> => {
  try {
    if (!isValidStripeSecretKey(credentials?.secretKey)) {
      return { success: false, error: 'Secret key should be a valid sk_live_, sk_test_, rk_live_, or rk_test_ key.' };
    }
    if (typeof credentials?.publishableKey !== 'string' || !/^pk_(live|test)_[A-Za-z0-9]+$/.test(credentials.publishableKey)) {
      return { success: false, error: 'Invalid publishable key format (should start with pk_)' };
    }
    // Validate credentials by making a test API call
    const stripe = new Stripe(credentials.secretKey, {
      apiVersion: '2024-12-18.acacia' as any,
      ...stripeApiOverride(credentials.secretKey),
    });

    const permissionStatuses = await checkStripePermissions(stripe, credentials.secretKey);
    const requiredDenials = requiredStripePermissionDenials(permissionStatuses);
    if (requiredDenials.length) {
      return { success: false, error: `${requiredDenials.map(({ id }) => describeStripePermissionFailure(id)).join(' ')}${autoPayNotice(permissionStatuses.payment_intent_write)}` };
    }
    // webhook_write is first-use in the manifest. Core writes gate activation;
    // a successful real endpoint operation below establishes webhook access.
    const requiredUnknowns = requiredStripePermissionUnknowns(permissionStatuses).filter(({ id }) => id !== 'webhook_write');
    if (requiredUnknowns.length) return { success: false, error: `Could not verify required Stripe permissions (${describeUnverifiedPermissions(requiredUnknowns)}). These permissions are unverified, so the connection was not changed.${autoPayNotice(permissionStatuses.payment_intent_write)}` };
    // GET /v1/account is not in Stripe's restricted-key permission table. The
    // required manifest list read above validates access; account id is optional.
    try {
      await stripe.accounts.retrieve();
    } catch (error: any) {
      if (error?.type === 'StripeAuthenticationError') return { success: false, error: 'Invalid Stripe secret key' };
    }
    const secretProvider = await getSecretProviderInstance();
    const { knex } = await createTenantKnex();
    let staged = false;
    try {
      return await withLockedStripeConfig(knex, tenant, async (trx, existingConfig) => {
        // Get the webhook URL
        const baseUrl = getStripeBaseUrl();
        const { tenantUrl: webhookUrl, legacyUrl } = stripeWebhookUrls(baseUrl, tenant);

        // Check for existing webhook endpoints to avoid duplicates
        let webhookEndpointId: string | null = null;
        let webhookSecret: string | null = null;
        let webhookConfigured = false;
        let webhookOperation = 'webhookEndpoints.list';

        try {
          // List existing webhooks to check for duplicates
          const savedEndpointId = existingConfig?.is_enabled
            ? (existingConfig.configuration as any)?.webhook_endpoint_id as string | undefined
            : undefined;
          const existingWebhooks = savedEndpointId ? null : await stripe.webhookEndpoints.list({ limit: 100 });
          webhookOperation = savedEndpointId ? 'webhookEndpoints.retrieve' : 'webhookEndpoints.list';
          const existingEndpoint = savedEndpointId
            ? await stripe.webhookEndpoints.retrieve(savedEndpointId)
            : existingWebhooks?.data.find((endpoint) => endpoint.url === webhookUrl || endpoint.url === legacyUrl);

          const storedSigningSecret = existingEndpoint
            && await secretProvider.getTenantSecret(tenant, 'stripe_payment_webhook_secret');
          if (existingEndpoint && storedSigningSecret) {
            webhookOperation = 'webhookEndpoints.update';
            await stripe.webhookEndpoints.update(existingEndpoint.id, {
              url: webhookUrl,
              enabled_events: STRIPE_WEBHOOK_EVENTS,
              description: `AlgaPSA payment webhook for tenant ${tenant}`,
            });
            webhookEndpointId = existingEndpoint.id;
            webhookSecret = storedSigningSecret;
          } else {
            if (existingEndpoint) {
              // Stripe only returns the signing secret when creating the endpoint.
              webhookOperation = 'webhookEndpoints.del';
              await stripe.webhookEndpoints.del(existingEndpoint.id);
            }
            webhookOperation = 'webhookEndpoints.create';
            const endpoint = await stripe.webhookEndpoints.create({
              url: webhookUrl,
              enabled_events: STRIPE_WEBHOOK_EVENTS,
              description: `AlgaPSA payment webhook for tenant ${tenant}`,
              metadata: { tenant_id: tenant, created_by: 'alga-psa' },
            });
            if (!endpoint.secret) throw new Error('Stripe returned no webhook signing secret');
            await secretProvider.setTenantSecret(tenant, 'stripe_payment_webhook_secret', endpoint.secret);
            webhookEndpointId = endpoint.id;
            webhookSecret = endpoint.secret;
          }
          permissionStatuses.webhook_write = 'granted';
          webhookConfigured = true;
        } catch (webhookError: any) {
          const missingPermission = getStripePermissionId(webhookError, webhookOperation);
          if (missingPermission) {
            return { success: false, error: describeStripePermissionFailure(missingPermission) };
          }
          if (existingConfig?.is_enabled) return { success: false, error: stripeFailureMessage(webhookError, 'Stripe webhook configuration failed; the active connection remains unchanged.') };
          logger.warn('[PaymentActions] Failed to create webhook endpoint', {
            error: webhookError.message,
            tenantId: tenant,
            webhookUrl,
          });
          // webhookConfigured remains false
        }

        if (!webhookConfigured && credentials.secretKey.startsWith('rk_')) {
          return { success: false, error: 'Stripe webhook configuration failed. The connection was not saved; verify webhook permissions and retry.' };
        }

        const candidateSlot = inactiveStripeKey(tenant, existingConfig);
        const configData = {
          is_enabled: true,
          is_default: true,
          configuration: {
            publishable_key: credentials.publishableKey,
            webhook_endpoint_id: webhookEndpointId,
            webhook_events: STRIPE_WEBHOOK_EVENTS,
          },
          credentials_vault_path: `tenant/${tenant}/${candidateSlot}`,
          webhook_secret_vault_path: webhookSecret
            ? `tenant/${tenant}/stripe_payment_webhook_secret`
            : (existingConfig?.webhook_secret_vault_path || null),
          // Preserve whatever the tenant already saved; defaults only fill gaps (first connect).
          settings: mergePaymentSettings(existingConfig?.settings),
          updated_at: knex.fn.now(),
        };

        // Only the database commit activates the staged key. A failure at COMMIT
        // leaves the previous slot selected without requiring a compensating write.
        staged = true;
        await secretProvider.setTenantSecret(tenant, candidateSlot, credentials.secretKey);
        if (existingConfig) {
          await tenantDb(trx, tenant).table('payment_provider_configs')
            .where({ config_id: existingConfig.config_id }).update(configData);
        } else {
          await tenantDb(trx, tenant).table('payment_provider_configs')
            .insert({ tenant, provider_type: 'stripe', ...configData });
        }
        return {
          success: true,
          data: { publishableKey: credentials.publishableKey, webhookConfigured, unavailableCapabilities: unavailableStripeCapabilities(permissionStatuses) },
        };
      });
    } finally {
      if (staged) {
        // COMMIT acknowledgement can be lost. Re-read the committed pointer
        // under the writer lock before discarding either vault value.
        try {
          await withLockedStripeConfig(knex, tenant, async (_trx, committedConfig) => {
            await secretProvider.deleteTenantSecret(tenant, inactiveStripeKey(tenant, committedConfig));
          });
        } catch (cleanupError) {
          logger.warn('[PaymentActions] Could not clear inactive Stripe credential', { tenantId: tenant, cleanupError });
        }
      }
    }
  } catch (error) {
    logger.error('[PaymentActions] Failed to connect Stripe', { error });
    return { success: false, error: stripeFailureMessage(error, 'Failed to connect Stripe account') };
  }
});

/**
 * Disconnects the Stripe account from the tenant.
 * Also deletes the webhook endpoint from Stripe.
 */
export const disconnectStripeAction = withAuth(async (user, { tenant }): Promise<PaymentActionResult> => {
  try {
    const { knex } = await createTenantKnex();
    await withLockedStripeConfig(knex, tenant, async (trx, config, afterCommit) => {
      const secretProvider = await getSecretProviderInstance();
      const slot = config?.credentials_vault_path?.endsWith('/stripe_payment_secret_key_alternate')
        ? 'stripe_payment_secret_key_alternate' : 'stripe_payment_secret_key';
      const secretKey = config && await secretProvider.getTenantSecret(tenant, slot);
      const webhookEndpointId = (config?.configuration as any)?.webhook_endpoint_id;
      if (config) {
        await tenantDb(trx, tenant).table('payment_provider_configs').where({ config_id: config.config_id }).update({
          is_enabled: false,
          updated_at: knex.fn.now(),
        });
      }
      afterCommit(async (lockedConnection) => {
        if (!config) return;
        if (webhookEndpointId && secretKey) {
          const stripe = new Stripe(secretKey, { apiVersion: '2024-12-18.acacia' as any, ...stripeApiOverride(secretKey) });
          try {
            await stripe.webhookEndpoints.del(webhookEndpointId);
            logger.info('[PaymentActions] Deleted Stripe webhook endpoint', { endpointId: webhookEndpointId, tenantId: tenant });
          } catch (webhookError: any) {
            // A prior interrupted cleanup may already have deleted it.
            if (webhookError?.code !== 'resource_missing' && webhookError?.raw?.code !== 'resource_missing') throw webhookError;
          }
        }
        // Clear the cleanup marker only after Stripe deletion. The row remains
        // disabled if this second commit fails, so retries can safely repeat it.
        await knex.transaction(async (cleanupTrx) => {
          await tenantDb(cleanupTrx, tenant).table('payment_provider_configs').where({ config_id: config?.config_id }).update({
            configuration: knex.raw("configuration - 'webhook_endpoint_id'"),
            webhook_secret_vault_path: null,
            updated_at: knex.fn.now(),
          });
        }, lockedConnection ? { connection: lockedConnection } : undefined);
        try { await secretProvider.deleteTenantSecret(tenant, 'stripe_payment_webhook_secret'); } catch { /* absent secret */ }
      });
    });

    logger.info('[PaymentActions] Stripe disconnected', {
      tenantId: tenant,
      userId: user.user_id,
    });

    return { success: true };
  } catch (error) {
    logger.error('[PaymentActions] Failed to disconnect Stripe', { error });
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
  const expirationError = validatePaymentSettingsInput(settings);
  if (expirationError) {
    return { success: false, error: expirationError };
  }

  try {
    const { knex } = await createTenantKnex();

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
export const testStripeConnectionAction = withAuth(async (user, { tenant }): Promise<PaymentActionResult<{ status: string; permissions: Record<string, string>; capabilities: ReturnType<typeof stripeCapabilityStatuses>; unavailableCapabilities: Array<{ capability: string; permissionId: string; status: 'denied' | 'unchecked' }> }>> => {
  try {
    const { knex } = await createTenantKnex();
    const { secretKey } = await readStripeCredentials(knex, tenant);

    if (!secretKey) {
      return { success: false, error: 'Stripe not configured' };
    }

    const stripe = new Stripe(secretKey, {
      apiVersion: '2024-12-18.acacia' as any,
      ...stripeApiOverride(secretKey),
    });

    const permissions = await checkStripePermissions(stripe, secretKey);
    const requiredDenials = requiredStripePermissionDenials(permissions);
    if (requiredDenials.length) {
      return {
        success: false,
        error: requiredDenials.map(({ id }) => describeStripePermissionFailure(id)).join(' ') + autoPayNotice(permissions.payment_intent_write),
        data: {
          status: 'Permission check failed',
          permissions,
          capabilities: stripeCapabilityStatuses(permissions),
          unavailableCapabilities: unavailableStripeCapabilities(permissions),
        },
      };
    }
    const requiredUnknowns = requiredStripePermissionUnknowns(permissions);
    if (requiredUnknowns.length) return {
      success: false,
      error: `Could not verify required Stripe permissions (${describeUnverifiedPermissions(requiredUnknowns)}). These will be checked on first use; core payments are not verified.${autoPayNotice(permissions.payment_intent_write)}`,
      data: { status: 'Permission check inconclusive', permissions, capabilities: stripeCapabilityStatuses(permissions), unavailableCapabilities: unavailableStripeCapabilities(permissions) },
    };
    // webhook_write is intentionally checked on first use because Stripe's
    // permission-before-existence behavior is not verified. Test Connection
    // must say so explicitly instead of implying that all permissions passed.
    const webhookWrite = STRIPE_PERMISSION_MANIFEST.find(({ id }) => id === 'webhook_write')!;
    if (secretKey.startsWith('rk_') && webhookWrite.probe.kind === 'first-use') return {
      success: false,
      error: 'Could not verify webhook write permission (webhook_write) for the webhooks capability. It will be checked on first use.',
      data: { status: 'Webhook write permission not verified', permissions, capabilities: stripeCapabilityStatuses(permissions), unavailableCapabilities: unavailableStripeCapabilities(permissions) },
    };
    let accountId = 'unknown';
    try { accountId = (await stripe.accounts.retrieve()).id; } catch (error: any) {
      if (error?.type === 'StripeAuthenticationError') return { success: false, error: 'Invalid API key - please reconnect' };
    }

    return {
      success: true,
      data: {
        status: `Connected to Stripe account: ${accountId}`,
        permissions,
        capabilities: stripeCapabilityStatuses(permissions),
        unavailableCapabilities: unavailableStripeCapabilities(permissions),
      },
    };
  } catch (error: any) {
    logger.error('[PaymentActions] Stripe connection test failed', { error });

    const errorMessage = stripeFailureMessage(error, 'Connection test failed');
    return { success: false, error: errorMessage === 'Invalid Stripe secret key' ? 'Invalid API key - please reconnect' : errorMessage };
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
    // Validate webhook secret format
    if (!webhookSecret.startsWith('whsec_')) {
      return { success: false, error: 'Invalid webhook secret format (should start with whsec_)' };
    }

    const { knex } = await createTenantKnex();
    const secretProvider = await getSecretProviderInstance();

    // Check if Stripe is configured
    const config = await tenantDb(knex, tenant).table<IPaymentProviderConfig>('payment_provider_configs')
      .where({
        provider_type: 'stripe',
      })
      .first();

    if (!config) {
      return { success: false, error: 'Stripe not configured. Please connect Stripe first.' };
    }

    // Store the webhook secret
    await secretProvider.setTenantSecret(
      tenant,
      'stripe_payment_webhook_secret',
      webhookSecret
    );

    // Update the config to point to the webhook secret
    await tenantDb(knex, tenant).table('payment_provider_configs')
      .where({ config_id: config.config_id })
      .update({
        webhook_secret_vault_path: `tenant/${tenant}/stripe_payment_webhook_secret`,
        updated_at: knex.fn.now(),
      });

    logger.info('[PaymentActions] Webhook secret saved manually', {
      tenantId: tenant,
      userId: user.user_id,
    });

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
  let operation = 'webhookEndpoints.list';
  try {
    const { knex } = await createTenantKnex();
    const secretProvider = await getSecretProviderInstance();
    return await withLockedStripeConfig(knex, tenant, async (trx, config) => {
    const secretKey = config && await secretProvider.getTenantSecret(tenant,
      config.credentials_vault_path?.endsWith('/stripe_payment_secret_key_alternate')
        ? 'stripe_payment_secret_key_alternate' : 'stripe_payment_secret_key');

    if (!config || !config.is_enabled) {
      return { success: false, error: 'Stripe not configured. Please connect Stripe first.' };
    }

    // Get the secret key from vault
    if (!secretKey) {
      return { success: false, error: 'Stripe credentials not found. Please reconnect Stripe.' };
    }

    const stripe = new Stripe(secretKey, {
      apiVersion: '2024-12-18.acacia' as any,
      ...stripeApiOverride(secretKey),
    });

    // Get the webhook URL
    const baseUrl = getStripeBaseUrl();
    const { tenantUrl: webhookUrl, legacyUrl } = stripeWebhookUrls(baseUrl, tenant);

    let webhookEndpointId: string | null = null;
    let webhookSecret: string | null = null;

    // Check for existing webhook endpoints
    const existingWebhooks = await stripe.webhookEndpoints.list({ limit: 100 });
    const existingEndpoint = existingWebhooks.data.find(
      (endpoint) => endpoint.url === webhookUrl || endpoint.url === legacyUrl
    );

    if (existingEndpoint) {
      // Delete existing endpoint to get a fresh secret
      logger.info('[PaymentActions] Deleting existing webhook endpoint for retry', {
        endpointId: existingEndpoint.id,
        tenantId: tenant,
      });
      operation = 'webhookEndpoints.del';
      await stripe.webhookEndpoints.del(existingEndpoint.id);
    }

    // Create new webhook endpoint
    logger.info('[PaymentActions] Creating Stripe webhook endpoint (retry)', {
      webhookUrl,
      tenantId: tenant,
    });

    operation = 'webhookEndpoints.create';
    const webhookEndpoint = await stripe.webhookEndpoints.create({
      url: webhookUrl,
      enabled_events: STRIPE_WEBHOOK_EVENTS,
      description: `AlgaPSA payment webhook for tenant ${tenant}`,
      metadata: {
        tenant_id: tenant,
        created_by: 'alga-psa',
      },
    });

    webhookEndpointId = webhookEndpoint.id;
    webhookSecret = webhookEndpoint.secret || null;

    if (!webhookSecret) {
      return { success: false, error: 'Failed to get webhook secret from Stripe' };
    }

    // Store the webhook secret
    await secretProvider.setTenantSecret(
      tenant,
      'stripe_payment_webhook_secret',
      webhookSecret
    );

    // Update the config with webhook info
    const configuration = config.configuration as any;
    await tenantDb(trx, tenant).table('payment_provider_configs')
      .where({ config_id: config.config_id })
      .update({
        configuration: {
          ...configuration,
          webhook_endpoint_id: webhookEndpointId,
        },
        webhook_secret_vault_path: `tenant/${tenant}/stripe_payment_webhook_secret`,
        updated_at: knex.fn.now(),
      });

    await reconcileStripeWebhookEvents(tenant);

    logger.info('[PaymentActions] Webhook configuration retry successful', {
      endpointId: webhookEndpointId,
      tenantId: tenant,
    });

    return { success: true, data: { webhookConfigured: true } };
    });
  } catch (error: any) {
    logger.error('[PaymentActions] Failed to retry webhook configuration', { error });

    if (error.type === 'StripeAuthenticationError') {
      return { success: false, error: 'Invalid API key - please reconnect Stripe' };
    }
    const missingPermission = getStripePermissionId(error, operation);
    if (missingPermission) return { success: false, error: describeStripePermissionFailure(missingPermission) };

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
