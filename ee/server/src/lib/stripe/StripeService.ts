/**
 * StripeService - Handles all Stripe integration logic for AlgaPSA
 *
 * Phase 1: License purchasing for Nine Minds customers
 * Phase 2: Multi-tenant billing with Stripe Connect
 *
 * Key responsibilities:
 * - Customer management (create, import, sync)
 * - Checkout session creation (embedded mode)
 * - Subscription management (create, update, cancel)
 * - Webhook event processing
 * - Database synchronization
 */

import Stripe from 'stripe';
import { Knex } from 'knex';
import { getConnection } from '@/lib/db/db';
import { tenantDb } from '@alga-psa/db';
import { auditLog } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { startTenantDeletionWorkflow } from '@ee/lib/tenant-management/workflowClient';
import { ADD_ONS, type AddOnKey, type TenantTier } from '@alga-psa/types';
import { tierFromStripeProduct } from './stripeTierMapping';
import { stripeApiOverride } from './stripeApiOverride';
import { countLicensedInternalUsers, lockCoManagedSponsorPool, reconcileHostedCoManagedEntitlement, runCoManagedPurchase, type CoManagedPurchaseResult } from '@alga-psa/licensing';
import { bindTrialPurchase, reconcileTrialPurchase, releaseTrialPurchase, type SeatTrialQuote } from '../co-managed/seatTrialConversion';
import { billingPeriodEnd, coManagedSnapshotFromStripe, isCoManagedSubscription, assertCoManagedPrice, currentProSubscriptionExpiry, recognizesPrice } from './coManagedSubscription';
import { CoManagedPurchaseBlockedError } from './coManagedPurchaseErrors';
import {
  StripeOwnershipError,
  bindStripeCustomerId,
  selectOwnedCustomer,
  stripeMetadataClaimsOtherTenant,
  stripeMetadataTenant,
  stripeMetadataTenants,
} from './stripeCustomerOwnership';
import { repairStripeCustomerTenantMetadata, type StripeCustomerMetadataRepairResult } from './stripeCustomerMetadataRepair';
import { dispatchPaymentEvent } from './paymentEventRegistry';
import { createCoManagedPaymentHandlers } from './coManagedPaymentEvents';
import { bindPortalPurchase, deliverPendingFulfillments, handlePortalPurchaseEvent, PortalFulfillmentRetryableError, portalPurchaseIdOfEvent, reconcilePortalPurchase } from './coManagedFulfillment';
import {
  CO_MANAGED_SEAT_OFFER_KEY, OfferTermsChangedError, UnmappedPriceError, type CatalogOperator, type OfferCatalog, type ResolvedOffer,
} from './offerCatalog';
import { createBillingOfferCatalog, resolveStripeSecretKey } from './offerCatalog/catalogFactory';

/** The one supported co-managed seat cadence. A new cadence is a new catalog identity, not a flag. */
const CO_MANAGED_SEAT_INTERVAL = 'month' as const;

import {
  getAppleIapConfig,
  getAllSubscriptionStatuses,
  verifyRenewalInfoJws,
} from '@/lib/iap/appStoreServer';

/**
 * Error thrown by Stripe-side billing methods that refuse to operate on an
 * Apple IAP tenant. The action layer catches this and routes the user to the
 * IAP → Stripe transition flow (or shows an "add-ons unavailable" message).
 */
export class AppleIapBillingError extends Error {
  readonly code:
    | 'iap_upgrade_requires_transition'
    | 'iap_addons_unavailable'
    | 'iap_seat_changes_unavailable';
  constructor(
    code: 'iap_upgrade_requires_transition' | 'iap_addons_unavailable' | 'iap_seat_changes_unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'AppleIapBillingError';
    this.code = code;
  }
}

/**
 * Thrown when appliance-subscription lifecycle handling (alga-license mirror /
 * revoke / seat sync) fails. The webhook route detects it by duck-typing
 * (`retryable === true`) and answers 5xx so Stripe redelivers the event.
 */
export class ApplianceLifecycleSyncError extends Error {
  readonly retryable = true as const;
  readonly cause: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'ApplianceLifecycleSyncError';
    this.cause = cause;
  }
}

type IapSubscriptionContext = {
  originalTransactionId: string;
  status: string;
  autoRenewStatus: boolean;
  expiresAt: Date | null;
  transitionStripeSubscriptionExternalId: string | null;
};

const SOLO_PRO_TRIAL_DAYS = 30;

/** Webhook events that can change an appliance subscription's licensing state. */
const APPLIANCE_LIFECYCLE_EVENT_TYPES = new Set<string>([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.payment_failed',
  'invoice.paid',
]);

/**
 * Stripe embedded checkout requires an https return URL.
 * In local dev NEXTAUTH_URL is typically http://localhost:3000,
 * so we force the scheme to https for Stripe while keeping the rest of the URL intact.
 */
function getStripeReturnBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || 'https://localhost:3000';
  return raw.replace(/^http:\/\//, 'https://');
}

// Stripe configuration with secret provider support
async function getStripeConfig() {
  const secretProvider = await getSecretProviderInstance();

  // Get secrets using the secret provider system (supports env, filesystem, vault)
  // Try secret provider first, fall back to environment variables
  const secretKey = await resolveStripeSecretKey();

  let webhookSecret = await secretProvider.getAppSecret('stripe_webhook_secret');
  if (!webhookSecret && process.env.STRIPE_WEBHOOK_SECRET) {
    webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  }

  let publishableKey = await secretProvider.getAppSecret('stripe_publishable_key');
  if (!publishableKey && process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY) {
    publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  }

  // These are non-sensitive config, can come from env vars
  const masterTenantId = process.env.MASTER_BILLING_TENANT_ID;

  // Tier-specific prices. Pro is per-seat; Solo is a flat base price.
  const proPriceId = process.env.STRIPE_PRO_PRICE_ID || null;
  const soloBasePriceId = process.env.STRIPE_SOLO_BASE_PRICE_ID || null;

  // Annual prices (pay for 10 months, get 12 — ~17% discount)
  const proAnnualPriceId = process.env.STRIPE_PRO_ANNUAL_PRICE_ID || null;
  const soloBaseAnnualPriceId = process.env.STRIPE_SOLO_BASE_ANNUAL_PRICE_ID || null;
  const aiAddOnPriceId = process.env.STRIPE_AI_ADDON_PRICE_ID || null;
  const aiAddOnAnnualPriceId = process.env.STRIPE_AI_ADDON_ANNUAL_PRICE_ID || null;
  const enterpriseAddOnPriceId = process.env.STRIPE_ENTERPRISE_ADDON_PRICE_ID || null;
  const enterpriseAddOnAnnualPriceId = process.env.STRIPE_ENTERPRISE_ADDON_ANNUAL_PRICE_ID || null;

  // Early adopters prices (grandfathered customers migrated from preview)
  const earlyAdoptersBasePriceId = process.env.STRIPE_EARLY_ADOPTERS_BASE_PRICE_ID || null;
  const earlyAdoptersUserPriceId = process.env.STRIPE_EARLY_ADOPTERS_USER_PRICE_ID || null;
  const earlyAdoptersBaseAnnualPriceId = process.env.STRIPE_EARLY_ADOPTERS_BASE_ANNUAL_PRICE_ID || null;
  const earlyAdoptersUserAnnualPriceId = process.env.STRIPE_EARLY_ADOPTERS_USER_ANNUAL_PRICE_ID || null;

  // AlgaDesk prices (per-user only; product_code seam, not a tenant tier)
  const algadeskUserPriceId = process.env.STRIPE_ALGADESK_USER_PRICE_ID || null;
  const algadeskUserAnnualPriceId = process.env.STRIPE_ALGADESK_USER_ANNUAL_PRICE_ID || null;
  const algapsaUserPriceId = process.env.STRIPE_ALGAPSA_USER_PRICE_ID || null;
  const algapsaUserAnnualPriceId = process.env.STRIPE_ALGAPSA_USER_ANNUAL_PRICE_ID || null;

  if (!secretKey) {
    throw new Error('STRIPE_SECRET_KEY not found in secrets or environment');
  }

  if (!webhookSecret) {
    throw new Error('STRIPE_WEBHOOK_SECRET not found in secrets or environment');
  }

  if (!publishableKey) {
    throw new Error('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY not found in secrets or environment');
  }

  if (!masterTenantId) {
    throw new Error('MASTER_BILLING_TENANT_ID environment variable is required');
  }

  return {
    secretKey,
    webhookSecret,
    publishableKey,
    masterTenantId,
    proPriceId,
    soloBasePriceId,
    proAnnualPriceId,
    soloBaseAnnualPriceId,
    aiAddOnPriceId,
    aiAddOnAnnualPriceId,
    enterpriseAddOnPriceId,
    enterpriseAddOnAnnualPriceId,
    earlyAdoptersBasePriceId,
    earlyAdoptersUserPriceId,
    earlyAdoptersBaseAnnualPriceId,
    earlyAdoptersUserAnnualPriceId,
    algadeskUserPriceId,
    algadeskUserAnnualPriceId,
    algapsaUserPriceId,
    algapsaUserAnnualPriceId,
  };
}

// Database types
interface StripeCustomer {
  tenant: string;
  stripe_customer_id: string;
  stripe_customer_external_id: string;
  billing_tenant: string | null;
  email: string;
  name: string | null;
  metadata: Record<string, any> | null;
  created_at: Date;
  updated_at: Date;
}

interface StripeProduct {
  tenant: string;
  stripe_product_id: string;
  stripe_product_external_id: string;
  billing_tenant: string | null;
  name: string;
  description: string | null;
  product_type: 'license' | 'service' | 'addon';
  is_active: boolean;
  metadata: Record<string, any> | null;
  created_at: Date;
  updated_at: Date;
}

interface StripePrice {
  tenant: string;
  stripe_price_id: string;
  stripe_price_external_id: string;
  stripe_product_id: string;
  unit_amount: number;
  currency: string;
  recurring_interval: 'month' | 'year' | null;
  recurring_interval_count: number;
  is_active: boolean;
  metadata: Record<string, any> | null;
  created_at: Date;
  updated_at: Date;
}

interface StripeSubscription {
  tenant: string;
  stripe_subscription_id: string;
  stripe_subscription_external_id: string;
  stripe_subscription_item_id: string | null;
  stripe_customer_id: string;
  stripe_price_id: string;
  status: 'active' | 'canceled' | 'past_due' | 'trialing';
  quantity: number;
  stripe_base_item_id: string | null;
  stripe_base_price_id: string | null;
  billing_interval: 'month' | 'year';
  current_period_start: Date | null;
  current_period_end: Date | null;
  trial_end: Date | null;
  cancel_at: Date | null;
  canceled_at: Date | null;
  metadata: Record<string, any> | null;
  created_at: Date;
  updated_at: Date;
}

type TierPriceIds = {
  basePriceId: string;
  userPriceId: string | null;
};

type StripeLineItem = {
  price: string;
  quantity: number;
};

export interface ProductUpgradePreview {
  currentProduct: 'algadesk';
  targetProduct: 'psa';
  seatCount: number;
  billingInterval: 'month' | 'year';
  currentPerSeat: number;
  targetPerSeat: number;
  prorationAmount: number | null;
  currency: string;
}

type ProductUpgradeContext = {
  subscription: Stripe.Subscription;
  userItem: Stripe.SubscriptionItem;
  quantity: number;
  interval: 'month' | 'year';
  sourcePriceId: string;
  targetPriceId: string;
};

function tenantScopedTable<Row extends object = Record<string, any>>(
  conn: Knex,
  table: string,
  tenant: string
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(conn, tenant).table<Row>(table);
}

/**
 * A tenant's license (seat) subscriptions in the given statuses. Excludes
 * add-on subscriptions: those carry metadata.addon_key, license rows never do.
 */
function licenseSubscriptions(
  conn: Knex,
  tenant: string,
  statuses: readonly string[]
): Knex.QueryBuilder<Record<string, any>, Record<string, any>[]> {
  return tenantScopedTable(conn, 'stripe_subscriptions', tenant)
    .whereIn('status', [...statuses])
    .whereRaw("COALESCE(metadata->>'addon_key', '') = ''")
    .whereRaw("COALESCE(metadata->>'subscription_kind', '') <> 'co_managed'");
}

const RETIRED_PREMIUM_SCHEDULE_KEY = 'retired_premium_schedule_id';
const RETIRED_PREMIUM_SCHEDULE_SOURCE_KEY = 'retired_premium_schedule_source';
const RETIRED_PREMIUM_SCHEDULE_SOURCE = 'confirmed_premium_trial';
const RETIRED_PREMIUM_METADATA_KEYS = [
  'premium_trial',
  'premium_trial_started',
  'premium_trial_end',
  'premium_trial_confirmed',
  'premium_trial_effective_date',
  'premium_trial_reverted',
] as const;

function withoutRetiredPremiumMetadata(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const metadata = { ...(value as Record<string, any>) };
  for (const key of RETIRED_PREMIUM_METADATA_KEYS) {
    delete metadata[key];
  }
  delete metadata[RETIRED_PREMIUM_SCHEDULE_KEY];
  delete metadata[RETIRED_PREMIUM_SCHEDULE_SOURCE_KEY];
  return metadata;
}

export class StripeService {
  private stripe!: Stripe;
  private config!: Awaited<ReturnType<typeof getStripeConfig>>;
  private initPromise: Promise<void> | null = null;

  private async initialize() {
    this.config = await getStripeConfig();
    const clientOptions: Stripe.StripeConfig = {
      apiVersion: '2024-12-18.acacia' as any,
      typescript: true,
    };
    // Defaults to real Stripe; honoured only for a loopback endpoint with an sk_test_ key.
    Object.assign(clientOptions, stripeApiOverride(this.config.secretKey));
    this.stripe = new Stripe(this.config.secretKey, clientOptions);
    await this.cleanupRetiredPremiumSchedules();
  }

  /**
   * Release legacy Premium subscription schedules before their future price
   * phase can activate. The migration keeps a temporary schedule pointer plus
   * confirmation provenance; successful cleanup removes both and the remote
   * trial metadata.
   */
  private async cleanupRetiredPremiumSchedules(
    connection?: Knex | Knex.Transaction,
  ): Promise<void> {
    try {
      let knex = connection;
      if (!knex) {
        const { getAdminConnection } = await import('@alga-psa/db/admin');
        knex = await getAdminConnection();
      }
      const subscriptions = await tenantDb(knex, '__retired_premium_schedule_cleanup__')
        .unscoped(
          'stripe_subscriptions',
          'retired Premium schedule cleanup scans legacy subscriptions across tenants',
        )
        .whereRaw('jsonb_exists(metadata, ?)', [RETIRED_PREMIUM_SCHEDULE_KEY])
        .whereRaw("metadata ->> ? = ?", [
          RETIRED_PREMIUM_SCHEDULE_SOURCE_KEY,
          RETIRED_PREMIUM_SCHEDULE_SOURCE,
        ])
        .select(
          'tenant',
          'stripe_subscription_id',
          'stripe_subscription_external_id',
          'metadata',
        );

      for (const subscription of subscriptions) {
        const scheduleId = subscription.metadata?.[RETIRED_PREMIUM_SCHEDULE_KEY];
        const scheduleSource = subscription.metadata?.[RETIRED_PREMIUM_SCHEDULE_SOURCE_KEY];
        if (
          typeof scheduleId !== 'string' ||
          scheduleId.length === 0 ||
          scheduleSource !== RETIRED_PREMIUM_SCHEDULE_SOURCE
        ) {
          continue;
        }

        try {
          const schedule = await this.stripe.subscriptionSchedules.retrieve(scheduleId);
          if (schedule.status === 'active' || schedule.status === 'not_started') {
            await this.stripe.subscriptionSchedules.release(scheduleId);
          }

          if (typeof subscription.stripe_subscription_external_id === 'string') {
            await this.stripe.subscriptions.update(
              subscription.stripe_subscription_external_id,
              {
                metadata: Object.fromEntries(
                  RETIRED_PREMIUM_METADATA_KEYS.map((key) => [key, '']),
                ),
              },
            );
          }

          await tenantDb(knex, subscription.tenant)
            .table('stripe_subscriptions')
            .where({ stripe_subscription_id: subscription.stripe_subscription_id })
            .update({
              metadata: withoutRetiredPremiumMetadata(subscription.metadata),
              updated_at: knex.fn.now(),
            });
        } catch (error) {
          logger.error(
            `[StripeService] Failed to release retired Premium schedule ${scheduleId} for tenant ${subscription.tenant}; cleanup will retry`,
            error,
          );
        }
      }
    } catch (error) {
      // Billing must remain available if the compatibility sweep cannot reach
      // the database. The retained marker makes the next initialization retry.
      logger.error('[StripeService] Failed to scan retired Premium schedules', error);
    }
  }

  private async ensureInitialized() {
    if (!this.initPromise) {
      this.initPromise = this.initialize();
    }

    await this.initPromise;
  }

  /**
   * Get the initialized Stripe client
   * Use this instead of directly accessing this.stripe to ensure initialization is complete
   */
  async getStripeClient(): Promise<Stripe> {
    await this.ensureInitialized();
    return this.stripe;
  }

