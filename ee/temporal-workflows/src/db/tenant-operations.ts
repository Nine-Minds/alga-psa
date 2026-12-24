import { ensureMiscellaneousService } from '@alga-psa/db';
import { Context, ApplicationFailure } from '@temporalio/activity';
import { runAsTenantTeardown, tenantDb } from '@alga-psa/db';
import { getAdminConnection, withAdminTransactionRetryReadOnly } from '@alga-psa/db/admin.js';
import { createClientWithDefaults } from '@alga-psa/shared/models/clientCreation.js';
import type { Knex } from 'knex';
import type {
  CreateTenantActivityInput,
  CreateTenantActivityResult,
  SetupTenantDataActivityInput,
  SetupTenantDataActivityResult
} from '../types/workflow-types.js';
import { updateSubscriptionMetadata } from '../services/stripe-service.js';
import { getSecret } from '@alga-psa/core/secrets';
import { tierFromStripeProduct } from '@ee/lib/stripe/stripeTierMapping.js';
import { isSelfServeProductCode, normalizeProductCode } from './product-bootstrap-resolver.js';
import type { SeedRunLog } from './onboarding-seeds-operations.js';
import { runTenantBootstrapTransaction, type TenantBootstrapContext } from './tenant-bootstrap-context.js';
import { createDefaultProviderConfig } from '@alga-psa/email/providerConfig';

const logger = () => Context.current().log;
const TENANT_CREATION_SUBSCRIPTION_DISCOVERY_CONTEXT = 'tenant-creation-subscription-discovery';
const TENANT_CREATION_BOOTSTRAP_CONTEXT = 'tenant-creation-bootstrap';

/** A reserved operation that authorizes bootstrapping a non-self-serve tenant.
 * `verify` runs inside the bootstrap transaction and returns the pre-minted
 * identifiers the new tenant must adopt, or throws if the call does not match. */
export interface CoManagedBootstrapOperation {
  verify(trx: Knex.Transaction, input: CreateTenantActivityInput): Promise<{ clientId: string }>;
}

export interface InsertStripeSubscriptionForTenantInput {
  tenantId: string;
  stripeCustomerInternalId: string;
  stripeSubscriptionId: string;
  stripeSubscriptionItemId?: string;
  stripePriceId: string;
  stripeBaseItemId?: string;
  stripeBasePriceId?: string;
  quantity?: number;
}

/**
 * Claim a Stripe customer id for a tenant in the global stripe_customer_bindings table
 * (alga-2026-0002926). Must run in the same transaction as the stripe_customers insert.
 * Idempotent for the same tenant; throws if another tenant already holds the id.
 */
// LEVERAGE: pattern stripe-customer-binding-claim — same claim as ee/server stripeCustomerOwnership.bindStripeCustomerId; temporal-workflows cannot import @ee/lib in production code.
export async function bindStripeCustomerToTenant(
  trx: Knex.Transaction,
  tenantId: string,
  stripeCustomerId: string,
): Promise<void> {
  const scoped = tenantDb(trx, tenantId);
  const claimed = await scoped.table('stripe_customer_bindings')
    .insert({ stripe_customer_external_id: stripeCustomerId, tenant: tenantId })
    .onConflict('stripe_customer_external_id')
    .ignore()
    .returning('stripe_customer_external_id');
  if (claimed.length > 0) return;
  const existing = await scoped
    .unscoped('stripe_customer_bindings', 'Global uniqueness check: which tenant already holds this Stripe customer id')
    .where({ stripe_customer_external_id: stripeCustomerId })
    .first();
  if (existing?.tenant !== tenantId) {
    throw new Error(`Stripe customer ${stripeCustomerId} is already bound to another tenant`);
  }
}

export async function insertStripeSubscriptionForTenant(
  trx: Knex.Transaction,
  input: InsertStripeSubscriptionForTenantInput,
): Promise<{ inserted: boolean; missingPrice: boolean }> {
  const log = logger();
  const knex = await getAdminConnection();
  const MASTER_TENANT_ID = await getSecret('master_billing_tenant_id', 'MASTER_BILLING_TENANT_ID');

  if (!MASTER_TENANT_ID) {
    throw new Error('MASTER_BILLING_TENANT_ID not configured');
  }

  const masterBillingDb = tenantDb(trx, MASTER_TENANT_ID);
  const price = await masterBillingDb.table('stripe_prices')
    .where({
      stripe_price_external_id: input.stripePriceId,
    })
    .first();

  if (!price) {
    log.warn(`Price ${input.stripePriceId} not found in database. Subscription will not be created.`);
    return { inserted: false, missingPrice: true };
  }

  const subscriptionData: any = {
    tenant: input.tenantId,
    stripe_subscription_id: trx.raw('gen_random_uuid()'),
    stripe_subscription_external_id: input.stripeSubscriptionId,
    stripe_subscription_item_id: input.stripeSubscriptionItemId,
    stripe_customer_id: input.stripeCustomerInternalId,
    stripe_price_id: price.stripe_price_id,
    status: 'active',
    quantity: input.quantity || 1,
    current_period_start: knex.fn.now(),
    current_period_end: trx.raw(`NOW() + INTERVAL '1 month'`),
    created_at: knex.fn.now(),
    updated_at: knex.fn.now(),
  };

  if (input.stripeBaseItemId) {
    subscriptionData.stripe_base_item_id = input.stripeBaseItemId;

    if (input.stripeBasePriceId) {
      const basePrice = await masterBillingDb.table('stripe_prices')
        .where({
          stripe_price_external_id: input.stripeBasePriceId,
        })
        .first();

      if (basePrice) {
        subscriptionData.stripe_base_price_id = basePrice.stripe_price_id;
      } else {
        log.warn(`Base price ${input.stripeBasePriceId} not found in database`);
      }
    }
  }

  await tenantDb(trx, input.tenantId).table('stripe_subscriptions')
    .insert(subscriptionData)
    .returning('*');

  return { inserted: true, missingPrice: false };
}

/**
 * Create a new tenant in the main application database
 */