  /**
   * Returns true if Stripe can be initialized in the current environment.
   * This is useful for gating optional billing UX in dev/test stacks.
   */
  async isConfigured(): Promise<boolean> {
    try {
      await this.ensureInitialized();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get or import a Stripe customer for a tenant
   *
   * Strategy (fail-closed, alga-2026-0002926):
   * 1. Check if customer exists in our database
   * 2. If not, search Stripe by tenant email to find CANDIDATES only (email is
   *    not unique across tenants and is never proof of ownership)
   * 3. Keep only candidates whose metadata names this tenant; import iff exactly
   *    one. Zero candidates, zero owned, or several owned => refuse, write nothing.
   * 4. Import customer and (ownership-gated) subscription data
   *
   * Refusals throw StripeOwnershipError: the message is generic and safe for a
   * tenant user; candidate ids are logged server-side only. Operators recover via
   * linkStripeCustomerToTenant().
   */
  async getOrImportCustomer(tenantId: string): Promise<StripeCustomer> {
    await this.ensureInitialized();
    const knex = await getConnection(tenantId);

    // 1. Check database first
    let customer = await tenantScopedTable(knex, 'stripe_customers', tenantId)
      .first();

    if (customer) {
      const stripeCustomerId = customer.stripe_customer_external_id;
      const binding = stripeCustomerId
        ? await tenantDb(knex, tenantId)
            .unscoped('stripe_customer_bindings', 'Verify the global owner of an existing Stripe customer mapping')
            .where({ stripe_customer_external_id: stripeCustomerId })
            .first()
        : undefined;

      if (!binding || binding.tenant !== tenantId) {
        const err = new StripeOwnershipError(
          'already_bound',
          tenantId,
          stripeCustomerId ? [stripeCustomerId] : [],
          !binding
            ? 'Existing Stripe customer mapping has no global ownership binding.'
            : `Existing Stripe customer mapping belongs to this tenant but its binding names tenant ${binding.tenant}.`,
        );
        logger.warn(`[StripeService] Refusing existing Stripe customer mapping: ${err.detail}`);
        throw err;
      }

      let response: Stripe.Response<Stripe.Customer | Stripe.DeletedCustomer> | Stripe.Customer | Stripe.DeletedCustomer;
      try {
        response = await this.stripe.customers.retrieve(stripeCustomerId);
      } catch (cause) {
        const err = new StripeOwnershipError(
          'not_owned', tenantId, [stripeCustomerId],
          `Could not retrieve the existing Stripe customer to verify ownership: ${String(cause)}`,
        );
        logger.warn(`[StripeService] Refusing existing Stripe customer mapping: ${err.detail}`);
        throw err;
      }

      if (response.deleted) {
        const err = new StripeOwnershipError(
          'customer_deleted', tenantId, [stripeCustomerId], 'The mapped Stripe customer has been deleted.',
        );
        logger.warn(`[StripeService] Refusing existing Stripe customer mapping: ${err.detail}`);
        throw err;
      }

      const remoteCustomer = response as Stripe.Customer;
      if (remoteCustomer.id !== stripeCustomerId || stripeMetadataTenant(remoteCustomer) !== tenantId) {
        const unstamped = remoteCustomer.id === stripeCustomerId && stripeMetadataTenants(remoteCustomer).length === 0;
        const err = new StripeOwnershipError(
          unstamped ? 'unstamped' : 'not_owned', tenantId, [stripeCustomerId],
          remoteCustomer.id !== stripeCustomerId
            ? 'Stripe returned a different customer id for the existing mapping.'
            : unstamped
              ? 'Stripe customer metadata names no tenant.'
              : 'Stripe customer metadata does not name this tenant.',
        );
        logger.warn(`[StripeService] Refusing existing Stripe customer mapping: ${err.detail}`);
        throw err;
      }

      logger.info(`[StripeService] Customer found in database for tenant ${tenantId}`);
      return customer;
    }

    // 2. Customer not in database, fetch tenant info and search Stripe
    logger.info(`[StripeService] Customer not in database, searching Stripe for tenant ${tenantId}`);

    const tenant = await tenantScopedTable(knex, 'tenants', tenantId)
      .first();

    if (!tenant) {
      throw new Error(`Tenant ${tenantId} not found`);
    }

    // A missing email would make Stripe list *every* customer; refuse instead.
    if (!tenant.email || !String(tenant.email).trim()) {
      const err = new StripeOwnershipError('no_candidates', tenantId, [], 'tenant has no email to search Stripe with.');
      logger.warn(`[StripeService] Refusing Stripe customer import: ${err.detail}`);
      throw err;
    }

    // 3. Search Stripe by email for candidates only
    const stripeCustomers = await this.stripe.customers.list({
      email: tenant.email,
      limit: 10,
    });
    if (stripeCustomers.has_more) {
      logger.warn(`[StripeService] More than ${stripeCustomers.data.length} Stripe customers share the email for tenant ${tenantId}; only the first page is considered`);
    }

    const selection = selectOwnedCustomer(tenantId, stripeCustomers.data);
    if (selection.error) {
      logger.warn(`[StripeService] Refusing Stripe customer import: ${selection.error.detail}`);
      throw selection.error;
    }

    // 4. Import customer data (importStripeCustomer re-verifies ownership)
    logger.info(`[StripeService] Importing Stripe customer ${selection.customerId} for tenant ${tenantId}`);
    customer = await this.importStripeCustomer(tenantId, selection.customerId!, knex);

    // 5. Also import their active subscriptions (each one ownership-gated)
    await this.importCustomerSubscriptions(tenantId, selection.customerId!, knex);

    return customer;
  }

  /**
   * Import a Stripe customer into our database.
   *
   * Every import path is gated here: the freshly retrieved customer must name
   * `tenantId` in its metadata, and the external id is claimed in the global
   * stripe_customer_bindings table in the same transaction as the mapping row,
   * so one Stripe customer can never be bound to two tenants.
   */
  private async importStripeCustomer(
    tenantId: string,
    stripeCustomerId: string,
    knex?: Knex
  ): Promise<StripeCustomer> {
    const db = knex || (await getConnection(tenantId));

    // Fetch customer from Stripe
    const stripeCustomerResponse = await this.stripe.customers.retrieve(stripeCustomerId);

    if (stripeCustomerResponse.deleted) {
      throw new Error(`Stripe customer ${stripeCustomerId} has been deleted`);
    }

    // Type assertion - we've confirmed it's not deleted
    const stripeCustomer = stripeCustomerResponse as Stripe.Customer;

    // Re-verify ownership on the retrieved object (not on a search result)
    if (stripeMetadataTenant(stripeCustomer) !== tenantId) {
      const err = new StripeOwnershipError(
        'not_owned',
        tenantId,
        [stripeCustomer.id],
        'Stripe customer metadata does not name this tenant.',
      );
      logger.warn(`[StripeService] Refusing Stripe customer import: ${err.detail}`);
      throw err;
    }

    // Claim the id and insert the mapping atomically
    const customer = await db.transaction(async (trx) => {
      await this.bindStripeCustomerId(trx, tenantId, stripeCustomer.id);
      const [row] = await tenantDb(trx, tenantId).table<StripeCustomer>('stripe_customers')
        .insert({
          tenant: tenantId,
          stripe_customer_external_id: stripeCustomer.id,
          billing_tenant: this.config.masterTenantId,
          email: stripeCustomer.email || '',
          name: stripeCustomer.name,
          metadata: {
            imported_at: new Date().toISOString(),
            source: 'stripe_import',
          },
        })
        .returning('*');
      return row;
    });

    logger.info(`[StripeService] Imported Stripe customer ${stripeCustomerId} for tenant ${tenantId}`);
    return customer;
  }

  /** Claim the id globally before the stripe_customers write; see bindStripeCustomerId. */
  private async bindStripeCustomerId(trx: Knex | Knex.Transaction, tenantId: string, stripeCustomerId: string): Promise<void> {
    try {
      await bindStripeCustomerId(trx, tenantId, stripeCustomerId);
    } catch (err) {
      if (err instanceof StripeOwnershipError) logger.warn(`[StripeService] Refusing Stripe customer import: ${err.detail}`);
      throw err;
    }
  }

  /**
   * Operator-only recovery: bind a specific Stripe customer to a tenant when
   * automatic recovery fails closed (e.g. nm-store has not stamped tenant
   * metadata yet).
   *
   * AUTHORIZATION IS THE CALLER'S JOB: this method trusts `actor`; only call it
   * from an authenticated operator surface. It requires a non-empty actor and
   * reason and writes an audit_logs record in the same transaction as the mapping.
   *
   * Design choice: the operator IS the ownership proof, so a customer with NO
   * tenant metadata is STAMPED (tenant_id) before import; a customer whose
   * metadata names a different tenant, a deleted customer, or one already bound
   * to another tenant is refused. Subscriptions are imported through the same
   * per-subscription gate as the automatic path.
   */
  async linkStripeCustomerToTenant(
    tenantId: string,
    stripeCustomerId: string,
    options: { actor: string; reason: string },
  ): Promise<StripeCustomer> {
    const actor = options?.actor?.trim();
    const reason = options?.reason?.trim();
    if (!actor || !reason) {
      throw new Error('linkStripeCustomerToTenant requires a non-empty actor and reason');
    }
    await this.ensureInitialized();
    const knex = await getConnection(tenantId);

    const tenant = await tenantScopedTable(knex, 'tenants', tenantId).first();
    if (!tenant) {
      throw new Error(`Tenant ${tenantId} not found`);
    }
    const existingForTenant = await tenantScopedTable(knex, 'stripe_customers', tenantId).first();
    if (existingForTenant) {
      throw new Error(`Tenant ${tenantId} already has a Stripe customer mapping`);
    }

    const response = await this.stripe.customers.retrieve(stripeCustomerId);
    if (response.deleted) {
      throw new StripeOwnershipError('customer_deleted', tenantId, [stripeCustomerId], 'Stripe customer is deleted.');
    }
    const stripeCustomer = response as Stripe.Customer;

    const boundTo = await tenantDb(knex, tenantId)
      .unscoped('stripe_customer_bindings', 'Operator link: refuse customers already bound to another tenant')
      .where({ stripe_customer_external_id: stripeCustomerId })
      .first();
    if (boundTo && boundTo.tenant !== tenantId) {
      throw new StripeOwnershipError('already_bound', tenantId, [stripeCustomerId], `Stripe customer is already bound to tenant ${boundTo.tenant}.`);
    }

    if (stripeMetadataClaimsOtherTenant(stripeCustomer, tenantId)) {
      throw new StripeOwnershipError('not_owned', tenantId, [stripeCustomerId], 'Stripe customer metadata names a different tenant; the operator path never overwrites it.');
    }
    if (stripeMetadataTenant(stripeCustomer) !== tenantId) {
      await this.stripe.customers.update(stripeCustomerId, {
        metadata: { tenant_id: tenantId, linked_by_operator: actor },
      });
    }

    return knex.transaction(async (trx) => {
      const customer = await this.importStripeCustomer(tenantId, stripeCustomerId, trx);
      await this.importCustomerSubscriptions(tenantId, stripeCustomerId, trx);

      const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      await auditLog(trx, {
        tenant: tenantId,
        userId: uuidLike.test(actor) ? actor : undefined,
        operation: 'stripe_customer_link',
        tableName: 'stripe_customers',
        recordId: customer.stripe_customer_id,
        changedData: {},
        details: {
          tenant: tenantId,
          actor,
          reason,
          stripe_customer_external_id: stripeCustomerId,
          stamped_metadata: stripeMetadataTenant(stripeCustomer) !== tenantId,
          linked_at: new Date().toISOString(),
        },
      });
      return customer;
    });
  }

  /**
   * Operator-only repair for an EXISTING mapping whose Stripe customer carries
   * no tenant metadata. Stamps tenant_id only when the proof in
   * stripeCustomerMetadataRepair holds; otherwise returns a refusal and writes
   * nothing.
   *
   * AUTHORIZATION IS THE CALLER'S JOB: this method trusts `actor`; only call it
   * from an authenticated operator surface.
   */
  async repairStripeCustomerMetadata(
    tenantId: string,
    options: { actor: string; reason: string; dryRun?: boolean },
  ): Promise<StripeCustomerMetadataRepairResult> {
    await this.ensureInitialized();
    const knex = await getConnection(tenantId);
    return repairStripeCustomerTenantMetadata(knex, this.stripe, tenantId, options);
  }

  /**
   * Import active subscriptions for a customer.
   *
   * Each subscription is gated: one whose metadata names a DIFFERENT tenant
   * (either accepted key, including conflicting claims) is skipped with a warning
   * and its siblings still import. A subscription with NO tenant metadata is
   * imported: this method is only reached for a customer whose ownership was
   * already proven (metadata check + binding), and Stripe subscriptions belong to
   * their customer, so legacy/unstamped subscriptions on an owned customer are
   * legitimately that tenant's. A foreign stamp is never acceptable.
   */
  private async importCustomerSubscriptions(
    tenantId: string,
    stripeCustomerId: string,
    knex?: Knex
  ): Promise<void> {
    const db = knex || (await getConnection(tenantId));

    // Get our customer record
    const customer = await tenantScopedTable(db, 'stripe_customers', tenantId)
      .where({
        stripe_customer_external_id: stripeCustomerId
      })
      .first();

    if (!customer) {
      throw new Error(`Customer ${stripeCustomerId} not found in database`);
    }

    // Fetch active subscriptions from Stripe
    const subscriptions = await this.stripe.subscriptions.list({
      customer: stripeCustomerId,
      status: 'active',
      expand: ['data.items.data.price.product'],
    });

    logger.info(
      `[StripeService] Found ${subscriptions.data.length} active subscriptions for customer ${stripeCustomerId}`
    );

    // Import each subscription
    for (const subscription of subscriptions.data) {
      if (stripeMetadataClaimsOtherTenant(subscription, tenantId)) {
        logger.warn(
          `[StripeService] Skipping subscription ${subscription.id} on customer ${stripeCustomerId}: ` +
          `its metadata names a different tenant than ${tenantId}`
        );
        continue;
      }
      await this.importSubscription(tenantId, customer.stripe_customer_id, subscription, db);
    }
  }

  private async ensureStripePriceRecord(
    db: Knex,
    tenantId: string,
    stripePrice: Stripe.Price,
  ): Promise<StripePrice | null> {
    let product = stripePrice.product as Stripe.Product | string | null;
    if (typeof product === 'string') {
      product = await this.stripe.products.retrieve(product) as Stripe.Product;
    }

    if (!product || typeof product === 'string' || !product.id) {
      return null;
    }

    let dbProduct = await tenantScopedTable(db, 'stripe_products', tenantId)
      .where({
        stripe_product_external_id: product.id,
      })
      .first();

    if (!dbProduct) {
      const [newProduct] = await tenantScopedTable<StripeProduct>(db, 'stripe_products', tenantId)
        .insert({
          tenant: tenantId,
          stripe_product_external_id: product.id,
          billing_tenant: this.config.masterTenantId,
          name: product.name,
          description: product.description,
          product_type: 'license',
          is_active: product.active,
          metadata: product.metadata,
        })
        .returning('*');
      dbProduct = newProduct;
    }

    let dbPrice = await tenantScopedTable(db, 'stripe_prices', tenantId)
      .where({
        stripe_price_external_id: stripePrice.id,
      })
      .first();

    if (!dbPrice) {
      const interval = stripePrice.recurring?.interval;
      const recurringInterval = (interval === 'month' || interval === 'year') ? interval : null;
      const [newPrice] = await tenantScopedTable<StripePrice>(db, 'stripe_prices', tenantId)
        .insert({
          tenant: tenantId,
          stripe_price_external_id: stripePrice.id,
          stripe_product_id: dbProduct.stripe_product_id,
          unit_amount: stripePrice.unit_amount || 0,
          currency: stripePrice.currency,
          recurring_interval: recurringInterval,
          recurring_interval_count: stripePrice.recurring?.interval_count || 1,
          is_active: stripePrice.active,
          metadata: stripePrice.metadata,
        })
        .returning('*');
      dbPrice = newPrice;
    }

    return dbPrice;
  }

  /**
   * Import a single subscription into our database
   */
  private async importSubscription(
    tenantId: string,
    customerInternalId: string,
    subscription: Stripe.Subscription,
    knex?: Knex
  ): Promise<void> {
    const db = knex || (await getConnection(tenantId));

    // Find the billable user item (works for both 1-item per-seat and 2-item multi-tier subscriptions)
    const subscriptionItem = this.findUserItemFromStripe(subscription.items.data);
    if (!subscriptionItem) {
      logger.warn(`[StripeService] Subscription ${subscription.id} has no items, skipping`);
      return;
    }

    // Find the base fee item (if multi-item)
    const baseItem = subscription.items.data.find(item => item.id !== subscriptionItem.id);

    const price = subscriptionItem.price;
    const product = price.product as Stripe.Product;

    // Import product if not exists
    let dbProduct = await tenantScopedTable(db, 'stripe_products', tenantId)
      .where({
        stripe_product_external_id: product.id,
      })
      .first();

    if (!dbProduct) {
      const [newProduct] = await tenantScopedTable<StripeProduct>(db, 'stripe_products', tenantId)
        .insert({
          tenant: tenantId,
          stripe_product_external_id: product.id,
          billing_tenant: this.config.masterTenantId,
          name: product.name,
          description: product.description,
          product_type: 'license', // Default to license for Phase 1
          is_active: product.active,
          metadata: product.metadata,
        })
        .returning('*');
      dbProduct = newProduct;
    }

    // Import price if not exists
    let dbPrice = await tenantScopedTable(db, 'stripe_prices', tenantId)
      .where({
        stripe_price_external_id: price.id,
      })
      .first();

    if (!dbPrice) {
      const interval = price.recurring?.interval;
      const recurringInterval = (interval === 'month' || interval === 'year') ? interval : null;

      const [newPrice] = await tenantScopedTable<StripePrice>(db, 'stripe_prices', tenantId)
        .insert({
          tenant: tenantId,
          stripe_price_external_id: price.id,
          stripe_product_id: dbProduct.stripe_product_id,
          unit_amount: price.unit_amount || 0,
          currency: price.currency,
          recurring_interval: recurringInterval,
          recurring_interval_count: price.recurring?.interval_count || 1,
          is_active: price.active,
          metadata: price.metadata,
        })
        .returning('*');
      dbPrice = newPrice;
    }

    // Import subscription
    const existingSubscription = await tenantScopedTable(db, 'stripe_subscriptions', tenantId)
      .where({
        stripe_subscription_external_id: subscription.id,
      })
      .first();

    if (!existingSubscription) {
      // Import base fee item's price if present
      let dbBasePrice: StripePrice | undefined;
      if (baseItem) {
        const basePrice = baseItem.price;
        const baseProduct = basePrice.product as Stripe.Product;

        // Ensure base product exists
        let dbBaseProduct = await tenantScopedTable(db, 'stripe_products', tenantId)
          .where('stripe_product_external_id', baseProduct.id)
          .first();
        if (!dbBaseProduct) {
          const [newProduct] = await tenantScopedTable<StripeProduct>(db, 'stripe_products', tenantId)
            .insert({
              tenant: tenantId,
              stripe_product_external_id: baseProduct.id,
              billing_tenant: this.config.masterTenantId,
              name: baseProduct.name,
              description: baseProduct.description,
              product_type: 'license',
              is_active: baseProduct.active,
              metadata: baseProduct.metadata,
            })
            .returning('*');
          dbBaseProduct = newProduct;
        }

        dbBasePrice = await tenantScopedTable(db, 'stripe_prices', tenantId)
          .where('stripe_price_external_id', basePrice.id)
          .first();
        if (!dbBasePrice) {
          const interval = basePrice.recurring?.interval;
          const recurringInterval = (interval === 'month' || interval === 'year') ? interval : null;
          const [newPrice] = await tenantScopedTable<StripePrice>(db, 'stripe_prices', tenantId)
            .insert({
              tenant: tenantId,
              stripe_price_external_id: basePrice.id,
              stripe_product_id: dbBaseProduct.stripe_product_id,
              unit_amount: basePrice.unit_amount || 0,
              currency: basePrice.currency,
              recurring_interval: recurringInterval,
              recurring_interval_count: basePrice.recurring?.interval_count || 1,
              is_active: basePrice.active,
              metadata: basePrice.metadata,
            })
            .returning('*');
          dbBasePrice = newPrice;
        }
      }

      // Derive billing interval from the subscription item's price
      const importedInterval = price.recurring?.interval;
      const billingInterval: 'month' | 'year' = (importedInterval === 'year') ? 'year' : 'month';

      await tenantDb(db, tenantId).table<StripeSubscription>('stripe_subscriptions').insert({
        tenant: tenantId,
        stripe_subscription_external_id: subscription.id,
        stripe_subscription_item_id: subscriptionItem.id,
        stripe_customer_id: customerInternalId,
        stripe_price_id: dbPrice.stripe_price_id,
        status: subscription.status as 'active' | 'canceled' | 'past_due',
        quantity: subscriptionItem.quantity || 1,
        stripe_base_item_id: baseItem?.id || null,
        stripe_base_price_id: dbBasePrice?.stripe_price_id || null,
        billing_interval: billingInterval,
        current_period_start: new Date((subscription as any).current_period_start * 1000),
        current_period_end: new Date(billingPeriodEnd(subscription)),
        trial_end: subscription.trial_end ? new Date(subscription.trial_end * 1000) : null,
        cancel_at: subscription.cancel_at ? new Date(subscription.cancel_at * 1000) : null,
        canceled_at: subscription.canceled_at ? new Date(subscription.canceled_at * 1000) : null,
        metadata: subscription.metadata,
      });

      logger.info(`[StripeService] Imported subscription ${subscription.id} for tenant ${tenantId} (${baseItem ? 'multi-item' : 'single-item'})`);
    } else {
      logger.info(`[StripeService] Subscription ${subscription.id} already exists, skipping`);
    }
  }

  /**
   * Get upcoming invoice preview for subscription change
   * Shows what the customer will be charged/credited
   */
  async getUpcomingInvoicePreview(
    tenantId: string,
    newQuantity: number
  ): Promise<{
    currentQuantity: number;
    newQuantity: number;
    isIncrease: boolean;
    amountDue: number;
    currency: string;
    currentPeriodEnd: Date;
    prorationAmount: number;
    remainingAmount: number;
    isTrialing: boolean;
    trialEnd: Date | null;
  } | null> {
    await this.ensureInitialized();
    logger.info(`[StripeService] Getting invoice preview for tenant ${tenantId}, new quantity: ${newQuantity}`);

    const knex = await getConnection(tenantId);
    const customer = await this.getOrImportCustomer(tenantId);

    // Get existing license subscription (add-on subscriptions previewed separately).
    // Trialing subscriptions preview too: during a trial nothing is charged now and
    // the new quantity simply becomes the first invoice at trial end.
    const existingSubscription = await licenseSubscriptions(knex, tenantId, ['active', 'trialing'])
      .where({ stripe_customer_id: customer.stripe_customer_id })
      .orderByRaw("CASE WHEN status = 'active' THEN 0 ELSE 1 END")
      .first();

    if (!existingSubscription || !existingSubscription.stripe_subscription_item_id) {
      return null; // No existing subscription
    }

    const currentQuantity = existingSubscription.quantity;
    const isIncrease = newQuantity > currentQuantity;
    const isTrialing = existingSubscription.status === 'trialing';

    // `newQuantity` is the user-facing total. For multi-item subscriptions
    // the per-user line item only carries the billable portion; preview must
    // use that same number or Stripe will compute proration against the
    // wrong quantity. Early-adopter subscriptions have no included-seat.
    const tenantRecord = await tenantScopedTable(knex, 'tenants', tenantId)
      .select('plan')
      .first();
    const isMultiItem = this.isMultiItemSubscription(existingSubscription);
    const previewIncludedUsers =
      isMultiItem && !this.isEarlyAdoptersSubscription(existingSubscription)
        ? this.getIncludedUsersForTier(tenantRecord?.plan)
        : 0;
    const previewPerUserQuantity = Math.max(newQuantity - previewIncludedUsers, 0);

    // Get upcoming invoice from Stripe
    const upcomingInvoice = await this.stripe.invoices.createPreview({
      customer: customer.stripe_customer_external_id,
      subscription: existingSubscription.stripe_subscription_external_id,
      subscription_details: {
        items: [
          {
            id: existingSubscription.stripe_subscription_item_id,
            quantity: previewPerUserQuantity,
          },
        ],
        proration_behavior: isIncrease && !isTrialing ? 'always_invoice' : 'none',
      },
    });

    // Calculate proration amount (difference between new and old)
    const prorationAmount = upcomingInvoice.lines.data
      .filter(line => (line as any).proration)
      .reduce((sum, line) => sum + line.amount, 0);

    const currentPeriodEnd = existingSubscription.current_period_end || new Date();

    return {
      currentQuantity,
      newQuantity,
      isIncrease,
      amountDue: isTrialing ? 0 : upcomingInvoice.amount_due / 100, // Convert cents to dollars
      currency: upcomingInvoice.currency,
      currentPeriodEnd,
      prorationAmount: isTrialing ? 0 : prorationAmount / 100,
      remainingAmount: upcomingInvoice.amount_remaining / 100,
      isTrialing,
      // A trialing subscription's current period is the trial itself
      trialEnd: isTrialing ? currentPeriodEnd : null,
    };
  }

  private async countActiveInternalUsers(knex: Knex, tenantId: string): Promise<number> {
    return countLicensedInternalUsers(knex, tenantId);
  }

  /**
   * Update existing subscription quantity or create checkout for new subscription
   *
   * IMPORTANT: Different behavior for increases vs decreases:
   * - Increase (active): Immediate change with prorated charge
   * - Increase (trialing): Immediate change, no charge — billing starts at the
   *   new quantity when the trial converts
   * - Decrease (trialing): Immediate change in place, no charge. A schedule
   *   would end the trial, so trials never get one.
   * - Decrease (active): Scheduled for end of billing period (no immediate credit)
   * - Any decrease below the active internal user count is refused.
   *
   * Returns either an updated subscription or checkout session details
   */
  async updateOrCreateLicenseSubscription(
    tenantId: string,
    quantity: number
  ): Promise<
    | { type: 'updated'; subscription: Stripe.Subscription; scheduledChange?: boolean }
    | { type: 'checkout'; clientSecret: string; sessionId: string }
  > {
    await this.ensureInitialized();
    logger.info(`[StripeService] Update or create subscription for tenant ${tenantId}, quantity: ${quantity}`);

    const knex = await getConnection(tenantId);

    // Apple IAP tenants cannot use Stripe seat management — the IAP product is
    // a single-seat Solo tier and seat count changes require completing the
    // Apple → Stripe transition first.
    await this.refuseIfIapBilled(tenantId, knex, 'iap_seat_changes_unavailable',
      'Seat count changes are not available while your subscription is managed by Apple. To add seats, upgrade to a web-billed plan first.',
    );

    const tenantRecord = await tenantScopedTable(knex, 'tenants', tenantId).select('plan').first();

    // Get or import customer
    const customer = await this.getOrImportCustomer(tenantId);

    // Check for an existing active or trialing license subscription, preferring
    // active over trialing so a tenant that temporarily carries both rows gets
    // seat changes on the paid subscription.
    const existingSubscription = await licenseSubscriptions(knex, tenantId, ['active', 'trialing'])
      .where({ stripe_customer_id: customer.stripe_customer_id })
      .orderByRaw("CASE WHEN status = 'active' THEN 0 ELSE 1 END")
      .first();

    if (
      existingSubscription &&
      existingSubscription.stripe_subscription_item_id
    ) {
      const currentQuantity = existingSubscription.quantity;
      const isIncrease = quantity > currentQuantity;
      const isTrialing = existingSubscription.status === 'trialing';

      logger.info(
        `[StripeService] Found existing subscription ${existingSubscription.stripe_subscription_external_id}, ` +
        `${isIncrease ? 'increasing' : 'decreasing'} from ${currentQuantity} to ${quantity}`
      );

      if (!isIncrease) {
        const activeUsers = await this.countActiveInternalUsers(knex, tenantId);
        if (quantity < activeUsers) {
          throw new Error(
            `Cannot reduce to ${quantity} licenses: tenant has ${activeUsers} active users`
          );
        }
      }

      if (isIncrease || isTrialing) {
        // INCREASE: Immediate change with prorated charge.
        // IMPORTANT: payment_behavior: 'error_if_incomplete' ensures the API call fails
        // if payment cannot be collected immediately, preventing license count updates
        // when payment fails (e.g., insufficient funds, expired card)
        //
        // Trialing subscriptions change in place with NO invoice, in both
        // directions: the seats are usable immediately and billing simply starts
        // at the new quantity when the trial converts. Paying mid-trial is only
        // for tier upgrades (upgradeTier), never for seats on the current plan.
        // A decrease must not go through a schedule while trialing: a schedule
        // phase without a trial ends the trial and bills the customer at once.

        // `quantity` is the user-facing total. For multi-item subscriptions
        // (platform fee + per-user line), the per-user line only carries the
        // billable portion — total minus seats already covered by the base.
        // Early-adopter subscriptions use their own per-user price; they
        // don't have an included-seat concept, so they stay at quantity=total.
        const isMultiItem = this.isMultiItemSubscription(existingSubscription);
        const includedUsers =
          isMultiItem && !this.isEarlyAdoptersSubscription(existingSubscription)
            ? this.getIncludedUsersForTier(tenantRecord?.plan)
            : 0;
        const perUserQuantity = Math.max(quantity - includedUsers, 0);

        const updatedSubscription = await this.stripe.subscriptions.update(
          existingSubscription.stripe_subscription_external_id,
          {
            items: [
              {
                id: existingSubscription.stripe_subscription_item_id,
                quantity: perUserQuantity,
              },
            ],
            ...(isTrialing
              ? { proration_behavior: 'none' as const }
              : {
                  proration_behavior: 'always_invoice' as const, // Charge prorated amount now
                  payment_behavior: 'error_if_incomplete' as const, // Fail if payment cannot be collected
                }),
            metadata: {
              tenant_id: tenantId,
            },
          }
        );

        // Update database immediately for increases
        await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
          .where({
            stripe_subscription_id: existingSubscription.stripe_subscription_id,
          })
          .update({
            quantity,
            updated_at: knex.fn.now(),
          });

        await tenantScopedTable(knex, 'tenants', tenantId)
          .update({
            licensed_user_count: quantity,
            updated_at: knex.fn.now(),
          });

        logger.info(
          `[StripeService] Immediately ${isIncrease ? 'increased' : 'decreased'} subscription to ${quantity} licenses` +
          (isTrialing ? ' (trialing, no charge)' : '')
        );

        return {
          type: 'updated',
          subscription: updatedSubscription,
          scheduledChange: false,
        };
      } else {
        // DECREASE (active): Schedule change for end of billing period
        // Use subscription schedule to delay the change
        const currentPeriodEnd = existingSubscription.current_period_end;

        if (!currentPeriodEnd) {
          throw new Error('Current period end not found for subscription');
        }

        // Check if subscription already has a schedule attached
        const stripeSubscription = await this.stripe.subscriptions.retrieve(
          existingSubscription.stripe_subscription_external_id
        );

        let schedule: Stripe.SubscriptionSchedule;

        if (stripeSubscription.schedule) {
          // Schedule already exists, retrieve and update it
          logger.info(
            `[StripeService] Found existing schedule ${stripeSubscription.schedule} for subscription`
          );
          schedule = await this.stripe.subscriptionSchedules.retrieve(
            stripeSubscription.schedule as string
          );
        } else {
          // No schedule exists, create one
          schedule = await this.stripe.subscriptionSchedules.create({
            from_subscription: existingSubscription.stripe_subscription_external_id,
          });
        }

        // Get the current phase's start date to use as anchor
        const currentPhase = schedule.phases[0];
        if (!currentPhase) {
          throw new Error('Schedule has no phases');
        }

        // Build phase items. Single-item Pro subscriptions keep one per-seat
        // line with quantity equal to the user-facing license count.
        const tenantTier = tenantRecord?.plan as TenantTier | undefined;
        const perSeatPriceId = tenantTier ? this.getTierPerSeatPriceId(tenantTier) : null;
        const tenantTierPrices = !perSeatPriceId
          ? this.getSubscriptionPriceIds(existingSubscription)
            || (tenantTier ? this.getTierPriceIds(tenantTier) : null)
          : null;
        const phaseIncludedUsers = this.isEarlyAdoptersSubscription(existingSubscription)
          ? 0
          : this.getIncludedUsersForTier(tenantTier);

        const buildPhaseItems = (qty: number): Stripe.SubscriptionScheduleUpdateParams.Phase.Item[] => {
          if (perSeatPriceId) {
            return [{ price: perSeatPriceId, quantity: qty }];
          }

          if (existingSubscription.stripe_base_item_id && tenantTierPrices) {
            return this.buildTierLineItems(
              tenantTierPrices,
              qty,
              phaseIncludedUsers,
            ) as Stripe.SubscriptionScheduleUpdateParams.Phase.Item[];
          }

          throw new Error('Subscription pricing is not configured');
        };

        // Step 2: Update the schedule with metadata, end behavior, and phases
        await this.stripe.subscriptionSchedules.update(schedule.id, {
          end_behavior: 'release',
          metadata: {
            tenant_id: tenantId,
          },
          phases: [
            // Phase 1: Keep current quantity until period end (use existing start_date)
            {
              items: buildPhaseItems(currentQuantity),
              start_date: currentPhase.start_date,
              end_date: Math.floor(currentPeriodEnd.getTime() / 1000),
              metadata: { tenant_id: tenantId },
            },
            // Phase 2: New quantity starting next period
            {
              items: buildPhaseItems(quantity),
              metadata: { tenant_id: tenantId },
            },
          ],
        });

        logger.info(
          `[StripeService] Scheduled subscription decrease to ${quantity} licenses at period end (${currentPeriodEnd.toISOString()})`
        );

        // Don't update database quantity yet - it will be updated by webhook when schedule activates
        // But store the scheduled change in metadata
        await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
          .where({
            stripe_subscription_id: existingSubscription.stripe_subscription_id,
          })
          .update({
            metadata: {
              ...(existingSubscription.metadata || {}),
              scheduled_quantity: quantity,
              schedule_id: schedule.id,
            },
            updated_at: knex.fn.now(),
          });

        // Fetch the updated subscription to return
        const updatedSubscription = await this.stripe.subscriptions.retrieve(
          existingSubscription.stripe_subscription_external_id
        );

        return {
          type: 'updated',
          subscription: updatedSubscription,
          scheduledChange: true,
        };
      }
    }

    // No existing subscription, create checkout session
    logger.info(`[StripeService] No existing subscription found, creating checkout session`);
    return {
      type: 'checkout',
      ...(await this.createLicenseCheckoutSession(
        tenantId,
        quantity,
        'month',
        tenantRecord?.plan === 'solo' ? 7 : undefined,
      )),
    };
  }

  /**
   * Create an embedded checkout session for license purchase
   *
   * Returns clientSecret for embedding in UI
   */
  private async createLicenseCheckoutSession(
    tenantId: string,
    quantity: number,
    interval: 'month' | 'year' = 'month',
    trialDays?: number
  ): Promise<{ clientSecret: string; sessionId: string }> {
    logger.info(`[StripeService] Creating checkout session for tenant ${tenantId}, quantity: ${quantity}, interval: ${interval}${trialDays ? `, trial: ${trialDays}d` : ''}`);

    // Get or import customer
    const customer = await this.getOrImportCustomer(tenantId);

    // Resolve line items: AlgaDesk and Pro use per-seat pricing (no base fee);
    // other tiers can use tier-specific base/user pricing.
    const knex = await getConnection(tenantId);
    const tenant = await tenantScopedTable(knex, 'tenants', tenantId).select('plan', 'product_code').first();

    let line_items: Stripe.Checkout.SessionCreateParams.LineItem[];

    if (tenant?.product_code === 'algadesk') {
      const algadeskPriceId = this.getAlgadeskUserPriceId(interval);
      if (!algadeskPriceId) {
        throw new Error(
          `STRIPE_ALGADESK_USER_${interval === 'year' ? 'ANNUAL_' : ''}PRICE_ID environment variable is not configured`,
        );
      }
      line_items = [{ price: algadeskPriceId, quantity }];
      logger.info(`[StripeService] Using AlgaDesk per-user-only checkout (interval: ${interval})`);
    } else {
      const tierItems = tenant?.plan
        ? this.buildSubscriptionLineItemsForTier(tenant.plan, quantity, interval)
        : null;
      if (!tierItems) {
        throw new Error(`Pricing not configured for ${tenant?.plan || 'unknown'} tier (${interval})`);
      }
      line_items = tierItems;
      logger.info(`[StripeService] Using tier checkout (tier: ${tenant.plan}, interval: ${interval})`);
    }

    // Create checkout session in embedded mode
    const session = await this.stripe.checkout.sessions.create({
      customer: customer.stripe_customer_external_id,
      ui_mode: 'embedded', // IMPORTANT: Embedded mode, not redirect
      mode: 'subscription',
      line_items,
      subscription_data: {
        ...(trialDays ? { trial_period_days: trialDays } : {}),
        metadata: {
          tenant_id: tenantId,
          source: 'algapsa_license_purchase',
          billing_interval: interval,
        },
      },
      return_url: `${getStripeReturnBaseUrl()}/msp/licenses/purchase/success?session_id={CHECKOUT_SESSION_ID}`,
      metadata: {
        tenant_id: tenantId,
        license_quantity: quantity.toString(),
        billing_interval: interval,
      },
    });

    if (!session.client_secret) {
      throw new Error('Stripe checkout session created without client_secret');
    }

    logger.info(`[StripeService] Checkout session created: ${session.id}`);

    return {
      clientSecret: session.client_secret,
      sessionId: session.id,
    };
  }

  /**
   * Handle webhook event from Stripe
   *
   * Processes events and updates database accordingly
   */
  async handleWebhookEvent(event: Stripe.Event, tenantId?: string): Promise<void> {
    await this.ensureInitialized();
    logger.info(`[StripeService] Processing webhook event: ${event.type} (${event.id})`);

    // Appliance co-managed seat purchases made in the licensing portal carry our
    // `portal_purchase_id` marker and have no hosted tenant. Reconcile them first so
    // the appliance lifecycle mirror never treats the add-on as the base subscription.
    if (!tenantId && portalPurchaseIdOfEvent(event)) {
      const deps = await this.fulfillmentDeps().catch((error) => {
        throw new PortalFulfillmentRetryableError(`Portal purchase handling unavailable for ${event.id}: ${error instanceof Error ? error.message : String(error)}`, error);
      });
      const portal = await handlePortalPurchaseEvent(deps, event);
      if (portal.handled) {
        if (portal.outcome.kind === 'rejected') {
          logger.error(`[StripeService] Portal co-managed purchase ${portal.purchaseId} rejected for ${event.id}: ${portal.outcome.message}`);
        } else {
          logger.info(`[StripeService] Portal co-managed purchase ${portal.purchaseId} reconciled for ${event.id} (${portal.outcome.kind})`);
        }
        return;
      }
    }

    // Appliance (self-hosted) subscriptions are minted by nm-store and have no
    // hosted tenant; their lifecycle is mirrored into the alga-license service
    // instead of the tenant tables. Hand them off before tenant resolution.
    if (!tenantId && (await this.handleApplianceLifecycleEvent(event))) {
      return;
    }

    // For most events, we need to determine the tenant from the event data
    const eventTenantId = tenantId || (await this.getTenantIdFromEvent(event));

    if (!eventTenantId) {
      logger.error(`[StripeService] Could not determine tenant for event ${event.id}`);
      return;
    }

    const knex = await getConnection(eventTenantId);

    // Check idempotency
    const existingEvent = await tenantScopedTable(knex, 'stripe_webhook_events', eventTenantId)
      .where('stripe_event_id', event.id)
      .first();

    if (existingEvent && existingEvent.processed) {
      logger.info(`[StripeService] Event ${event.id} already processed, skipping`);
      return;
    }

    // Record event
    await tenantScopedTable(knex, 'stripe_webhook_events', eventTenantId)
      .insert({
        tenant: eventTenantId,
        stripe_event_id: event.id,
        event_type: event.type,
        event_data: event.data as any,
        processed: false,
        processing_status: 'processing',
      })
      .onConflict(['tenant', 'stripe_event_id'])
      .merge();

    try {
      // Payment-event registry: payload-classified, capability-admitted. A plain PSA tenant's event
      // runs no co-managed query here; co-managed events are never handled as MSP seat changes.
      const paymentOutcome = await dispatchPaymentEvent(this.coManagedPaymentHandlers(), { event, tenantId: eventTenantId, knex });
      // Process event based on type
      if (!paymentOutcome.consumed) switch (event.type) {
        case 'checkout.session.completed':
          await this.handleCheckoutCompleted(event, eventTenantId, knex);
          break;

        case 'customer.subscription.created':
        case 'customer.subscription.updated':
          await this.handleSubscriptionUpdated(event, eventTenantId, knex);
          break;

        case 'customer.subscription.deleted':
          await this.handleSubscriptionDeleted(event, eventTenantId, knex);
          break;

        default:
          logger.info(`[StripeService] Unhandled event type: ${event.type}`);
      }

      // Mark as processed
      await tenantScopedTable(knex, 'stripe_webhook_events', eventTenantId)
        .where('stripe_event_id', event.id)
        .update({
          processed: true,
          processing_status: 'completed',
          processed_at: knex.fn.now(),
        });

      logger.info(`[StripeService] Successfully processed event ${event.id}`);
    } catch (error) {
      logger.error(`[StripeService] Error processing event ${event.id}:`, error);

      // Record error
      await tenantScopedTable(knex, 'stripe_webhook_events', eventTenantId)
        .where('stripe_event_id', event.id)
        .update({
          processed: false,
          processing_status: 'failed',
          processing_error: error instanceof Error ? error.message : String(error),
        });

      throw error;
    }
  }

  /**
   * Route an appliance-subscription event to the alga-license lifecycle mirror.
   * Returns true when the event belonged to an appliance subscription (handled
   * here, whether or not it required a C4 write), false to continue hosted processing.
   */
  private async handleApplianceLifecycleEvent(event: Stripe.Event): Promise<boolean> {
    if (!APPLIANCE_LIFECYCLE_EVENT_TYPES.has(event.type)) return false;
    try {
      const { handleApplianceSubscriptionEvent } = await import('@ee/lib/applianceConsole/applianceSubscriptionLifecycle');
      const masterTenantId = process.env.MASTER_BILLING_TENANT_ID;
      const outcome = await handleApplianceSubscriptionEvent(event, this.stripe, {
        revoke: async (stripeSubId) => {
          const { revokeApplianceEntitlement } = await import('@ee/lib/applianceConsole/algaLicenseAdminClient');
          return revokeApplianceEntitlement(stripeSubId);
        },
        reactivate: async (stripeSubId) => {
          const { reactivateApplianceEntitlement } = await import('@ee/lib/applianceConsole/algaLicenseAdminClient');
          return reactivateApplianceEntitlement(stripeSubId);
        },
        syncSeats: async (applianceTenantId, seats) => {
          const { updateApplianceEntitlementSeats } = await import('@ee/lib/applianceConsole/algaLicenseAdminClient');
          return updateApplianceEntitlementSeats(applianceTenantId, seats);
        },
        setPaymentState: async (stripeSubId, payment) => {
          const { setApplianceEntitlementPaymentState } = await import('@ee/lib/applianceConsole/algaLicenseAdminClient');
          return setApplianceEntitlementPaymentState(stripeSubId, payment);
        },
        syncState: async (stripeSubId, state) => {
          const { syncApplianceSubscriptionState } = await import('@ee/lib/applianceConsole/algaLicenseAdminClient');
          return syncApplianceSubscriptionState(stripeSubId, state);
        },
        audit: masterTenantId
          ? async (details) => {
              const { PlatformReportAuditService } = await import('@ee/lib/platformReports');
              await new PlatformReportAuditService(masterTenantId).logEvent({
                eventType: 'appliance.lifecycle.webhook',
                resourceType: 'appliance',
                resourceId: typeof details.tenant_id === 'string' ? details.tenant_id : null,
                status: 'completed',
                details,
              });
            }
          : undefined,
      });
      if (outcome.handled) {
        logger.info(`[StripeService] Appliance lifecycle handled ${event.type} for ${outcome.subscriptionId} (${outcome.action})`);
      }
      return outcome.handled;
    } catch (error) {
      // A C4 failure must surface as a retryable webhook failure: the route maps
      // ApplianceLifecycleSyncError to HTTP 5xx so Stripe redelivers the event.
      logger.error(`[StripeService] Appliance lifecycle handling failed for ${event.id}:`, error);
      throw new ApplianceLifecycleSyncError(
        `Appliance lifecycle handling failed for ${event.id}: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  /**
   * Extract tenant ID from webhook event metadata
   */
  private async getTenantIdFromEvent(event: Stripe.Event): Promise<string | null> {
    // Try to get tenant_id from metadata
    const data = event.data.object as any;

    if (data.metadata?.tenant_id) {
      return data.metadata.tenant_id;
    }

    // For subscription events, check subscription metadata
    if (data.subscription) {
      const subscription = await this.stripe.subscriptions.retrieve(data.subscription as string);
      if (subscription.metadata?.tenant_id) {
        return subscription.metadata.tenant_id;
      }
    }

    // Try to find customer in database and get tenant
    if (data.customer) {
      const knex = await getConnection();
      const customer = await tenantDb(knex, '__stripe_webhook_customer_tenant_discovery__')
        .unscoped('stripe_customers', 'Stripe webhook resolves tenant by customer id before tenant context exists')
        .where({ stripe_customer_external_id: data.customer })
        .first();

      if (customer) {
        return customer.tenant;
      }
    }

    return null;
  }

  private coManagedHandlers?: ReturnType<typeof createCoManagedPaymentHandlers>;
  private offerCatalogInstance?: OfferCatalog;
  /** Last loaded RECOGNITION set (see refreshCoManagedRecognition); read synchronously by `claims`. */
  private coManagedRecognition?: ReadonlySet<string>;

  private coManagedPaymentHandlers() {
    this.coManagedHandlers ??= createCoManagedPaymentHandlers({
      recognizedPrices: () => this.coManagedRecognition,
      refreshRecognition: async () => (await this.refreshCoManagedRecognition()).size > 0,
      sync: (tenantId, subscriptionId, db) => this.syncCoManagedSubscription(tenantId, subscriptionId, db),
      finalizeCheckout: (session, tenantId, db) => this.finalizeCoManagedCheckout(session, tenantId, db),
    });
    return this.coManagedHandlers;
  }

  private async fulfillmentDeps() {
    const catalog = await this.getOfferCatalog();
    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const { applyCoManagedFulfillment } = await import('../applianceConsole/algaLicenseAdminClient');
    return { db: await getAdminConnection(), stripe: this.stripe, catalog, deliver: applyCoManagedFulfillment };
  }

  /** Operator catalog command (inspect / inventory / seed / publish / restore / pause / retry-fulfillments) run with the platform's
   * own Stripe credential and the admin connection; the caller must already be a proven operator. */
  async runCatalogOperatorCommand(command: string, args: string[], actor: CatalogOperator, locale: string): Promise<{ code: number; lines: string[] }> {
    const { runCatalogCommand } = await import('./offerCatalog/cli');
    const { getAdminConnection } = await import('@alga-psa/db/admin');
    const lines: string[] = [];
    const code = await runCatalogCommand(command, args, { catalog: await this.getOfferCatalog(), db: await getAdminConnection(),
      stripe: this.stripe, actor, locale, env: process.env, out: (line) => lines.push(line), retryFulfillments: () => this.retryCoManagedFulfillments() });
    return { code, lines };
  }

  async setBillingCatalogAccount(actor: CatalogOperator, input: Omit<Parameters<OfferCatalog['setAccountSetting']>[0], 'actor'>) {
    return (await this.getOfferCatalog()).setAccountSetting({ ...input, actor });
  }

  /** Persist a portal checkout -> appliance entitlement association before payment (F010). */
  async bindCoManagedPortalPurchase(input: Parameters<typeof bindPortalPurchase>[1]) {
    return bindPortalPurchase(await this.fulfillmentDeps(), input);
  }

  /** Reconcile one portal purchase from current Stripe state and deliver its fulfillment (F011-F013). */
  async reconcileCoManagedPortalPurchase(purchaseId: string) {
    return reconcilePortalPurchase(await this.fulfillmentDeps(), purchaseId);
  }

  /** Repair job: retry fulfillments whose delivery to the issuer failed. Never writes to Stripe. */
  async retryCoManagedFulfillments() {
    return deliverPendingFulfillments(await this.fulfillmentDeps());
  }

  /** The shared platform offer catalog, scoped by the configured Stripe account and mode. */
  async getOfferCatalog(): Promise<OfferCatalog> {
    await this.ensureInitialized();
    if (!this.offerCatalogInstance) {
      // The memoised catalog holds policy, not a pool: the admin connection is resolved per operation
      // because getAdminConnection() may destroy and rebuild its pool after a connection reset.
      const resolveDb = async () => (await import('@alga-psa/db/admin')).getAdminConnection();
      this.offerCatalogInstance = createBillingOfferCatalog({ db: resolveDb, stripe: this.stripe, secretKey: this.config.secretKey });
    }
    return this.offerCatalogInstance;
  }

  /**
   * RECOGNITION: every Price ever bound to the co-managed seat offer (retired included). Used by the
   * webhook claim, sponsor-subscription filter, subscription classifier and reconciliation. Reads
   * only the catalog, so it keeps working while new sales are paused or failing closed.
   */
  private async refreshCoManagedRecognition(scope?: { stripeAccount: string; livemode: boolean }): Promise<ReadonlySet<string>> {
    const catalog = await this.getOfferCatalog();
    this.coManagedRecognition = await catalog.recognizedPriceIds(CO_MANAGED_SEAT_OFFER_KEY, CO_MANAGED_SEAT_INTERVAL, scope);
    return this.coManagedRecognition;
  }

  private async recognizedCoManagedPrices(scope?: { stripeAccount: string; livemode: boolean }): Promise<ReadonlySet<string>> {
    const prices = await this.refreshCoManagedRecognition(scope);
    if (!prices.size) throw new CoManagedPurchaseBlockedError('misconfigured');
    return prices;
  }

  private async recognizedCoManagedPricesAcrossMode(scope: { stripeAccount: string; livemode: boolean }): Promise<ReadonlySet<string>> {
    const catalog = await this.getOfferCatalog();
    const ids = new Set<string>();
    const accounts = new Set([scope.stripeAccount, ...(await catalog.historicalAccounts(scope.livemode))]);
    for (const stripeAccount of accounts) {
      for (const id of await catalog.recognizedPriceIds(CO_MANAGED_SEAT_OFFER_KEY, CO_MANAGED_SEAT_INTERVAL, { stripeAccount, livemode: scope.livemode })) ids.add(id);
    }
    if (!ids.size) throw new Error('Co-managed pricing is not configured');
    return ids;
  }

  /** The offer reference a browser carries between review and confirmation. */
  private offerRef(offer: { versionId: string | null; priceId: string }): string {
    return offer.versionId ?? `price:${offer.priceId}`;
  }

  /** Read current-merchant subscriptions plus exact existing objects with a persisted merchant pin. */
  private async loadCoManagedSubscriptions(customerId: string, currentScope: { stripeAccount: string; livemode: boolean }, db?: Knex, tenantId?: string): Promise<Stripe.Subscription[]> {
    const subscriptions: Stripe.Subscription[] = [];
    const seen = new Set<string>();
    const add = (subscription: Stripe.Subscription, scope: { stripeAccount: string; livemode: boolean }) => {
      const key = `${scope.stripeAccount}:${subscription.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      Object.defineProperty(subscription, '__billingCatalogScope', { value: scope, configurable: true });
      subscriptions.push(subscription);
    };
    for await (const subscription of this.stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 }, { stripeAccount: currentScope.stripeAccount })) {
      add(subscription, currentScope);
    }
    // Existing billing objects are followed only through their persisted identity. Do not probe
    // every historical merchant for the same customer: a stale inaccessible account must not
    // prevent a first purchase in the current merchant.
    if (db && tenantId) {
      const operations = await tenantScopedTable(db, 'co_managed_purchase_operations', tenantId)
        .where('state', 'completed').whereNotNull('provider_reference').whereNotNull('stripe_account')
        .select('provider_reference', 'stripe_account', 'livemode');
      for (const operation of operations) {
        if (operation.livemode !== currentScope.livemode || operation.stripe_account === currentScope.stripeAccount) continue;
        const scope = { stripeAccount: operation.stripe_account, livemode: operation.livemode };
        const subscription = await this.stripe.subscriptions.retrieve(operation.provider_reference, {}, { stripeAccount: scope.stripeAccount });
        const owner = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
        if (owner === customerId) add(subscription, scope);
      }
    }
    return subscriptions;
  }

  /** Reconciles hosted capacity from CURRENT Stripe state (the only place capacity is raised).
   * RECOGNITION path: a subscription on a retired price keeps its seats. */
  private async syncCoManagedSubscription(tenantId: string, subscriptionId: string, db: Knex): Promise<void> {
    let operation = await tenantScopedTable(db, 'co_managed_purchase_operations', tenantId)
      .where({ provider_reference: subscriptionId, state: 'completed' }).first('stripe_account', 'livemode', 'price_id');
    let matchedPendingSubscription: Stripe.Subscription | undefined;
    if (!operation) {
      // A subscription-created event can arrive before checkout finalization has replaced the
      // operation's Checkout-session reference with the subscription id. Recover through the
      // already-persisted operation merchant and verify its operation metadata in that scope.
      const pending = await tenantScopedTable(db, 'co_managed_purchase_operations', tenantId)
        .whereIn('state', ['preparing', 'checkout', 'payment_failed']).whereNotNull('stripe_account').whereNotNull('livemode')
        .whereNotNull('price_id').select('operation_id', 'stripe_account', 'livemode', 'price_id');
      for (const candidate of pending) {
        const subscription = await this.stripe.subscriptions.retrieve(subscriptionId, { expand: ['items.data.price.product', 'latest_invoice'] },
          { stripeAccount: candidate.stripe_account });
        if (subscription.metadata?.tenant_id === tenantId && subscription.metadata?.subscription_kind === 'co_managed' &&
            subscription.metadata?.operation_id === candidate.operation_id && subscription.items.data.length === 1 &&
            subscription.items.data[0].price.id === candidate.price_id) {
          operation = candidate;
          matchedPendingSubscription = subscription;
          break;
        }
      }
    }
    const subscriptionRecord = await tenantScopedTable(db, 'stripe_subscriptions', tenantId)
      .where({ stripe_subscription_external_id: subscriptionId }).first('stripe_account', 'livemode', 'stripe_price_id');
    const catalog = await this.getOfferCatalog();
    const localPrice = operation?.price_id ? operation.price_id : subscriptionRecord?.stripe_price_id
      ? (await db('stripe_prices').where({ stripe_price_id: subscriptionRecord.stripe_price_id }).first('stripe_price_external_id'))?.stripe_price_external_id
      : null;
    const historical = localPrice ? await catalog.historicalScopeForPrice(localPrice) : null;
    const pinnedAccount = operation?.stripe_account ?? subscriptionRecord?.stripe_account;
    const pinnedMode = operation?.livemode ?? subscriptionRecord?.livemode;
    if ((pinnedMode !== null && pinnedMode !== undefined && historical && historical.livemode !== pinnedMode) ||
        (pinnedAccount && historical && historical.stripeAccount !== pinnedAccount)) {
      throw new Error('The subscription merchant identity conflicts with its historical Price mapping; reconcile it before retrying.');
    }
    const stripeAccount = pinnedAccount ?? historical?.stripeAccount;
    const mode = pinnedMode ?? historical?.livemode;
    if (!stripeAccount || mode === undefined || mode === null) throw new Error('The subscription merchant cannot be resolved from its purchase or historical price; reconcile its billing identity first.');
    const scope = { stripeAccount, livemode: mode };
    const recognized = await this.recognizedCoManagedPrices(scope);
    const requestOptions = { stripeAccount };
    if (!subscriptionRecord?.stripe_account) await tenantScopedTable(db, 'stripe_subscriptions', tenantId)
      .where({ stripe_subscription_external_id: subscriptionId }).update({ stripe_account: stripeAccount, livemode: mode });
    const current = await tenantScopedTable(db, 'co_managed_entitlements', tenantId).first();
    if (current?.source === 'hosted' && current.source_reference !== subscriptionId) {
      const superseded = await tenantScopedTable(db, 'co_managed_purchase_operations', tenantId)
        .where({ provider_reference: subscriptionId, state: 'completed' }).first();
      if (superseded) return;
    }
    const customer = await tenantScopedTable(db, 'stripe_customers', tenantId).first();
    if (!customer) throw new Error('Co-managed sponsor has no Stripe customer');
    const externalCustomerId = customer.stripe_customer_external_id;
    let trialObserved = false;
    await reconcileHostedCoManagedEntitlement(db, tenantId, subscriptionId, async () => {
      const subscription = matchedPendingSubscription ?? await this.stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] }, requestOptions);
      const baseSubscriptions: Stripe.Subscription[] = [];
      for await (const candidate of this.stripe.subscriptions.list({ customer: externalCustomerId, status: 'all', limit: 100 }, requestOptions)) {
        baseSubscriptions.push(candidate);
      }
      const tenant = await tenantScopedTable(db, 'tenants', tenantId).first('product_code', 'plan');
      const proPriceIds = tenant?.product_code === 'psa' && tenant?.plan === 'pro' ? this.coManagedSponsorPriceIds() : [];
      return coManagedSnapshotFromStripe({ subscription, baseSubscriptions, sponsorTenant: tenantId,
        customerId: externalCustomerId, coManagedPriceId: recognized, proPriceIds });
    }, async (trx, sponsor, snapshot) => {
      if (snapshot.trialId) {
        trialObserved = true;
        await reconcileTrialPurchase(trx, sponsor, snapshot);
      }
    });
    if (trialObserved) {
      const { reportSeatTrialMilestones } = await import('../co-managed/seatTrialAnalytics');
      await reportSeatTrialMilestones(db, tenantId);
    }
  }

  private coManagedSponsorPriceIds(): string[] {
    return [this.config.proPriceId, this.config.proAnnualPriceId, this.config.algapsaUserPriceId,
      this.config.algapsaUserAnnualPriceId, this.config.earlyAdoptersUserPriceId, this.config.earlyAdoptersUserAnnualPriceId]
      .filter((id): id is string => Boolean(id));
  }

  /** A checkout completion binds the paid-for operation to its subscription, then reconciles. The
   * return page itself grants nothing; capacity only moves inside `syncCoManagedSubscription`.
   * RECOGNITION path, additionally pinned: the billed price must be the one the operation recorded. */
  private async finalizeCoManagedCheckout(session: Stripe.Checkout.Session, tenantId: string, knex: Knex): Promise<void> {
    if (session.mode !== 'subscription' || !session.subscription) return;
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
    const operationId = session.metadata?.operation_id;
    const operation = operationId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId)
      ? await tenantScopedTable(knex, 'co_managed_purchase_operations', tenantId).where('operation_id', operationId).first()
      : undefined;
    const catalog = await this.getOfferCatalog();
    const operationScope = operation?.stripe_account && operation.livemode !== null && operation.livemode !== undefined
      ? { stripeAccount: operation.stripe_account, livemode: operation.livemode }
      : operation?.price_id ? await catalog.historicalScopeForPrice(operation.price_id) : null;
    if (operationScope && ((operation?.stripe_account && operation.stripe_account !== operationScope.stripeAccount) ||
      (operation?.livemode !== null && operation?.livemode !== undefined && operation.livemode !== operationScope.livemode))) {
      throw new Error('The pending checkout merchant conflicts with its historical Price mapping; reconcile it before finalizing.');
    }
    if (!operationScope) throw new Error('The pending checkout merchant cannot be resolved; reconcile its billing identity before finalizing.');
    const requestOptions = { stripeAccount: operationScope.stripeAccount };
    const subscription = await this.stripe.subscriptions.retrieve(subscriptionId, { expand: ['items.data.price.product'] }, requestOptions);
    const confirmedOperationId = subscription.metadata?.operation_id ?? operationId;
    if (confirmedOperationId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(confirmedOperationId)) {
      const pendingOperation = operation?.state === 'preparing' || operation?.state === 'checkout' ? operation : undefined;
      if (pendingOperation) {
        const customer = await tenantScopedTable(knex, 'stripe_customers', tenantId).first();
        const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id;
        if (!customer || customerId !== customer.stripe_customer_external_id ||
            subscription.metadata?.tenant_id !== tenantId || subscription.metadata?.subscription_kind !== 'co_managed' ||
            (operation.trial_id ?? null) !== (subscription.metadata?.seat_trial_id ?? null) ||
            subscription.items.data.length !== 1 || subscription.items.data[0].quantity !== pendingOperation.quantity) {
          throw new Error('Co-managed checkout does not match the authorized purchase');
        }
        const billed = subscription.items.data[0].price;
        // A pinned operation is held to exactly the reviewed price; an older one to any known price.
        assertCoManagedPrice(billed, pendingOperation.price_id ? [pendingOperation.price_id] : await this.recognizedCoManagedPrices(operationScope));
        // Finalize through the purchase lock order so replacement checkouts can become canonical
        // even if the browser never returns after paying. Does not raise capacity.
        await runCoManagedPurchase(knex, { sponsorTenant: tenantId, operationId: confirmedOperationId, quantity: pendingOperation.quantity,
          trialId: pendingOperation.trial_id },
          async () => ({ kind: 'updated', subscriptionId: subscription.id }));
      }
    }
    await this.syncCoManagedSubscription(tenantId, subscription.id, knex);
  }

  /** Older signup rows initially estimated the billing period. Before issuing a pilot, freeze
   * the provider's actual base terms into the same mirror used by the request-time reader. */
  async refreshSeatTrialBase(tenant: string) {
    await this.ensureInitialized();
    const db = await getConnection(tenant);
    const customer = await this.getOrImportCustomer(tenant);
    const home = tenantDb(db, tenant);
    const canonical = await home.table('stripe_subscriptions')
      .where({ stripe_customer_id: customer.stripe_customer_id }).whereIn('status', ['active', 'trialing'])
      .whereRaw("coalesce(metadata->>'addon_key', '') = '' AND coalesce(metadata->>'subscription_kind','') <> 'co_managed'")
      .orderByRaw("(status = 'active') DESC").orderBy('created_at', 'desc').orderBy('stripe_subscription_id').first('*', db.raw('updated_at::text as mirror_version'));
    if (!canonical) throw new Error('Current base subscription required');
    const sub = await this.stripe.subscriptions.retrieve(canonical.stripe_subscription_external_id);
    const cutoff = currentProSubscriptionExpiry([sub], customer.stripe_customer_external_id,
      this.coManagedSponsorPriceIds(), await this.recognizedCoManagedPrices());
    if (!cutoff || stripeMetadataClaimsOtherTenant(sub, tenant)) throw new Error('Current base subscription required');
    const end = billingPeriodEnd(sub);
    const trialEnd = sub.trial_end ? sub.trial_end * 1000 : null;
    const cancelAt = sub.cancel_at ? sub.cancel_at * 1000 : null;
    const millis = (value: Date | null) => value ? value.getTime() : null;
    if (sub.status === canonical.status && end === millis(canonical.current_period_end) &&
        trialEnd === millis(canonical.trial_end) && cancelAt === millis(canonical.cancel_at)) return;
    const updated = await home.table('stripe_subscriptions').where({ stripe_subscription_id: canonical.stripe_subscription_id,
      status: canonical.status }).whereRaw('updated_at IS NOT DISTINCT FROM ?::timestamptz', [canonical.mirror_version]).update({ status: sub.status, trial_end: sub.trial_end ? new Date(sub.trial_end * 1000) : null,
      current_period_end: new Date(billingPeriodEnd(sub)), cancel_at: sub.cancel_at ? new Date(sub.cancel_at * 1000) : null,
      updated_at: db.fn.now() });
    if (!updated) throw new Error('Base subscription changed. Retry the invitation.');
  }

  /** Close a still-payable checkout before releasing the operation. An already paid
   * subscription is reconciled from Stripe, including after a lost provider response. */
  async cancelSeatTrialPurchase(tenant: string, operationId: string) {
    await this.ensureInitialized();
    const db = await getConnection(tenant);
    const subscription = await db.transaction(async trx => {
      await lockCoManagedSponsorPool(trx, tenant);
      const home = tenantDb(trx, tenant);
      const pilot = await home.table('co_managed_seat_trials')
        .where({ conversion_operation_id: operationId, conversion_state: 'pending' }).first('trial_id');
      if (!pilot) return null;
      const customer = await home.table('stripe_customers').first('stripe_customer_external_id');
      const belongs = (metadata: Stripe.Metadata | null) => metadata?.tenant_id === tenant &&
        metadata?.seat_trial_id === pilot.trial_id && metadata?.operation_id === operationId;
      for await (const session of this.stripe.checkout.sessions.list({ customer: customer.stripe_customer_external_id, limit: 100 })) {
        if (!belongs(session.metadata)) continue;
        if (session.status === 'open') await this.stripe.checkout.sessions.expire(session.id);
        else if (session.status === 'complete' && session.subscription) {
          return typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
        }
        break;
      }
      for await (const sub of this.stripe.subscriptions.list({ customer: customer.stripe_customer_external_id, status: 'all', limit: 100 })) {
        if (belongs(sub.metadata) && sub.status === 'active') return sub.id;
      }
      await releaseTrialPurchase(trx, tenant, operationId, 'cancelled');
      return null;
    });
    if (subscription) await this.syncCoManagedSubscription(tenant, subscription, db);
  }

  /**
   * The display terms of the current seat offer. `resolveCurrentOffer` has already re-read the price from
   * Stripe in the catalog's account and validated it as a sellable monthly licensed per-seat price (a superset
   * of `assertCoManagedPrice`'s shape checks), and that read is shared with the rest of the request, so no
   * second Stripe call is made here. Only the recognition check is left to do.
   */
  async coManagedSeatPrice() {
    await this.ensureInitialized();
    const recognized = await this.recognizedCoManagedPrices();
    const offer = await (await this.getOfferCatalog()).resolveCurrentOffer(CO_MANAGED_SEAT_OFFER_KEY, CO_MANAGED_SEAT_INTERVAL);
    if (!recognizesPrice(recognized, offer.priceId)) throw new UnmappedPriceError(offer.priceId);
    return { unitAmount: offer.terms.unitAmount, currency: offer.terms.currency };
  }

  /**
   * Which terms does this pool change run on? An existing co-managed subscription keeps billing on
   * its OWN item's price (RECOGNITION: a rotation never reprices it, F008). Only a brand-new pool is
   * a new sale and uses the current catalog version (NEW-SALE selection, fails closed).
   */
  private async coManagedTerms(subscriptions: Stripe.Subscription[], recognized: ReadonlySet<string>, scope?: { stripeAccount: string; livemode: boolean }): Promise<
    { kind: 'existing'; subscription: Stripe.Subscription; price: Stripe.Price; versionId: string | null; scope: { stripeAccount: string; livemode: boolean } }
    | { kind: 'new'; offer: ResolvedOffer }> {
    const existing = subscriptions.filter((sub) => isCoManagedSubscription(sub, recognized) && !['canceled', 'incomplete_expired'].includes(sub.status));
    if (existing.length > 1) throw new Error('Multiple co-managed subscriptions require reconciliation');
    const catalog = await this.getOfferCatalog();
    if (existing[0]) {
      const subscription = existing[0];
      if (subscription.items.data.length !== 1) throw new Error('Co-managed subscription ownership does not match');
      const price = subscription.items.data[0].price;
      assertCoManagedPrice(price, recognized);
      // The version only labels the reference shown to the purchaser; billing never depends on it.
      const pinnedScope = (subscription as Stripe.Subscription & { __billingCatalogScope?: { stripeAccount: string; livemode: boolean } }).__billingCatalogScope
        ?? scope ?? await catalog.historicalScopeForPrice(price.id, price.livemode) ?? await catalog.scope();
      const classified = await catalog.classifyPrice(pinnedScope, price.id).catch(() => null);
      return { kind: 'existing', subscription, price, versionId: classified?.versionId ?? null, scope: pinnedScope };
    }
    return { kind: 'new', offer: await catalog.resolveCurrentOffer(CO_MANAGED_SEAT_OFFER_KEY, CO_MANAGED_SEAT_INTERVAL) };
  }

  /** Quote for a pool target. Amount and currency come only from the Stripe price the terms select. */
  async previewCoManagedSeats(tenantId: string, quantity: number): Promise<{
    unitAmount: number; monthlyTotal: number; amountDue: number; currency: string; offerRef: string;
  }> {
    await this.ensureInitialized();
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 100000) throw new Error('Invalid co-managed seat quantity');
    const db = await getConnection(tenantId);
    const tenant = await tenantScopedTable(db, 'tenants', tenantId).first();
    if (tenant?.product_code !== 'psa' || tenant?.plan !== 'pro' || tenant?.billing_source === 'manual') throw new Error('A hosted Pro PSA subscription is required');
    const catalog = await this.getOfferCatalog();
    const scope = await catalog.scope();
    const recognized = await this.recognizedCoManagedPricesAcrossMode(scope);
    const customer = await this.getOrImportCustomer(tenantId);
    const subscriptions = await this.loadCoManagedSubscriptions(customer.stripe_customer_external_id, scope, db, tenantId);
    if (!currentProSubscriptionExpiry(subscriptions, customer.stripe_customer_external_id, this.coManagedSponsorPriceIds(), recognized)) {
      throw new CoManagedPurchaseBlockedError('no_current_pro');
    }
    const terms = await this.coManagedTerms(subscriptions, recognized, scope);
    const price = terms.kind === 'existing' ? { unit_amount: terms.price.unit_amount!, currency: terms.price.currency } : { unit_amount: terms.offer.terms.unitAmount, currency: terms.offer.terms.currency };
    const monthlyTotal = price.unit_amount * quantity;
    let amountDue = monthlyTotal;
    if (terms.kind === 'existing') {
      const subscription = terms.subscription;
      if (subscription.metadata?.tenant_id !== tenantId || subscription.metadata?.subscription_kind !== 'co_managed') throw new Error('Co-managed subscription ownership does not match');
      const preview = await this.stripe.invoices.createPreview({
        customer: customer.stripe_customer_external_id, subscription: subscription.id,
        subscription_details: quantity === 0
          ? { cancel_at: Math.floor(Date.now() / 1000), proration_behavior: 'always_invoice' }
          : { items: [{ id: subscription.items.data[0].id, quantity }], proration_behavior: 'always_invoice' },
      }, { stripeAccount: terms.scope.stripeAccount });
      amountDue = preview.amount_due;
    }
    const offerRef = terms.kind === 'existing' ? this.offerRef({ versionId: terms.versionId, priceId: terms.price.id }) : this.offerRef(terms.offer);
    return { unitAmount: price.unit_amount, monthlyTotal, amountDue, currency: price.currency, offerRef };
  }

  /** Dedicated customer-seat pool; never calls ordinary MSP seat mutation APIs and never carries a
   * base-Pro price. `quantity` is the absolute pool target. `reviewedOfferRef` is the reference the
   * purchaser reviewed (from `previewCoManagedSeats`); when the current terms differ a fresh review
   * is required (OfferTermsChangedError). A confirmed operation is pinned to its reviewed price. */
  async purchaseCoManagedSeats(tenantId: string, quantity: number, operationId: string,
    reviewed?: string | { trialId: string; allocationId?: string; quote: SeatTrialQuote }): Promise<CoManagedPurchaseResult> {
    const trial = typeof reviewed === 'object' ? reviewed : undefined;
    const reviewedOfferRef = typeof reviewed === 'string' ? reviewed : undefined;
    await this.ensureInitialized();
    const db = await getConnection(tenantId);
    const tenant = await tenantScopedTable(db, 'tenants', tenantId).first();
    if (tenant?.product_code !== 'psa' || tenant?.plan !== 'pro' || tenant?.billing_source === 'manual') {
      throw new Error('A hosted Pro PSA subscription is required; self-hosted capacity uses signed licenses');
    }
    const catalog = await this.getOfferCatalog();
    const scope = await catalog.scope();
    const recognized = await this.recognizedCoManagedPricesAcrossMode(scope);
    const customer = await this.getOrImportCustomer(tenantId);
    const customerId = customer.stripe_customer_external_id;
    // Decide the terms BEFORE the operation is persisted: a resumed operation reuses what it
    // recorded; only a brand-new confirmation consults the catalog and compares the reviewed terms.
    const recorded = await tenantScopedTable(db, 'co_managed_purchase_operations', tenantId).where('operation_id', operationId).first();
    let pinned: { offerVersionId: string | null; priceId: string; stripeAccount?: string; livemode?: boolean } | undefined;
    let newSalePin = false;
    if (recorded?.price_id) {
      const recordedScope = recorded.stripe_account && recorded.livemode !== null && recorded.livemode !== undefined
        ? { stripeAccount: recorded.stripe_account, livemode: recorded.livemode }
        : await catalog.historicalScopeForPrice(recorded.price_id);
      if (recordedScope && ((recorded.stripe_account && recorded.stripe_account !== recordedScope.stripeAccount) ||
        (recorded.livemode !== null && recorded.livemode !== undefined && recorded.livemode !== recordedScope.livemode))) {
        throw new Error('The pending purchase merchant conflicts with its historical Price mapping; reconcile it before retrying.');
      }
      if (!recordedScope) throw new Error('The pending purchase merchant is unresolved; reconcile it before retrying.');
      pinned = { offerVersionId: recorded.offer_version_id ?? null, priceId: recorded.price_id,
        stripeAccount: recordedScope.stripeAccount, livemode: recordedScope.livemode };
    } else if (!recorded) {
      const subscriptions = await this.loadCoManagedSubscriptions(customerId, scope, db, tenantId);
      const terms = await this.coManagedTerms(subscriptions, recognized, scope);
      if (terms.kind === 'new') {
        newSalePin = true;
        if (reviewedOfferRef && reviewedOfferRef !== this.offerRef(terms.offer)) throw new OfferTermsChangedError(reviewedOfferRef, terms.offer);
        pinned = { offerVersionId: terms.offer.versionId, priceId: terms.offer.priceId,
          stripeAccount: terms.offer.scope.stripeAccount, livemode: terms.offer.scope.livemode };
      } else {
        pinned = { offerVersionId: terms.versionId, priceId: terms.price.id, stripeAccount: terms.scope.stripeAccount, livemode: terms.scope.livemode };
      }
    }
    const result = await runCoManagedPurchase(db, { sponsorTenant: tenantId, quantity, operationId,
      trialId: trial?.trialId,
      bindIntent: trial ? trx => bindTrialPurchase(trx, tenantId, trial.trialId, operationId, trial.quote, trial.allocationId) : undefined,
      ...(pinned ? { pinned } : {}),
    }, async (operation) => {
      if (!operation.stripe_account || operation.livemode === null || operation.livemode === undefined) throw new Error('Pending purchase has no verified Stripe merchant scope; reconcile it before retrying.');
      const operationScope = { stripeAccount: operation.stripe_account, livemode: operation.livemode };
      const operationRecognized = await this.recognizedCoManagedPrices(operationScope);
      const requestOptions = operation.stripe_account ? { stripeAccount: operation.stripe_account } : undefined;
      const subscriptions: Stripe.Subscription[] = [];
      for await (const sub of this.stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 }, requestOptions)) subscriptions.push(sub);
      if (!currentProSubscriptionExpiry(subscriptions, customerId, this.coManagedSponsorPriceIds(), operationRecognized)) {
        throw new Error('A current Pro subscription is required to purchase co-managed seats');
      }
      const readSession = (session: Stripe.Checkout.Session): CoManagedPurchaseResult => {
        const owner = typeof session.customer === 'string' ? session.customer : session.customer?.id;
        if (owner !== customerId || session.metadata?.tenant_id !== tenantId ||
            session.metadata?.operation_id !== operationId || session.metadata?.subscription_kind !== 'co_managed') {
          throw new Error('Co-managed checkout ownership does not match');
        }
        if (session.status === 'complete') {
          const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
          if (!subscriptionId) throw new Error('Completed checkout has no subscription');
          return { kind: 'updated', subscriptionId };
        }
        if (session.status === 'expired') return { kind: 'expired' };
        if (!session.client_secret) throw new Error('Checkout has no client secret');
        return { kind: 'checkout', sessionId: session.id, clientSecret: session.client_secret };
      };
      if (operation.state === 'checkout' && operation.provider_reference) {
        return readSession(await this.stripe.checkout.sessions.retrieve(operation.provider_reference, {}, requestOptions));
      }
      // Recover a checkout created before a lost response/commit, including after Stripe's
      // short-lived request-idempotency cache has expired. Resume never creates a second charge.
      for await (const session of this.stripe.checkout.sessions.list({ customer: customerId, limit: 100 }, requestOptions)) {
        if (session.metadata?.operation_id === operationId && session.metadata?.subscription_kind === 'co_managed') return readSession(session);
      }
      const existing = subscriptions.filter((sub) => isCoManagedSubscription(sub, operationRecognized) && !['canceled', 'incomplete_expired'].includes(sub.status));
      if (existing.length > 1) throw new Error('Multiple co-managed subscriptions require reconciliation');
      const subscription = existing[0];
      const idempotencyKey = `co-managed:${tenantId}:${operationId}`;
      const intent = operation.trial_id ? await tenantScopedTable(db, 'co_managed_seat_trials', tenantId)
        .where({ conversion_operation_id: operationId, conversion_state: 'pending' }).first('conversion_quote', 'client_id', 'trial_id') : null;
      if (operation.trial_id && !intent) throw new Error('Trial purchase is no longer pending');
      if (intent && subscription?.metadata?.operation_id === operationId && subscription.items.data[0]?.quantity === quantity) {
        return { kind: 'updated', subscriptionId: subscription.id };
      }
      if (intent) {
        const quote = await this.previewCoManagedSeats(tenantId, quantity);
        const approved: SeatTrialQuote = intent.conversion_quote;
        if ((subscription?.items.data[0]?.quantity ?? 0) + 1 !== quantity || approved.quantity !== quantity ||
            quote.amountDue !== approved.amountDue || quote.monthlyTotal !== approved.monthlyTotal || quote.currency !== approved.currency) {
          throw new Error('Trial purchase quote changed');
        }
      }
      if (subscription) {
        if (subscription.metadata?.tenant_id !== tenantId || subscription.metadata?.subscription_kind !== 'co_managed' || subscription.items.data.length !== 1) throw new Error('Co-managed subscription ownership does not match');
        // The existing item keeps its own price: a rotation never reprices it.
        assertCoManagedPrice(subscription.items.data[0].price, operationRecognized);
        if (quantity === 0) {
          await this.stripe.subscriptions.cancel(subscription.id, { invoice_now: true, prorate: true }, { idempotencyKey, ...(requestOptions ?? {}) });
        } else if (subscription.items.data[0].quantity !== quantity || subscription.cancel_at_period_end) {
          await this.stripe.subscriptions.update(subscription.id, {
            items: [{ id: subscription.items.data[0].id, quantity }], cancel_at_period_end: false,
            ...(intent ? { metadata: { operation_id: operationId, seat_trial_id: intent.trial_id } } : {}),
            payment_behavior: 'error_if_incomplete', proration_behavior: 'always_invoice',
          }, { idempotencyKey, ...(requestOptions ?? {}) });
        }
        return { kind: 'updated', subscriptionId: subscription.id };
      }
      if (quantity === 0) return { kind: 'updated', subscriptionId: null };
      // A new checkout bills the recorded price. An operation that predates the catalog (no pin)
      // resolves the current terms exactly as before.
      const priceId = operation.price_id ?? pinned?.priceId
        ?? (await (await this.getOfferCatalog()).resolveCurrentOffer(CO_MANAGED_SEAT_OFFER_KEY, CO_MANAGED_SEAT_INTERVAL)).priceId;
      assertCoManagedPrice(await this.stripe.prices.retrieve(priceId, requestOptions), [priceId]);
      const metadata = { tenant_id: tenantId, subscription_kind: 'co_managed', operation_id: operationId,
        billing_catalog_account: operation.stripe_account ?? '', billing_catalog_livemode: operation.livemode ? 'true' : 'false',
        ...(intent ? { seat_trial_id: String(intent.trial_id) } : {}) };
      return readSession(await this.stripe.checkout.sessions.create({
        customer: customerId, ui_mode: 'embedded', mode: 'subscription',
        line_items: [{ price: priceId, quantity }], metadata, subscription_data: { metadata },
        // Card payments complete inside the embedded dialog (onComplete). A redirect-based method
        // returns to the account page that hosts the pool editor, NOT the co-managed overview: that
        // page is entitlement-gated and 404s for a first purchase whose webhook has not landed yet.
        // The editor re-reads the pending operation there and offers Resume; nothing is granted.
        redirect_on_completion: 'if_required',
        return_url: intent ? `${getStripeReturnBaseUrl()}/msp/clients/${intent.client_id}?tab=co-managed`
          : `${getStripeReturnBaseUrl()}/msp/account#account-co-managed`,
      }, { idempotencyKey, ...(requestOptions ?? {}) }));
    }, async (trx, operation) => {
      if (!operation.stripe_account || operation.livemode === null || operation.livemode === undefined) {
        throw new Error('The pending co-managed purchase has no verified Stripe account identity; inspect and resume it after operator reconciliation.');
      }
      await trx.raw('SELECT pg_advisory_xact_lock_shared(hashtext(?))', [`stripe-billing-catalog:${operation.livemode ? 'live' : 'test'}`]);
      const effective = newSalePin ? await catalog.effectiveAccountSetting(operation.livemode, trx) : null;
      if (newSalePin && (effective?.stripeAccount !== operation.stripe_account || effective.priceId !== operation.price_id)) {
        throw new Error('The Stripe catalog account changed while this purchase was being reviewed. Request a fresh purchase review.');
      }
    }, async (trx) => {
      if (!pinned?.stripeAccount || pinned.livemode === undefined) {
        throw new Error('A verified Stripe catalog scope is required before recording a purchase intent.');
      }
      await trx.raw('SELECT pg_advisory_xact_lock_shared(hashtext(?))', [`stripe-billing-catalog:${pinned.livemode ? 'live' : 'test'}`]);
      const effective = newSalePin ? await catalog.effectiveAccountSetting(pinned.livemode, trx) : null;
      if (newSalePin && (effective?.stripeAccount !== pinned.stripeAccount || effective.priceId !== pinned.priceId)) {
        throw new Error('The Stripe catalog account changed while this purchase was being reviewed. Request a fresh purchase review.');
      }
    }).catch(async error => {
      if (trial && (error?.type === 'StripeCardError' || error?.message === 'Trial purchase quote changed')) {
        await releaseTrialPurchase(db, tenantId, operationId, 'failed');
      }
      throw error;
    });
    if (trial && result.kind === 'expired') await releaseTrialPurchase(db, tenantId, operationId, 'failed');
    // Reconciliation, not this call, decides whether capacity rises.
    if (result.kind === 'updated' && result.subscriptionId) await this.syncCoManagedSubscription(tenantId, result.subscriptionId, db);
    return result;
  }

  private getAddOnKeyFromMetadata(metadata: Stripe.Metadata | null | undefined): AddOnKey | null {
    const addOnKey = metadata?.addon_key;
    if (Object.values(ADD_ONS).includes(addOnKey as ADD_ONS)) {
      return addOnKey as AddOnKey;
    }
    return null;
  }

  private async activateTenantAddOn(
    tenantId: string,
    addOn: AddOnKey,
    metadata: Record<string, unknown>,
    knex?: Knex
  ): Promise<void> {
    const db = knex || (await getConnection(tenantId));

    await tenantDb(db, tenantId).table('tenant_addons')
      .insert({
        tenant: tenantId,
        addon_key: addOn,
        activated_at: db.fn.now(),
        expires_at: null,
        metadata,
      })
      .onConflict(['tenant', 'addon_key'])
      .merge({
        activated_at: new Date().toISOString(),
        expires_at: null,
        metadata,
      });
  }

  private async deactivateTenantAddOn(
    tenantId: string,
    addOn: AddOnKey,
    metadata: Record<string, unknown>,
    knex?: Knex
  ): Promise<void> {
    const db = knex || (await getConnection(tenantId));

    await tenantScopedTable(db, 'tenant_addons', tenantId)
      .where('addon_key', addOn)
      .update({
        expires_at: db.fn.now(),
        metadata,
      });
  }

  /**
   * Handle checkout.session.completed event
   */
  private async handleCheckoutCompleted(
    event: Stripe.Event,
    tenantId: string,
    knex: Knex
  ): Promise<void> {
    const session = event.data.object as Stripe.Checkout.Session;

    logger.info(`[StripeService] Checkout completed for session ${session.id}`);

    // Fetch the subscription
    if (!session.subscription) {
      logger.error(`[StripeService] Checkout session ${session.id} has no subscription`);
      return;
    }

    const subscription = await this.stripe.subscriptions.retrieve(session.subscription as string, {
      expand: ['items.data.price.product'],
    });

    const addOnKey = this.getAddOnKeyFromMetadata(subscription.metadata) || this.getAddOnKeyFromMetadata(session.metadata);
    if (addOnKey) {
      await this.activateTenantAddOn(
        tenantId,
        addOnKey,
        {
          stripe_subscription_external_id: subscription.id,
          stripe_subscription_item_id: subscription.items.data[0]?.id || null,
          stripe_price_external_id: subscription.items.data[0]?.price?.id || null,
          checkout_session_id: session.id,
        },
        knex,
      );
      logger.info(`[StripeService] Activated add-on ${addOnKey} for tenant ${tenantId}`);
      return;
    }

    // Get customer
    const customer = await tenantScopedTable(knex, 'stripe_customers', tenantId)
      .where('stripe_customer_external_id', session.customer as string)
      .first();

    if (!customer) {
      logger.error(`[StripeService] Customer ${session.customer} not found for tenant ${tenantId}`);
      return;
    }

    // Import subscription
    await this.importSubscription(tenantId, customer.stripe_customer_id, subscription, knex);

    // Resolve plan from any item's product (all items share the same tier product)
    const anyItem = subscription.items.data[0];
    const product = anyItem?.price?.product as Stripe.Product | undefined;
    const productName = product?.name;
    const plan = tierFromStripeProduct(productName);
    const quantity = this.getLicensedUserCountFromStripeItems(subscription.items.data, plan);

    // Apple IAP → Stripe transition: the user is still on Apple IAP for the
    // remainder of the current Apple billing period; Stripe is parked in
    // trialing state until Apple expires. We intentionally do NOT touch
    // tenants.billing_source — that flips later in the IAP webhook handler
    // when EXPIRED arrives. We DO update tenants.plan so the user sees the
    // new tier's features immediately, and we link the Stripe sub back to
    // the IAP row so the webhook can find it.
    const isIapTransition = subscription.metadata?.iap_transition === 'true';
    const iapOriginalTransactionId = subscription.metadata?.iap_original_transaction_id;

    if (isIapTransition && iapOriginalTransactionId) {
      await tenantScopedTable(knex, 'apple_iap_subscriptions', tenantId)
        .where('original_transaction_id', iapOriginalTransactionId)
        .update({
          transition_stripe_subscription_external_id: subscription.id,
          updated_at: knex.fn.now(),
        });

      await tenantScopedTable(knex, 'tenants', tenantId)
        .update({
          plan,
          updated_at: knex.fn.now(),
        });

      logger.info(
        `[StripeService] Wired IAP → Stripe transition for tenant ${tenantId}: stripe sub ${subscription.id}, plan ${plan}`,
      );
      return;
    }

    await tenantScopedTable(knex, 'tenants', tenantId)
      .update({
        licensed_user_count: quantity,
        plan,
        updated_at: knex.fn.now(),
      });

    logger.info(`[StripeService] Updated tenant ${tenantId} licensed_user_count to ${quantity}, plan to ${plan}`);
  }

  /**
   * Handle customer.subscription.updated event
   */
  private async handleSubscriptionUpdated(
    event: Stripe.Event,
    tenantId: string,
    knex: Knex
  ): Promise<void> {
    const subscription = event.data.object as Stripe.Subscription;

    logger.info(`[StripeService] Subscription updated: ${subscription.id}`);

    const addOnKey = this.getAddOnKeyFromMetadata(subscription.metadata);
    if (addOnKey) {
      if (subscription.status === 'active' || subscription.status === 'trialing') {
        await this.activateTenantAddOn(
          tenantId,
          addOnKey,
          {
            stripe_subscription_external_id: subscription.id,
            stripe_subscription_item_id: subscription.items.data[0]?.id || null,
            stripe_price_external_id: subscription.items.data[0]?.price?.id || null,
            status: subscription.status,
          },
          knex,
        );
      } else {
        await this.deactivateTenantAddOn(
          tenantId,
          addOnKey,
          {
            stripe_subscription_external_id: subscription.id,
            status: subscription.status,
          },
          knex,
        );
      }

      logger.info(`[StripeService] Synced add-on ${addOnKey} for tenant ${tenantId} from subscription update`);
      return;
    }

    // Update subscription in database
    const subscriptionItem = this.findUserItemFromStripe(subscription.items.data);

    // Resolve the tier from the item's product name up front so the licensed-
    // user math (and the scheduled-change comparison below) can add back any
    // seats included in the platform fee on multi-item subscriptions.
    let plan: TenantTier | undefined;
    let resolvedSubscriptionItemPrice: Stripe.Price | undefined;
    try {
      const priceId = subscriptionItem?.price?.id;
      if (priceId) {
        const price = await this.stripe.prices.retrieve(priceId, { expand: ['product'] });
        resolvedSubscriptionItemPrice = price;
        const product = price.product as Stripe.Product | undefined;
        plan = tierFromStripeProduct(product?.name);
      }
    } catch (error) {
      logger.warn(`[StripeService] Failed to resolve tier for subscription ${subscription.id}`, error);
    }

    const quantity = this.getLicensedUserCountFromStripeItems(subscription.items.data, plan);

    // Get existing subscription to check for scheduled changes
    const existingSubscription = await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where('stripe_subscription_external_id', subscription.id)
      .first();

    // Check if this update matches a scheduled quantity change
    let updatedMetadata = withoutRetiredPremiumMetadata(subscription.metadata);
    const retiredPremiumScheduleId = existingSubscription?.metadata?.[RETIRED_PREMIUM_SCHEDULE_KEY];
    if (typeof retiredPremiumScheduleId === 'string') {
      updatedMetadata[RETIRED_PREMIUM_SCHEDULE_KEY] = retiredPremiumScheduleId;
      const retiredPremiumScheduleSource =
        existingSubscription?.metadata?.[RETIRED_PREMIUM_SCHEDULE_SOURCE_KEY];
      if (retiredPremiumScheduleSource === RETIRED_PREMIUM_SCHEDULE_SOURCE) {
        updatedMetadata[RETIRED_PREMIUM_SCHEDULE_SOURCE_KEY] = retiredPremiumScheduleSource;
      }
    }
    // Stripe's subscription metadata never carries our pending-reduction marker,
    // so carry it over from the local row until the schedule activates (quantity
    // reaches the scheduled value) or disappears from the subscription.
    if (existingSubscription?.metadata?.scheduled_quantity) {
      const scheduledQuantity = Number(existingSubscription.metadata.scheduled_quantity);

      if (quantity === scheduledQuantity) {
        logger.info(
          `[StripeService] Scheduled license change activated for subscription ${subscription.id}: ` +
          `${existingSubscription.quantity} -> ${quantity}`
        );
      } else if (!subscription.schedule) {
        logger.info(
          `[StripeService] Schedule released for subscription ${subscription.id}; clearing pending change to ${scheduledQuantity}`
        );
      } else {
        updatedMetadata.scheduled_quantity = existingSubscription.metadata.scheduled_quantity;
        updatedMetadata.schedule_id = existingSubscription.metadata.schedule_id;
      }
    }

    // Derive billing interval from the subscription item's price
    const updatedInterval = subscriptionItem?.price?.recurring?.interval;
    const billingInterval: 'month' | 'year' = (updatedInterval === 'year') ? 'year' : 'month';
    const baseItem = subscription.items.data.find(item => item.id !== subscriptionItem?.id);
    const userPriceRecord = subscriptionItem
      ? await this.ensureStripePriceRecord(
        knex,
        tenantId,
        resolvedSubscriptionItemPrice || subscriptionItem.price,
      )
      : null;
    const basePriceRecord = baseItem
      ? await this.ensureStripePriceRecord(
        knex,
        tenantId,
        (baseItem.price.product && typeof baseItem.price.product !== 'string')
          ? baseItem.price
          : await this.stripe.prices.retrieve(baseItem.price.id, { expand: ['product'] }),
      )
      : null;

    const subscriptionUpdateData: Record<string, any> = {
      stripe_subscription_item_id: subscriptionItem?.id || null,
      stripe_base_item_id: baseItem?.id || null,
      stripe_base_price_id: basePriceRecord?.stripe_price_id || null,
      status: subscription.status as 'active' | 'canceled' | 'past_due',
      quantity,
      billing_interval: billingInterval,
      current_period_start: new Date((subscription as any).current_period_start * 1000),
      current_period_end: new Date(billingPeriodEnd(subscription)),
      trial_end: subscription.trial_end ? new Date(subscription.trial_end * 1000) : null,
      cancel_at: subscription.cancel_at ? new Date(subscription.cancel_at * 1000) : null,
      canceled_at: subscription.canceled_at ? new Date(subscription.canceled_at * 1000) : null,
      metadata: updatedMetadata,
      updated_at: knex.fn.now(),
    };

    const stripePriceId = userPriceRecord?.stripe_price_id ?? existingSubscription?.stripe_price_id;
    if (stripePriceId) {
      subscriptionUpdateData.stripe_price_id = stripePriceId;
    }

    await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where('stripe_subscription_external_id', subscription.id)
      .update(subscriptionUpdateData);

    // Update tenant licensed_user_count and plan if subscription is active or trialing.
    // Only the tenant's canonical license subscription may drive the seat count:
    // when a tenant temporarily carries two live rows (e.g. a leftover trial next
    // to a paid subscription), events on the non-canonical one must not clobber it.
    if (subscription.status === 'active' || subscription.status === 'trialing') {
      const canonicalSubscription = await licenseSubscriptions(knex, tenantId, ['active', 'trialing'])
        .orderByRaw("CASE WHEN status = 'active' THEN 0 ELSE 1 END")
        .first();

      if (
        canonicalSubscription &&
        canonicalSubscription.stripe_subscription_external_id !== subscription.id
      ) {
        logger.info(
          `[StripeService] Subscription ${subscription.id} is not tenant ${tenantId}'s canonical license subscription ` +
          `(${canonicalSubscription.stripe_subscription_external_id}); skipping licensed_user_count sync`
        );
      } else {
        const updateData: Record<string, any> = {
          licensed_user_count: quantity,
          updated_at: knex.fn.now(),
        };
        if (plan) {
          updateData.plan = plan;
        }

        await tenantScopedTable(knex, 'tenants', tenantId)
          .update(updateData);

        if (subscription.status === 'trialing') {
          logger.info(`[StripeService] Tenant ${tenantId} is trialing${plan ? ` on ${plan}` : ''}, trial ends ${subscription.trial_end ? new Date(subscription.trial_end * 1000).toISOString() : 'unknown'}`);
        } else {
          logger.info(`[StripeService] Updated tenant ${tenantId} licensed_user_count to ${quantity}${plan ? `, plan to ${plan}` : ''}`);
        }
      }
    }

    // Log payment failure status for visibility
    if (subscription.status === 'past_due' || subscription.status === 'unpaid') {
      logger.warn(`[StripeService] Subscription ${subscription.id} for tenant ${tenantId} is ${subscription.status} — payment failure detected`);
    }

  }

  /**
   * Handle customer.subscription.deleted event
   *
   * When a subscription is canceled/deleted:
   * 1. Mark subscription as canceled in database
   * 2. Start tenant deletion workflow (deactivates users, collects stats, awaits confirmation)
   */
  private async handleSubscriptionDeleted(
    event: Stripe.Event,
    tenantId: string,
    knex: Knex
  ): Promise<void> {
    const subscription = event.data.object as Stripe.Subscription;

    logger.info(`[StripeService] Subscription deleted: ${subscription.id}`);

    const addOnKey = this.getAddOnKeyFromMetadata(subscription.metadata);
    if (addOnKey) {
      await this.deactivateTenantAddOn(
        tenantId,
        addOnKey,
        {
          stripe_subscription_external_id: subscription.id,
          status: subscription.status,
        },
        knex,
      );
      logger.info(`[StripeService] Deactivated add-on ${addOnKey} for tenant ${tenantId}`);
      return;
    }

    // Mark subscription as canceled in database
    await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where('stripe_subscription_external_id', subscription.id)
      .update({
        status: 'canceled',
        canceled_at: knex.fn.now(),
        updated_at: knex.fn.now(),
      });

    logger.warn(`[StripeService] Subscription ${subscription.id} canceled for tenant ${tenantId}`);

    // A tenant with another live license subscription is not churning — this is
    // cleanup of a superseded subscription (e.g. a leftover trial after a license
    // purchase). Add-on subscriptions don't count: they can't keep a tenant alive.
    const survivingSubscription = await licenseSubscriptions(knex, tenantId, ['active', 'trialing', 'past_due', 'unpaid'])
      .whereNot('stripe_subscription_external_id', subscription.id)
      .first();

    if (survivingSubscription) {
      logger.info(
        `[StripeService] Tenant ${tenantId} still has ${survivingSubscription.status} subscription ` +
        `${survivingSubscription.stripe_subscription_external_id}; skipping tenant deletion workflow`
      );
      return;
    }

    // Start tenant deletion workflow
    // This will:
    // 1. Deactivate all users
    // 2. Tag client as 'Canceled' in master tenant
    // 3. Collect tenant statistics
    // 4. Wait for confirmation signal (manual or from Alga workflow)
    // 5. Delete tenant data after confirmation (immediate/30/90 days)
    try {
      const workflowResult = await startTenantDeletionWorkflow({
        tenantId,
        triggerSource: 'stripe_webhook',
        subscriptionExternalId: subscription.id,
        reason: `Stripe subscription ${subscription.id} canceled`,
      });

      if (workflowResult.available && workflowResult.workflowId) {
        logger.info(
          `[StripeService] Started tenant deletion workflow ${workflowResult.workflowId} for tenant ${tenantId}`
        );
      } else {
        logger.warn(
          `[StripeService] Tenant deletion workflow not available: ${workflowResult.error || 'Unknown error'}. ` +
          `Tenant ${tenantId} will need manual cleanup.`
        );
      }
    } catch (error) {
      // Don't fail the webhook if workflow fails - the subscription is already canceled
      // The tenant can be cleaned up manually later
      logger.error(
        `[StripeService] Failed to start tenant deletion workflow for tenant ${tenantId}:`,
        error
      );
    }
  }

  /**
   * Verify webhook signature
   */
  async verifyWebhookSignature(payload: string, signature: string): Promise<Stripe.Event> {
    await this.ensureInitialized();
    try {
      return this.stripe.webhooks.constructEvent(
        payload,
        signature,
        this.config.webhookSecret
      );
    } catch (error) {
      logger.error('[StripeService] Webhook signature verification failed:', error);
      throw new Error('Invalid webhook signature');
    }
  }

  /**
   * Get scheduled license changes for a tenant
   * Returns information about any pending license reductions
   */
  async getScheduledLicenseChanges(
    tenantId: string
  ): Promise<{
    current_quantity: number;
    scheduled_quantity: number;
    effective_date: Date;
    current_monthly_cost: number;
    scheduled_monthly_cost: number;
    monthly_savings: number;
  } | null> {
    await this.ensureInitialized();
    logger.info(`[StripeService] Getting scheduled license changes for tenant ${tenantId}`);

    const knex = await getConnection(tenantId);
    const customer = await this.getOrImportCustomer(tenantId);

    // Get existing subscription (active, trialing, or past_due)
    const existingSubscription = await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where({
        stripe_customer_id: customer.stripe_customer_id,
      })
      .whereIn('status', ['active', 'trialing', 'past_due'])
      .first();

    if (!existingSubscription) {
      logger.info(`[StripeService] No active, trialing, or past_due subscription found for tenant ${tenantId}`);
      return null;
    }

    // Check if there's a scheduled quantity in metadata
    const scheduledQuantity = existingSubscription.metadata?.scheduled_quantity;
    if (!scheduledQuantity || scheduledQuantity === existingSubscription.quantity) {
      logger.info(`[StripeService] No scheduled license changes for tenant ${tenantId}`);
      return null;
    }

    // Get the price per license
    const price = await tenantScopedTable<StripePrice>(knex, 'stripe_prices', tenantId)
      .where({ stripe_price_id: existingSubscription.stripe_price_id })
      .first();

    if (!price) {
      logger.error(`[StripeService] Price not found for subscription ${existingSubscription.stripe_subscription_id}`);
      return null;
    }

    const pricePerLicense = price.unit_amount / 100; // Convert cents to dollars
    const currentQuantity = existingSubscription.quantity;
    const effectiveDate = existingSubscription.current_period_end;

    if (!effectiveDate) {
      logger.error(`[StripeService] No period end date found for subscription`);
      return null;
    }

    const currentMonthlyCost = currentQuantity * pricePerLicense;
    const scheduledMonthlyCost = scheduledQuantity * pricePerLicense;
    const monthlySavings = currentMonthlyCost - scheduledMonthlyCost;

    logger.info(
      `[StripeService] Found scheduled change: ${currentQuantity} → ${scheduledQuantity} licenses, ` +
      `effective ${effectiveDate.toISOString()}`
    );

    return {
      current_quantity: currentQuantity,
      scheduled_quantity: scheduledQuantity,
      effective_date: effectiveDate,
      current_monthly_cost: currentMonthlyCost,
      scheduled_monthly_cost: scheduledMonthlyCost,
      monthly_savings: monthlySavings,
    };
  }

  /**
   * Get the price IDs for a given tier and billing interval.
   * Returns null if base/user pricing is not configured for the tier.
   *
   * NOTE: This returns STANDARD tier prices. For operations that should preserve
   * a subscription's current pricing level (e.g. early adopters), use
   * getSubscriptionPriceIds() instead.
   */
  private getTierPriceIds(
    tier: TenantTier,
    interval: 'month' | 'year' = 'month'
  ): TierPriceIds | null {
    if (interval === 'year') {
      if (tier === 'solo' && this.config.soloBaseAnnualPriceId) {
        return { basePriceId: this.config.soloBaseAnnualPriceId, userPriceId: null };
      }
      // Fall through to monthly if annual not configured
    }
    if (tier === 'solo' && this.config.soloBasePriceId) {
      return { basePriceId: this.config.soloBasePriceId, userPriceId: null };
    }
    return null;
  }

  /**
   * Per-seat pricing for the paid Pro tier.
   */
  private getTierPerSeatPriceId(
    tier: TenantTier,
    interval: 'month' | 'year' = 'month'
  ): string | null {
    if (tier !== 'pro') {
      return null;
    }

    if (interval === 'year') {
      return this.config.proAnnualPriceId;
    }

    return this.config.proPriceId;
  }

  private buildSubscriptionLineItemsForTier(
    tier: TenantTier,
    totalQuantity: number,
    interval: 'month' | 'year' = 'month',
  ): StripeLineItem[] | null {
    const perSeatPriceId = this.getTierPerSeatPriceId(tier, interval);
    if (perSeatPriceId) {
      return [{ price: perSeatPriceId, quantity: totalQuantity }];
    }

    const tierPrices = this.getTierPriceIds(tier, interval);
    if (!tierPrices) {
      return null;
    }

    return this.buildTierLineItems(
      tierPrices,
      totalQuantity,
      this.getIncludedUsersForTier(tier),
    );
  }

  /**
   * Get the AlgaDesk per-user price ID for a given interval.
   * AlgaDesk uses per-user-only pricing — there is no base fee.
   * Returns null if the corresponding env var is not configured.
   */
  private getAlgadeskUserPriceId(
    interval: 'month' | 'year' = 'month',
  ): string | null {
    if (interval === 'year') {
      return this.config.algadeskUserAnnualPriceId ?? this.config.algadeskUserPriceId;
    }
    return this.config.algadeskUserPriceId;
  }

  private isProductUpgradeInterval(value: unknown): value is 'month' | 'year' {
    return value === 'month' || value === 'year';
  }

  private getRequiredProductUpgradePriceId(
    product: 'ALGADESK' | 'ALGAPSA',
    interval: 'month' | 'year',
  ): string {
    const annual = interval === 'year';
    // The AlgaPSA per-seat price is the Pro price; STRIPE_ALGAPSA_USER_* only overrides it.
    const priceId = product === 'ALGADESK'
      ? (annual ? this.config.algadeskUserAnnualPriceId : this.config.algadeskUserPriceId)
      : (annual
        ? (this.config.algapsaUserAnnualPriceId || this.config.proAnnualPriceId)
        : (this.config.algapsaUserPriceId || this.config.proPriceId));

    if (!priceId) {
      const envName = product === 'ALGADESK'
        ? `STRIPE_ALGADESK_USER_${annual ? 'ANNUAL_' : ''}PRICE_ID`
        : `STRIPE_PRO_${annual ? 'ANNUAL_' : ''}PRICE_ID`;
      throw new Error(`${envName} environment variable is not configured`);
    }

    return priceId;
  }

  private getAddOnPriceId(
    addOn: AddOnKey,
    interval: 'month' | 'year' = 'month'
  ): string | null {
    const priceIds: Record<AddOnKey, { monthly: string | null; annual: string | null }> = {
      [ADD_ONS.AI_ASSISTANT]: {
        monthly: this.config.aiAddOnPriceId,
        annual: this.config.aiAddOnAnnualPriceId,
      },
      [ADD_ONS.ENTERPRISE]: {
        monthly: this.config.enterpriseAddOnPriceId,
        annual: this.config.enterpriseAddOnAnnualPriceId,
      },
    };

    const prices = priceIds[addOn];
    if (!prices) {
      return null;
    }

    if (interval === 'year' && prices.annual) {
      return prices.annual;
    }

    return prices.monthly;
  }

  /**
   * Get the price IDs that match a subscription's current pricing level.
   *
   * Checks if the subscription is on early adopters pricing (via metadata)
   * first, then falls back to standard tier pricing. This ensures operations
   * like quantity changes and interval switches preserve the subscriber's
   * pricing level.
   *
   * For upgrades/downgrades (changing tier), use getTierPriceIds() directly —
   * those intentionally move to standard pricing.
   */
  private getSubscriptionPriceIds(
    subscription: StripeSubscription,
    interval: 'month' | 'year' = 'month'
  ): TierPriceIds | null {
    if (this.isEarlyAdoptersSubscription(subscription)) {
      return this.getEarlyAdoptersPriceIds(interval);
    }
    return null;
  }

  /**
   * Get early adopters price IDs for a given interval.
   */
  private getEarlyAdoptersPriceIds(
    interval: 'month' | 'year' = 'month'
  ): TierPriceIds | null {
    if (interval === 'year' && this.config.earlyAdoptersBaseAnnualPriceId && this.config.earlyAdoptersUserAnnualPriceId) {
      return { basePriceId: this.config.earlyAdoptersBaseAnnualPriceId, userPriceId: this.config.earlyAdoptersUserAnnualPriceId };
    }
    if (this.config.earlyAdoptersBasePriceId && this.config.earlyAdoptersUserPriceId) {
      return { basePriceId: this.config.earlyAdoptersBasePriceId, userPriceId: this.config.earlyAdoptersUserPriceId };
    }
    return null;
  }

  /**
   * Check if a subscription is an early adopters subscription by looking
   * at the `grandfathered` metadata flag set during migration.
   */
  private isEarlyAdoptersSubscription(subscription: StripeSubscription): boolean {
    return subscription.metadata?.grandfathered === 'true';
  }

  /**
   * Check whether this subscription uses multi-item (base + per-user) billing.
   */
  private isMultiItemSubscription(sub: StripeSubscription): boolean {
    return sub.stripe_base_item_id !== null;
  }

  /**
   * Number of users included in the base "platform fee" for a given tier.
   * Must mirror `getIncludedUserCount` in nm-store's orderPlans.ts so the
   * checkout provisioning path and the in-app purchase path agree on how many
   * seats the base line item covers.
   */
  private getIncludedUsersForTier(tier: TenantTier | null | undefined): number {
    if (tier === 'solo') return 1;
    return 0;
  }

  /**
   * Build Stripe line items for a tier-based subscription.
   *
   * `totalQuantity` is the user-facing total seat count. The per-user line item only
   * carries the *billable* portion — i.e. the total minus any seats already
   * covered by the platform fee. `includedUsers` defaults to 0 so non-tiered
   * call sites keep their existing behavior.
   *
   * When the billable portion is zero, the per-user item is omitted — Stripe
   * rejects `quantity: 0` on checkout sessions and some subscription-schedule
   * endpoints.
   */
  private buildTierLineItems(
    prices: TierPriceIds,
    totalQuantity: number,
    includedUsers: number = 0,
  ): Array<{ price: string; quantity: number }> {
    const items = [{ price: prices.basePriceId, quantity: 1 }];

    if (prices.userPriceId) {
      const perUserQuantity = Math.max(totalQuantity - includedUsers, 0);
      if (perUserQuantity > 0) {
        items.push({ price: prices.userPriceId, quantity: perUserQuantity });
      }
    }

    return items;
  }

  /**
   * Get all known per-user price external IDs (for identifying per-user items in webhooks).
   */
  private getKnownUserPriceExternalIds(): string[] {
    const ids: string[] = [];
    if (this.config.proPriceId) ids.push(this.config.proPriceId);
    if (this.config.proAnnualPriceId) ids.push(this.config.proAnnualPriceId);
    if (this.config.earlyAdoptersUserPriceId) ids.push(this.config.earlyAdoptersUserPriceId);
    if (this.config.earlyAdoptersUserAnnualPriceId) ids.push(this.config.earlyAdoptersUserAnnualPriceId);
    if (this.config.algadeskUserPriceId) ids.push(this.config.algadeskUserPriceId);
    if (this.config.algadeskUserAnnualPriceId) ids.push(this.config.algadeskUserAnnualPriceId);
    if (this.config.algapsaUserPriceId) ids.push(this.config.algapsaUserPriceId);
    if (this.config.algapsaUserAnnualPriceId) ids.push(this.config.algapsaUserAnnualPriceId);
    return ids;
  }

  /**
   * Find the per-user item from a Stripe subscription's items.
   * Works for both single-item per-seat and multi-item (base + per-user) subscriptions.
   */
  private findUserItemFromStripe(items: Stripe.SubscriptionItem[]): Stripe.SubscriptionItem | undefined {
    if (items.length === 1) return items[0];
    const knownUserPrices = this.getKnownUserPriceExternalIds();
    return items.find(item => knownUserPrices.includes(item.price.id)) || items[0];
  }

  private getLicensedUserCountFromStripeItems(
    items: Stripe.SubscriptionItem[],
    plan?: TenantTier
  ): number {
    if (plan === 'solo') {
      return 1;
    }

    const userItem = this.findUserItemFromStripe(items);
    const perUserQuantity = userItem?.quantity || 1;

    // Single-item subscriptions store the total on the one item.
    // Multi-item (base + per-user) subscriptions only store the billable
    // portion on the per-user item, so add back the seat covered by the
    // platform fee to arrive at the user-facing total.
    if (items.length <= 1) {
      return perUserQuantity;
    }

    return perUserQuantity + this.getIncludedUsersForTier(plan);
  }

  private async getActiveInternalUserCount(tenantId: string): Promise<number> {
    return countLicensedInternalUsers(await getConnection(tenantId), tenantId);
  }

  private async getProductUpgradeContext(tenantId: string): Promise<ProductUpgradeContext> {
    const knex = await getConnection(tenantId);
    const canonicalSubscription = await licenseSubscriptions(
      knex,
      tenantId,
      ['active', 'trialing', 'past_due', 'unpaid'],
    )
      .orderByRaw("CASE WHEN status = 'active' THEN 0 WHEN status = 'trialing' THEN 1 ELSE 2 END")
      .first();

    if (!canonicalSubscription) {
      throw new Error(`No canonical license subscription found for tenant ${tenantId}`);
    }

    if (canonicalSubscription.status !== 'active') {
      throw new Error(
        `Product upgrade requires an active subscription; found ${canonicalSubscription.status || 'unknown'}`,
      );
    }

    const interval = canonicalSubscription.billing_interval;
    if (!this.isProductUpgradeInterval(interval)) {
      throw new Error(`Unsupported subscription billing interval: ${String(interval)}`);
    }

    // Resolve all required configuration before making any Stripe API call.
    const sourcePriceId = this.getRequiredProductUpgradePriceId('ALGADESK', interval);
    const targetPriceId = this.getRequiredProductUpgradePriceId('ALGAPSA', interval);
    const subscriptionId = canonicalSubscription.stripe_subscription_external_id;
    if (!subscriptionId) {
      throw new Error(`Canonical license subscription for tenant ${tenantId} has no Stripe subscription ID`);
    }

    const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
    if (subscription.status !== 'active') {
      throw new Error(`Product upgrade requires an active Stripe subscription; found ${subscription.status}`);
    }

    const userItem = this.findUserItemFromStripe(subscription.items.data);
    if (!userItem) {
      throw new Error(`Stripe subscription ${subscription.id} has no license item`);
    }

    const itemInterval = userItem.price.recurring?.interval;
    if (!this.isProductUpgradeInterval(itemInterval)) {
      throw new Error(`Unsupported Stripe price billing interval: ${String(itemInterval)}`);
    }
    if (itemInterval !== interval) {
      throw new Error(
        `Subscription billing interval mismatch: database=${interval}, Stripe=${itemInterval}`,
      );
    }
    const quantity = userItem.quantity;
    if (quantity === null || quantity === undefined) {
      throw new Error(`Stripe subscription item ${userItem.id} has no fixed seat quantity`);
    }

    return {
      subscription,
      userItem,
      quantity,
      interval,
      sourcePriceId,
      targetPriceId,
    };
  }

  async previewProductUpgrade(tenantId: string): Promise<ProductUpgradePreview> {
    await this.ensureInitialized();
    const context = await this.getProductUpgradeContext(tenantId);

    if (context.userItem.price.id !== context.sourcePriceId) {
      throw new Error(
        `Refusing product upgrade preview: Stripe price ${context.userItem.price.id} is not the configured AlgaDesk ${context.interval} price`,
      );
    }

    const [currentPrice, targetPrice] = await Promise.all([
      this.stripe.prices.retrieve(context.sourcePriceId),
      this.stripe.prices.retrieve(context.targetPriceId),
    ]);
    if (currentPrice.unit_amount === null || targetPrice.unit_amount === null) {
      throw new Error('Product upgrade requires fixed per-seat Stripe prices');
    }

    const seatCount = context.quantity;
    let prorationAmount: number | null = null;
    try {
      const customerId = typeof context.subscription.customer === 'string'
        ? context.subscription.customer
        : context.subscription.customer.id;
      const invoice = await this.stripe.invoices.createPreview({
        customer: customerId,
        subscription: context.subscription.id,
        subscription_details: {
          items: [{
            id: context.userItem.id,
            price: context.targetPriceId,
            quantity: seatCount,
          }],
          proration_behavior: 'always_invoice',
        },
      });
      prorationAmount = (invoice.amount_due || 0) / 100;
    } catch (error) {
      logger.warn('[StripeService] Could not estimate AlgaDesk to AlgaPSA proration', {
        tenantId,
        error,
      });
    }

    return {
      currentProduct: 'algadesk',
      targetProduct: 'psa',
      seatCount,
      billingInterval: context.interval,
      currentPerSeat: currentPrice.unit_amount / 100,
      targetPerSeat: targetPrice.unit_amount / 100,
      prorationAmount,
      currency: targetPrice.currency,
    };
  }

  async swapSubscriptionToPsaProduct(
    tenantId: string,
  ): Promise<{ swapped: boolean; reason?: string; prorationAmount?: number }> {
    await this.ensureInitialized();
    const context = await this.getProductUpgradeContext(tenantId);

    if (context.userItem.price.id === context.targetPriceId) {
      return { swapped: false, reason: 'already-target' };
    }
    if (context.userItem.price.id !== context.sourcePriceId) {
      throw new Error(
        `Refusing product upgrade: Stripe price ${context.userItem.price.id} is not the configured AlgaDesk ${context.interval} price`,
      );
    }

    // quantity deliberately omitted: Stripe preserves the item's live quantity on a
    // price-only change, so seats can never be clobbered by a stale read.
    await this.stripe.subscriptions.update(context.subscription.id, {
      items: [{
        id: context.userItem.id,
        price: context.targetPriceId,
      }],
      proration_behavior: 'always_invoice',
      metadata: { product_code: 'psa' },
    });

    return { swapped: true };
  }

  /**
   * Upgrade a tenant's subscription to a new tier.
   *
   * Replaces subscription items with the target tier's prices, preserving the
   * current user count.
   * Stripe handles proration automatically.
   */
  async upgradeTier(
    tenantId: string,
    targetTier: TenantTier,
    interval: 'month' | 'year' = 'month'
  ): Promise<{ success: boolean; error?: string }> {
    await this.ensureInitialized();
    logger.info(`[StripeService] Upgrading tenant ${tenantId} to ${targetTier} (${interval})`);

    const targetPerSeatPriceId = this.getTierPerSeatPriceId(targetTier, interval);
    const tierPrices = targetPerSeatPriceId ? null : this.getTierPriceIds(targetTier, interval);
    if (!targetPerSeatPriceId && !tierPrices) {
      return { success: false, error: `Pricing not configured for ${targetTier} tier` };
    }
    if (tierPrices && !tierPrices.userPriceId) {
      return { success: false, error: `Per-user pricing is not configured for ${targetTier} tier` };
    }

    const knex = await getConnection(tenantId);

    // Apple IAP tenants use a different upgrade path that creates a fresh
    // Stripe subscription in trial mode aligned to Apple's expiry. Action
    // layer is responsible for calling startIapToStripeTransition instead.
    await this.refuseIfIapBilled(tenantId, knex, 'iap_upgrade_requires_transition',
      'Your subscription is managed by Apple. To upgrade, start the Apple → Stripe transition from Account management.',
    );

    const customer = await this.getOrImportCustomer(tenantId);

    const existingSubscription = await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where({
        stripe_customer_id: customer.stripe_customer_id,
        status: 'active',
      })
      .first();

    if (!existingSubscription) {
      return { success: false, error: 'No active subscription found' };
    }

    const currentQuantity = existingSubscription.quantity;

    // Build the items array for the update:
    // Remove all existing items, add the target tier's items
    const itemUpdates: Stripe.SubscriptionUpdateParams.Item[] = [];

    // Remove the currently tracked primary item. For Solo this is the flat-rate base item;
    // for single-item and multi-item subscriptions this is the per-user item.
    if (existingSubscription.stripe_subscription_item_id) {
      itemUpdates.push({
        id: existingSubscription.stripe_subscription_item_id,
        deleted: true,
      });
    }

    // Remove existing base item if present
    if (existingSubscription.stripe_base_item_id) {
      itemUpdates.push({
        id: existingSubscription.stripe_base_item_id,
        deleted: true,
      });
    }

    if (targetPerSeatPriceId) {
      itemUpdates.push({ price: targetPerSeatPriceId, quantity: currentQuantity });
    } else if (tierPrices) {
      // Add new tier items. `currentQuantity` is the user-facing total licensed
      // seats — the per-user line item only bills the portion not already
      // covered by the platform fee. We always include the per-user item even
      // when the billable portion is zero so `stripe_subscription_item_id`
      // continues to reference a real per-user line (required for future
      // increases). Stripe's `subscriptions.update` endpoint accepts
      // `quantity: 0` on line items; `checkout.sessions.create` does not, but
      // this path only hits `subscriptions.update`.
      const targetIncludedUsers = this.getIncludedUsersForTier(targetTier);
      const upgradePerUserQuantity = Math.max(currentQuantity - targetIncludedUsers, 0);
      itemUpdates.push(
        { price: tierPrices.basePriceId, quantity: 1 },
        { price: tierPrices.userPriceId, quantity: upgradePerUserQuantity },
      );
    }

    try {
      const updatedSubscription = await this.stripe.subscriptions.update(
        existingSubscription.stripe_subscription_external_id,
        {
          items: itemUpdates,
          proration_behavior: 'always_invoice',
          payment_behavior: 'error_if_incomplete',
          metadata: { tenant_id: tenantId },
        }
      );

      // Find the new items and internal price IDs.
      const newUserItem = targetPerSeatPriceId
        ? updatedSubscription.items.data.find(item => item.price.id === targetPerSeatPriceId)
        : this.findUserItemFromStripe(updatedSubscription.items.data);
      const newBaseItem = tierPrices
        ? updatedSubscription.items.data.find(item => item.price.id === tierPrices.basePriceId)
        : undefined;

      const userPriceExternalId = targetPerSeatPriceId || tierPrices?.userPriceId;
      const userPriceRecord = userPriceExternalId
        ? await tenantScopedTable(knex, 'stripe_prices', tenantId)
          .where('stripe_price_external_id', userPriceExternalId)
          .first()
        : null;
      const basePriceRecord = tierPrices
        ? await tenantScopedTable(knex, 'stripe_prices', tenantId)
          .where('stripe_price_external_id', tierPrices.basePriceId)
          .first()
        : null;

      // Update subscription record
      await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
        .where('stripe_subscription_id', existingSubscription.stripe_subscription_id)
        .update({
          stripe_subscription_item_id: newUserItem?.id || null,
          stripe_price_id: userPriceRecord?.stripe_price_id || existingSubscription.stripe_price_id,
          stripe_base_item_id: newBaseItem?.id || null,
          stripe_base_price_id: basePriceRecord?.stripe_price_id || null,
          billing_interval: interval,
          updated_at: knex.fn.now(),
        });

      // Update tenant plan
      await tenantScopedTable(knex, 'tenants', tenantId)
        .update({
          plan: targetTier,
          updated_at: knex.fn.now(),
        });

      // Cancel any other active Stripe subscriptions for this customer
      // (e.g. a stale subscription that wasn't updated in-place)
      try {
        const allStripeSubs = await this.stripe.subscriptions.list({
          customer: customer.stripe_customer_external_id,
          status: 'active',
        });
        for (const sub of allStripeSubs.data) {
          if (sub.id !== existingSubscription.stripe_subscription_external_id) {
            logger.info(`[StripeService] Cancelling stale subscription ${sub.id} for tenant ${tenantId}`);
            await this.stripe.subscriptions.cancel(sub.id, { prorate: true });
            // Mark as cancelled in DB if it exists
            await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
              .where('stripe_subscription_external_id', sub.id)
              .update({ status: 'canceled', canceled_at: knex.fn.now(), updated_at: knex.fn.now() });
          }
        }
      } catch (cleanupError) {
        // Don't fail the upgrade if cleanup fails — log and continue
        logger.warn(`[StripeService] Failed to clean up stale subscriptions for tenant ${tenantId}`, { error: cleanupError });
      }

      logger.info(`[StripeService] Upgraded tenant ${tenantId} to ${targetTier}`);
      return { success: true };
    } catch (error: any) {
      logger.error(`[StripeService] Failed to upgrade tenant ${tenantId}:`, error);
      return {
        success: false,
        error: error.message || 'Failed to upgrade subscription',
      };
    }
  }

  async downgradeTier(
    tenantId: string,
    interval: 'month' | 'year' = 'month'
  ): Promise<{ success: boolean; error?: string }> {
    await this.ensureInitialized();
    logger.info(`[StripeService] Downgrading tenant ${tenantId} to solo (${interval})`);

    const activeUserCount = await this.getActiveInternalUserCount(tenantId);
    if (activeUserCount > 1) {
      return {
        success: false,
        error: 'Solo downgrade requires exactly 1 active internal user',
      };
    }

    const tierPrices = this.getTierPriceIds('solo', interval);
    if (!tierPrices) {
      return { success: false, error: 'Pricing not configured for solo tier' };
    }

    const knex = await getConnection(tenantId);
    const customer = await this.getOrImportCustomer(tenantId);

    const existingSubscription = await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where({
        stripe_customer_id: customer.stripe_customer_id,
        status: 'active',
      })
      .first();

    if (!existingSubscription) {
      return { success: false, error: 'No active subscription found' };
    }

    const itemUpdates: Stripe.SubscriptionUpdateParams.Item[] = [];

    if (existingSubscription.stripe_subscription_item_id) {
      itemUpdates.push({
        id: existingSubscription.stripe_subscription_item_id,
        deleted: true,
      });
    }

    if (existingSubscription.stripe_base_item_id) {
      itemUpdates.push({
        id: existingSubscription.stripe_base_item_id,
        deleted: true,
      });
    }

    itemUpdates.push({ price: tierPrices.basePriceId, quantity: 1 });

    try {
      const updatedSubscription = await this.stripe.subscriptions.update(
        existingSubscription.stripe_subscription_external_id,
        {
          items: itemUpdates,
          proration_behavior: 'always_invoice',
          payment_behavior: 'error_if_incomplete',
          metadata: { tenant_id: tenantId },
        }
      );

      const soloItem = updatedSubscription.items.data.find(
        item => item.price.id === tierPrices.basePriceId
      ) || updatedSubscription.items.data[0];

      const soloPriceRecord = await tenantScopedTable(knex, 'stripe_prices', tenantId)
        .where('stripe_price_external_id', tierPrices.basePriceId)
        .first();

      await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
        .where('stripe_subscription_id', existingSubscription.stripe_subscription_id)
        .update({
          stripe_subscription_item_id: soloItem?.id || null,
          stripe_price_id: soloPriceRecord?.stripe_price_id || existingSubscription.stripe_price_id,
          stripe_base_item_id: null,
          stripe_base_price_id: null,
          billing_interval: interval,
          quantity: 1,
          updated_at: knex.fn.now(),
        });

      await tenantScopedTable(knex, 'tenants', tenantId)
        .update({
          plan: 'solo',
          licensed_user_count: 1,
          updated_at: knex.fn.now(),
        });

      logger.info(`[StripeService] Downgraded tenant ${tenantId} to solo`);
      return { success: true };
    } catch (error: any) {
      logger.error(`[StripeService] Failed to downgrade tenant ${tenantId}:`, error);
      return {
        success: false,
        error: error.message || 'Failed to downgrade subscription',
      };
    }
  }

  /**
   * Get a preview of what the tier upgrade will cost.
   * Fetches live prices from Stripe so the UI can show a confirmation dialog.
   */
  async getUpgradePreview(
    tenantId: string,
    targetTier: TenantTier,
    interval: 'month' | 'year' = 'month'
  ): Promise<{
    success: boolean;
    error?: string;
    currentMonthly?: number;
    newUserPrice?: number;
    newMonthly?: number;
    userCount?: number;
    currency?: string;
    prorationAmount?: number;
    annualAvailable?: boolean;
    annualUserPrice?: number;
    annualTotal?: number;
  }> {
    await this.ensureInitialized();

    const targetPerSeatPriceId = this.getTierPerSeatPriceId(targetTier, interval);
    if (!targetPerSeatPriceId) {
      return { success: false, error: `Per-seat pricing not configured for ${targetTier} tier (${interval})` };
    }

    try {
      const knex = await getConnection(tenantId);
      const customer = await this.getOrImportCustomer(tenantId);
      const tenantRecord = await tenantScopedTable(knex, 'tenants', tenantId)
        .select('plan')
        .first();
      const currentTier: TenantTier | undefined = tenantRecord?.plan;

      const existingSubscription = await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
        .where({
          stripe_customer_id: customer.stripe_customer_id,
          status: 'active',
        })
        .first();

      const userCount = existingSubscription?.quantity || 1;

      const userPrice = await this.stripe.prices.retrieve(targetPerSeatPriceId);
      const userPriceAmount = (userPrice.unit_amount || 0) / 100;
      const newMonthly = userPriceAmount * userCount;
      const currency = userPrice.currency;

      // Calculate current monthly from existing subscription
      let currentMonthly = 0;
      if (existingSubscription) {
        if (existingSubscription.stripe_base_price_id) {
          const currentBasePrice = await tenantScopedTable<StripePrice>(knex, 'stripe_prices', tenantId)
            .where({ stripe_price_id: existingSubscription.stripe_base_price_id })
            .first();
          currentMonthly = ((currentBasePrice?.unit_amount || 0) / 100);

          // Only add per-user cost if the user price is different from the base price (Solo has no per-user price)
          if (existingSubscription.stripe_price_id !== existingSubscription.stripe_base_price_id) {
            const currentUserPrice = await tenantScopedTable<StripePrice>(knex, 'stripe_prices', tenantId)
              .where({ stripe_price_id: existingSubscription.stripe_price_id })
              .first();
            // Billable portion of the current tier: total minus seats
            // already covered by the platform fee. Early-adopter
            // subscriptions have no included seat.
            const currentIncludedUsers = this.isEarlyAdoptersSubscription(existingSubscription)
              ? 0
              : this.getIncludedUsersForTier(currentTier);
            const currentBillableUsers = Math.max(userCount - currentIncludedUsers, 0);
            currentMonthly += ((currentUserPrice?.unit_amount || 0) / 100) * currentBillableUsers;
          }
        } else {
          // Single-price mode: price_id is the per-seat price
          const currentPrice = await tenantScopedTable<StripePrice>(knex, 'stripe_prices', tenantId)
            .where({ stripe_price_id: existingSubscription.stripe_price_id })
            .first();
          currentMonthly = ((currentPrice?.unit_amount || 0) / 100) * userCount;
        }
      }

      // Get proration estimate from Stripe
      let prorationAmount: number | undefined;
      if (existingSubscription) {
        try {
          const invoice = await this.stripe.invoices.createPreview({
            customer: customer.stripe_customer_external_id,
            subscription: existingSubscription.stripe_subscription_external_id,
            subscription_details: {
              items: [
                ...(existingSubscription.stripe_subscription_item_id
                  ? [{ id: existingSubscription.stripe_subscription_item_id, deleted: true as const }]
                  : []),
                ...(existingSubscription.stripe_base_item_id
                  ? [{ id: existingSubscription.stripe_base_item_id, deleted: true as const }]
                  : []),
                { price: targetPerSeatPriceId, quantity: userCount },
              ],
              proration_behavior: 'always_invoice',
            },
          });
          prorationAmount = (invoice.amount_due || 0) / 100;
        } catch (e) {
          logger.warn('[StripeService] Could not estimate proration', { error: e });
        }
      }

      // Fetch annual pricing if available (for showing both options)
      let annualAvailable = false;
      let annualUserPrice: number | undefined;
      let annualTotal: number | undefined;
      const annualPerSeatPriceId = this.getTierPerSeatPriceId(targetTier, 'year');
      if (annualPerSeatPriceId && annualPerSeatPriceId !== targetPerSeatPriceId) {
        try {
          const annualUser = await this.stripe.prices.retrieve(annualPerSeatPriceId);
          annualUserPrice = (annualUser.unit_amount || 0) / 100;
          annualTotal = annualUserPrice * userCount;
          annualAvailable = true;
        } catch (e) {
          logger.warn('[StripeService] Could not fetch annual prices', { error: e });
        }
      }

      return {
        success: true,
        currentMonthly,
        newUserPrice: userPriceAmount,
        newMonthly,
        userCount,
        currency,
        prorationAmount,
        annualAvailable,
        annualUserPrice,
        annualTotal,
      };
    } catch (error: any) {
      logger.error(`[StripeService] Failed to get upgrade preview for tenant ${tenantId}:`, error);
      // The action turns it into a code the screen translates; its message is not for display.
      if (error instanceof StripeOwnershipError) throw error;
      return { success: false, error: error.message || 'Failed to get upgrade preview' };
    }
  }

  /**
   * Switch billing interval (monthly <-> annual) at end of current period.
   * Uses Stripe subscription schedules so the change is deferred — no immediate proration.
   */
  async switchBillingInterval(
    tenantId: string,
    newInterval: 'month' | 'year'
  ): Promise<{ success: boolean; error?: string; effectiveDate?: string }> {
    await this.ensureInitialized();
    logger.info(`[StripeService] Switching tenant ${tenantId} billing to ${newInterval}`);

    const knex = await getConnection(tenantId);
    const customer = await this.getOrImportCustomer(tenantId);

    const existingSubscription = await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where({
        stripe_customer_id: customer.stripe_customer_id,
        status: 'active',
      })
      .first();

    if (!existingSubscription) {
      return { success: false, error: 'No active subscription found' };
    }

    if (existingSubscription.billing_interval === newInterval) {
      return { success: false, error: `Subscription is already billed ${newInterval}ly` };
    }

    // Resolve the target interval's price IDs, preserving early adopters pricing
    const tenantRecord = await tenantScopedTable(knex, 'tenants', tenantId).select('plan').first();
    const currentTier: TenantTier = tenantRecord?.plan || 'pro';
    const newPerSeatPriceId = this.isEarlyAdoptersSubscription(existingSubscription)
      ? null
      : this.getTierPerSeatPriceId(currentTier, newInterval);
    const newPrices = newPerSeatPriceId
      ? null
      : this.getSubscriptionPriceIds(existingSubscription, newInterval)
        || this.getTierPriceIds(currentTier, newInterval);
    if (!newPerSeatPriceId && !newPrices) {
      return { success: false, error: `${newInterval === 'year' ? 'Annual' : 'Monthly'} pricing not configured for ${currentTier} tier` };
    }

    try {
      // Create a subscription schedule that keeps the current phase and adds a new phase
      // at the end of the current period with the new interval prices
      const schedule = await this.stripe.subscriptionSchedules.create({
        from_subscription: existingSubscription.stripe_subscription_external_id,
      });

      // The schedule now has one phase (current). Add a second phase with the new prices.
      const currentPhase = schedule.phases[0];
      const currentQuantity = existingSubscription.quantity;
      const intervalIncludedUsers = this.isEarlyAdoptersSubscription(existingSubscription)
        ? 0
        : this.getIncludedUsersForTier(currentTier);
      const nextPhaseItems = newPerSeatPriceId
        ? [{ price: newPerSeatPriceId, quantity: currentQuantity }]
        : this.buildTierLineItems(newPrices!, currentQuantity, intervalIncludedUsers);

      await this.stripe.subscriptionSchedules.update(schedule.id, {
        phases: [
          {
            start_date: currentPhase.start_date,
            end_date: currentPhase.end_date,
            items: currentPhase.items.map(item => ({
              price: typeof item.price === 'string' ? item.price : item.price.id || (item.price as any),
              quantity: item.quantity,
            })),
          },
          {
            items: nextPhaseItems,
          },
        ],
        end_behavior: 'release',
      });

      const effectiveDate = new Date((currentPhase.end_date as number) * 1000).toISOString();

      // Store the pending interval change in metadata
      await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
        .where({ stripe_subscription_id: existingSubscription.stripe_subscription_id })
        .update({
          metadata: {
            ...existingSubscription.metadata,
            scheduled_interval: newInterval,
            schedule_id: schedule.id,
          },
          updated_at: knex.fn.now(),
        });

      logger.info(`[StripeService] Scheduled billing interval switch to ${newInterval} for tenant ${tenantId}, effective ${effectiveDate}`);
      return { success: true, effectiveDate };
    } catch (error: any) {
      logger.error(`[StripeService] Failed to switch billing interval for tenant ${tenantId}:`, error);
      return { success: false, error: error.message || 'Failed to switch billing interval' };
    }
  }

  /**
   * Get a preview of what switching billing interval would cost.
   */
  async getIntervalSwitchPreview(
    tenantId: string,
    newInterval: 'month' | 'year'
  ): Promise<{
    success: boolean;
    error?: string;
    currentInterval?: 'month' | 'year';
    currentTotal?: number;
    newTotal?: number;
    newUserPrice?: number;
    userCount?: number;
    effectiveDate?: string;
    savingsPercent?: number;
  }> {
    await this.ensureInitialized();

    const knex = await getConnection(tenantId);
    const customer = await this.getOrImportCustomer(tenantId);

    const existingSubscription = await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where({
        stripe_customer_id: customer.stripe_customer_id,
        status: 'active',
      })
      .first();

    if (!existingSubscription) {
      return { success: false, error: 'No active subscription found' };
    }

    const tenantRecord = await tenantScopedTable(knex, 'tenants', tenantId).select('plan').first();
    const currentTier: TenantTier = tenantRecord?.plan || 'pro';
    const newPerSeatPriceId = this.isEarlyAdoptersSubscription(existingSubscription)
      ? null
      : this.getTierPerSeatPriceId(currentTier, newInterval);
    if (!newPerSeatPriceId) {
      return { success: false, error: `${newInterval === 'year' ? 'Annual' : 'Monthly'} per-seat pricing not configured for ${currentTier} tier` };
    }

    try {
      const userCount = existingSubscription.quantity;
      const newUser = await this.stripe.prices.retrieve(newPerSeatPriceId);
      const newUserAmount = (newUser.unit_amount || 0) / 100;
      const newTotal = newUserAmount * userCount;

      // Calculate current total
      let currentTotal = 0;
      if (existingSubscription.stripe_base_price_id) {
        const currentBasePrice = await tenantScopedTable<StripePrice>(knex, 'stripe_prices', tenantId)
          .where({ stripe_price_id: existingSubscription.stripe_base_price_id })
          .first();
        currentTotal = ((currentBasePrice?.unit_amount || 0) / 100);

        // Only add per-user cost if the user price is different from the base price (Solo has no per-user price)
        if (existingSubscription.stripe_price_id !== existingSubscription.stripe_base_price_id) {
          const currentUserPrice = await tenantScopedTable<StripePrice>(knex, 'stripe_prices', tenantId)
            .where({ stripe_price_id: existingSubscription.stripe_price_id })
            .first();
          currentTotal += ((currentUserPrice?.unit_amount || 0) / 100) * userCount;
        }
      } else {
        // Single-price mode
        const currentPrice = await tenantScopedTable<StripePrice>(knex, 'stripe_prices', tenantId)
          .where({ stripe_price_id: existingSubscription.stripe_price_id })
          .first();
        currentTotal = ((currentPrice?.unit_amount || 0) / 100) * userCount;
      }

      // Calculate savings: compare equivalent monthly costs
      // If switching to annual, compare annual/12 vs current monthly
      // If switching to monthly, no savings (just showing the new price)
      let savingsPercent: number | undefined;
      if (newInterval === 'year') {
        const equivalentMonthly = newTotal / 12;
        savingsPercent = Math.round(((currentTotal - equivalentMonthly) / currentTotal) * 100);
      }

      return {
        success: true,
        currentInterval: existingSubscription.billing_interval || 'month',
        currentTotal,
        newTotal,
        newUserPrice: newUserAmount,
        userCount,
        effectiveDate: existingSubscription.current_period_end?.toISOString(),
        savingsPercent,
      };
    } catch (error: any) {
      logger.error(`[StripeService] Failed to get interval switch preview:`, error);
      return { success: false, error: error.message || 'Failed to get pricing preview' };
    }
  }

  /**
   * Start a Pro feature trial for an established Solo customer.
   *
   * Billing remains on Solo during the trial. Feature access is granted by
   * metadata checks that treat the tenant as effectively Pro until the end date.
   */
  async startSoloProTrial(
    tenantId: string,
    durationDays: number = SOLO_PRO_TRIAL_DAYS
  ): Promise<{ success: boolean; error?: string; trialEnd?: string }> {
    await this.ensureInitialized();
    logger.info(`[StripeService] Starting Solo -> Pro trial for tenant ${tenantId}`);

    const knex = await getConnection(tenantId);
    const tenantRecord = await tenantScopedTable(knex, 'tenants', tenantId).select('plan').first();
    if (!tenantRecord) {
      return { success: false, error: 'Tenant not found' };
    }
    if (tenantRecord.plan !== 'solo') {
      return { success: false, error: 'Only Solo tenants can start a Pro trial' };
    }

    const customer = await this.getOrImportCustomer(tenantId);
    const existingSubscription = await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
      .where({
        stripe_customer_id: customer.stripe_customer_id,
      })
      .whereIn('status', ['active', 'trialing'])
      .first();

    if (!existingSubscription) {
      return { success: false, error: 'No active or trialing subscription found' };
    }

    if (existingSubscription.status === 'trialing') {
      return { success: false, error: 'Cannot start a Pro trial while your Solo trial is still active' };
    }

    const existingMetadata = existingSubscription.metadata || {};
    const existingTrialEnd = existingMetadata.solo_pro_trial_end
      ? new Date(existingMetadata.solo_pro_trial_end)
      : null;
    if (
      existingMetadata.solo_pro_trial === 'true'
      && existingTrialEnd
      && existingTrialEnd.getTime() > Date.now()
    ) {
      return { success: false, error: 'A Pro trial is already active' };
    }

    const trialStart = new Date().toISOString();
    const trialEnd = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();

    try {
      await this.stripe.subscriptions.update(
        existingSubscription.stripe_subscription_external_id,
        {
          metadata: {
            tenant_id: tenantId,
            ...existingMetadata,
            solo_pro_trial: 'true',
            solo_pro_trial_started: trialStart,
            solo_pro_trial_end: trialEnd,
          },
        }
      );

      await tenantScopedTable(knex, 'stripe_subscriptions', tenantId)
        .where({ stripe_subscription_id: existingSubscription.stripe_subscription_id })
        .update({
          metadata: {
            ...existingMetadata,
            solo_pro_trial: 'true',
            solo_pro_trial_started: trialStart,
            solo_pro_trial_end: trialEnd,
          },
          updated_at: knex.fn.now(),
        });

      logger.info(`[StripeService] Started Solo -> Pro trial for tenant ${tenantId}, ends ${trialEnd}`);
      return { success: true, trialEnd };
    } catch (error: any) {
      logger.error(`[StripeService] Failed to start Solo -> Pro trial for tenant ${tenantId}:`, error);
      return { success: false, error: error.message || 'Failed to start Pro trial' };
    }
  }

  async purchaseAddOn(
    tenantId: string,
    addOn: AddOnKey,
    interval: 'month' | 'year' = 'month'
  ): Promise<{ success: boolean; clientSecret?: string; sessionId?: string; error?: string }> {
    await this.ensureInitialized();

    const priceId = this.getAddOnPriceId(addOn, interval);
    if (!priceId) {
      return { success: false, error: `Pricing not configured for add-on ${addOn}` };
    }

    // Add-ons are not available for Apple IAP tenants — Apple's IAP surface
    // has no add-on content, and standing up a parallel Stripe add-on sub
    // while the primary subscription is Apple-managed creates billing
    // complexity we don't want to support.
    try {
      const knex = await getConnection(tenantId);
      await this.refuseIfIapBilled(tenantId, knex, 'iap_addons_unavailable',
        'Add-ons are not available while your subscription is managed by Apple.',
      );
    } catch (err) {
      if (err instanceof AppleIapBillingError) {
        return { success: false, error: err.message };
      }
      throw err;
    }

    try {
      const customer = await this.getOrImportCustomer(tenantId);
      const session = await this.stripe.checkout.sessions.create({
        customer: customer.stripe_customer_external_id,
        ui_mode: 'embedded',
        mode: 'subscription',
        line_items: [{ price: priceId, quantity: 1 }],
        subscription_data: {
          metadata: {
            tenant_id: tenantId,
            addon_key: addOn,
            source: 'algapsa_addon_purchase',
            billing_interval: interval,
          },
        },
        return_url: `${getStripeReturnBaseUrl()}/msp/settings/account?session_id={CHECKOUT_SESSION_ID}`,
        metadata: {
          tenant_id: tenantId,
          addon_key: addOn,
          billing_interval: interval,
        },
      });

      if (!session.client_secret) {
        throw new Error('Stripe checkout session created without client_secret');
      }

      return {
        success: true,
        clientSecret: session.client_secret,
        sessionId: session.id,
      };
    } catch (error: any) {
      logger.error(`[StripeService] Failed to purchase add-on ${addOn} for tenant ${tenantId}:`, error);
      if (error instanceof StripeOwnershipError) throw error;
      return {
        success: false,
        error: error.message || 'Failed to purchase add-on',
      };
    }
  }

  async cancelAddOn(
    tenantId: string,
    addOn: AddOnKey
  ): Promise<{ success: boolean; error?: string }> {
    await this.ensureInitialized();

    try {
      const knex = await getConnection(tenantId);
      const addOnRecord = await tenantScopedTable(knex, 'tenant_addons', tenantId)
        .where({ addon_key: addOn })
        .first();

      const subscriptionId = addOnRecord?.metadata?.stripe_subscription_external_id;
      if (!subscriptionId) {
        return { success: false, error: `${addOn} is not active for this tenant` };
      }

      await this.stripe.subscriptions.cancel(subscriptionId, { prorate: true });
      return { success: true };
    } catch (error: any) {
      logger.error(`[StripeService] Failed to cancel add-on ${addOn} for tenant ${tenantId}:`, error);
      return {
        success: false,
        error: error.message || 'Failed to cancel add-on',
      };
    }
  }

  /**
   * Get Stripe publishable key for frontend
   */
  async getPublishableKey(): Promise<string> {
    await this.ensureInitialized();
    return this.config.publishableKey;
  }

  // ==========================================================================
  // Apple IAP → Stripe transition
  // ==========================================================================

  /**
   * Read the tenant's billing_source and current active Apple IAP sub.
   * Returns { billingSource: 'stripe' } if not IAP-billed.
   */
  private async getIapContext(
    tenantId: string,
    knex: Knex,
  ): Promise<{ billingSource: string; iapSub: IapSubscriptionContext | null }> {
    const tenant = await tenantScopedTable(knex, 'tenants', tenantId)
      .first<{ billing_source: string | null }>('billing_source');

    const billingSource = tenant?.billing_source ?? 'stripe';

    if (billingSource !== 'apple_iap') {
      return { billingSource, iapSub: null };
    }

    const iap = await tenantScopedTable(knex, 'apple_iap_subscriptions', tenantId)
      .whereIn('status', ['active', 'grace_period'])
      .orderBy('created_at', 'desc')
      .first<{
        original_transaction_id: string;
        status: string;
        auto_renew_status: boolean;
        expires_at: Date | null;
        transition_stripe_subscription_external_id: string | null;
      }>(
        'original_transaction_id',
        'status',
        'auto_renew_status',
        'expires_at',
        'transition_stripe_subscription_external_id',
      );

    return {
      billingSource,
      iapSub: iap
        ? {
            originalTransactionId: iap.original_transaction_id,
            status: iap.status,
            autoRenewStatus: iap.auto_renew_status,
            expiresAt: iap.expires_at ? new Date(iap.expires_at) : null,
            transitionStripeSubscriptionExternalId: iap.transition_stripe_subscription_external_id,
          }
        : null,
    };
  }

  /**
   * Throws AppleIapBillingError if the tenant is billed via Apple IAP. Used
   * by the Stripe-side methods that refuse to touch IAP tenants.
   */
  private async refuseIfIapBilled(
    tenantId: string,
    knex: Knex,
    code: 'iap_upgrade_requires_transition' | 'iap_addons_unavailable' | 'iap_seat_changes_unavailable',
    message: string,
  ): Promise<void> {
    const { billingSource } = await this.getIapContext(tenantId, knex);
    if (billingSource === 'apple_iap') {
      throw new AppleIapBillingError(code, message);
    }
  }

  /**
   * Query the App Store Server API for the current auto-renew status on the
   * given original transaction and persist it to apple_iap_subscriptions.
   * Returns true if auto-renew is currently ON.
   */
  private async refreshAutoRenewStatus(
    tenantId: string,
    originalTransactionId: string,
    knex: Knex,
  ): Promise<boolean> {
    const config = await getAppleIapConfig();
    const statuses = await getAllSubscriptionStatuses(originalTransactionId, config);

    let renewalJws: string | null = null;
    for (const group of statuses.data ?? []) {
      for (const lastTx of group.lastTransactions ?? []) {
        if (lastTx.originalTransactionId === originalTransactionId) {
          renewalJws = lastTx.signedRenewalInfo;
          break;
        }
      }
      if (renewalJws) break;
    }
    if (!renewalJws) {
      throw new Error(`Apple API returned no renewal info for transaction ${originalTransactionId}`);
    }

    const renewalInfo = verifyRenewalInfoJws(renewalJws, config);
    const autoRenewOn = renewalInfo.autoRenewStatus === 1;

    await tenantScopedTable(knex, 'apple_iap_subscriptions', tenantId)
      .where({ original_transaction_id: originalTransactionId })
      .update({
        auto_renew_status: autoRenewOn,
        auto_renew_status_updated_at: new Date(),
        updated_at: new Date(),
      });

    return autoRenewOn;
  }

  /**
   * Start an Apple IAP → Stripe transition.
   *
   * Preconditions:
   *   - Tenant billing_source is 'apple_iap'
   *   - An active apple_iap_subscriptions row exists
   *   - Apple auto-renew is currently OFF (verified against App Store Server API)
   *   - No transition is already pending
   *   - Apple expiry is at least 48 hours in the future (Stripe trial_end min)
   *
   * Creates a Stripe Checkout session in embedded mode with
   * subscription_data.trial_end pinned to Apple expires_at. The Stripe sub is
   * wired to apple_iap_subscriptions.transition_stripe_subscription_external_id
   * via handleCheckoutCompleted when the user finishes checkout.
   */
  async startIapToStripeTransition(
    tenantId: string,
    targetTier: 'pro',
    interval: 'month' | 'year' = 'month',
  ): Promise<
    | { type: 'needs_auto_renew_off'; expiresAt: string }
    | { type: 'already_pending'; stripeSubscriptionExternalId: string }
    | { type: 'checkout'; clientSecret: string; sessionId: string }
    | { type: 'error'; error: string }
  > {
    await this.ensureInitialized();

    const knex = await getConnection(tenantId);
    const { billingSource, iapSub } = await this.getIapContext(tenantId, knex);

    if (billingSource !== 'apple_iap') {
      return { type: 'error', error: 'Tenant is not billed via Apple IAP' };
    }
    if (!iapSub) {
      return { type: 'error', error: 'No active Apple IAP subscription found for this tenant' };
    }
    if (iapSub.transitionStripeSubscriptionExternalId) {
      return {
        type: 'already_pending',
        stripeSubscriptionExternalId: iapSub.transitionStripeSubscriptionExternalId,
      };
    }
    if (!iapSub.expiresAt) {
      return { type: 'error', error: 'Apple subscription has no expiry date on file' };
    }

    // Stripe requires trial_end to be at least 48 hours in the future.
    const nowMs = Date.now();
    const expiresMs = iapSub.expiresAt.getTime();
    const hoursUntilExpiry = (expiresMs - nowMs) / (1000 * 60 * 60);
    if (hoursUntilExpiry < 48) {
      return {
        type: 'error',
        error: `Your Apple subscription expires in less than 48 hours (on ${iapSub.expiresAt.toISOString()}). Please wait until it expires, then upgrade.`,
      };
    }

    // Verify auto-renew is off via Apple's API (not just our local copy,
    // which can be seconds-to-minutes stale).
    let autoRenewOn: boolean;
    try {
      autoRenewOn = await this.refreshAutoRenewStatus(
        tenantId,
        iapSub.originalTransactionId,
        knex,
      );
    } catch (err) {
      logger.error(
        `[StripeService] Failed to query Apple auto-renew status for tenant ${tenantId}`,
        err,
      );
      // If Apple's API is unreachable, trust our local copy. If it says off,
      // we proceed — the trial extension safety net in the IAP webhook
      // handler will catch any subsequent Apple renewal.
      autoRenewOn = iapSub.autoRenewStatus;
    }

    if (autoRenewOn) {
      return { type: 'needs_auto_renew_off', expiresAt: iapSub.expiresAt.toISOString() };
    }

    // Good to go: build the checkout session.
    const lineItems = this.buildSubscriptionLineItemsForTier(targetTier, 1, interval);
    if (!lineItems) {
      return { type: 'error', error: `Pricing not configured for ${targetTier} tier` };
    }

    const customer = await this.getOrImportCustomer(tenantId);

    const trialEndUnix = Math.floor(expiresMs / 1000);

    try {
      const session = await this.stripe.checkout.sessions.create({
        customer: customer.stripe_customer_external_id,
        ui_mode: 'embedded',
        mode: 'subscription',
        line_items: lineItems,
        subscription_data: {
          trial_end: trialEndUnix,
          metadata: {
            tenant_id: tenantId,
            source: 'algapsa_iap_transition',
            iap_transition: 'true',
            iap_original_transaction_id: iapSub.originalTransactionId,
            target_tier: targetTier,
            billing_interval: interval,
          },
        },
        return_url: `${getStripeReturnBaseUrl()}/msp/settings/account?session_id={CHECKOUT_SESSION_ID}&iap_transition=1`,
        metadata: {
          tenant_id: tenantId,
          iap_transition: 'true',
          iap_original_transaction_id: iapSub.originalTransactionId,
          target_tier: targetTier,
          billing_interval: interval,
        },
      });

      if (!session.client_secret) {
        return { type: 'error', error: 'Stripe checkout session created without client_secret' };
      }

      logger.info(
        `[StripeService] Created IAP transition checkout for tenant ${tenantId}, trial_end=${iapSub.expiresAt.toISOString()}, tier=${targetTier}`,
      );

      return { type: 'checkout', clientSecret: session.client_secret, sessionId: session.id };
    } catch (error: any) {
      logger.error(
        `[StripeService] Failed to create IAP transition checkout for tenant ${tenantId}:`,
        error,
      );
      return { type: 'error', error: error.message || 'Failed to create checkout session' };
    }
  }

  /**
   * Extend a Stripe subscription's trial_end. Safety net for the IAP webhook
   * handler when Apple unexpectedly renews a subscription that has a pending
   * Stripe transition (user re-enabled auto-renew after starting the upgrade).
   */
  async extendSubscriptionTrialEnd(
    tenantId: string,
    stripeSubExternalId: string,
    newTrialEnd: Date,
  ): Promise<void> {
    await this.ensureInitialized();
    const trialEndUnix = Math.floor(newTrialEnd.getTime() / 1000);
    await this.stripe.subscriptions.update(stripeSubExternalId, {
      trial_end: trialEndUnix,
      proration_behavior: 'none',
    });
    logger.info(
      `[StripeService] Extended trial for ${stripeSubExternalId} to ${newTrialEnd.toISOString()} (tenant ${tenantId})`,
    );
  }

  /**
   * Complete a pending Apple → Stripe transition. Called by the IAP webhook
   * handler when the Apple subscription reaches a terminal state AND the
   * tenant has a transition pending. Flips tenants.billing_source to 'stripe'
   * and clears the transition pointer. The existing Stripe trial sub rolls
   * into its first paid cycle on its own.
   */
  async completeIapToStripeTransition(
    tenantId: string,
    originalTransactionId: string,
    stripeSubExternalId: string,
  ): Promise<void> {
    await this.ensureInitialized();
    const knex = await getConnection(tenantId);

    await knex.transaction(async (trx) => {
      const txDb = tenantDb(trx, tenantId);

      await txDb.table('tenants')
        .update({ billing_source: 'stripe', updated_at: trx.fn.now() });

      await txDb.table('apple_iap_subscriptions')
        .where({ original_transaction_id: originalTransactionId })
        .update({
          transition_stripe_subscription_external_id: null,
          updated_at: trx.fn.now(),
        });
    });

    logger.info(
      `[StripeService] Completed IAP → Stripe transition for tenant ${tenantId} (Stripe sub ${stripeSubExternalId})`,
    );
  }

  /**
   * Cancel a pending Apple → Stripe transition. Cancels the Stripe trial sub,
   * clears the transition pointer, reverts tenants.plan to 'solo'. The user
   * stays on Apple IAP Solo as if they'd never clicked upgrade.
   */
  async cancelIapToStripeTransition(
    tenantId: string,
  ): Promise<{ success: boolean; error?: string }> {
    await this.ensureInitialized();
    const knex = await getConnection(tenantId);

    const iapSub = await tenantScopedTable(knex, 'apple_iap_subscriptions', tenantId)
      .whereNotNull('transition_stripe_subscription_external_id')
      .first<{
        original_transaction_id: string;
        transition_stripe_subscription_external_id: string;
      }>(
        'original_transaction_id',
        'transition_stripe_subscription_external_id',
      );

    if (!iapSub) {
      return { success: false, error: 'No pending Apple → Stripe transition found' };
    }

    const stripeSubId = iapSub.transition_stripe_subscription_external_id;

    // Cancel the Stripe trial sub. It's in 'trialing' state so there's
    // nothing to prorate or refund — cancelling removes it cleanly.
    try {
      await this.stripe.subscriptions.cancel(stripeSubId, { prorate: false });
    } catch (error: any) {
      logger.warn(
        `[StripeService] Stripe cancel for transition sub ${stripeSubId} returned error (continuing with local cleanup): ${error.message}`,
      );
    }

    await knex.transaction(async (trx) => {
      const txDb = tenantDb(trx, tenantId);

      await txDb.table('apple_iap_subscriptions')
        .where({ original_transaction_id: iapSub.original_transaction_id })
        .update({
          transition_stripe_subscription_external_id: null,
          updated_at: trx.fn.now(),
        });
      await txDb.table('tenants')
        .update({ plan: 'solo', updated_at: trx.fn.now() });
      await txDb.table('stripe_subscriptions')
        .where({ stripe_subscription_external_id: stripeSubId })
        .update({ status: 'canceled', canceled_at: trx.fn.now(), updated_at: trx.fn.now() });
    });

    logger.info(
      `[StripeService] Cancelled IAP → Stripe transition for tenant ${tenantId}`,
    );
    return { success: true };
  }
}

// Export singleton instance
let stripeServiceInstance: StripeService | null = null;

export function getStripeService(): StripeService {
  if (!stripeServiceInstance) {
    stripeServiceInstance = new StripeService();
  }
  return stripeServiceInstance;
}