export async function createTenantInDB(
  input: CreateTenantActivityInput,
  context?: TenantBootstrapContext & { coManagedOperation?: CoManagedBootstrapOperation },
): Promise<CreateTenantActivityResult> {
  const log = context?.log ?? logger();
  log.info('Creating tenant in database', {
    tenantName: input.tenantName,
    licenseCount: input.licenseCount
  });

  if (typeof input.tenantName !== 'string' || !input.tenantName.trim()) {
    throw ApplicationFailure.nonRetryable('Tenant name is required', 'ValidationError');
  }

  try {
    const knex = context?.transaction ?? await getAdminConnection();

    // Durable idempotency guard: refuse to mint a second tenant for a Stripe
    // subscription that was already provisioned. Backstops the Temporal reuse
    // policy for the case where the prior run has aged out of retention and the
    // subscription metadata stamp was never written.
    if (input.stripeSubscriptionId) {
      const existing = await tenantDb(knex, TENANT_CREATION_SUBSCRIPTION_DISCOVERY_CONTEXT)
        .unscoped(
          'stripe_subscriptions',
          'tenant creation checks existing Stripe subscription before tenant context exists'
        )
        .where('stripe_subscription_external_id', input.stripeSubscriptionId)
        .first('tenant');
      if (existing?.tenant) {
        throw ApplicationFailure.nonRetryable(
          `Tenant ${existing.tenant} already provisioned for Stripe subscription ${input.stripeSubscriptionId}; refusing to create a duplicate`,
          'DuplicateError',
        );
      }
    }

    const result = await runTenantBootstrapTransaction(context?.transaction, async (trx: Knex.Transaction) => {
      // Products that are not self-serve exist only for a reserved operation.
      // The reservation's own verifier decides whether this call matches it; a
      // mismatch throws instead of minting a second tenant.
      let reservedClientId: string | undefined;
      if (!isSelfServeProductCode(normalizeProductCode(input.productCode))) {
        if (!context?.transaction || !context.coManagedOperation || input.stripeCustomerId || input.stripeSubscriptionId ||
            input.stripePriceId || input.appleIap || input.billingSource !== 'manual' || input.addons?.length) {
          throw new Error('This product can only be bootstrapped for a reserved operation with sponsorship billing');
        }
        reservedClientId = (await context.coManagedOperation.verify(trx, input)).clientId;
      }
      // Create tenant first (include admin email since it's required)
      const tenantCompanyName = input.companyName ?? input.tenantName;

      const tenantData: any = {
        client_name: tenantCompanyName,
        email: input.email.toLowerCase(),
        created_at: knex.fn.now(),
        updated_at: knex.fn.now()
      };

      // Adopt a pre-minted tenant id when provided (appliance install-code
      // redemption mints the id in the registry before the tenant exists).
      if (input.tenantId) {
        tenantData.tenant = input.tenantId;
      }

      // Record which system is paying for this tenant. Defaults to 'stripe'
      // at the DB level so existing flows don't need to change.
      if (input.billingSource) {
        tenantData.billing_source = input.billingSource;
      }

      // Add license count if provided
      if (input.licenseCount !== undefined) {
        tenantData.licensed_user_count = input.licenseCount;
        tenantData.last_license_update = knex.fn.now();
        tenantData.stripe_event_id = `temporal_${Date.now()}`; // Track that this came from Temporal
      }

      // Explicit plan override (IAP flow has no Stripe product to resolve from).
      if (input.plan) {
        tenantData.plan = input.plan;
      }
      if (input.productCode) {
        tenantData.product_code = normalizeProductCode(input.productCode);
      }

      // Resolve plan from Stripe price → product → tier
      if (input.stripePriceId) {
        try {
          const MASTER_TENANT_ID = await getSecret('master_billing_tenant_id', 'MASTER_BILLING_TENANT_ID');
          if (MASTER_TENANT_ID) {
            // Join stripe_prices → stripe_products to get product name
            const masterBillingDb = tenantDb(trx, MASTER_TENANT_ID);
            const priceQuery = masterBillingDb.table('stripe_prices as p');
            masterBillingDb.tenantJoin(priceQuery, 'stripe_products as prod', 'p.stripe_product_id', 'prod.stripe_product_id');
            const priceWithProduct = await priceQuery
              .where({
                'p.stripe_price_external_id': input.stripePriceId,
              })
              .select('prod.name as product_name')
              .first() as unknown as { product_name?: string } | undefined;

            if (priceWithProduct?.product_name) {
              tenantData.plan = tierFromStripeProduct(priceWithProduct.product_name);
              log.info('Resolved tenant tier from Stripe product', {
                productName: priceWithProduct.product_name,
                plan: tenantData.plan
              });
            } else {
              log.warn('Could not resolve product name for price, plan will be NULL', {
                stripePriceId: input.stripePriceId
              });
            }
          }
        } catch (error) {
          log.warn('Failed to resolve tier from Stripe price, plan will be NULL', {
            stripePriceId: input.stripePriceId,
            error: error instanceof Error ? error.message : 'Unknown error'
          });
        }
      }

      const tenantResult = await tenantDb(trx, TENANT_CREATION_BOOTSTRAP_CONTEXT)
        .unscoped('tenants', 'tenant creation inserts tenant row before tenant context exists')
        .insert(tenantData)
        .returning('tenant');

      const tenantId = tenantResult[0].tenant;
      log.info('Tenant created successfully', {
        tenantId,
        licenseCount: input.licenseCount,
        plan: tenantData.plan
      });

      // Insert Stripe customer and subscription if provided
      if (input.stripeCustomerId) {
        const tenantScopedDb = tenantDb(trx, tenantId);
        const MASTER_TENANT_ID = await getSecret('master_billing_tenant_id', 'MASTER_BILLING_TENANT_ID');

        if (!MASTER_TENANT_ID) {
          throw new Error('MASTER_BILLING_TENANT_ID not configured');
        }

        log.info('Creating Stripe customer record', {
          tenantId,
          stripeCustomerId: input.stripeCustomerId
        });

        await bindStripeCustomerToTenant(trx, tenantId, input.stripeCustomerId);
        const [stripeCustomer] = await tenantScopedDb.table('stripe_customers')
          .insert({
            tenant: tenantId,
            stripe_customer_id: trx.raw('gen_random_uuid()'), // Internal UUID
            stripe_customer_external_id: input.stripeCustomerId, // Stripe's ID (cus_...)
            billing_tenant: MASTER_TENANT_ID,
            email: input.email,
            name: input.clientName || input.companyName || input.tenantName,
            created_at: knex.fn.now(),
            updated_at: knex.fn.now(),
          })
          .returning('*');

        log.info('Stripe customer created successfully', {
          stripeCustomerId: input.stripeCustomerId,
          internalId: stripeCustomer.stripe_customer_id
        });

        // Insert Stripe subscription if provided
        if (input.stripeSubscriptionId && input.stripePriceId) {
          const subscriptionInsert = await insertStripeSubscriptionForTenant(trx, {
            tenantId,
            stripeCustomerInternalId: stripeCustomer.stripe_customer_id,
            stripeSubscriptionId: input.stripeSubscriptionId,
            stripeSubscriptionItemId: input.stripeSubscriptionItemId,
            stripePriceId: input.stripePriceId,
            stripeBaseItemId: input.stripeBaseItemId,
            stripeBasePriceId: input.stripeBasePriceId,
            quantity: input.licenseCount || 1,
          });

          if (subscriptionInsert.inserted) {
            log.info('Stripe subscription created successfully', {
              stripeSubscriptionId: input.stripeSubscriptionId
            });
          }
        }
      } else {
        log.info('No Stripe customer ID provided, skipping Stripe integration', {
          tenantId
        });
      }

      // Record Apple IAP subscription when present. This is the IAP equivalent
      // of the stripe_customers/stripe_subscriptions rows above, and keeps
      // tenant creation + subscription recording in a single transaction.
      if (input.billingSource === 'apple_iap' && input.appleIap) {
        log.info('Recording Apple IAP subscription', {
          tenantId,
          originalTransactionId: input.appleIap.originalTransactionId,
          productId: input.appleIap.productId,
        });

        await tenantDb(trx, tenantId).table('apple_iap_subscriptions').insert({
          tenant: tenantId,
          original_transaction_id: input.appleIap.originalTransactionId,
          app_account_token: input.appleIap.appAccountToken ?? null,
          product_id: input.appleIap.productId,
          bundle_id: input.appleIap.bundleId,
          environment: input.appleIap.environment,
          status: 'active',
          expires_at: input.appleIap.expiresAt ?? null,
          original_purchase_at: input.appleIap.originalPurchaseAt ?? null,
          latest_transaction_id: input.appleIap.latestTransactionId ?? null,
          created_at: knex.fn.now(),
          updated_at: knex.fn.now(),
        });
      }

      // Insert add-ons if provided
      if (input.addons && input.addons.length > 0) {
        await tenantDb(trx, tenantId).table('tenant_addons')
          .insert(input.addons.map(addon => ({
            tenant: tenantId,
            addon_key: addon,
            activated_at: knex.fn.now(),
          })));
        log.info('Tenant add-ons activated', { tenantId, addons: input.addons });
      }

      // Create client if name is provided (now with tenant ID)
      let clientId: string | undefined;

      const clientName = input.clientName ?? input.companyName;

      if (clientName) {
        const tenantScopedDb = tenantDb(trx, tenantId);
        // Routed through the shared creation seam so the MSP system client gets
        // its default billing profile at creation. The default-contract step is
        // gated on billing configuration and tax init tolerates an
        // unconfigured tenant, so both no-op this early; currency falls back to
        // 'USD' because default_billing_settings does not exist yet.
        const createdClient = await createClientWithDefaults(trx, tenantId, {
          // A reserved operation pre-mints its client id so later steps can address it.
          ...(reservedClientId ? { client_id: reservedClientId } : {}),
          client_name: clientName,
          client_type: 'company',
          is_inactive: false,
          properties: {
            type: 'msp',
            is_system_client: true,
            created_by: 'tenant_setup'
          }
        });
        clientId = createdClient.client_id;
        log.info('Client created', { clientId, clientName, tenantId });

        // Create default location for the MSP client with email from the tenant
        // setup and the billing address captured from Stripe when available.
        // Fields still unknown fall back to placeholders ('N/A'/'XX'/'Unknown')
        // to satisfy NOT NULL constraints; the onboarding wizard lets the user
        // correct them.
        const billing = input.billingAddress;
        let countryCode = 'XX';
        let countryName = 'Unknown';
        if (billing?.countryCode) {
          const country = await tenantScopedDb.table('countries')
            .where({ code: billing.countryCode.toUpperCase() })
            .first('code', 'name');
          if (country) {
            countryCode = country.code;
            countryName = country.name;
          } else {
            log.warn('Stripe billing country not found in countries table', {
              countryCode: billing.countryCode,
            });
          }
        }
        await tenantScopedDb.table('client_locations')
          .insert({
            location_id: knex.raw('gen_random_uuid()'),
            client_id: clientId,
            tenant: tenantId,
            location_name: 'Main Office',
            email: input.email.toLowerCase(), // default contact email (lowercased)
            phone: billing?.phone || '',
            address_line1: billing?.line1 || 'N/A',
            address_line2: billing?.line2 || null,
            city: billing?.city || 'N/A',
            state_province: billing?.state || null,
            postal_code: billing?.postalCode || null,
            country_code: countryCode,
            country_name: countryName,
            is_default: true,
            is_active: true,
            created_at: knex.fn.now(),
            updated_at: knex.fn.now()
          });
        log.info('Default location created', {
          clientId,
          email: input.email,
          hasBillingAddress: !!billing,
          countryCode,
        });

        // Note: Not updating tenant with client_id as column doesn't exist in schema
      }

      return { tenantId, clientId };
    });

    // Update Stripe subscription metadata with tenant ID (outside transaction)
    // This links the Stripe subscription to our tenant
    if (input.stripeSubscriptionId && result.tenantId) {
      try {
        log.info('Updating Stripe subscription metadata with tenant ID', {
          stripeSubscriptionId: input.stripeSubscriptionId,
          tenantId: result.tenantId
        });

        await updateSubscriptionMetadata(input.stripeSubscriptionId, {
          tenant_id: result.tenantId,
          tenant_name: input.clientName || input.companyName || input.tenantName,
        });

        log.info('Stripe subscription metadata updated successfully', {
          stripeSubscriptionId: input.stripeSubscriptionId,
          tenantId: result.tenantId
        });
      } catch (metadataError) {
        // Log the error but don't fail the tenant creation
        // The subscription exists in our DB, metadata update is optional
        log.error('Failed to update Stripe subscription metadata (non-fatal)', {
          error: metadataError instanceof Error ? metadataError.message : 'Unknown error',
          stripeSubscriptionId: input.stripeSubscriptionId,
          tenantId: result.tenantId
        });
      }
    }

    return {
      tenantId: result.tenantId,
      clientId: result.clientId,
    };

  } catch (error) {
    // Preserve structured failures (e.g. the non-retryable DuplicateError guard)
    // so Temporal's retry/non-retry classification survives.
    if (error instanceof ApplicationFailure) {
      throw error;
    }
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    log.error('Failed to create tenant', { error: errorMessage });
    throw new Error(`Failed to create tenant: ${errorMessage}`);
  }
}

/**
 * Set up initial tenant data (contract lines, default settings, etc.)
 */
export async function setupTenantDataInDB(
  input: SetupTenantDataActivityInput,
  context?: TenantBootstrapContext,
): Promise<SetupTenantDataActivityResult> {
  const log = context?.log ?? logger();
  log.info('Setting up tenant data', { tenantId: input.tenantId });

  try {
    const knex = context?.transaction ?? await getAdminConnection();
    const setupSteps: string[] = [];

    await runTenantBootstrapTransaction(context?.transaction, async (trx: Knex.Transaction) => {
      await ensureMiscellaneousService(trx, input.tenantId);
      // Set up tenant email settings with defaults (simple insert, no ON CONFLICT to avoid distributed table issues)
      try {
        // Keep a caught SQL error from aborting other setup steps.
        await trx.transaction(async (stepTrx) => {
          const trx = stepTrx;
          const db = tenantDb(trx, input.tenantId);
          const emailProvider = input.emailProvider ?? 'resend';
          await db.table('tenant_email_settings')
            .insert({
              tenant: input.tenantId,
              email_provider: emailProvider,
              provider_configs: JSON.stringify([
                createDefaultProviderConfig(emailProvider, { isEnabled: false }),
              ]),
              fallback_enabled: true,
              tracking_enabled: false
            });
          setupSteps.push('email_settings');
          log.info('Tenant email settings created successfully', { tenantId: input.tenantId });
        });
      } catch (error) {
        // If it already exists, that's fine - log but don't block tenant creation
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        log.warn('Failed to create tenant email settings (non-blocking)', {
          tenantId: input.tenantId,
          error: errorMessage
        });
      }

      // Initialize tenant settings with onboarding flags set to false
      try {
        // Keep a caught SQL error from aborting other setup steps.
        await trx.transaction(async (stepTrx) => {
          const trx = stepTrx;
          const db = tenantDb(trx, input.tenantId);
          await db.table('tenant_settings')
            .insert({
              tenant: input.tenantId,
              onboarding_completed: false,
              onboarding_skipped: false,
              onboarding_data: null,
              settings: null,
              created_at: knex.fn.now(),
              updated_at: knex.fn.now()
            });
          setupSteps.push('tenant_settings');
          log.info('Tenant settings created successfully', { tenantId: input.tenantId });
        });
      } catch (error) {
        // If it already exists, that's fine - log but don't block tenant creation
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        log.warn('Failed to create tenant settings (non-blocking)', {
          tenantId: input.tenantId,
          error: errorMessage
        });
      }

      // Create tenant-client association if we have a client/company id
      if (input.clientId) {
        try {
          // Keep a caught SQL error from aborting other setup steps.
          await trx.transaction(async (stepTrx) => {
            const trx = stepTrx;
            const db = tenantDb(trx, input.tenantId);
            await db.table('tenant_companies')
              .insert({
                tenant: input.tenantId,
                client_id: input.clientId,
                is_default: true
              });
            setupSteps.push('tenant_client_association');
            log.info('Tenant-client association created successfully', { tenantId: input.tenantId, clientId: input.clientId });
          });
        } catch (error) {
          // If it already exists, that's fine - log but don't block tenant creation
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          log.warn('Failed to create tenant-client association (non-blocking)', {
            tenantId: input.tenantId,
            clientId: input.clientId,
            error: errorMessage
          });
        }
      }

      // Initialize tenant notification settings from global defaults
      try {
        // Keep a caught SQL error from aborting other setup steps.
        await trx.transaction(async (stepTrx) => {
          const trx = stepTrx;
          const db = tenantDb(trx, input.tenantId);
          // Seed email notification category settings
          const categories = await db.table('notification_categories')
            .select('id', 'is_enabled', 'is_default_enabled');

          if (categories.length > 0) {
            await db.table('tenant_notification_category_settings')
              .insert(categories.map(category => ({
                tenant: input.tenantId,
                tenant_notification_category_setting_id: trx.raw('gen_random_uuid()'),
                category_id: category.id,
                is_enabled: category.is_enabled,
                is_default_enabled: category.is_default_enabled,
                created_at: knex.fn.now(),
                updated_at: knex.fn.now()
              })));
          }

          // Seed email notification subtype settings
          const subtypes = await db.table('notification_subtypes')
            .select('id', 'is_enabled', 'is_default_enabled');

          if (subtypes.length > 0) {
            await db.table('tenant_notification_subtype_settings')
              .insert(subtypes.map(subtype => ({
                tenant: input.tenantId,
                tenant_notification_subtype_setting_id: trx.raw('gen_random_uuid()'),
                subtype_id: subtype.id,
                is_enabled: subtype.is_enabled,
                is_default_enabled: subtype.is_default_enabled,
                created_at: knex.fn.now(),
                updated_at: knex.fn.now()
              })));
          }

          // Seed internal notification category settings
          const internalCategories = await db.table('internal_notification_categories')
            .select('internal_notification_category_id', 'is_enabled', 'is_default_enabled');

          if (internalCategories.length > 0) {
            await db.table('tenant_internal_notification_category_settings')
              .insert(internalCategories.map(category => ({
                tenant: input.tenantId,
                tenant_internal_notification_category_setting_id: trx.raw('gen_random_uuid()'),
                category_id: category.internal_notification_category_id,
                is_enabled: category.is_enabled,
                is_default_enabled: category.is_default_enabled,
                created_at: knex.fn.now(),
                updated_at: knex.fn.now()
              })));
          }

          // Seed internal notification subtype settings
          const internalSubtypes = await db.table('internal_notification_subtypes')
            .select('internal_notification_subtype_id', 'is_enabled', 'is_default_enabled');

          if (internalSubtypes.length > 0) {
            await db.table('tenant_internal_notification_subtype_settings')
              .insert(internalSubtypes.map(subtype => ({
                tenant: input.tenantId,
                tenant_internal_notification_subtype_setting_id: trx.raw('gen_random_uuid()'),
                subtype_id: subtype.internal_notification_subtype_id,
                is_enabled: subtype.is_enabled,
                is_default_enabled: subtype.is_default_enabled,
                created_at: knex.fn.now(),
                updated_at: knex.fn.now()
              })));
          }

          setupSteps.push('notification_settings');
          log.info('Tenant notification settings created successfully', { tenantId: input.tenantId });
        });
      } catch (error) {
        // Log but don't block tenant creation - notifications will fall back to global settings
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        log.warn('Failed to create tenant notification settings (non-blocking)', {
          tenantId: input.tenantId,
          error: errorMessage
        });
      }

      log.info('Tenant data setup steps completed', { tenantId: input.tenantId, setupSteps });
    });

    log.info('Tenant data setup completed', {
      tenantId: input.tenantId,
      setupSteps: setupSteps.length
    });

    return {
      setupSteps,
    };

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    log.error('Failed to setup tenant data', { error: errorMessage });
    throw new Error(`Failed to setup tenant data: ${errorMessage}`);
  }
}

/**
 * Rollback tenant creation (for error handling)
 */
export async function rollbackTenantInDB(
  tenantId: string,
  options?: { log?: SeedRunLog },
): Promise<void> {
  const log = options?.log ?? logger();
  log.info('Rolling back tenant creation', { tenantId });

  try {
    await withAdminTransactionRetryReadOnly(async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenantId);
      // Delete in proper order to avoid foreign key violations

      // Delete role assignments, grants, permissions and roles (user_roles also references users)
      // Whole-tenant teardown: admitted by the managed-role ownership guard (deletes of this tenant only).
      await runAsTenantTeardown(tenantId, async () => {
        for (const table of ['user_roles', 'role_permissions', 'permissions', 'roles']) {
          await db.table(table).delete();
        }
      });

      // Delete users (references tenant)
      await db.table('users').delete();

      // Delete tenant_companies associations (references tenant and clients)
      await db.table('tenant_companies').delete();

      // Delete tenant_email_settings (references tenant indirectly)
      await db.table('tenant_email_settings').delete();

      // Delete tenant_settings (references tenant)
      await db.table('tenant_settings').delete();

      // Delete tenant add-ons
      await db.table('tenant_addons').delete();

      // Delete tenant notification settings
      await db.table('tenant_notification_category_settings').delete();
      await db.table('tenant_notification_subtype_settings').delete();
      await db.table('tenant_internal_notification_category_settings').delete();
      await db.table('tenant_internal_notification_subtype_settings').delete();

      // Setup seeds a tenant-owned default service catalog. It must be removed
      // before the tenant row because the catalog has a tenant foreign key.
      await db.table('service_catalog').delete();

      // The creation seam gives the MSP system client a default billing
      // profile and a tax settings row; both carry a foreign key to clients
      // (the billing profile FK is NO ACTION), so they go first.
      await db.table('client_tax_rates').delete();
      await db.table('client_tax_settings').delete();
      await db.table('client_billing_profiles').delete();

      // Delete clients (references tenant)
      await db.table('clients').delete();

      // Delete the tenant last
      await db.table('tenants').delete();
    });

    log.info('Tenant rollback completed', { tenantId });

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    log.error('Failed to rollback tenant', { error: errorMessage, tenantId });
    // Don't throw here - rollback failures shouldn't mask the original error
  }
}
